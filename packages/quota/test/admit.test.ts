import { describe, expect, test } from "vitest";
import {
  admit,
  refundTokens,
  release,
  type AdmitInput,
  type RedisConn,
  type RedisParameter,
  type RedisResult,
} from "../src/admit.ts";
import { ADMIT_SCRIPT, RELEASE_SCRIPT } from "../src/script.ts";

const INPUT: AdmitInput = {
  tenant: "tenant-a",
  site: "site-1",
  lane: "flex",
  tokens: 2_000,
  limits: { rpm: 600, tpm: 1_000_000, tenantMaxInFlight: 25 },
  siteMaxInFlight: 100,
  holdMs: 6_000,
};

const int = (n: number): RedisResult => ({ tag: "int64", val: BigInt(n) });
const decode = (p: RedisParameter | undefined) =>
  p?.tag === "binary" ? new TextDecoder().decode(p.val) : p?.tag === "int64" ? Number(p.val) : p;

function fake(reply: RedisResult[] | Error) {
  const calls: { command: string; args: RedisParameter[] }[] = [];
  const conn: RedisConn = {
    execute(command, args) {
      calls.push({ command, args });
      if (reply instanceof Error) throw reply;
      return reply;
    },
  };
  return { calls, open: () => conn };
}

describe("admit", () => {
  test("sends one EVAL with the production script, four keys and the arguments in order", () => {
    const { calls, open } = fake([int(1), int(0), int(7)]);
    const result = admit(open, INPUT, () => "slot-1");
    expect(result).toEqual({
      ok: true,
      slot: "slot-1",
      inFlight: 7,
      clamped: false,
      charged: 2_000,
    });
    expect(calls).toHaveLength(1);
    expect(calls[0]?.command).toBe("EVAL");
    expect(calls[0]?.args.map(decode)).toEqual([
      ADMIT_SCRIPT,
      4,
      "q:tenant-a:rpm",
      "q:tenant-a:tpm",
      "q:tenant-a:inflight",
      "site:site-1:inflight",
      600,
      1_000_000,
      25,
      100,
      3, // flex
      2_000,
      6_000,
      "slot-1",
    ]);
  });

  test("a cost above the token bucket is charged as the bucket size and reported", () => {
    const { calls, open } = fake([int(1), int(0), int(1)]);
    const result = admit(open, { ...INPUT, tokens: 500_000 }, () => "s");
    expect(result).toMatchObject({ ok: true, clamped: true });
    expect(decode(calls[0]?.args[11])).toBe(166_666);
  });

  test("refusals carry the reason, the wait and the site load", () => {
    expect(admit(fake([int(2), int(3), int(9)]).open, INPUT)).toEqual({
      ok: false,
      reason: "RATE_LIMITED",
      retryAfterS: 3,
      inFlight: 9,
    });
    expect(admit(fake([int(3), int(5), int(95)]).open, INPUT)).toEqual({
      ok: false,
      reason: "LOAD_SHED",
      retryAfterS: 5,
      inFlight: 95,
    });
  });

  test("a throwing open is a connect failure, never an exception", () => {
    const result = admit(() => {
      throw new Error("connection refused");
    }, INPUT);
    expect(result).toEqual({ ok: false, reason: "STORE_UNAVAILABLE", failure: "connect" });
  });

  test("a failing call is classified from the Spin payload", () => {
    const error = Object.assign(new Error("Error"), {
      payload: { tag: "other", val: "upstream failure" },
    });
    expect(admit(fake(error).open, INPUT)).toEqual({
      ok: false,
      reason: "STORE_UNAVAILABLE",
      failure: "slow",
    });
  });

  test("a reply of the wrong shape is a script defect", () => {
    for (const reply of [
      [],
      [int(1), int(0)],
      [int(9), int(0), int(0)],
      [{ tag: "nil" }],
    ] as RedisResult[][]) {
      expect(admit(fake(reply).open, INPUT)).toEqual({
        ok: false,
        reason: "STORE_UNAVAILABLE",
        failure: "script",
      });
    }
  });

  test("each admission gets a fresh random slot id by default", () => {
    const a = admit(fake([int(1), int(0), int(1)]).open, INPUT);
    const b = admit(fake([int(1), int(0), int(1)]).open, INPUT);
    expect(a.ok && b.ok && a.slot !== b.slot).toBe(true);
  });
});

describe("refundTokens", () => {
  test("gives back what was charged but not used, never more than the charge", () => {
    expect(refundTokens(1_000, 300)).toBe(700);
    expect(refundTokens(1_000, 0)).toBe(1_000);
    expect(refundTokens(1_000, 5_000)).toBe(0);
    expect(refundTokens(1_000, undefined)).toBe(0);
    expect(refundTokens(0, 0)).toBe(0);
  });
});

describe("release", () => {
  test("removes the slot from both sets in one call, refunding nothing by default", () => {
    const { calls, open } = fake([int(1)]);
    release(open, { tenant: "tenant-a", site: "site-1" }, "slot-1");
    expect(calls.map((c) => c.args.map(decode))).toEqual([
      [
        RELEASE_SCRIPT,
        3,
        "q:tenant-a:inflight",
        "site:site-1:inflight",
        "q:tenant-a:tpm",
        "slot-1",
        0,
        0,
      ],
    ]);
  });

  test("passes the refund and the tokens-per-minute limit", () => {
    const { calls, open } = fake([int(1)]);
    release(open, { tenant: "tenant-a", site: "site-1" }, "slot-1", { tokens: 700, tpm: 60_000 });
    expect(calls[0]?.args.map(decode).slice(-2)).toEqual([700, 60_000]);
  });

  test("never throws", () => {
    expect(() => {
      release(fake(new Error("down")).open, { tenant: "t", site: "s" }, "x");
    }).not.toThrow();
    expect(() => {
      release(
        () => {
          throw new Error("refused");
        },
        { tenant: "t", site: "s" },
        "x",
      );
    }).not.toThrow();
  });
});
