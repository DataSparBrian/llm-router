// Ed25519 JWS tokens (ADR 0005, ADR 0015). Verification order is fixed: size and shape, header,
// key lookup, signature, and only then the claims, so nothing in an unsigned payload is trusted.
import {
  CLOCK_SKEW_S,
  MAX_AUTHORIZATION_BYTES,
  MAX_TOKEN_LIFETIME_S,
  TOKEN_ALG,
  TokenClaimsSchema,
  TokenHeaderSchema,
  type AuthFailure,
  type Jwk,
  type TokenClaims,
  type TokenClaimsInput,
} from "@llm-router/contracts";
import { decodeBase64url, encodeBase64url } from "./base64url.ts";

const ED25519 = { name: "Ed25519" } as const;
const SIGNATURE_BYTES = 64;

export type KeyLookup = (kid: string) => Promise<CryptoKey | undefined>;
export type VerifyExpectation = { issuer: string; audience: string; region: string; nowS: number };
export type VerifyResult =
  | { ok: true; claims: TokenClaims; kid: string }
  | { ok: false; failure: AuthFailure; kid?: string };

const encoder = new TextEncoder();
const decoder = new TextDecoder("utf-8", { fatal: true });

function decodeJson(part: string): unknown {
  const bytes = decodeBase64url(part);
  if (bytes === undefined) return undefined;
  try {
    return JSON.parse(decoder.decode(bytes)) as unknown;
  } catch {
    return undefined;
  }
}

export function importVerifyKey(jwk: Jwk): Promise<CryptoKey> {
  return crypto.subtle.importKey("jwk", jwk, ED25519, false, ["verify"]);
}

export async function verifyToken(
  token: string,
  keys: KeyLookup,
  expect: VerifyExpectation,
): Promise<VerifyResult> {
  if (token.length > MAX_AUTHORIZATION_BYTES) return { ok: false, failure: "malformed" };
  const parts = token.split(".");
  if (parts.length !== 3) return { ok: false, failure: "malformed" };
  const [headerPart, payloadPart, signaturePart] = parts as [string, string, string];

  const header = TokenHeaderSchema.safeParse(decodeJson(headerPart));
  if (!header.success) return { ok: false, failure: "malformed" };
  const kid = header.data.kid;

  const signature = decodeBase64url(signaturePart);
  if (signature?.length !== SIGNATURE_BYTES || decodeBase64url(payloadPart) === undefined) {
    return { ok: false, failure: "malformed", kid };
  }
  const key = await keys(kid);
  if (key === undefined) return { ok: false, failure: "unknown_kid", kid };
  const signed = encoder.encode(`${headerPart}.${payloadPart}`);
  if (!(await crypto.subtle.verify(ED25519, key, signature, signed))) {
    return { ok: false, failure: "bad_signature", kid };
  }

  const claims = TokenClaimsSchema.safeParse(decodeJson(payloadPart));
  if (!claims.success) return { ok: false, failure: "bad_claims", kid };
  const c = claims.data;
  if (c.iss !== expect.issuer) return { ok: false, failure: "wrong_issuer", kid };
  if (c.aud !== expect.audience) return { ok: false, failure: "wrong_audience", kid };
  if (c.region !== expect.region) return { ok: false, failure: "wrong_region", kid };
  if (c.exp <= c.iat || c.exp - c.iat > MAX_TOKEN_LIFETIME_S) {
    return { ok: false, failure: "lifetime_too_long", kid };
  }
  // exp is exclusive: a token is valid while now < exp, plus the skew allowance.
  if (expect.nowS >= c.exp + CLOCK_SKEW_S) return { ok: false, failure: "expired", kid };
  if (c.iat > expect.nowS + CLOCK_SKEW_S) return { ok: false, failure: "not_yet_valid", kid };
  return { ok: true, claims: c, kid };
}

// Issuer only. The claims are validated before signing so the issuer cannot mint a token the
// router would refuse.
export async function signToken(
  claims: TokenClaimsInput,
  kid: string,
  key: CryptoKey,
): Promise<string> {
  TokenClaimsSchema.parse(claims);
  const header = encodeBase64url(
    encoder.encode(JSON.stringify({ alg: TOKEN_ALG, kid, typ: "JWT" })),
  );
  const payload = encodeBase64url(encoder.encode(JSON.stringify(claims)));
  const signature = await crypto.subtle.sign(ED25519, key, encoder.encode(`${header}.${payload}`));
  return `${header}.${payload}.${encodeBase64url(new Uint8Array(signature))}`;
}
