import { createHash } from "node:crypto";
import { expect, test } from "vitest";
import type { RedisConn, RedisParameter, RedisResult } from "../src/admit.ts";
import {
  ANSWERED_SCRIPT,
  CLAIM_SCRIPT,
  FREE_SCRIPT,
  claim,
  free,
  markAnswered,
  newClaim,
} from "../src/idempotency.ts";

const CLAIM = { key: "idem:k", bodyHash: "b", owner: "o" };
const text = (p: RedisParameter | undefined) =>
  p?.tag === "binary" ? new TextDecoder().decode(p.val) : String(p?.val);

function store(...replies: (number | Error)[]) {
  const scripts: string[] = [];
  const conn: RedisConn = {
    execute: (_command, args): RedisResult[] => {
      scripts.push(text(args[0]));
      const reply = replies.shift() ?? 1;
      if (reply instanceof Error) throw reply;
      return [{ tag: "int64", val: BigInt(reply) }];
    },
  };
  return { scripts, open: () => conn };
}
const slow = () =>
  Object.assign(new Error("x"), { payload: { tag: "other", val: "upstream: failure" } });

test("the store's key and the body are hashes, bound to the tenant", async () => {
  const sha = (value: string) => createHash("sha256").update(value).digest("base64url");
  const made = await newClaim("tenant-a", "order-1", '{"a":1}', "owner-1");
  expect(made).toEqual({
    key: `idem:${sha("tenant-a\norder-1")}`,
    bodyHash: sha('{"a":1}'),
    owner: "owner-1",
  });
  expect((await newClaim("tenant-b", "order-1", "", "o")).key).not.toBe(made.key);
});

test.each([
  [1, { ok: true }],
  [2, { ok: false, reason: "IDEMPOTENCY_IN_PROGRESS" }],
  [3, { ok: false, reason: "IDEMPOTENCY_ANSWERED" }],
  [4, { ok: false, reason: "IDEMPOTENCY_UNKNOWN" }],
  [5, { ok: false, reason: "IDEMPOTENCY_KEY_REUSED" }],
  [9, { ok: false, reason: "STORE_UNAVAILABLE", failure: "script" }],
])("reply %d of the claim script", (reply, expected) => {
  expect(claim(store(reply).open, CLAIM, 90_000)).toEqual(expected);
});

test("a claim that timed out is freed, because the store may have made it", () => {
  const redis = store(slow());
  expect(claim(redis.open, CLAIM, 90_000)).toEqual({
    ok: false,
    reason: "STORE_UNAVAILABLE",
    failure: "slow",
  });
  expect(redis.scripts).toEqual([CLAIM_SCRIPT, FREE_SCRIPT]);
});

test("a store that cannot be reached is not called again", () => {
  const open = () => {
    throw new Error("refused");
  };
  expect(claim(open, CLAIM, 90_000)).toMatchObject({ ok: false, failure: "connect" });
});

test("marking and freeing report a failure and never throw", () => {
  const redis = store(1, slow(), 1, slow());
  expect(markAnswered(redis.open, CLAIM)).toBeUndefined();
  expect(markAnswered(redis.open, CLAIM)).toBe("slow");
  expect(free(redis.open, CLAIM)).toBeUndefined();
  expect(free(redis.open, CLAIM)).toBe("slow");
  expect(redis.scripts).toEqual([ANSWERED_SCRIPT, ANSWERED_SCRIPT, FREE_SCRIPT, FREE_SCRIPT]);
});
