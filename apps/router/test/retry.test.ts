// Retries before the answer starts, through the whole router (M7 plan, Task 4; ADR 0026).
import { sseErrorEvent, type RouterConfig } from "@llm-router/contracts";
import { BREAK, HANG, readText, type Step } from "@llm-router/spin-support/testing";
import { describe, expect, it } from "vitest";
import { handleRequest } from "../src/handler.ts";
import { FakeRedis, MemoryStore, routerConfig } from "./helpers.ts";
import {
  PROMPT,
  SSE_OK,
  VALID,
  chat,
  expectError,
  gatewayError,
  gatewaySse,
  setup,
} from "./harness.ts";

const GATEWAY = {
  gateway_origin: "http://gateway.test:3001",
  gateway_headers_timeout_ms: "1000",
  gateway_idle_timeout_ms: "1000",
  gateway_total_timeout_ms: "1000",
};
const ROLE = 'data: {"choices":[{"delta":{"role":"assistant","content":""}}]}\n\n';
const ERROR_EVENT = sseErrorEvent("UPSTREAM_ERROR", "generated-id-0001");
const DONE = "data: [DONE]\n\n";
const text = (words: string) => `data: {"choices":[{"delta":{"content":"${words}"}}]}\n\n`;
const usage = (input: number, output: number) =>
  `data: ${JSON.stringify({ choices: [], usage: { prompt_tokens: input, completion_tokens: output } })}\n\n`;

type Answer = () => Response | Promise<Response>;
const upstream =
  (kind: string): Answer =>
  () => {
    const response = gatewayError(502, "UPSTREAM_ERROR");
    response.headers.set("x-llm-router-upstream", kind);
    return response;
  };
const stream =
  (...steps: Step[]): Answer =>
  () =>
    gatewaySse(steps);
const json =
  (value: unknown): Answer =>
  () =>
    Response.json(value);
const refused: Answer = () => Promise.reject(new TypeError("connection refused"));
const dropped: Answer = () => Promise.reject(new TypeError("connection reset"));
const never: Answer = () => new Promise(() => undefined);

// The gateway gives these answers in order. tenant-a prefers small; economy is free and costs no
// more, so it is where a request on small may move.
function gateway(answers: Answer[], options: Parameters<typeof setup>[0] = {}) {
  const queue = [...answers];
  const s = setup({
    variables: GATEWAY,
    ...options,
    respond: () => {
      const answer = queue.shift();
      if (answer === undefined) throw new Error("more gateway calls than the test expects");
      return Promise.resolve(answer());
    },
  });
  const send = async (fields: object = {}) => {
    const response = await handleRequest(chat({ ...VALID, ...fields }), s.deps);
    return { response, body: await readText(response.clone().body) };
  };
  const tiers = () => s.calls.map((call) => /\/tiers\/([a-z]+)\//u.exec(call.url)?.[1]);
  const named = (event: string) => s.events().filter((line) => line.event === event);
  return { ...s, send, tiers, named, unused: () => queue.length };
}

// A clock that runs, from 0: the fixture token is valid from 0 to 900 s.
const running = () => {
  const origin = Date.now();
  return () => Date.now() - origin;
};

// A tenant that lists large, then small: a request on large may move to small, and it is priced.
function largeFirst(): RouterConfig {
  const config = routerConfig({ tenants: { "tenant-a": { prefer: ["large", "small"] } } });
  config.fallback_data_class = "public";
  return config;
}
const worstCase = (priceIn: number, priceOut: number) =>
  Math.ceil(((Buffer.byteLength(PROMPT) + 8 + 256) * priceIn + 1024 * priceOut) / 1_000_000);
const SMALL = worstCase(150_000, 600_000);
const LARGE = worstCase(3_000_000, 15_000_000);
const CHARGED_TOKENS = Math.ceil(Buffer.byteLength(PROMPT) / 4) + 1024;
const settled = (s: ReturnType<typeof gateway>) => s.settles().map((c) => c.body.actualMicro);
const refunds = (s: ReturnType<typeof gateway>) =>
  s.redis.releases.map((release) => Number(release.at(-2)));

describe("retry and move", () => {
  it("a quick failure is repeated on the same tier, and the client sees only the answer", async () => {
    const failures: Answer[] = [
      upstream("server"),
      upstream("connect"),
      stream(ROLE, ERROR_EVENT),
      stream(ROLE),
      stream(ROLE, BREAK),
      refused,
    ];
    for (const failure of failures) {
      const s = gateway([failure, stream(ROLE, text("b"), DONE)]);
      const { response, body } = await s.send();
      expect(response.status).toBe(200);
      expect(body).toBe(ROLE + text("b") + DONE);
      expect(response.headers.get("x-llm-router-tier")).toBe("small");
      expect(response.headers.get("x-llm-router-reason")).toBe("POLICY_TENANT_ORDER");
      expect(s.tiers()).toEqual(["small", "small"]);
    }
  });

  it("a second failure moves to another tier, named with MOVED_AFTER_FAILURE", async () => {
    const answer = { choices: [{ message: { content: "b" } }] };
    const cases = [
      { fields: {}, good: stream(text("b"), DONE), body: text("b") + DONE },
      { fields: { stream: false }, good: json(answer), body: JSON.stringify(answer) },
    ];
    for (const { fields, good, body: expected } of cases) {
      const s = gateway([upstream("server"), upstream("server"), good]);
      const { response, body } = await s.send(fields);
      expect(response.status).toBe(200);
      expect(body).toBe(expected);
      expect(response.headers.get("x-llm-router-tier")).toBe("economy");
      expect(response.headers.get("x-llm-router-reason")).toBe("MOVED_AFTER_FAILURE");
      expect(s.tiers()).toEqual(["small", "small", "economy"]);
      const calls = s.events().filter((line) => line.event === "upstream_started");
      expect(calls.map((line) => [line.attempt, line.tier])).toEqual([
        [1, "small"],
        [2, "small"],
        [3, "economy"],
      ]);
      expect(s.events().at(-1)).toMatchObject({
        event: "request_completed",
        tier: "economy",
        reason: "MOVED_AFTER_FAILURE",
        attempts: 3,
      });
    }
  });

  it("a rate limit, a timeout and an account failure move at once", async () => {
    for (const kind of ["rate", "timeout", "account"]) {
      const s = gateway([upstream(kind), stream(...SSE_OK)]);
      expect((await s.send()).response.status, kind).toBe(200);
      expect(s.tiers(), kind).toEqual(["small", "economy"]);
    }
  });

  it("a client error, and a gateway that answers wrongly, are not retried", async () => {
    const cases: [Answer, string][] = [
      [upstream("client"), "UPSTREAM_ERROR"],
      [() => gatewayError(500, "CONFIG_INVALID"), "GATEWAY_ERROR"],
      [stream(ROLE, sseErrorEvent("INTERNAL_ERROR", "req-12345678")), "GATEWAY_ERROR"],
      [dropped, "GATEWAY_UNAVAILABLE"],
    ];
    for (const [answer, reason] of cases) {
      const s = gateway([answer]);
      await expectError((await s.send()).response, 502, reason);
      expect(s.tiers()).toEqual(["small"]);
    }
  });

  it("three failures are the most: the client gets one 502 and no other text", async () => {
    const s = gateway([upstream("server"), upstream("server"), stream(ROLE, ERROR_EVENT)]);
    await expectError((await s.send()).response, 502, "UPSTREAM_ERROR");
    expect(s.tiers()).toEqual(["small", "small", "economy"]);
    expect(s.events().at(-1)).toMatchObject({ event: "request_failed", attempts: 3 });
  });

  it("waits 100 to 400 ms before the same tier, and nothing starts after the window", async () => {
    let clock = 0;
    const s = gateway([upstream("server")], {
      now: () => clock,
      variables: { ...GATEWAY, retry_window_ms: "500" },
    });
    const fetchStub = s.deps.fetch;
    s.deps.fetch = (url, init) => {
      if (typeof url === "string" && url.includes("/v1/tiers/")) clock += 500;
      return fetchStub(url, init);
    };
    await expectError((await s.send()).response, 502, "UPSTREAM_ERROR");

    const started = Date.now();
    const waited = gateway([upstream("server"), stream(...SSE_OK)], { random: () => 0.5 });
    await waited.send();
    expect(Date.now() - started).toBeGreaterThanOrEqual(245);
  });

  it("each attempt is signed anew, for its own path", async () => {
    const s = gateway([upstream("rate"), stream(...SSE_OK)]);
    await s.send();
    const signatures = s.calls.map((call) =>
      new Headers(call.init.headers).get("x-llm-router-assertion"),
    );
    expect(signatures[0]).toBeTruthy();
    expect(signatures[1]).toBeTruthy();
    expect(signatures[0]).not.toBe(signatures[1]);
  });

  it("an UNSUPPORTED_REQUEST from the second tier gives the first tier's 502", async () => {
    const s = gateway([upstream("rate"), () => gatewayError(400, "UNSUPPORTED_REQUEST")]);
    await expectError((await s.send()).response, 502, "UPSTREAM_ERROR");
    expect(settled(s)).toEqual([0]);
  });

  it("only the serving attempt's dropped fields are named", async () => {
    const failed = () => {
      const response = gatewaySse([ROLE]);
      response.headers.set("x-llm-router-dropped", "user");
      return response;
    };
    const s = gateway([failed, stream(...SSE_OK)]);
    expect((await s.send()).response.headers.has("x-llm-router-dropped")).toBe(false);
  });
});

describe("which tier a request may move to", () => {
  const opened = JSON.stringify({ failures: 3, openedAtMs: 0 });

  it("never an open tier or a costlier one: the client gets the first failure", async () => {
    // public: small, large, frontier, economy. economy is open; the others cost more than small.
    const breakerStore = new MemoryStore();
    breakerStore.set("tier:economy", opened);
    const config = routerConfig({ tenants: { "tenant-a": { prefer: ["small", "large"] } } });
    config.fallback_data_class = "public";
    const s = gateway([upstream("rate")], { config, breakerStore });
    await expectError((await s.send()).response, 502, "UPSTREAM_ERROR");
    expect(s.tiers()).toEqual(["small"]);
  });

  it("a half-open tier takes the request as its probe", async () => {
    const breakerStore = new MemoryStore();
    breakerStore.set("tier:economy", opened);
    const s = gateway([upstream("rate"), stream(...SSE_OK)], { breakerStore, now: () => 5_000 });
    expect((await s.send()).response.headers.get("x-llm-router-tier")).toBe("economy");
    expect(s.named("tier_breaker_closed")).toMatchObject([{ tier: "economy" }]);
  });

  it("a probe that fails is not repeated on its tier", async () => {
    const breakerStore = new MemoryStore();
    breakerStore.set("tier:small", opened);
    const s = gateway([upstream("server"), stream(...SSE_OK)], { breakerStore, now: () => 5_000 });
    await s.send();
    expect(s.tiers()).toEqual(["small", "economy"]);
  });

  it("the slot moves with the request, and ends on no tier", async () => {
    const variables = { ...GATEWAY, tier_max_in_flight: "small:10,economy:5" };
    const s = gateway([upstream("rate"), stream(...SSE_OK)], { variables });
    await s.send();
    const key = (tier: string) => `site:site-test:tier:${tier}:inflight`;
    expect(s.redis.moves.map((move) => move.slice(1, 3))).toEqual([[key("economy"), key("small")]]);
    expect(s.redis.releases.map((release) => release[3])).toEqual([key("economy")]);
  });

  it("not a full tier: the slot stays where it was", async () => {
    const redis = new FakeRedis();
    redis.moveReply = [3];
    const variables = { ...GATEWAY, tier_max_in_flight: "small:10,economy:5" };
    const s = gateway([upstream("rate")], { variables, redis });
    await expectError((await s.send()).response, 502, "UPSTREAM_ERROR");
    expect(redis.releases.map((release) => release[3])).toEqual([
      "site:site-test:tier:small:inflight",
    ]);
  });
});

describe("tier health counts one outcome per tier and request (ADR 0026, decision 7)", () => {
  const failures = (s: ReturnType<typeof gateway>, tier: string) =>
    (
      JSON.parse(s.breakerStore.data.get(`tier:${tier}`) ?? '{"failures":0}') as {
        failures: number;
      }
    ).failures;

  it("two failures on a tier count once, and the tier that served has none", async () => {
    const s = gateway([upstream("server"), upstream("server"), stream(...SSE_OK)]);
    await s.send();
    expect([failures(s, "small"), failures(s, "economy")]).toEqual([1, 0]);
  });

  it("a failure followed by an answer on the same tier counts as a success", async () => {
    const breakerStore = new MemoryStore();
    breakerStore.set("tier:small", JSON.stringify({ failures: 2 }));
    const s = gateway([upstream("server"), stream(...SSE_OK)], { breakerStore });
    await s.send();
    expect(failures(s, "small")).toBe(0);
  });

  it("headers without a start are a failure, not a success", async () => {
    const s = gateway([stream(ROLE, HANG)], {
      variables: { ...GATEWAY, gateway_first_content_timeout_ms: "30", retry_window_ms: "1" },
      now: running(),
    });
    await expectError((await s.send()).response, 502, "UPSTREAM_ERROR");
    expect(failures(s, "small")).toBe(1);
  });
});

describe("who pays (ADR 0026, decision 8)", () => {
  it("usage arrived: the actual cost at the serving tier's price, one reserve and one settle", async () => {
    const good = stream(text("b"), usage(1000, 500), DONE);
    const s = gateway([upstream("rate"), good], { config: largeFirst() });
    expect((await s.send()).response.headers.get("x-llm-router-tier")).toBe("small");
    expect(s.reserves().map((call) => call.body.amountMicro)).toEqual([LARGE]);
    expect(settled(s)).toEqual([(1000 * 150_000 + 500 * 600_000) / 1_000_000]);
    expect(refunds(s)).toEqual([0]); // 1,500 tokens used, more than was charged
  });

  it("the answer started without usage: the serving tier's worst case", async () => {
    for (const good of [stream(text("b"), DONE), stream(text("b"), BREAK)]) {
      const s = gateway([upstream("rate"), good], { config: largeFirst() });
      await s.send();
      expect(settled(s)).toEqual([SMALL]);
      expect(refunds(s)).toEqual([0]);
    }
  });

  it("no answer, and the last attempt failed quickly: nothing, and the tokens come back", async () => {
    const cases: Answer[][] = [
      [upstream("client")],
      [upstream("server"), upstream("server"), upstream("account")],
      [stream(ROLE, ERROR_EVENT), stream(ROLE), upstream("connect")],
      [refused, refused],
      [dropped],
    ];
    for (const answers of cases) {
      const s = gateway(answers);
      expect((await s.send()).response.status).toBe(502);
      expect(s.unused()).toBe(0);
      expect(s.reserves()).toHaveLength(1);
      expect(settled(s)).toEqual([0]);
      expect(refunds(s)).toEqual([CHARGED_TOKENS]);
    }
  });

  it("no stream headers in time: nothing, but the tokens stay charged", async () => {
    for (const answers of [
      [upstream("timeout"), upstream("server")],
      [upstream("timeout"), upstream("timeout")],
    ]) {
      const s = gateway(answers);
      expect((await s.send()).response.status).toBe(502);
      expect(settled(s)).toEqual([0]);
      expect(refunds(s)).toEqual([0]);
    }
  });

  it("no answer by the stream:false limit: the reserved amount, once", async () => {
    // The gateway's own limit (after the retry window), or the router's.
    const variables = { ...GATEWAY, gateway_total_timeout_ms: "30", retry_window_ms: "1" };
    const late: Answer = async () => {
      await new Promise((resolve) => setTimeout(resolve, 10));
      return upstream("timeout")();
    };
    for (const answer of [late, never]) {
      const s = gateway([answer], { variables, now: running() });
      expect((await s.send({ stream: false })).response.status).toBe(502);
      expect(settled(s)).toEqual([SMALL]);
      expect(refunds(s)).toEqual([0]);
    }
  });

  it("headers but no content by the first-content limit: the reserved amount, once", async () => {
    const variables = {
      ...GATEWAY,
      gateway_first_content_timeout_ms: "60",
      retry_window_ms: "20",
    };
    const s = gateway([stream(ROLE, 20, ": ping\n\n", 20, ": ping\n\n", HANG)], {
      variables,
      now: running(),
    });
    await expectError((await s.send()).response, 502, "UPSTREAM_ERROR");
    expect(settled(s)).toEqual([SMALL]);
    expect(refunds(s)).toEqual([0]);
  });

  it("logs each failed attempt, with what the provider may still bill for it", async () => {
    const s = gateway([stream(ROLE, BREAK), upstream("timeout"), stream(...SSE_OK)]);
    await s.send();
    const failed = s.named("attempt_failed");
    expect(failed).toMatchObject([
      { attempt: 1, tier: "small", upstreamClass: "connect", unbilledMicro: SMALL },
      { attempt: 2, tier: "small", upstreamClass: "timeout", unbilledMicro: SMALL },
    ]);
    const free = gateway([upstream("rate"), stream(...SSE_OK)]);
    await free.send();
    expect(free.named("attempt_failed")[0]).not.toHaveProperty("unbilledMicro");
    expect(s.lines.join()).not.toContain(PROMPT);
  });
});

describe("after the answer has started", () => {
  it("one provider call, and the stream ends with an error event", async () => {
    const s = gateway([stream(text("a"), ERROR_EVENT)]);
    const { response, body } = await s.send();
    expect(response.status).toBe(200);
    expect(body).toBe(text("a") + ERROR_EVENT);
    expect(s.calls).toHaveLength(1);
    expect(s.events().at(-1)).toMatchObject({ event: "request_failed", attempts: 1 });
  });

  it("a stream:false body cut short after the headers is not retried", async () => {
    const cut: Answer = () => gatewaySse(['{"choices":', BREAK]);
    // Without a class: the gateway saw the provider's headers, then lost the body.
    for (const answer of [cut, () => gatewayError(502, "UPSTREAM_ERROR")]) {
      const s = gateway([answer]);
      expect((await s.send({ stream: false })).response.status).toBe(502);
      expect(settled(s)).toEqual([SMALL]);
      expect(s.named("attempt_failed")).toHaveLength(0);
    }
  });

  it("long thinking is served: ': started' ends the first-content limit", async () => {
    const pings = Array.from({ length: 8 }, (): Step[] => [20, ": ping\n\n"]).flat();
    const s = gateway([stream(ROLE, ": started\n\n", ...pings, text("b"), DONE)], {
      variables: { ...GATEWAY, gateway_first_content_timeout_ms: "60" },
    });
    const { response, body } = await s.send();
    expect(response.status).toBe(200);
    expect(body).toContain(text("b"));
    expect(s.calls).toHaveLength(1);
  });

  it("the total limit, counted from arrival, ends a stream that only pings", async () => {
    const pings = Array.from({ length: 100 }, (): Step[] => [10, ": ping\n\n"]).flat();
    const origin = Date.now();
    const s = gateway([upstream("server"), stream(text("a"), ...pings, DONE)], {
      variables: { ...GATEWAY, stream_total_timeout_ms: "300" },
      now: () => Date.now() - origin,
    });
    const { body } = await s.send();
    // The first attempt and the wait before the second (100 ms) count too.
    expect(Date.now() - origin).toBeLessThan(600);
    expect(body.endsWith(sseErrorEvent("GATEWAY_UNAVAILABLE", "generated-id-0001"))).toBe(true);
    expect(settled(s)).toEqual([SMALL]);
  });
});

describe("the limits' settings", () => {
  it("CONFIG_INVALID when a stream could outlive its slot", async () => {
    const variables = { ...GATEWAY, stream_hold_ms: "5000" };
    const longer = gateway([], { variables: { ...variables, stream_total_timeout_ms: "5001" } });
    await expectError((await longer.send()).response, 500, "CONFIG_INVALID");
    const equal = gateway([stream(...SSE_OK)], {
      variables: { ...variables, stream_total_timeout_ms: "5000" },
    });
    expect((await equal.send()).response.status).toBe(200);
  });

  it("a complete request's slot lasts for the retry window and one whole attempt", async () => {
    const s = gateway([json({ choices: [] })], {
      variables: { ...GATEWAY, retry_window_ms: "2000" },
    });
    await s.send({ stream: false });
    expect(s.redis.admits[0]?.[11]).toBe("3000");
    expect(s.reserves()[0]?.body.holdMs).toBe(63_000);
  });
});
