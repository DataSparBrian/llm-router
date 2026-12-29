// Idempotency keys through a whole router request (ADR 0028). The scripts themselves are tested
// against a real Redis in packages/quota/test/redis/idempotency.test.ts.
import { createHash } from "node:crypto";
import { describe, expect, test } from "vitest";
import { handleRequest } from "../src/handler.ts";
import { PROMPT, VALID, chat, expectError, gatewayError, setup } from "./harness.ts";
import { FakeRedis } from "./helpers.ts";

const KEY = "order-7731";
const COMPLETE = { ...VALID, stream: false };
const keyed = (body: unknown = VALID, key = KEY) => chat(body, { "idempotency-key": key });
const slow = () =>
  Object.assign(new Error("x"), { payload: { tag: "other", val: "upstream: failure" } });
const providerFailure = () => {
  const response = gatewayError(502, "UPSTREAM_ERROR");
  response.headers.set("x-llm-router-upstream", "server");
  return Promise.resolve(response);
};
const json = (body: unknown) => () => Promise.resolve(Response.json(body));

describe("claiming", () => {
  test("a request without the header makes no idempotency call", async () => {
    const t = setup();
    await (await handleRequest(chat(VALID), t.deps)).text();
    expect(t.redis.order).toEqual(["admit", "release"]);
  });

  test.each(["", "a".repeat(65), "has space", "a/b"])(
    "the malformed key %j is 400 before any call",
    async (key) => {
      const t = setup();
      await expectError(await handleRequest(keyed(VALID, key), t.deps), 400, "INVALID_REQUEST");
      expect(t.redis.order).toEqual([]);
      expect(t.fetchStub).not.toHaveBeenCalled();
    },
  );

  test("the key is claimed before admission and marked before the client gets the response", async () => {
    const t = setup();
    const response = await handleRequest(keyed(), t.deps);
    expect(response.status).toBe(200);
    expect(t.redis.order).toEqual(["claim", "admit", "answered"]);
    await response.text();
    expect(t.redis.order).toEqual(["claim", "admit", "answered", "release"]);
  });

  test("claim and mark name the same store key and owner; the body is the client's own bytes", async () => {
    const t = setup();
    await (await handleRequest(keyed(), t.deps)).text();
    const [, storeKey, bodyHash, , , owner] = t.redis.claims[0] ?? [];
    expect(storeKey).toMatch(/^idem:[A-Za-z0-9_-]{43}$/);
    expect(bodyHash).toBe(createHash("sha256").update(JSON.stringify(VALID)).digest("base64url"));
    expect(t.redis.answered[0]?.[1]).toBe(storeKey);
    expect(t.redis.answered[0]?.[3]).toBe(owner);
  });

  test("a stream's claim lasts 90 s, a complete answer's 150 s", async () => {
    const t = setup({ respond: json({ choices: [] }) });
    await handleRequest(keyed(COMPLETE), t.deps);
    await handleRequest(keyed(), t.deps);
    expect(t.redis.claims.map((claim) => claim[3])).toEqual(["150000", "90000"]);
  });

  test.each([
    [2, 409, "IDEMPOTENCY_IN_PROGRESS", "5"],
    [3, 409, "IDEMPOTENCY_ANSWERED", null],
    [4, 409, "IDEMPOTENCY_UNKNOWN", null],
    [5, 422, "IDEMPOTENCY_KEY_REUSED", null],
  ])("store reply %d is %d %s and buys nothing", async (reply, status, code, retryAfter) => {
    const t = setup();
    t.redis.claimReply = [reply];
    const response = await handleRequest(keyed(), t.deps);
    expect(response.headers.get("retry-after")).toBe(retryAfter);
    await expectError(response, status, code);
    expect(t.redis.order).toEqual(["claim"]);
    expect(t.fetchStub).not.toHaveBeenCalled();
  });
});

describe("the store cannot answer", () => {
  test("a keyed request is refused 503, also in a lane that runs without limits", async () => {
    const t = setup();
    t.redis.claimReply = slow();
    const response = await handleRequest(keyed(), t.deps);
    expect(response.headers.get("retry-after")).toBe("2");
    await expectError(response, 503, "IDEMPOTENCY_UNAVAILABLE");
    expect(t.fetchStub).not.toHaveBeenCalled();
    expect(t.events()).toContainEqual(
      expect.objectContaining({ event: "quota_store_unavailable", quotaFailure: "slow" }),
    );
  });

  test("three failures open the quota breaker; then the store is not called", async () => {
    const t = setup();
    t.redis.claimReply = slow();
    for (let i = 0; i < 3; i += 1) await handleRequest(keyed(), t.deps);
    const calls = t.redis.order.length;
    await expectError(await handleRequest(keyed(), t.deps), 503, "IDEMPOTENCY_UNAVAILABLE");
    expect(t.redis.order).toHaveLength(calls);
    expect(t.events().filter((e) => e.event === "quota_breaker_open")).toHaveLength(2);
  });

  test("an answer that cannot be marked is still sent, and its claim is not freed", async () => {
    const t = setup();
    t.redis.answeredReply = slow();
    const response = await handleRequest(keyed(), t.deps);
    expect(response.status).toBe(200);
    expect(await response.text()).toContain("[DONE]");
    expect(t.redis.frees).toEqual([]);
    expect(t.events()).toContainEqual(
      expect.objectContaining({ event: "quota_store_unavailable", quotaFailure: "slow" }),
    );
  });
});

describe("ending without an answer", () => {
  test("a request refused by admission frees its key", async () => {
    const t = setup();
    t.redis.admitReply = [2, 1, 1];
    await expectError(await handleRequest(keyed(), t.deps), 429, "RATE_LIMITED");
    expect(t.redis.order).toEqual(["claim", "admit", "free"]);
    expect(t.redis.frees[0]).toEqual([
      "1",
      t.redis.claims[0]?.[1], // the store key
      t.redis.claims[0]?.[5], // the owner
    ]);
  });

  test("a provider failure before the answer frees the key", async () => {
    const t = setup({ respond: providerFailure });
    await expectError(await handleRequest(keyed(), t.deps), 502, "UPSTREAM_ERROR");
    expect(t.redis.answered).toEqual([]);
    expect(t.redis.frees).toHaveLength(1);
  });

  test("an answer that breaks later stays answered", async () => {
    const t = setup({
      respond: () =>
        Promise.resolve(
          new Response('data: {"choices":[{"delta":{"content":"a"}}]}\n\n', {
            headers: { "content-type": "text/event-stream" },
          }),
        ),
    });
    expect(await (await handleRequest(keyed(), t.deps)).text()).toContain("GATEWAY_UNAVAILABLE");
    expect(t.redis.order).toContain("answered");
    expect(t.redis.frees).toEqual([]);
  });

  test("a complete answer that broke off counts as answered, because it is paid for", async () => {
    // Without a class, the gateway's 502 means the provider failed after its headers.
    const t = setup({ respond: () => Promise.resolve(gatewayError(502, "UPSTREAM_ERROR")) });
    await expectError(await handleRequest(keyed(COMPLETE), t.deps), 502, "UPSTREAM_ERROR");
    expect(t.redis.order).toEqual(["claim", "admit", "answered", "release"]);
  });

  test("an unexpected error leaves the claim to run out, because an answer may be paid for", async () => {
    const t = setup({
      respond: providerFailure,
      random: () => {
        throw new Error("no randomness");
      },
    });
    await expectError(await handleRequest(keyed(), t.deps), 500, "INTERNAL_ERROR");
    expect(t.redis.claims).toHaveLength(1);
    expect(t.redis.frees).toEqual([]);
  });
});

test("the key, its hash and the body's hash appear in no log line and in no other call", async () => {
  const redis = new FakeRedis();
  for (const claimReply of [[1], [3], slow()]) {
    redis.claimReply = claimReply;
    const t = setup({ redis });
    await (await handleRequest(keyed(), t.deps)).text();
    const [, storeKey, bodyHash, , , owner] = redis.claims.at(-1) ?? [];
    const seen =
      t.lines.join("\n") +
      t.calls.map((c) => JSON.stringify([...new Headers(c.init.headers)])).join("\n");
    for (const secret of [KEY, storeKey?.slice(5), bodyHash, owner, PROMPT]) {
      expect(secret).toBeTruthy();
      expect(seen).not.toContain(secret);
    }
  }
});
