import { z } from "zod";

// Token profile (ADR 0015). The algorithm is pinned: a header naming anything else is rejected.
export const TOKEN_ALG = "EdDSA";
export const TOKEN_CRV = "Ed25519";
export const CLOCK_SKEW_S = 60;
export const MAX_TOKEN_LIFETIME_S = 3600;
export const MAX_AUTHORIZATION_BYTES = 4096;
export const CHAT_SCOPE = "chat";

const identifier = z.string().regex(/^[A-Za-z0-9._-]{1,64}$/);
const scopeName = z.string().regex(/^[a-z0-9:_-]{1,32}$/);
const seconds = z.number().int().nonnegative();

// Space-separated scope string, as in OAuth 2.0 (RFC 6749 section 3.3).
export const ScopeStringSchema = z
  .string()
  .max(16 * 33)
  .transform((value, ctx) => {
    const scopes = value.split(" ");
    if (scopes.length > 16 || !scopes.every((scope) => scopeName.safeParse(scope).success)) {
      ctx.addIssue({ code: "custom", message: "invalid scope list" });
      return z.NEVER;
    }
    if (new Set(scopes).size !== scopes.length) {
      ctx.addIssue({ code: "custom", message: "duplicate scope" });
      return z.NEVER;
    }
    return scopes;
  });

// Claims after the signature has been checked. Unknown claims are ignored.
export const TokenClaimsSchema = z.object({
  iss: identifier,
  aud: identifier,
  sub: identifier,
  tenant: identifier,
  scope: ScopeStringSchema,
  region: identifier,
  iat: seconds,
  exp: seconds,
  jti: identifier,
});
export type TokenClaims = z.infer<typeof TokenClaimsSchema>;
// What the issuer signs: scopes as the space-separated string the wire format uses.
export type TokenClaimsInput = z.input<typeof TokenClaimsSchema>;

// The JWS protected header. Headers that would let a token choose its own key are refused.
export const TokenHeaderSchema = z
  .object({ alg: z.literal(TOKEN_ALG), kid: identifier, typ: z.literal("JWT").optional() })
  .catchall(z.unknown())
  .superRefine((header, ctx) => {
    for (const refused of ["jwk", "jku", "x5u", "x5c", "crit"]) {
      if (Object.hasOwn(header, refused)) {
        ctx.addIssue({ code: "custom", message: `header "${refused}" is not accepted` });
      }
    }
  });

const PRIVATE_MEMBERS = ["d", "p", "q", "dp", "dq", "qi", "k", "oth"] as const;
const base64url = z.string().regex(/^[A-Za-z0-9_-]+$/);

// One public signing key (RFC 8037). Private members are refused, never ignored.
export const JwkSchema = z
  .object({
    kty: z.literal("OKP"),
    crv: z.literal(TOKEN_CRV),
    x: base64url.length(43),
    kid: identifier,
    use: z.literal("sig"),
    alg: z.literal(TOKEN_ALG),
  })
  .catchall(z.unknown())
  .superRefine((jwk, ctx) => {
    for (const member of PRIVATE_MEMBERS) {
      if (Object.hasOwn(jwk, member)) {
        ctx.addIssue({ code: "custom", message: "private key members are not accepted" });
        return;
      }
    }
  })
  .transform(({ kty, crv, x, kid, use, alg }) => ({ kty, crv, x, kid, use, alg }));
export type Jwk = z.output<typeof JwkSchema>;

export const MAX_JWKS_KEYS = 10;

export const JwksSchema = z
  .object({ keys: z.array(JwkSchema).min(1).max(MAX_JWKS_KEYS) })
  .superRefine((jwks, ctx) => {
    const kids = jwks.keys.map((key) => key.kid);
    if (new Set(kids).size !== kids.length) {
      ctx.addIssue({ code: "custom", message: "duplicate kid" });
    }
  });
export type Jwks = z.output<typeof JwksSchema>;

// Why a token was refused. Logged as authFailure; the client sees only TOKEN_INVALID.
export const AUTH_FAILURES = [
  "malformed",
  "bad_signature",
  "unknown_kid",
  "expired",
  "not_yet_valid",
  "lifetime_too_long",
  "wrong_issuer",
  "wrong_audience",
  "wrong_region",
  "bad_claims",
] as const;
export type AuthFailure = (typeof AUTH_FAILURES)[number];

// Why the gateway refused a router assertion (ADR 0016). Logged as assertionFailure.
export const ASSERTION_FAILURES = [
  "missing",
  "malformed",
  "clock_skew",
  "unknown_kid",
  "bad_signature",
  "wrong_region", // the global ledger: a grant for a region other than the signer's
] as const;
export type AssertionFailure = (typeof ASSERTION_FAILURES)[number];

export const ASSERTION_HEADER = "x-llm-router-assertion";
export const ASSERTION_WINDOW_S = 60;
export const MIN_HMAC_KEY_BYTES = 32;

// Token endpoint errors use the OAuth 2.0 shape (RFC 6749 section 5.2), which client libraries expect.
export const OAUTH_ERRORS = {
  invalid_request: 400,
  invalid_client: 401,
  unsupported_grant_type: 400,
  invalid_scope: 400,
  // Not in RFC 6749 section 5.2; used for a missing or invalid signing key.
  server_error: 500,
} as const;
export type OAuthError = keyof typeof OAUTH_ERRORS;
