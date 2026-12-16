import { describe, expect, test } from "vitest";
import {
  JwkSchema,
  JwksSchema,
  ScopeStringSchema,
  TokenClaimsSchema,
  TokenHeaderSchema,
} from "../src/auth.ts";

// RFC 8037 appendix A.2 public key (public part only; no private key is committed).
const KEY = {
  kty: "OKP",
  crv: "Ed25519",
  x: "11qYAYKxCrfVS_7TyWQHOg7hcvPapiMlrwIaaPcHURo",
  kid: "key-1",
  use: "sig",
  alg: "EdDSA",
};

const CLAIMS = {
  iss: "example-issuer",
  aud: "llm-router",
  sub: "client-a",
  tenant: "tenant-a",
  scope: "chat",
  region: "region-a",
  iat: 1_800_000_000,
  exp: 1_800_000_900,
  jti: "token-0001",
};

describe("token header", () => {
  test("accepts EdDSA with a kid", () => {
    expect(TokenHeaderSchema.safeParse({ alg: "EdDSA", kid: "key-1", typ: "JWT" }).success).toBe(
      true,
    );
  });

  test.each([
    { alg: "none", kid: "key-1" },
    { alg: "HS256", kid: "key-1" },
    { alg: "ES256", kid: "key-1" },
    { alg: "EdDSA" },
    { alg: "EdDSA", kid: "../../etc/passwd" },
    { alg: "EdDSA", kid: "key-1", jwk: KEY },
    { alg: "EdDSA", kid: "key-1", jku: "https://example.com/keys" },
    { alg: "EdDSA", kid: "key-1", x5u: "https://example.com/cert" },
    { alg: "EdDSA", kid: "key-1", crit: ["exp"] },
  ])("refuses %o", (header) => {
    expect(TokenHeaderSchema.safeParse(header).success).toBe(false);
  });
});

describe("token claims", () => {
  test("parses the scope string into a list", () => {
    const claims = TokenClaimsSchema.parse({ ...CLAIMS, scope: "chat admin:read" });
    expect(claims.scope).toEqual(["chat", "admin:read"]);
  });

  test("ignores unknown claims", () => {
    expect(TokenClaimsSchema.parse({ ...CLAIMS, extra: 1 })).not.toHaveProperty("extra");
  });

  test.each([
    ["aud as an array", { aud: ["llm-router"] }],
    ["missing jti", { jti: undefined }],
    ["fractional exp", { exp: 1.5 }],
    ["tenant with spaces", { tenant: "tenant a" }],
    ["tenant over 64 characters", { tenant: "t".repeat(65) }],
    ["empty scope", { scope: "" }],
    ["two spaces in scope", { scope: "chat  admin" }],
    ["uppercase scope", { scope: "Chat" }],
    ["duplicate scope", { scope: "chat chat" }],
    ["17 scopes", { scope: Array.from({ length: 17 }, (_, i) => `s${String(i)}`).join(" ") }],
  ])("refuses %s", (_label, change) => {
    expect(TokenClaimsSchema.safeParse({ ...CLAIMS, ...change }).success).toBe(false);
  });

  test("scope strings stay within the documented limits", () => {
    expect(ScopeStringSchema.safeParse("a".repeat(33)).success).toBe(false);
  });
});

describe("JWK and JWKS", () => {
  test("keeps only the public members", () => {
    expect(JwkSchema.parse({ ...KEY, ext: true })).toEqual(KEY);
  });

  test.each([
    ["a private member", { ...KEY, d: "AAAA" }],
    ["another curve", { ...KEY, crv: "X25519" }],
    ["an encryption key", { ...KEY, use: "enc" }],
    ["another algorithm", { ...KEY, alg: "ES256" }],
    ["a short x", { ...KEY, x: "abc" }],
    ["no kid", { ...KEY, kid: undefined }],
  ])("refuses a key with %s", (_label, key) => {
    expect(JwkSchema.safeParse(key).success).toBe(false);
  });

  test("a JWKS needs at least one key, at most ten, and unique kids", () => {
    expect(JwksSchema.safeParse({ keys: [] }).success).toBe(false);
    expect(JwksSchema.safeParse({ keys: [KEY, KEY] }).success).toBe(false);
    const eleven = Array.from({ length: 11 }, (_, i) => ({ ...KEY, kid: `key-${String(i)}` }));
    expect(JwksSchema.safeParse({ keys: eleven }).success).toBe(false);
    expect(JwksSchema.safeParse({ keys: [KEY, { ...KEY, kid: "key-2" }] }).success).toBe(true);
  });

  test("one bad key rejects the whole set", () => {
    expect(JwksSchema.safeParse({ keys: [KEY, { ...KEY, kid: "key-2", d: "AAAA" }] }).success).toBe(
      false,
    );
  });
});
