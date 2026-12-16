import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { parseRouterConfig, type RouterConfig } from "@llm-router/contracts";
import { stringify, parse } from "yaml";
import type { PipelineDeps, RequestContext } from "../src/pipeline.ts";

const EXAMPLE = parse(
  readFileSync(new URL("../../../config/example.yaml", import.meta.url), "utf8"),
) as { router: unknown };

export function routerConfig(overrides: Record<string, unknown> = {}): RouterConfig {
  const router = { ...(EXAMPLE.router as Record<string, unknown>), ...overrides };
  return parseRouterConfig(stringify({ router }));
}

export const DEPS: PipelineDeps = { config: routerConfig() };

export const CONTEXT: RequestContext = {
  requestId: "req-12345678",
  tenantId: "anonymous",
  body: { messages: [{ role: "user", content: "hello" }] },
};

// Auth fixture for handler tests: one signing key, its JWKS already in a fresh key cache, and a
// valid token. The handler clock in these tests starts at 0, so tokens are issued at time 0.
import { signToken } from "@llm-router/auth/jws";
import type { Jwk, TokenClaimsInput } from "@llm-router/contracts";
import type { KeyStore } from "@llm-router/spin-support/key-store";
import { ENTRY_KEY } from "../src/keys.ts";

// The router-to-gateway HMAC key is generated per run, so no key material is in the repo.
export const ASSERTION_RAW = new Uint8Array(randomBytes(32));
export const ASSERTION_KID = "hmac-test-1";
export const GATEWAY_AUDIENCE = "gateway-test";

export const AUTH_VARIABLES = {
  issuer_origin: "http://127.0.0.1:3004",
  region: "region-a",
  assertion_kid: ASSERTION_KID,
  assertion_key: Buffer.from(ASSERTION_RAW).toString("base64url"),
  gateway_audience: GATEWAY_AUDIENCE,
};

export const CLAIMS: TokenClaimsInput = {
  iss: "example-issuer",
  aud: "llm-router",
  sub: "client-a",
  tenant: "tenant-a",
  scope: "chat",
  region: "region-a",
  iat: 0,
  exp: 900,
  jti: "token-0001",
};

const pair = await crypto.subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"]);
const exported = (await crypto.subtle.exportKey("jwk", pair.publicKey)) as { x: string };
export const PUBLIC_JWK: Jwk = {
  kty: "OKP",
  crv: "Ed25519",
  x: exported.x,
  kid: "key-1",
  use: "sig",
  alg: "EdDSA",
};

export function tokenWith(claims: Partial<TokenClaimsInput> = {}, kid = "key-1"): Promise<string> {
  return signToken({ ...CLAIMS, ...claims }, kid, pair.privateKey);
}

export const TOKEN = await tokenWith();

export class MemoryStore implements KeyStore {
  data = new Map<string, string>();
  get(key: string) {
    const value = this.data.get(key);
    return value === undefined ? null : new TextEncoder().encode(value);
  }
  set(key: string, value: string) {
    this.data.set(key, value);
  }
}

export function seededStore(): MemoryStore {
  const store = new MemoryStore();
  store.set(
    ENTRY_KEY,
    JSON.stringify({ jwks: { keys: [PUBLIC_JWK] }, fetchedAtMs: 0, lastAttemptMs: 0 }),
  );
  return store;
}
