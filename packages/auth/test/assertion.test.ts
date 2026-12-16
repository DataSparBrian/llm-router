import { describe, expect, test } from "vitest";
import {
  checkAssertion,
  checkAssertionHeader,
  importHmacKey,
  parseAssertionKey,
  parseAssertionKeys,
  sha256Base64url,
  signAssertion,
  type AssertionInput,
} from "../src/assertion.ts";

const NOW = 1_800_000_000;
const raw = (fill: number, n = 32) => new Uint8Array(n).fill(fill);

async function setup() {
  const input: AssertionInput = {
    method: "POST",
    pathAndQuery: "/v1/tiers/small/chat/completions",
    requestId: "req-12345678",
    audience: "gateway",
    region: "region-a",
    bodySha256: await sha256Base64url(new TextEncoder().encode('{"messages":[]}')),
  };
  const signKey = await importHmacKey(raw(7), "sign");
  const verifyKeys = new Map([
    ["k1", await importHmacKey(raw(7), "verify")],
    ["k2", await importHmacKey(raw(9), "verify")],
  ]);
  const keys = (kid: string) => Promise.resolve(verifyKeys.get(kid));
  return { input, signKey, keys };
}

async function check(
  header: string | null,
  input: AssertionInput,
  keys: (kid: string) => Promise<CryptoKey | undefined>,
  nowS = NOW,
) {
  const parsed = checkAssertionHeader(header, nowS);
  if (!parsed.ok) return parsed;
  return checkAssertion(parsed.parsed, input, keys);
}

describe("router assertion", () => {
  test("a fresh assertion verifies, under either configured key", async () => {
    const { input, signKey, keys } = await setup();
    const header = await signAssertion(input, "k1", signKey, NOW);
    expect(header).toMatch(/^v1;kid=k1;ts=1800000000;sig=[A-Za-z0-9_-]{43}$/);
    expect(await check(header, input, keys)).toEqual({ ok: true });
    const second = await signAssertion(input, "k2", await importHmacKey(raw(9), "sign"), NOW);
    expect(await check(second, input, keys)).toEqual({ ok: true });
  });

  test.each(["method", "pathAndQuery", "requestId", "audience", "region", "bodySha256"] as const)(
    "changing %s after signing fails",
    async (field) => {
      const { input, signKey, keys } = await setup();
      const header = await signAssertion(input, "k1", signKey, NOW);
      expect(await check(header, { ...input, [field]: `${input[field]}x` }, keys)).toEqual({
        ok: false,
        failure: "bad_signature",
      });
    },
  );

  test("a timestamp more than 60 s off either way is clock_skew", async () => {
    const { input, signKey, keys } = await setup();
    const header = await signAssertion(input, "k1", signKey, NOW);
    expect((await check(header, input, keys, NOW + 60)).ok).toBe(true);
    expect(await check(header, input, keys, NOW + 61)).toEqual({
      ok: false,
      failure: "clock_skew",
    });
    expect(await check(header, input, keys, NOW - 61)).toEqual({
      ok: false,
      failure: "clock_skew",
    });
  });

  test("missing, malformed and unknown-key headers are told apart", async () => {
    const { input, signKey, keys } = await setup();
    expect(await check(null, input, keys)).toEqual({ ok: false, failure: "missing" });
    for (const bad of [
      "",
      "v2;kid=k1;ts=1;sig=x",
      "v1;kid=k1;ts=abc;sig=x",
      "v1;kid=k 1;ts=1800000000;sig=" + "A".repeat(43),
    ]) {
      expect(await check(bad, input, keys)).toEqual({ ok: false, failure: "malformed" });
    }
    const unknown = await signAssertion(input, "k3", signKey, NOW);
    expect(await check(unknown, input, keys)).toEqual({ ok: false, failure: "unknown_kid" });
  });

  test("a key from another region or gateway does not verify", async () => {
    const { input, keys } = await setup();
    const header = await signAssertion(input, "k1", await importHmacKey(raw(8), "sign"), NOW);
    expect(await check(header, input, keys)).toEqual({ ok: false, failure: "bad_signature" });
  });

  test("keys under 32 bytes are refused", async () => {
    await expect(importHmacKey(raw(7, 31), "sign")).rejects.toThrow(RangeError);
  });
});

describe("assertion key settings", () => {
  const b64 = (bytes: Uint8Array) => Buffer.from(bytes).toString("base64url");

  test("parses a list of kid:key pairs", () => {
    const keys = parseAssertionKeys(`k1:${b64(raw(1))},k2:${b64(raw(2, 48))}`);
    expect([...(keys ?? new Map()).keys()]).toEqual(["k1", "k2"]);
    expect(keys?.get("k2")).toEqual(raw(2, 48));
  });

  test("refuses empty, malformed, repeated or short entries", () => {
    const good = `k1:${b64(raw(1))}`;
    for (const value of [
      null,
      "",
      "k1",
      `${good},`,
      `${good},${good}`,
      `bad kid:${b64(raw(1))}`,
      `:${b64(raw(1))}`,
      `k1:${b64(raw(1, 31))}`,
      "k1:not+base64",
    ]) {
      expect(parseAssertionKeys(value)).toBeUndefined();
    }
  });

  test("parses one kid and key, refusing a short key or a missing value", () => {
    expect(parseAssertionKey("k1", b64(raw(3)))).toEqual({ kid: "k1", raw: raw(3) });
    expect(parseAssertionKey("k1", b64(raw(3, 31)))).toBeUndefined();
    expect(parseAssertionKey(null, b64(raw(3)))).toBeUndefined();
    expect(parseAssertionKey("k1", null)).toBeUndefined();
  });
});
