// The edge's own behaviour (M9 plan, Task 3). What the router does behind it is in
// tests/integration/edge.test.ts.
import { randomUUID } from "node:crypto";
import { connect as http2Connect } from "node:http2";
import { request as httpsRequest } from "node:https";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  DOMAIN,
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
    expect(answer).toMatchObject({ status: 503, app: "edge" });
    await expect.poll(() => stack.logs("region-a"), LOG_WAIT).toContain(id);
    const line = stack
      .logs("region-a")
      .split("\n")
      .find((text) => text.includes(id));
    expect(JSON.parse(line ?? "")).toMatchObject({
      event: "edge_failure",
      status: 503,
      flags: "UC",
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
