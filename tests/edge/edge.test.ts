// The edge's own behaviour (M9 plan, Task 3). What the router does behind it is in
// tests/integration/edge.test.ts.
import { randomUUID } from "node:crypto";
import { connect as http2Connect } from "node:http2";
import { request as httpsRequest } from "node:https";
import { availableParallelism } from "node:os";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { errorBody, type ErrorReason } from "../../packages/contracts/src/codes.ts";
import {
  DOMAIN,
  MAX_REQUESTS,
  at,
  get,
  nameIn,
  openTls,
  rawConnection,
  sessionTickets,
  startEdges,
} from "./edges.ts";

let stack: Awaited<ReturnType<typeof startEdges>>;
let ca: string;
let portA: number;
let portB: number;

beforeAll(async () => {
  stack = await startEdges();
  ca = stack.ca;
  portA = stack.edges["region-a"].port;
  portB = stack.edges["region-b"].port;
}, 60_000);

afterAll(() => {
  stack.close();
});

const LOG_WAIT = { timeout: 15_000 }; // Envoy writes its log out every 10 s
const inA = nameIn("region-a");
const inB = nameIn("region-b");

describe("which connections an edge decrypts", () => {
  it("decrypts its own region's names and hands them to the router", async () => {
    const answer = await get(ca, portA, inA);
    expect(answer).toMatchObject({ status: 200, app: "router region-a" });
    expect(answer.certificateNames).toBe(`DNS:*.region-a.${DOMAIN}`);
    expect(answer.received.host).toBe(inA);
  });

  it("close: ends a connection for another region without an answer, and logs only the region", async () => {
    await expect(get(ca, portA, inB)).rejects.toThrow();
    await expect.poll(() => stack.logs("region-a"), LOG_WAIT).toContain('"target":"region-b"');
    const line = stack
      .logs("region-a")
      .split("\n")
      .find((text) => text.includes('"target":"region-b"'));
    expect(JSON.parse(line ?? "")).toMatchObject({ region: "region-a", action: "close" });
    expect(stack.logs("region-a")).not.toContain("t-00000000000a");
    expect(stack.logs("region-a")).not.toContain("127.0.0.1");
  });

  it("forward: passes the connection on unread, and the client sees the other region's certificate", async () => {
    const answer = await get(ca, portB, inA);
    expect(answer).toMatchObject({ status: 200, app: "router region-a" });
    expect(answer.certificateNames).toBe(`DNS:*.region-a.${DOMAIN}`);
    await expect.poll(() => stack.logs("region-b"), LOG_WAIT).toContain('"action":"forward"');
    expect(stack.logs("region-b")).not.toContain("t-00000000000a");
  });

  it.each([`t-00000000000a.region-z.${DOMAIN}`, `${inA}.evil.example`, DOMAIN])(
    "ends a connection for %s",
    async (name) => {
      await expect(get(ca, portA, name)).rejects.toThrow();
      await expect(get(ca, portB, name)).rejects.toThrow();
    },
  );

  it("ends a connection that is not TLS", async () => {
    const plain = Buffer.from(`GET / HTTP/1.1\r\nHost: ${inA}\r\n\r\n`);
    expect(await rawConnection(portA, plain)).toMatchObject({ text: "" });
  });

  // Two edges that each think the other owns a name would otherwise pass a connection round forever.
  it("the port for passed-on connections decrypts its own region and never passes on", async () => {
    const peerB = stack.edges["region-b"].peerPort;
    expect((await get(ca, peerB, inB)).app).toBe("router region-b");
    await expect(get(ca, peerB, inA)).rejects.toThrow();
  });
});

describe("requests through an edge", () => {
  it("auth.<region> goes to the region's issuer, also with a port and in upper case", async () => {
    const auth = `auth.region-a.${DOMAIN}`;
    for (const host of [auth, `${auth}:8443`, auth.toUpperCase()]) {
      expect((await get(ca, portA, auth, { host })).app).toBe("issuer region-a");
    }
  });

  it("the router gets every other Host unchanged, so it can refuse it", async () => {
    for (const host of [inB, `auth.region-b.${DOMAIN}`, `${inA}.`]) {
      const answer = await get(ca, portA, inA, { host });
      expect(answer.app).toBe("router region-a");
      expect(answer.received.host).toBe(host);
    }
  });

  // A browser or client library may reuse a connection for any name its certificate covers.
  it("one HTTP/2 connection with two hostnames: each request keeps its own", async () => {
    const session = http2Connect(`https://127.0.0.1:${String(portA)}`, { ca, servername: inA });
    const ask = (authority: string) =>
      new Promise<{ app: string; headers: { host: string } }>((done, fail) => {
        const stream = session.request({ ":path": "/", ":authority": authority });
        let text = "";
        stream.on("data", (chunk: Buffer) => (text += chunk.toString()));
        stream.on("end", () => {
          done(JSON.parse(text) as { app: string; headers: { host: string } });
        });
        stream.on("error", fail);
      });
    try {
      const other = `t-00000000000b.region-a.${DOMAIN}`;
      expect((await ask(inA)).headers.host).toBe(inA);
      expect((await ask(other)).headers.host).toBe(other);
      expect((await ask(`auth.region-a.${DOMAIN}`)).app).toBe("issuer region-a");
    } finally {
      session.close();
    }
  });

  it("keeps the client's request id, adds none, and does not pass on the client's address", async () => {
    const id = randomUUID();
    const kept = await get(ca, portA, inA, { headers: { "x-request-id": id } });
    expect(kept.received["x-request-id"]).toBe(id);
    const without = await get(ca, portA, inA);
    expect(without.received).not.toHaveProperty("x-request-id");
    expect(JSON.stringify(without.received)).not.toContain("127.0.0.1");
  });

  it("ignores a client's instructions to Envoy", async () => {
    const headers = { "x-envoy-upstream-rq-timeout-ms": "1", "x-envoy-retry-on": "5xx" };
    const answer = await get(ca, portA, inA, { headers });
    expect(answer.status).toBe(200);
    expect(Object.keys(answer.received).filter((name) => name.startsWith("x-envoy"))).toEqual([]);
  });

  it("logs a request that the router did not answer, without the hostname", async () => {
    const id = randomUUID();
    const headers = { "x-request-id": id };
    const answer = await get(ca, portA, inA, { path: "/broken", headers });
    expect(answer).toMatchObject({ status: 502, app: "edge" });
    await expect.poll(() => stack.logs("region-a"), LOG_WAIT).toContain(id);
    const line = stack
      .logs("region-a")
      .split("\n")
      .find((text) => text.includes(id));
    expect(JSON.parse(line ?? "")).toMatchObject({
      event: "edge_failure",
      status: 502,
      flags: "UC",
      reason: "GATEWAY_UNAVAILABLE",
    });
    expect(line).not.toContain("t-00000000000a");
  });

  it("does not offer early data (TLS 1.3 session tickets allow 0 bytes)", async () => {
    const text = await sessionTickets(portA, inA);
    expect(text).toContain("New Session Ticket arrived");
    expect(text).not.toMatch(/Max Early Data: [1-9]/);
  });
});

describe("limits", () => {
  it("an answer that streams for 17 s arrives whole and piece by piece", async () => {
    const arrivals = await new Promise<number[]>((done, fail) => {
      const times: number[] = [];
      httpsRequest(
        {
          host: "127.0.0.1",
          port: portB,
          servername: inA,
          ca,
          path: "/slow",
          headers: { host: inA },
        },
        (incoming) => {
          incoming.on("data", () => times.push(Date.now()));
          incoming.on("end", () => {
            done(times);
          });
          incoming.on("error", fail);
        },
      )
        .on("error", fail)
        .end();
    });
    expect(arrivals).toHaveLength(17);
    expect((arrivals.at(-1) ?? 0) - (arrivals[0] ?? 0)).toBeGreaterThan(15_000);
  });

  it("closes connections that never start properly, and serves others meanwhile", async () => {
    const hello = Buffer.from([0x16, 0x03, 0x01, 0x02, 0x00, 0x01]); // the first bytes of a start
    const stuck = Array.from({ length: 50 }, (_, i) =>
      rawConnection(portA, i % 2 === 0 ? Buffer.alloc(0) : hello),
    );
    expect((await get(ca, portA, inA)).status).toBe(200);
    for (const one of await Promise.all(stuck)) expect(one.ms).toBeLessThan(10_000);
  });
});

describe("two routers", () => {
  // Region B, whose own names its edge decrypts; region A's routers are stopped further down.
  const ask = (path: string, body?: string) =>
    get(ca, portB, inB, { path, ...(body === undefined ? {} : { body }) });
  const many = (path: string, count = 20) =>
    Promise.all(Array.from({ length: count }, () => ask(path)));
  const asked = (path: string) =>
    stack.routers["region-b"].map(({ seen }) => seen.filter((one) => one === path).length);
  const settle = () => new Promise((done) => setTimeout(done, 2_500)); // two readiness checks

  it("both get requests", async () => {
    await many("/shared");
    for (const count of asked("/shared")) expect(count).toBeGreaterThan(0);
  });

  it("a router that refuses on purpose stays in use", async () => {
    await many("/refused");
    await many("/after-refusals");
    for (const count of asked("/after-refusals")) expect(count).toBeGreaterThan(0);
  });

  it("a request that reached a router which then died is not sent to the other", async () => {
    expect((await ask("/broken")).status).toBe(502);
    expect(asked("/broken").reduce((a, b) => a + b)).toBe(1);
  });

  it("a router that is not ready gets no new requests, and comes back", async () => {
    const [first] = stack.routers["region-b"];
    first.ready = false;
    await settle();
    await many("/not-ready");
    expect(asked("/not-ready")).toEqual([0, 20]);
    first.ready = true;
    await settle();
    await many("/ready-again");
    expect(asked("/ready-again")[0]).toBeGreaterThan(0);
  });

  it("none ready: requests are sent anyway", async () => {
    for (const router of stack.routers["region-b"]) router.ready = false;
    await settle();
    expect((await ask("/")).status).toBe(200);
    for (const router of stack.routers["region-b"]) router.ready = true;
    await settle();
  });

  it("draining: open answers finish, new requests go to the other, then it leaves the list", async () => {
    const [first, second] = stack.routers["region-b"];
    const open = many("/held");
    await new Promise((done) => setTimeout(done, 500));
    stack.list("region-b", [`${at(first)}=draining`, at(second)]);
    await new Promise((done) => setTimeout(done, 500));
    const before = first.seen.length;
    await many("/draining");
    expect(first.seen.length).toBe(before);
    expect((await open).every(({ status }) => status === 200)).toBe(true);
    expect(asked("/held")[0]).toBeGreaterThan(0); // it did have open requests
    stack.list("region-b", [at(second)]);
    await new Promise((done) => setTimeout(done, 500));
    expect((await ask("/")).status).toBe(200);
    stack.list("region-b", [at(first), at(second)]);
    await settle();
  });

  it("the readiness path is not for clients", async () => {
    const answer = await ask("/readyz");
    expect(answer).toMatchObject({ status: 404, refusal: { reason: "NOT_FOUND" } });
  });

  // Last here: the router stays stopped. Sent at once, before a readiness check can notice.
  it("one router stopped: new requests are served by the other, large ones too", async () => {
    await stack.stopRouter(stack.routers["region-b"][0]);
    const large = "x".repeat(1_000_000);
    const answers = await Promise.all([
      ...Array.from({ length: 10 }, () => ask("/")),
      ...Array.from({ length: 6 }, () => ask("/", large)),
    ]);
    expect(answers.map(({ status }) => status)).toEqual(answers.map(() => 200));
  });

  // None is ready, so the edge also picks the stopped one, and prefers it: it has no open requests.
  it("one router stopped, the other busy and not ready: every request finds it", async () => {
    stack.routers["region-b"][1].ready = false;
    await settle();
    const statuses: number[] = [];
    for (let round = 0; round < 5; round += 1) {
      const open = many("/held", 4); // for 2 s
      await new Promise((done) => setTimeout(done, 300));
      for (let wave = 0; wave < 10; wave += 1) {
        for (const { status } of await many("/found", 12)) statuses.push(status);
      }
      for (const { status } of await open) statuses.push(status);
    }
    expect(statuses.filter((status) => status !== 200)).toEqual([]);
    stack.routers["region-b"][1].ready = true;
    await settle();
  }, 60_000);
});

// M10 plan D5: what the edge answers itself looks like the router's own refusals.
describe("the edge's own refusals", () => {
  const refusal = (reason: ErrorReason, requestId: string, retryAfter?: string) => ({
    reason,
    retryAfter,
    requestId,
    body: errorBody(reason, requestId),
  });
  const withId = () => {
    const id = randomUUID();
    return { id, headers: { "x-request-id": id } };
  };

  it("over the limit: LOAD_SHED at once, and the requests under it are served whole", async () => {
    const sent = Array.from({ length: 3 * MAX_REQUESTS }, async () => {
      const { id, headers } = withId();
      return { id, ...(await get(ca, portA, inA, { path: "/held", headers })) };
    });
    const answers = await Promise.all(sent);
    const served = answers.filter(({ status }) => status === 200);
    // Envoy may let one more through for each of its threads.
    expect(served.length).toBeGreaterThanOrEqual(MAX_REQUESTS);
    expect(served.length).toBeLessThanOrEqual(MAX_REQUESTS + availableParallelism());
    for (const one of answers.filter(({ status }) => status !== 200)) {
      expect(one.status).toBe(503);
      expect(one.refusal).toEqual(refusal("LOAD_SHED", one.id, "2"));
      expect(one.ms).toBeLessThan(1_000);
    }
    // The counter that the runbook names, so it must be among those sent to the collector.
    const refused = await stack.counter("region-a", "cluster.router.upstream_rq_active_overflow");
    expect(refused).toBe(answers.length - served.length);
  });

  it("the router stopped before its answer began: GATEWAY_UNAVAILABLE, not to be repeated", async () => {
    const { id, headers } = withId();
    const answer = await get(ca, portA, inA, { path: "/broken", headers });
    expect(answer.status).toBe(502);
    expect(answer.refusal).toEqual(refusal("GATEWAY_UNAVAILABLE", id));
  });

  it("headers too large: INVALID_REQUEST", async () => {
    const { id, headers } = withId();
    const large = { ...headers, "x-large": "x".repeat(70_000) };
    const answer = await get(ca, portA, inA, { headers: large });
    expect(answer.status).toBe(400);
    expect([refusal("INVALID_REQUEST", id), refusal("INVALID_REQUEST", "invalid")]).toContainEqual(
      answer.refusal,
    );
  });

  it("does not repeat a request id of another shape", async () => {
    for (const headers of [{}, { "x-request-id": 'a"b <script>' }] as Record<string, string>[]) {
      const answer = await get(ca, portA, inA, { path: "/broken", headers });
      expect(answer.refusal).toEqual(refusal("GATEWAY_UNAVAILABLE", "invalid"));
    }
  });

  it("no router: SITE_UNAVAILABLE", async () => {
    for (const router of stack.routers["region-a"]) await stack.stopRouter(router);
    const { id, headers } = withId();
    const answer = await get(ca, portA, inA, { headers });
    expect(answer.status).toBe(503);
    expect(answer.refusal).toEqual(refusal("SITE_UNAVAILABLE", id, "2"));
  });
});

// Last, because it stops region A's edge.
describe("the other region goes down", () => {
  it("passed-on connections end, and the region's own traffic goes on", async () => {
    const passedOn = await openTls(ca, portB, inA);
    const ended = new Promise((done) => passedOn.on("close", done));
    passedOn.on("error", () => undefined);
    stack.stop("region-a");
    await ended;
    expect((await get(ca, portB, inB)).app).toBe("router region-b");
    await expect(get(ca, portB, inA)).rejects.toThrow();
    expect((await get(ca, portB, inB)).status).toBe(200);
  });
});
