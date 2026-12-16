import { describe, expect, test } from "vitest";
import { decodeBase64url, encodeBase64url } from "../src/base64url.ts";
import { importVerifyKey, signToken, verifyToken, type KeyLookup } from "../src/jws.ts";
import { CLAIMS, EXPECT, NOW, keyPair, rawToken } from "./helpers.ts";

async function setup() {
  const pair = await keyPair();
  const keys: KeyLookup = (kid) => Promise.resolve(kid === "key-1" ? pair.publicKey : undefined);
  return { pair, keys };
}

describe("RFC 8037 interoperability", () => {
  test("the appendix A.4 signature verifies with the A.2 public key, and a changed byte does not", async () => {
    const key = await importVerifyKey({
      kty: "OKP",
      crv: "Ed25519",
      x: "11qYAYKxCrfVS_7TyWQHOg7hcvPapiMlrwIaaPcHURo",
      kid: "rfc",
      use: "sig",
      alg: "EdDSA",
    });
    const input = new TextEncoder().encode(
      "eyJhbGciOiJFZERTQSJ9.RXhhbXBsZSBvZiBFZDI1NTE5IHNpZ25pbmc",
    );
    const sig = decodeBase64url(
      "hgyY0il_MGCjP0JzlnLWG1PPOt7-09PGcvMg3AIbQR6dWbhijcNR4ki4iylGjg5BhVsPt9g7sVvpAr_MuM0KAg",
    );
    expect(sig).toBeDefined();
    if (sig === undefined) return;
    expect(await crypto.subtle.verify({ name: "Ed25519" }, key, sig, input)).toBe(true);
    input[0] = (input[0] ?? 0) ^ 1;
    expect(await crypto.subtle.verify({ name: "Ed25519" }, key, sig, input)).toBe(false);
  });
});

describe("verifyToken", () => {
  test("a token from signToken verifies and returns its claims", async () => {
    const { pair, keys } = await setup();
    const token = await signToken(CLAIMS, "key-1", pair.privateKey);
    const result = await verifyToken(token, keys, EXPECT);
    expect(result).toMatchObject({
      ok: true,
      kid: "key-1",
      claims: { tenant: "tenant-a", scope: ["chat"] },
    });
  });

  test("changing one character of header, payload or signature fails", async () => {
    const { pair, keys } = await setup();
    const token = await signToken(CLAIMS, "key-1", pair.privateKey);
    const [h, p, s] = token.split(".") as [string, string, string];
    const flip = (text: string, at: number) =>
      text.slice(0, at) + (text[at] === "A" ? "B" : "A") + text.slice(at + 1);
    // A changed header can no longer name a valid kid, or is a different (unsigned) header.
    for (const changed of [
      `${flip(h, 5)}.${p}.${s}`,
      `${h}.${flip(p, 10)}.${s}`,
      `${h}.${p}.${flip(s, 10)}`,
    ]) {
      const result = await verifyToken(changed, keys, EXPECT);
      expect(result.ok).toBe(false);
      if (!result.ok) expect(["bad_signature", "malformed"]).toContain(result.failure);
    }
    const result = await verifyToken(`${h}.${p}.${flip(s, 10)}`, keys, EXPECT);
    expect(result).toEqual({ ok: false, failure: "bad_signature", kid: "key-1" });
  });

  test.each([
    ["alg none", { alg: "none", kid: "key-1" }],
    ["alg HS256", { alg: "HS256", kid: "key-1" }],
    ["an embedded jwk", { alg: "EdDSA", kid: "key-1", jwk: { kty: "OKP" } }],
    ["a jku URL", { alg: "EdDSA", kid: "key-1", jku: "https://example.com/keys" }],
    ["a kid with path characters", { alg: "EdDSA", kid: "../key-1" }],
    ["no kid", { alg: "EdDSA" }],
  ])("a header with %s is malformed", async (_label, header) => {
    const { pair, keys } = await setup();
    const token = await rawToken(header, CLAIMS, pair.privateKey);
    expect(await verifyToken(token, keys, EXPECT)).toMatchObject({
      ok: false,
      failure: "malformed",
    });
  });

  test("an HS256 token keyed with the public key bytes is refused before any key is used", async () => {
    const { pair } = await setup();
    const publicRaw = new Uint8Array(await crypto.subtle.exportKey("raw", pair.publicKey));
    const hmac = await crypto.subtle.importKey(
      "raw",
      publicRaw,
      { name: "HMAC", hash: "SHA-256" },
      false,
      ["sign"],
    );
    const enc = new TextEncoder();
    const input = `${encodeBase64url(enc.encode('{"alg":"HS256","kid":"key-1"}'))}.${encodeBase64url(enc.encode(JSON.stringify(CLAIMS)))}`;
    const sig = new Uint8Array(await crypto.subtle.sign("HMAC", hmac, enc.encode(input)));
    let looked = false;
    const keys: KeyLookup = () => {
      looked = true;
      return Promise.resolve(pair.publicKey);
    };
    expect(await verifyToken(`${input}.${encodeBase64url(sig)}`, keys, EXPECT)).toEqual({
      ok: false,
      failure: "malformed",
    });
    expect(looked).toBe(false);
  });

  test("an unknown kid, a key the issuer never published, and garbage are told apart", async () => {
    const { pair, keys } = await setup();
    const other = await keyPair();
    expect(
      await verifyToken(await signToken(CLAIMS, "key-9", pair.privateKey), keys, EXPECT),
    ).toMatchObject({ failure: "unknown_kid" });
    expect(
      await verifyToken(await signToken(CLAIMS, "key-1", other.privateKey), keys, EXPECT),
    ).toMatchObject({ failure: "bad_signature" });
    for (const garbage of ["", "a.b", "a.b.c.d", "....", "x".repeat(5000)]) {
      expect(await verifyToken(garbage, keys, EXPECT)).toMatchObject({
        ok: false,
        failure: "malformed",
      });
    }
  });

  test("claims are checked only after the signature", async () => {
    const { pair, keys } = await setup();
    const bad = await rawToken(
      { alg: "EdDSA", kid: "key-1" },
      { ...CLAIMS, tenant: "has spaces" },
      pair.privateKey,
    );
    expect(await verifyToken(bad, keys, EXPECT)).toMatchObject({ failure: "bad_claims" });
    const other = await keyPair();
    const forged = await rawToken(
      { alg: "EdDSA", kid: "key-1" },
      { ...CLAIMS, tenant: "has spaces" },
      other.privateKey,
    );
    expect(await verifyToken(forged, keys, EXPECT)).toMatchObject({ failure: "bad_signature" });
  });

  test.each([
    ["wrong_issuer", { iss: "other" }],
    ["wrong_audience", { aud: "other" }],
    ["wrong_region", { region: "region-b" }],
    ["lifetime_too_long", { exp: NOW + 3601 }],
    ["lifetime_too_long", { exp: NOW }],
  ])("%s", async (failure, change) => {
    const { pair, keys } = await setup();
    const token = await rawToken(
      { alg: "EdDSA", kid: "key-1" },
      { ...CLAIMS, ...change },
      pair.privateKey,
    );
    expect(await verifyToken(token, keys, EXPECT)).toMatchObject({ ok: false, failure });
  });

  test("clock edges: exp is exclusive with 60 s skew; iat may be up to 60 s ahead", async () => {
    const { pair, keys } = await setup();
    const at = async (claims: object, nowS: number) =>
      verifyToken(
        await rawToken({ alg: "EdDSA", kid: "key-1" }, { ...CLAIMS, ...claims }, pair.privateKey),
        keys,
        { ...EXPECT, nowS },
      );
    const exp = NOW + 900;
    expect((await at({}, exp + 59)).ok).toBe(true);
    expect(await at({}, exp + 60)).toMatchObject({ failure: "expired" });
    expect((await at({ iat: NOW + 60, exp: NOW + 960 }, NOW)).ok).toBe(true);
    expect(await at({ iat: NOW + 61, exp: NOW + 961 }, NOW)).toMatchObject({
      failure: "not_yet_valid",
    });
  });
});

describe("signToken", () => {
  test("refuses claims the router would reject", async () => {
    const { pair } = await setup();
    await expect(
      signToken({ ...CLAIMS, tenant: "bad tenant" }, "key-1", pair.privateKey),
    ).rejects.toThrow();
  });
});
