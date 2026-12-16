import {
  ChatRequestSchema,
  HEADER,
  MAX_REQUEST_BODY_BYTES,
  CHAT_SCOPE,
  MAX_AUTHORIZATION_BYTES,
  errorResponse,
  isValidRequestId,
  traceIdFromTraceparent,
  type ErrorReason,
  type LogFields,
  type Logger,
  type RouterConfig,
  type TokenClaims,
} from "@llm-router/contracts";
import { importHmacKey, parseAssertionKey } from "@llm-router/auth/assertion";
import { verifyToken } from "@llm-router/auth/jws";
import { readBodyText } from "@llm-router/spin-support/body";
import { parseOrigin } from "@llm-router/spin-support/origin";
import { InvalidSetting, readMilliseconds } from "@llm-router/spin-support/settings";
import type { KeyStore } from "@llm-router/spin-support/key-store";
import { createBreaker } from "@llm-router/spin-support/breaker";
import { release, type RedisConn } from "@llm-router/quota/admit";
import { createKeyCache, parseIssuerOrigin } from "./keys.ts";
import { runPipeline, type RequestContext } from "./pipeline.ts";
import { serve, type AssertionSigning, type Timeouts } from "./serve.ts";
import { STAGES } from "./stages/index.ts";

export type HandlerDeps = {
  config: RouterConfig; // validated at build time and embedded (ADR 0014)
  getVariable: (name: string) => string | null;
  fetch: typeof fetch;
  log: Logger;
  newId: () => string;
  now: () => number;
  openStore: () => KeyStore; // the auth-keys key-value store (ADR 0017)
  openBreakerStore: () => KeyStore; // the breaker key-value store (ADR 0018)
  openRedis: (address: string) => RedisConn; // a connection to the local quota proxy
  monotonicMs: () => number; // for durations (performance.now in Spin)
};

const CHAT_PATH = "/v1/chat/completions";
const TIMEOUT_VARIABLES = {
  headersMs: { name: "gateway_headers_timeout_ms", fallback: 12_000 },
  idleMs: { name: "gateway_idle_timeout_ms", fallback: 35_000 },
  totalMs: { name: "gateway_total_timeout_ms", fallback: 125_000 },
} as const;

type AuthSettings = { issuerOrigin: string; region: string; freshMs: number; staleMs: number };
type AssertionSettings = { kid: string; raw: Uint8Array<ArrayBuffer>; audience: string };
type QuotaSettings = { url: string; site: string; siteMaxInFlight: number; streamHoldMs: number };
type Settings = {
  config: RouterConfig;
  gatewayOrigin: string;
  timeouts: Timeouts;
  auth: AuthSettings;
  assertion: AssertionSettings;
  quota: QuotaSettings;
};

// The quota store is reached only through the proxy on this machine (plan D9).
const QUOTA_ADDRESS = /^redis:\/\/(127\.0\.0\.1|localhost|\[::1\]):([0-9]{1,5})$/;
const SITE_ID = /^[a-z0-9-]{1,32}$/;
const COUNT = /^[1-9][0-9]{0,6}$/;
// The circuit breaker on the quota store (plan D8).
export const BREAKER = { name: "quota", failureThreshold: 3, openMs: 5_000, probeMs: 2_000 };

// The connection URL with the proxy password percent-encoded. Never logged.
function quotaSettings(getVariable: (name: string) => string | null): QuotaSettings | undefined {
  const address = QUOTA_ADDRESS.exec(getVariable("quota_store_address") ?? "");
  const password = getVariable("quota_store_password") ?? "";
  const site = getVariable("site_id") ?? "";
  const capacity = getVariable("site_max_in_flight") ?? "";
  if (address === null || password === "" || !SITE_ID.test(site) || !COUNT.test(capacity)) {
    return undefined;
  }
  return {
    url: `redis://:${encodeURIComponent(password)}@${address[1] ?? ""}:${address[2] ?? ""}`,
    site,
    siteMaxInFlight: Number(capacity),
    streamHoldMs: readMilliseconds(getVariable, "stream_hold_ms", 600_000),
  };
}

const NAME = /^[A-Za-z0-9._-]{1,64}$/; // region and gateway_audience
const BEARER = /^Bearer ([A-Za-z0-9._-]+)$/i;
const CHALLENGE = 'Bearer realm="llm-router"';

type RequestScope = { requestId: string; traceId?: string; startedAt: number };

function logBase(scope: RequestScope): Pick<LogFields, "requestId" | "traceId"> {
  return scope.traceId === undefined
    ? { requestId: scope.requestId }
    : { requestId: scope.requestId, traceId: scope.traceId };
}

function reject(
  scope: RequestScope,
  deps: HandlerDeps,
  reason: ErrorReason,
  options: { allow?: string; wwwAuthenticate?: string; retryAfterS?: number } = {},
  fields: Partial<LogFields> = {},
): Response {
  const response = errorResponse(reason, scope.requestId, options);
  deps.log.error({
    ...logBase(scope),
    ...fields,
    event: "request_failed",
    reason,
    status: response.status,
    durationMs: deps.now() - scope.startedAt,
  });
  return response;
}

// A missing or invalid gateway origin or timeout variable is CONFIG_INVALID; any other failure
// (for example the host failing a variable lookup) propagates as INTERNAL_ERROR. The routing
// config itself cannot be invalid here: it is validated when the component is built.
function loadSettings(deps: HandlerDeps): Settings | undefined {
  try {
    const gatewayOrigin = parseOrigin(deps.getVariable("gateway_origin"));
    if (gatewayOrigin === undefined) return undefined;
    const read = (setting: { name: string; fallback: number }) =>
      readMilliseconds(deps.getVariable, setting.name, setting.fallback);
    const timeouts = {
      headersMs: read(TIMEOUT_VARIABLES.headersMs),
      idleMs: read(TIMEOUT_VARIABLES.idleMs),
      totalMs: read(TIMEOUT_VARIABLES.totalMs),
    };
    const issuerOrigin = parseIssuerOrigin(deps.getVariable("issuer_origin"));
    const region = deps.getVariable("region") ?? "";
    if (issuerOrigin === undefined || !NAME.test(region)) return undefined;
    const key = parseAssertionKey(
      deps.getVariable("assertion_kid"),
      deps.getVariable("assertion_key"),
    );
    const audience = deps.getVariable("gateway_audience") ?? "";
    if (key === undefined || !NAME.test(audience)) return undefined;
    // Cache ages are whole seconds in the manifest; readMilliseconds only checks the digits.
    const auth = {
      issuerOrigin,
      region,
      freshMs: readMilliseconds(deps.getVariable, "key_cache_fresh_s", 300) * 1000,
      staleMs: readMilliseconds(deps.getVariable, "key_cache_stale_s", 86_400) * 1000,
    };
    const quota = quotaSettings(deps.getVariable);
    if (quota === undefined) return undefined;
    return {
      config: deps.config,
      gatewayOrigin,
      timeouts,
      auth,
      assertion: { ...key, audience },
      quota,
    };
  } catch (error) {
    if (error instanceof InvalidSetting) return undefined;
    throw error;
  }
}

async function readChatRequest(request: Request) {
  const body = await readBodyText(request, MAX_REQUEST_BODY_BYTES);
  if (!body.ok) return body.problem === "too_large" ? "BODY_TOO_LARGE" : "INVALID_REQUEST";
  let value: unknown;
  try {
    value = JSON.parse(body.text);
  } catch {
    return "INVALID_REQUEST";
  }
  const parsed = ChatRequestSchema.safeParse(value);
  return parsed.success ? parsed.data : "INVALID_REQUEST";
}

type Authenticated =
  { ok: true; claims: TokenClaims; kid: string } | { ok: false; response: Response };

// The token is checked before the body is read, so an unauthenticated caller never causes a
// body read (M2 plan, global constraints).
async function authenticate(
  request: Request,
  scope: RequestScope,
  deps: HandlerDeps,
  auth: AuthSettings,
): Promise<Authenticated> {
  const header = request.headers.get("authorization") ?? "";
  const match = header.length <= MAX_AUTHORIZATION_BYTES ? BEARER.exec(header) : null;
  if (match?.[1] === undefined) {
    return {
      ok: false,
      response: reject(scope, deps, "AUTH_REQUIRED", { wwwAuthenticate: CHALLENGE }),
    };
  }
  const keys = { unavailable: false };
  const getKey = createKeyCache(auth, {
    openStore: deps.openStore,
    fetch: deps.fetch,
    nowMs: deps.now,
    log: (fields) => {
      const line = { ...logBase(scope), ...fields };
      if (fields.event === "key_cache_refreshed") deps.log.info(line);
      else deps.log.error(line);
    },
  });
  const result = await verifyToken(
    match[1],
    async (kid) => {
      const key = await getKey(kid);
      if (key === "unavailable") {
        keys.unavailable = true;
        return undefined;
      }
      return key;
    },
    {
      issuer: deps.config.auth.issuer_id,
      audience: deps.config.auth.audience,
      region: auth.region,
      nowS: Math.floor(deps.now() / 1000),
    },
  );
  if (keys.unavailable) {
    return { ok: false, response: reject(scope, deps, "AUTH_UNAVAILABLE", { retryAfterS: 2 }) };
  }
  if (!result.ok) {
    const fields: Partial<LogFields> = { authFailure: result.failure };
    if (result.kid !== undefined) fields.kid = result.kid;
    return {
      ok: false,
      response: reject(
        scope,
        deps,
        "TOKEN_INVALID",
        { wwwAuthenticate: `${CHALLENGE}, error="invalid_token"` },
        fields,
      ),
    };
  }
  const who = {
    tenant: result.claims.tenant,
    sub: result.claims.sub,
    kid: result.kid,
    jti: result.claims.jti,
  };
  if (!result.claims.scope.includes(CHAT_SCOPE)) {
    return {
      ok: false,
      response: reject(
        scope,
        deps,
        "INSUFFICIENT_SCOPE",
        { wwwAuthenticate: `${CHALLENGE}, error="insufficient_scope", scope="${CHAT_SCOPE}"` },
        who,
      ),
    };
  }
  return { ok: true, claims: result.claims, kid: result.kid };
}

async function handleChat(
  request: Request,
  scope: RequestScope,
  deps: HandlerDeps,
): Promise<Response> {
  deps.log.info({ ...logBase(scope), event: "request_received" });
  const settings = loadSettings(deps);
  if (settings === undefined) return reject(scope, deps, "CONFIG_INVALID");
  const { kid, raw, audience } = settings.assertion;
  const signing: AssertionSigning = {
    kid,
    key: await importHmacKey(raw, "sign"), // length already checked by loadSettings
    audience,
    region: settings.auth.region,
  };

  const auth = await authenticate(request, scope, deps, settings.auth);
  if (!auth.ok) {
    await request.body?.cancel().catch(() => undefined);
    return auth.response;
  }
  const who = {
    tenant: auth.claims.tenant,
    sub: auth.claims.sub,
    kid: auth.kid,
    jti: auth.claims.jti,
  };

  const body = await readChatRequest(request);
  if (typeof body === "string") return reject(scope, deps, body, {}, who);

  const quota = settings.quota;
  const open = () => deps.openRedis(quota.url);
  const result = await runPipeline(
    STAGES,
    {
      ...logBase(scope),
      tenantId: auth.claims.tenant,
      body,
      scopes: auth.claims.scope,
      laneHeader: request.headers.get(HEADER.lane),
    },
    {
      config: settings.config,
      quota: {
        open,
        breaker: () => createBreaker(deps.openBreakerStore(), BREAKER, deps.now),
        site: quota.site,
        siteMaxInFlight: quota.siteMaxInFlight,
        holdMs: body.stream === true ? quota.streamHoldMs : settings.timeouts.totalMs,
        log: deps.log,
        monotonicMs: deps.monotonicMs,
      },
    },
  );
  const ctx = result.ctx;
  // Everything after admission releases the slot exactly once: a later refusal, an error, or
  // the end of the answer (for a stream, after its last event).
  let released = false;
  const releaseSlot = () => {
    if (released || ctx.slot === undefined) return;
    released = true;
    release(open, { tenant: ctx.tenantId, site: quota.site }, ctx.slot);
  };
  const withLane = (response: Response): Response => {
    if (ctx.lane !== undefined) response.headers.set(HEADER.lane, ctx.lane);
    return response;
  };
  const fields = { ...who, ...laneFields(ctx) };

  try {
    if (!result.ok) {
      releaseSlot();
      const retry = result.retryAfterS === undefined ? {} : { retryAfterS: result.retryAfterS };
      return withLane(reject(scope, deps, result.reason, retry, fields));
    }
    const decision = ctx.decision;
    if (decision === undefined) {
      releaseSlot();
      return withLane(reject(scope, deps, "INTERNAL_ERROR", {}, fields));
    }

    deps.log.info({
      ...logBase(scope),
      ...fields,
      event: "route_decided",
      tier: decision.tier,
      reason: decision.reason,
    });
    return withLane(
      await serve(
        { ...scope, tier: decision.tier, reason: decision.reason, body: ctx.body },
        {
          gatewayOrigin: settings.gatewayOrigin,
          assertion: signing,
          fetch: deps.fetch,
          timeouts: settings.timeouts,
          log: deps.log,
          now: deps.now,
          onFinished: releaseSlot,
        },
      ),
    );
  } catch (error) {
    releaseSlot();
    throw error;
  }
}

function laneFields(ctx: RequestContext): Partial<LogFields> {
  return {
    ...(ctx.lane === undefined ? {} : { lane: ctx.lane }),
    ...(ctx.laneRequested === undefined ? {} : { laneRequested: ctx.laneRequested }),
    ...(ctx.inFlight === undefined ? {} : { inFlight: ctx.inFlight }),
    ...(ctx.quotaMs === undefined ? {} : { quotaMs: ctx.quotaMs }),
  };
}

async function route(request: Request, scope: RequestScope, deps: HandlerDeps): Promise<Response> {
  const path = new URL(request.url).pathname;
  if (path === "/healthz") {
    if (request.method !== "GET")
      return reject(scope, deps, "METHOD_NOT_ALLOWED", { allow: "GET" });
    return Response.json({ status: "ok" });
  }
  if (path !== CHAT_PATH) return reject(scope, deps, "NOT_FOUND");
  if (request.method !== "POST")
    return reject(scope, deps, "METHOD_NOT_ALLOWED", { allow: "POST" });
  return handleChat(request, scope, deps);
}

export async function handleRequest(request: Request, deps: HandlerDeps): Promise<Response> {
  const inbound = request.headers.get(HEADER.requestId);
  const traceId = traceIdFromTraceparent(request.headers.get("traceparent"));
  const scope: RequestScope = {
    requestId: inbound !== null && isValidRequestId(inbound) ? inbound : deps.newId(),
    startedAt: deps.now(),
    ...(traceId === undefined ? {} : { traceId }),
  };
  try {
    return await route(request, scope, deps);
  } catch {
    return reject(scope, deps, "INTERNAL_ERROR");
  }
}
