// Token issuer (M2 plan, Task 4): OAuth 2.0 client-credentials grant (RFC 6749 section 4.4) and
// the public signing keys as a JWKS document. Token profile: ADR 0015.
import { signToken } from "@llm-router/auth/jws";
import {
  HEADER,
  JwkSchema,
  JwksSchema,
  OAUTH_ERRORS,
  ScopeStringSchema,
  TOKEN_ALG,
  TOKEN_CRV,
  isValidRequestId,
  type IssuerConfig,
  type Jwk,
  type LogFields,
  type Logger,
  type OAuthError,
} from "@llm-router/contracts";
import { readBodyText } from "@llm-router/spin-support/body";
import { z } from "zod";

export type HandlerDeps = {
  config: IssuerConfig; // validated at build time and embedded (ADR 0014)
  getVariable: (name: string) => string | null;
  log: Logger;
  newId: () => string;
  now: () => number;
};

export const MAX_FORM_BYTES = 4096;
const JWKS_MAX_AGE_S = 300;
const ED25519 = { name: "Ed25519" } as const;
const KID = /^[A-Za-z0-9._-]{1,64}$/;
const ROUTES: Record<string, string> = {
  "/oauth/token": "POST",
  "/.well-known/jwks.json": "GET",
  "/healthz": "GET",
};

// The private signing key: a JWK with the private member d. Only the issuer ever holds it.
const SigningJwkSchema = z.object({
  kty: z.literal("OKP"),
  crv: z.literal(TOKEN_CRV),
  x: z.string().regex(/^[A-Za-z0-9_-]{43}$/),
  d: z.string().regex(/^[A-Za-z0-9_-]{43}$/),
});

type Signing = { key: CryptoKey; kid: string; publicJwk: Jwk; next?: Jwk };

class SettingError extends Error {}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text) as unknown;
  } catch {
    throw new SettingError("not JSON");
  }
}

// Reads the signing variables on every request: they are deploy-time secrets and must never be
// baked into the build (ADR 0014). Any problem is a SettingError, answered with 500.
async function loadSigning(getVariable: (name: string) => string | null): Promise<Signing> {
  const kid = getVariable("signing_kid") ?? "";
  if (!KID.test(kid)) throw new SettingError("signing_kid");
  const jwk = SigningJwkSchema.safeParse(parseJson(getVariable("signing_key") ?? ""));
  if (!jwk.success) throw new SettingError("signing_key");
  let key: CryptoKey;
  try {
    key = await crypto.subtle.importKey("jwk", jwk.data, ED25519, false, ["sign"]);
  } catch {
    throw new SettingError("signing_key");
  }
  const publicJwk: Jwk = {
    kty: "OKP",
    crv: TOKEN_CRV,
    x: jwk.data.x,
    kid,
    use: "sig",
    alg: TOKEN_ALG,
  };
  const nextText = getVariable("next_public_key") ?? "";
  if (nextText === "") return { key, kid, publicJwk };
  const next = JwkSchema.safeParse(parseJson(nextText));
  if (!next.success) throw new SettingError("next_public_key");
  return { key, kid, publicJwk, next: next.data };
}

type Scope = { requestId: string; startedAt: number };

function json(
  body: unknown,
  status: number,
  requestId: string,
  headers: Record<string, string> = {},
) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", [HEADER.requestId]: requestId, ...headers },
  });
}

function finish(
  scope: Scope,
  deps: HandlerDeps,
  response: Response,
  fields: Partial<LogFields> = {},
): Response {
  const line: LogFields = {
    requestId: scope.requestId,
    event: response.status < 400 ? "request_completed" : "request_failed",
    status: response.status,
    durationMs: deps.now() - scope.startedAt,
    ...fields,
  };
  if (response.status < 400) deps.log.info(line);
  else deps.log.error(line);
  return response;
}

function oauthError(scope: Scope, deps: HandlerDeps, error: OAuthError, sub?: string): Response {
  const headers: Record<string, string> = { "cache-control": "no-store" };
  if (error === "invalid_client") headers["www-authenticate"] = 'Basic realm="llm-router"';
  return finish(
    scope,
    deps,
    json({ error }, OAUTH_ERRORS[error], scope.requestId, headers),
    sub === undefined ? {} : { sub },
  );
}

// Client credentials from HTTP Basic, form-urlencoded as RFC 6749 section 2.3.1 requires.
function basicCredentials(header: string | null): { id: string; secret: string } | undefined {
  const match = /^Basic ([A-Za-z0-9+/]+={0,2})$/.exec(header ?? "");
  if (match?.[1] === undefined) return undefined;
  let decoded: string;
  try {
    decoded = atob(match[1]);
  } catch {
    return undefined;
  }
  const colon = decoded.indexOf(":");
  if (colon < 1) return undefined;
  try {
    return {
      id: decodeURIComponent(decoded.slice(0, colon).replace(/\+/g, " ")),
      secret: decodeURIComponent(decoded.slice(colon + 1).replace(/\+/g, " ")),
    };
  } catch {
    return undefined;
  }
}

const encoder = new TextEncoder();

async function sha256(text: string): Promise<Uint8Array<ArrayBuffer>> {
  return new Uint8Array(await crypto.subtle.digest("SHA-256", encoder.encode(text)));
}

function fromHex(hex: string): Uint8Array<ArrayBuffer> {
  const bytes = new Uint8Array(hex.length / 2);
  for (let i = 0; i < bytes.length; i++) bytes[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  return bytes;
}

// Constant-time comparison without a timing-safe primitive: MAC one value under a fresh random
// key, then let crypto.subtle.verify compare it with the MAC of the other.
async function sameBytes(a: Uint8Array<ArrayBuffer>, b: Uint8Array<ArrayBuffer>): Promise<boolean> {
  const raw = crypto.getRandomValues(new Uint8Array(32));
  const hmac = { name: "HMAC", hash: "SHA-256" } as const;
  const key = await crypto.subtle.importKey("raw", raw, hmac, false, ["sign", "verify"]);
  const mac = await crypto.subtle.sign(hmac, key, a);
  return crypto.subtle.verify(hmac, key, mac, b);
}

const NO_CLIENT = fromHex("00".repeat(32));

async function issueToken(request: Request, scope: Scope, deps: HandlerDeps, signing: Signing) {
  const credentials = basicCredentials(request.headers.get("authorization"));
  if (credentials === undefined) return oauthError(scope, deps, "invalid_client");

  const contentType = request.headers.get("content-type") ?? "";
  const body = await readBodyText(request, MAX_FORM_BYTES);
  if (!body.ok || !/^application\/x-www-form-urlencoded(;|$)/i.test(contentType)) {
    return oauthError(scope, deps, "invalid_request");
  }
  const form = new URLSearchParams(body.text);
  const names = [...form.keys()];
  if (new Set(names).size !== names.length) return oauthError(scope, deps, "invalid_request");

  // Authenticate before saying anything about the request, and spend the same work on an
  // unknown client as on a known one.
  const client = Object.hasOwn(deps.config.clients, credentials.id)
    ? deps.config.clients[credentials.id]
    : undefined;
  const expected = client === undefined ? NO_CLIENT : fromHex(client.secret_sha256);
  const matches = await sameBytes(await sha256(credentials.secret), expected);
  if (client === undefined || !matches) return oauthError(scope, deps, "invalid_client");
  const sub = credentials.id;

  const grant = form.get("grant_type");
  if (grant === null) return oauthError(scope, deps, "invalid_request", sub);
  if (grant !== "client_credentials") return oauthError(scope, deps, "unsupported_grant_type", sub);

  let scopes = client.scopes;
  const requested = form.get("scope");
  if (requested !== null) {
    const parsed = ScopeStringSchema.safeParse(requested);
    if (!parsed.success || !parsed.data.every((s) => client.scopes.includes(s))) {
      return oauthError(scope, deps, "invalid_scope", sub);
    }
    scopes = parsed.data;
  }

  const iat = Math.floor(deps.now() / 1000);
  const lifetime = deps.config.default_lifetime_s;
  const jti = deps.newId();
  const token = await signToken(
    {
      iss: deps.config.issuer_id,
      aud: deps.config.audience,
      sub,
      tenant: client.tenant,
      scope: scopes.join(" "),
      region: client.region,
      iat,
      exp: iat + lifetime,
      jti,
    },
    signing.kid,
    signing.key,
  );
  const response = json(
    { access_token: token, token_type: "Bearer", expires_in: lifetime, scope: scopes.join(" ") },
    200,
    scope.requestId,
    { "cache-control": "no-store", pragma: "no-cache" },
  );
  return finish(scope, deps, response, { sub, tenant: client.tenant, kid: signing.kid, jti });
}

function publishKeys(scope: Scope, deps: HandlerDeps, signing: Signing): Response {
  const keys: Jwk[] = [signing.publicJwk];
  for (const key of [
    ...(signing.next === undefined ? [] : [signing.next]),
    ...deps.config.previous_public_keys,
  ]) {
    if (!keys.some((k) => k.kid === key.kid)) keys.push(key);
  }
  const jwks = JwksSchema.parse({ keys });
  return finish(
    scope,
    deps,
    json(jwks, 200, scope.requestId, { "cache-control": `max-age=${String(JWKS_MAX_AGE_S)}` }),
  );
}

export async function handleRequest(request: Request, deps: HandlerDeps): Promise<Response> {
  const inbound = request.headers.get(HEADER.requestId);
  const scope: Scope = {
    requestId: inbound !== null && isValidRequestId(inbound) ? inbound : deps.newId(),
    startedAt: deps.now(),
  };
  const path = new URL(request.url).pathname;
  if (path === "/healthz" && request.method === "GET")
    return json({ status: "ok" }, 200, scope.requestId);
  const method = Object.hasOwn(ROUTES, path) ? ROUTES[path] : undefined;
  if (method === undefined)
    return finish(scope, deps, json({ error: "not_found" }, 404, scope.requestId));
  if (request.method !== method) {
    return finish(
      scope,
      deps,
      json({ error: "method_not_allowed" }, 405, scope.requestId, { allow: method }),
    );
  }
  try {
    const signing = await loadSigning(deps.getVariable);
    return path === "/oauth/token"
      ? await issueToken(request, scope, deps, signing)
      : publishKeys(scope, deps, signing);
  } catch {
    // A missing or invalid signing variable (SettingError), or an unexpected failure.
    return oauthError(scope, deps, "server_error");
  }
}
