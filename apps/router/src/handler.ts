import {
  ChatRequestSchema,
  HEADER,
  MAX_HOLD_MS,
  MAX_REQUEST_BODY_BYTES,
  CHAT_SCOPE,
  DEFAULT_LANE_SHARES,
  MAX_AUTHORIZATION_BYTES,
  errorResponse,
  isIdempotencyKey,
  isValidRequestId,
  laneSharesProblem,
  parseTierCapacity,
  traceIdFromTraceparent,
  type ErrorReason,
  type LaneShares,
  type LogFields,
  type Logger,
  type RouterConfig,
  type TokenClaims,
  type UpstreamClass,
  type UnsupportedFieldRule,
} from "@llm-router/contracts";
import { importHmacKey, parseAssertionKey } from "@llm-router/auth/assertion";
import { verifyToken } from "@llm-router/auth/jws";
import { readBodyText } from "@llm-router/spin-support/body";
import { parseOrigin } from "@llm-router/spin-support/origin";
import { InvalidSetting, readMilliseconds } from "@llm-router/spin-support/settings";
import type { KeyStore } from "@llm-router/spin-support/key-store";
import { createBreaker } from "@llm-router/spin-support/breaker";
import { createHealth, upstreamCount } from "./health.ts";
import { isTenantLabel, regionDomain, regionLabel } from "./host.ts";
import { refundTokens, release, type RedisConn } from "@llm-router/quota/admit";
import { createKeyCache, parseIssuerOrigin } from "./keys.ts";
import { ledgerClient } from "./ledger.ts";
import { moveToTier } from "./capacity.ts";
import { claimKey, type HeldKey } from "./idempotency.ts";
import type { AssertionSigning, GatewayAnswer, Timeouts } from "./gateway-call.ts";
import { runPipeline, type QuotaDeps, type RequestContext } from "./pipeline.ts";
import { serve, type RequestEnd } from "./serve.ts";
import { actualCostFor, worstCaseFor } from "./stages/budget.ts";
import { STAGES } from "./stages/index.ts";
import { isSampled, startModelCheck, type ClassifierSettings } from "./classifier.ts";
import { scannedTexts } from "@llm-router/detect/texts";
import type { CompiledDetectors } from "@llm-router/detect/detectors";

export type HandlerDeps = {
  config: RouterConfig; // validated at build time and embedded (ADR 0014)
  detectors: CompiledDetectors; // the config's tenant detectors, compiled at build time
  getVariable: (name: string) => string | null;
  fetch: typeof fetch;
  log: Logger;
  newId: () => string;
  now: () => number;
  openStore: () => KeyStore; // the auth-keys key-value store (ADR 0017)
  openBreakerStore: () => KeyStore; // the breaker key-value store (ADR 0018)
  openRedis: (address: string) => RedisConn; // a connection to the local quota proxy
  monotonicMs: () => number; // for durations (performance.now in Spin)
  random: () => number; // a uniform draw in [0, 1), for sampling the model check
};

const CHAT_PATH = "/v1/chat/completions";
const TIMEOUT_VARIABLES = {
  headersMs: { name: "gateway_headers_timeout_ms", fallback: 12_000 },
  idleMs: { name: "gateway_idle_timeout_ms", fallback: 50_000 },
  totalMs: { name: "gateway_total_timeout_ms", fallback: 125_000 },
  firstContentMs: { name: "gateway_first_content_timeout_ms", fallback: 60_000 },
  streamTotalMs: { name: "stream_total_timeout_ms", fallback: 600_000 },
} as const;
const RETRY_WINDOW = { name: "retry_window_ms", fallback: 15_000 };

// Set by a proxy that passes on a request it received as TLS early data (RFC 8470). The edge does not
// accept early data, so this only matters behind another proxy.
const EARLY_DATA = "early-data";

type AuthSettings = { issuerOrigin: string; region: string; freshMs: number; staleMs: number };
type AssertionSettings = { kid: string; raw: Uint8Array<ArrayBuffer>; audience: string };
type QuotaSettings = {
  url: string;
  site: string;
  siteMaxInFlight: number;
  tierCapacity: Record<string, number>;
  laneShares: LaneShares;
  streamHoldMs: number;
};
// The region's ledger (ADR 0019): origin, the router's signing key and the ledger's audience.
type LedgerSettings = {
  origin: string;
  kid: string;
  raw: Uint8Array<ArrayBuffer>;
  audience: string;
  timeoutMs: number;
  settleTimeoutMs: number;
};
type Settings = {
  config: RouterConfig;
  regionDomain: string; // <region>.<host_domain>, the end of every hostname served here (ADR 0031)
  gatewayOrigin: string;
  timeouts: Timeouts;
  retryWindowMs: number; // a new attempt may start only this long after the request arrived
  auth: AuthSettings;
  assertion: AssertionSettings;
  quota: QuotaSettings;
  ledger: LedgerSettings;
  classifier?: ClassifierSettings; // only when router.classifier.enabled (ADR 0021)
};

// The quota store is reached only through the proxy on this machine (plan D9).
const QUOTA_ADDRESS = /^redis:\/\/(127\.0\.0\.1|localhost|\[::1\]):([0-9]{1,5})$/;
const SITE_ID = /^[a-z0-9-]{1,32}$/;
const COUNT = /^[1-9][0-9]{0,6}$/;
const SHARE = /^[01](\.[0-9]{1,4})?$/;
// The circuit breaker on the quota store (plan D8).
export const BREAKER = { name: "quota", failureThreshold: 3, openMs: 5_000, probeMs: 2_000 };
// The circuit breaker on the ledger: the same settings (M4 plan D9).
export const LEDGER_BREAKER = { ...BREAKER, name: "ledger" };
// The circuit breaker on the classifier service: the same settings (M5 plan D10).
export const CLASSIFIER_BREAKER = { ...BREAKER, name: "classifier" };
// Tier health (M6 plan D2, ADR 0023): the M3 timings; a probe's claim lasts the gateway headers
// timeout, the longest it can take to learn the tier's answer.
export const TIER_HEALTH = { failureThreshold: 3, openMs: 5_000 };
// A request that is not a stream holds its reservation for the total timeout plus this grace.
const COMPLETE_HOLD_GRACE_MS = 60_000;

// How each tier's capacity is divided by lane (ADR 0023, decision 4); undefined when refused.
function laneShares(getVariable: (name: string) => string | null): LaneShares | undefined {
  const share = (name: string, fallback: number) => {
    const value = getVariable(name);
    if (value === null) return fallback;
    return SHARE.test(value) ? Number(value) : Number.NaN;
  };
  const shares = {
    reserved: share("tier_reserved_share", DEFAULT_LANE_SHARES.reserved),
    held: share("tier_held_share", DEFAULT_LANE_SHARES.held),
    flex: share("tier_flex_share", DEFAULT_LANE_SHARES.flex),
  };
  return laneSharesProblem(shares) === undefined ? shares : undefined;
}

// The connection URL with the proxy password percent-encoded. Never logged.
function quotaSettings(
  getVariable: (name: string) => string | null,
  tiers: readonly string[],
): QuotaSettings | undefined {
  const address = QUOTA_ADDRESS.exec(getVariable("quota_store_address") ?? "");
  const password = getVariable("quota_store_password") ?? "";
  const site = getVariable("site_id") ?? "";
  const capacity = getVariable("site_max_in_flight") ?? "";
  if (address === null || password === "" || !SITE_ID.test(site) || !COUNT.test(capacity)) {
    return undefined;
  }
  const tierCapacity = parseTierCapacity(getVariable("tier_max_in_flight") ?? "", tiers);
  const shares = laneShares(getVariable);
  if (!tierCapacity.ok || shares === undefined) return undefined;
  return {
    url: `redis://:${encodeURIComponent(password)}@${address[1] ?? ""}:${address[2] ?? ""}`,
    site,
    siteMaxInFlight: Number(capacity),
    tierCapacity: tierCapacity.capacity,
    laneShares: shares,
    streamHoldMs: readMilliseconds(getVariable, "stream_hold_ms", 600_000),
  };
}

const NAME = /^[A-Za-z0-9._-]{1,64}$/; // region, gateway_audience and ledger_audience

function ledgerSettings(getVariable: (name: string) => string | null): LedgerSettings | undefined {
  const origin = parseOrigin(getVariable("ledger_origin"));
  const key = parseAssertionKey(getVariable("ledger_kid"), getVariable("ledger_key"));
  const audience = getVariable("ledger_audience") ?? "";
  if (origin === undefined || key === undefined || !NAME.test(audience)) return undefined;
  return {
    origin,
    ...key,
    audience,
    timeoutMs: readMilliseconds(getVariable, "ledger_timeout_ms", 800),
    settleTimeoutMs: readMilliseconds(getVariable, "ledger_settle_timeout_ms", 300),
  };
}
// The classifier service, read only when the model check is on (ADR 0021). Its key is the router's
// own, for audience classifier.
async function classifierSettings(
  getVariable: (name: string) => string | null,
  region: string,
): Promise<ClassifierSettings | undefined> {
  const origin = parseOrigin(getVariable("classifier_origin"));
  const key = parseAssertionKey(getVariable("classifier_kid"), getVariable("classifier_key"));
  const audience = getVariable("classifier_audience") ?? "";
  if (origin === undefined || key === undefined || !NAME.test(audience)) return undefined;
  return {
    origin,
    signer: { kid: key.kid, key: await importHmacKey(key.raw, "sign"), audience, region },
    timeoutMs: readMilliseconds(getVariable, "classifier_timeout_ms", 500),
  };
}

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
async function loadSettings(deps: HandlerDeps): Promise<Settings | undefined> {
  try {
    const gatewayOrigin = parseOrigin(deps.getVariable("gateway_origin"));
    if (gatewayOrigin === undefined) return undefined;
    const read = (setting: { name: string; fallback: number }) =>
      readMilliseconds(deps.getVariable, setting.name, setting.fallback);
    const timeouts = {
      headersMs: read(TIMEOUT_VARIABLES.headersMs),
      idleMs: read(TIMEOUT_VARIABLES.idleMs),
      totalMs: read(TIMEOUT_VARIABLES.totalMs),
      firstContentMs: read(TIMEOUT_VARIABLES.firstContentMs),
      streamTotalMs: read(TIMEOUT_VARIABLES.streamTotalMs),
    };
    const issuerOrigin = parseIssuerOrigin(deps.getVariable("issuer_origin"));
    const region = deps.getVariable("region") ?? "";
    if (issuerOrigin === undefined || !NAME.test(region)) return undefined;
    const servedDomain = regionDomain(region, deps.getVariable("host_domain") ?? "");
    if (servedDomain === undefined) return undefined;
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
    const quota = quotaSettings(deps.getVariable, Object.keys(deps.config.tiers));
    if (quota === undefined) return undefined;
    // A stream must not outlive the slot it holds.
    if (timeouts.streamTotalMs > quota.streamHoldMs) return undefined;
    const ledger = ledgerSettings(deps.getVariable);
    if (ledger === undefined) return undefined;
    let classifier: ClassifierSettings | undefined;
    if (deps.config.classifier.enabled) {
      classifier = await classifierSettings(deps.getVariable, region);
      if (classifier === undefined) return undefined;
    }
    return {
      ...(classifier === undefined ? {} : { classifier }),
      config: deps.config,
      regionDomain: servedDomain,
      gatewayOrigin,
      timeouts,
      retryWindowMs: read(RETRY_WINDOW),
      auth,
      assertion: { ...key, audience },
      quota,
      ledger,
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
  return parsed.success ? { chat: parsed.data, text: body.text } : "INVALID_REQUEST";
}

type Authenticated =
  { ok: true; claims: TokenClaims; kid: string } | { ok: false; response: Response };

function keyCache(scope: RequestScope, deps: HandlerDeps, auth: AuthSettings) {
  return createKeyCache(auth, {
    openStore: deps.openStore,
    fetch: deps.fetch,
    nowMs: deps.now,
    log: (fields) => {
      const line = { ...logBase(scope), ...fields };
      if (fields.event === "key_cache_refreshed") deps.log.info(line);
      else deps.log.error(line);
    },
  });
}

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
  const { getKey } = keyCache(scope, deps, auth);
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
  // The body of a refused request is not read.
  const refuse = async (response: Response): Promise<Response> => {
    await request.body?.cancel().catch(() => undefined);
    return response;
  };
  if (request.headers.has(EARLY_DATA)) return refuse(reject(scope, deps, "EARLY_DATA_REFUSED"));
  const settings = await loadSettings(deps);
  if (settings === undefined) return reject(scope, deps, "CONFIG_INVALID");
  const label = regionLabel(request.url, settings.regionDomain);
  if (label === undefined) return refuse(reject(scope, deps, "MISDIRECTED_REQUEST"));
  const { kid, raw, audience } = settings.assertion;
  const signing: AssertionSigning = {
    kid,
    key: await importHmacKey(raw, "sign"), // length already checked by loadSettings
    audience,
    region: settings.auth.region,
  };

  const auth = await authenticate(request, scope, deps, settings.auth);
  if (!auth.ok) return refuse(auth.response);
  const who = {
    tenant: auth.claims.tenant,
    sub: auth.claims.sub,
    kid: auth.kid,
    jti: auth.claims.jti,
  };
  // Only now, so that nobody without a token can find out which labels exist.
  if (!isTenantLabel(deps.config, auth.claims.tenant, label)) {
    return refuse(reject(scope, deps, "MISDIRECTED_REQUEST", {}, who));
  }

  const received = await readChatRequest(request);
  if (typeof received === "string") return reject(scope, deps, received, {}, who);
  const body = received.chat;
  const clientKey = request.headers.get(HEADER.idempotencyKey);
  if (clientKey !== null && !isIdempotencyKey(clientKey)) {
    return reject(scope, deps, "INVALID_REQUEST", {}, who);
  }

  const quota = settings.quota;
  // One connection to the quota proxy per request, shared by admission and release: Spin keeps it
  // open until the request ends either way (M4 plan D11, measured in Task 5).
  let conn: RedisConn | undefined;
  const open = () => (conn ??= deps.openRedis(quota.url));
  const ledger = ledgerClient({
    origin: settings.ledger.origin,
    signer: {
      kid: settings.ledger.kid,
      key: await importHmacKey(settings.ledger.raw, "sign"),
      audience: settings.ledger.audience,
      region: settings.auth.region,
    },
    fetch: deps.fetch,
    requestId: scope.requestId,
    nowMs: deps.now,
  });
  // The longest a request can run: a complete one's last attempt may start at the end of the retry
  // window.
  const stream = body.stream === true;
  const longestMs = stream
    ? quota.streamHoldMs
    : settings.retryWindowMs + settings.timeouts.totalMs;
  const health = createHealth(
    deps.openBreakerStore(),
    { ...TIER_HEALTH, probeClaimMs: settings.timeouts.headersMs },
    deps.now,
  );
  // Counts a request's last outcome on a tier (ADR 0026, decision 7): a success when the answer
  // started; a provider failure the gateway classed as the tier's; the router's own failure to reach the
  // gateway on the gateway's breaker, which removes no tier.
  const recordHealth = (answer: GatewayAnswer, tier: string, probe: boolean): void => {
    const base = { ...logBase(scope), ...who, tier };
    if (answer.kind === "unreachable") {
      if (health.gatewayFailure() === "opened") {
        deps.log.error({ ...base, event: "gateway_breaker_open" });
      }
      return;
    }
    if (health.gatewaySuccess() === "closed")
      deps.log.info({ ...base, event: "gateway_breaker_closed" });
    if (answer.kind === "ok") {
      if (health.success(tier, probe) === "closed") {
        deps.log.info({ ...base, event: "tier_breaker_closed" });
      }
    } else if (answer.kind === "upstream" && upstreamCount(answer.upstream)) {
      if (health.failure(tier, probe) === "opened") {
        const upstreamClass = answer.upstream as UpstreamClass;
        deps.log.error({ ...base, event: "tier_breaker_open", upstreamClass });
      }
    }
  };
  const quotaDeps: QuotaDeps = {
    open,
    breaker: () => createBreaker(deps.openBreakerStore(), BREAKER, deps.now),
    site: quota.site,
    siteMaxInFlight: quota.siteMaxInFlight,
    tierCapacity: quota.tierCapacity,
    laneShares: quota.laneShares,
    random: deps.random,
    holdMs: longestMs,
    log: deps.log,
    monotonicMs: deps.monotonicMs,
  };
  let heldKey: HeldKey | undefined; // only when the client sent an idempotency key (ADR 0028)
  if (clientKey !== null) {
    const claimed = await claimKey(quotaDeps, {
      tenant: auth.claims.tenant,
      clientKey,
      body: received.text,
      stream,
      log: { ...logBase(scope), ...who },
    });
    if (!claimed.ok) {
      const { retryAfterS } = claimed;
      const retry = retryAfterS === undefined ? {} : { retryAfterS };
      return reject(scope, deps, claimed.reason, retry, who);
    }
    heldKey = claimed.held;
  }
  const result = await runPipeline(
    STAGES,
    {
      ...logBase(scope),
      tenantId: auth.claims.tenant,
      body,
      scopes: auth.claims.scope,
      laneHeader: request.headers.get(HEADER.lane),
      sessionHeader: request.headers.get(HEADER.session),
    },
    {
      config: settings.config,
      quota: quotaDeps,
      ledger: {
        reserve: ledger.reserve,
        settle: ledger.settle,
        breaker: () => createBreaker(deps.openBreakerStore(), LEDGER_BREAKER, deps.now),
        timeoutMs: settings.ledger.timeoutMs,
        settleTimeoutMs: settings.ledger.settleTimeoutMs,
        holdMs: Math.min(MAX_HOLD_MS, stream ? longestMs : longestMs + COMPLETE_HOLD_GRACE_MS),
        newKey: () => crypto.randomUUID(),
        log: deps.log,
        monotonicMs: deps.monotonicMs,
      },
      screen: { detectors: deps.detectors, log: deps.log, monotonicMs: deps.monotonicMs },
      health,
    },
  );
  const ctx = result.ctx;
  let placed = ctx; // the context as the request's slot moves between tiers
  const fields = { ...who, ...laneFields(ctx), ...placementFields(ctx) };
  const logBudget = { ...logBase(scope), ...fields };

  const worstCase = (tier: string): number =>
    worstCaseFor(settings.config, tier, ctx.body) ?? Number.POSITIVE_INFINITY;

  // Settles the reservation at what the tenant pays (ADR 0026, decision 8): the provider's usage at
  // the serving tier's price, or else what the request's end says, never above the reservation.
  // Returns false when the settle timed out: its call may still be in flight, so no other outbound
  // call may start for this request (ADR 0022).
  const settle = async (end: RequestEnd): Promise<boolean> => {
    const reservation = ctx.reservation;
    const tier = end.tier ?? ctx.decision?.tier;
    if (reservation === undefined || tier === undefined) return true;
    const fromUsage =
      end.usage === undefined ? undefined : actualCostFor(settings.config, tier, end.usage);
    let actual = reservation.reservedMicro;
    if (fromUsage !== undefined) actual = fromUsage;
    else if (end.charge === "nothing") actual = 0;
    else if (end.charge === "worst_case") actual = Math.min(actual, worstCase(tier));
    if (fromUsage === undefined && end.completed) {
      deps.log.error({ ...logBudget, event: "usage_missing", tier });
    }
    const started = deps.monotonicMs();
    const settled = await ledger.settle(
      reservation.key,
      ctx.tenantId,
      actual,
      settings.ledger.settleTimeoutMs,
    );
    const settleMs = Math.max(0, deps.monotonicMs() - started);
    const amounts = { tier, reservedMicro: reservation.reservedMicro, costMicro: actual, settleMs };
    if (!settled.ok) {
      // The reservation stays held; the expiry sweep charges it in full (plan D7).
      deps.log.error({
        ...logBudget,
        ...amounts,
        event: "ledger_unavailable",
        ledgerFailure: settled.failure,
      });
      return settled.failure !== "timeout";
    }
    deps.log.info({ ...logBudget, ...amounts, event: "reservation_settled" });
    if (actual > reservation.reservedMicro) {
      deps.log.error({ ...logBudget, ...amounts, event: "settle_above_reservation" });
    }
    return true;
  };

  // Releases the slot, and the tier's if one is held, and refunds the tokens admission charged but
  // the request did not use. Without usage, all of them come back only if no provider can have used
  // any: nothing is charged and no attempt timed out.
  const releaseSlot = (end: RequestEnd) => {
    if (ctx.slot === undefined) return;
    const limits = Object.hasOwn(settings.config.tenants, ctx.tenantId)
      ? settings.config.tenants[ctx.tenantId]
      : undefined;
    const unused = end.charge === "nothing" && !end.timedOut;
    const used =
      end.usage !== undefined ? end.usage.input + end.usage.output : unused ? 0 : undefined;
    const held = {
      tenant: ctx.tenantId,
      site: quota.site,
      ...(placed.tierSlot === undefined ? {} : { tier: placed.tierSlot }),
    };
    release(open, held, ctx.slot, {
      tokens: refundTokens(ctx.charged ?? 0, used),
      tpm: limits?.tokens_per_minute ?? settings.config.quotas.default.tokens_per_minute,
    });
  };

  // The model check (ADR 0022): a sampled request whose text reached a provider has its scanned
  // texts checked after the answer and the settle, before the stream closes. One outbound call at a
  // time: in this runtime a call that fails to connect while another is in flight ends the request.
  // Text that was too large to scan is not sent.
  const runModelCheck = (end: RequestEnd): Promise<void> => {
    const classifier = settings.classifier;
    if (classifier === undefined || !end.forwarded || ctx.screenFailure === "oversize") {
      return Promise.resolve();
    }
    if (!isSampled(settings.config, deps.random)) return Promise.resolve();
    return startModelCheck(
      { tenant: ctx.tenantId, requestId: scope.requestId, texts: scannedTexts(ctx.body).texts },
      { ...logBase(scope), tenant: ctx.tenantId },
      {
        settings: classifier,
        config: settings.config,
        breaker: () => createBreaker(deps.openBreakerStore(), CLASSIFIER_BREAKER, deps.now),
        fetch: deps.fetch,
        nowMs: deps.now,
        monotonicMs: deps.monotonicMs,
        log: deps.log,
      },
    );
  };

  // The tiers a request may move to after a failure (ADR 0026, decision 4): those decide kept, best
  // first, that are not down and cost no more for this request, so the reservation covers them.
  const otherTiers = (failed: string): string[] => {
    const limit = worstCase(failed);
    return (ctx.allowedTiers ?? []).filter(
      (tier) => tier !== failed && worstCase(tier) <= limit && health.status(tier) !== "open",
    );
  };
  // Takes the slot along, by the request's own lane limit. A half-open tier must also give this
  // request its probe.
  const moveTo = (tier: string): { probe: boolean } | undefined => {
    const moved = moveToTier(quotaDeps, placed, tier);
    if (!moved.ok) return undefined;
    placed = moved.ctx;
    if (health.status(tier) === "closed") return { probe: false };
    return health.claimProbe(tier) ? { probe: true } : undefined;
  };

  // Everything after admission ends exactly once: a later refusal, an error, or the end of the
  // answer (for a stream, after its last event and before the stream closes).
  let finished = false;
  const finish = async (end: RequestEnd): Promise<void> => {
    if (finished) return;
    finished = true;
    // The tiers were used as if healthy (ADR 0023): said once, however many reads failed.
    if (health.storeFailed()) {
      deps.log.error({ ...logBase(scope), ...who, event: "health_store_error" });
    }
    const idle = await settle(end);
    // The slot is released before the model check: the check is not the provider call and must
    // not hold in-flight capacity (M6 plan Task 0a). The Redis call is synchronous in Spin, so it
    // never overlaps an outbound fetch (ADR 0022).
    releaseSlot(end);
    heldKey?.finished();
    if (idle) await runModelCheck(end);
  };
  const notForwarded: RequestEnd = {
    forwarded: false,
    completed: false,
    charge: "nothing",
    timedOut: false,
  };
  const withLane = (response: Response): Response => {
    if (ctx.lane !== undefined) response.headers.set(HEADER.lane, ctx.lane);
    return response;
  };

  try {
    if (!result.ok) {
      await finish(notForwarded);
      // A request refused by decide or after it explains its decision too (M6 plan D7). The times
      // stay on the request_failed line, so the metrics count each once.
      if (ctx.tierOutcomes !== undefined) {
        const lane = ctx.lane === undefined ? {} : { lane: ctx.lane };
        deps.log.info({
          ...logBase(scope),
          ...who,
          ...lane,
          ...decisionFields(ctx),
          event: "route_decided",
          reason: result.reason,
        });
      }
      const retry = result.retryAfterS === undefined ? {} : { retryAfterS: result.retryAfterS };
      return withLane(reject(scope, deps, result.reason, retry, fields));
    }
    const decision = ctx.decision;
    if (decision === undefined) {
      await finish(notForwarded);
      return withLane(reject(scope, deps, "INTERNAL_ERROR", {}, fields));
    }

    deps.log.info({
      ...logBase(scope),
      ...fields,
      ...decisionFields(ctx),
      event: "route_decided",
      tier: decision.tier,
      reason: decision.reason,
    });
    return withLane(
      await serve(
        {
          ...scope,
          tier: decision.tier,
          reason: decision.reason,
          probe: ctx.probe === true,
          body: ctx.body,
          unsupportedFields: unsupportedFieldsRule(settings.config, ctx.tenantId),
        },
        {
          gatewayOrigin: settings.gatewayOrigin,
          assertion: signing,
          fetch: deps.fetch,
          timeouts: settings.timeouts,
          log: deps.log,
          now: deps.now,
          random: deps.random,
          retryWindowMs: settings.retryWindowMs,
          otherTiers,
          moveTo,
          worstCaseMicro: worstCase,
          onAnswerStarted: () => heldKey?.answered(),
          onFinished: finish,
          onGatewayAnswer: recordHealth,
        },
      ),
    );
  } catch (error) {
    // Whether the gateway was reached is unknown: settle as forwarded (the reserved amount), and
    // leave an idempotency key to run out as unknown.
    heldKey = undefined;
    await finish({ forwarded: true, completed: false, charge: "reserved", timedOut: true });
    throw error;
  }
}

// A tenant not in the config has the default rule.
function unsupportedFieldsRule(config: RouterConfig, tenant: string): UnsupportedFieldRule {
  const settings = Object.hasOwn(config.tenants, tenant) ? config.tenants[tenant] : undefined;
  return settings?.unsupported_fields ?? "drop";
}

function laneFields(ctx: RequestContext): Partial<LogFields> {
  return {
    ...(ctx.capacityMs === undefined ? {} : { capacityMs: ctx.capacityMs }),
    ...(ctx.lane === undefined ? {} : { lane: ctx.lane }),
    ...(ctx.laneRequested === undefined ? {} : { laneRequested: ctx.laneRequested }),
    ...(ctx.inFlight === undefined ? {} : { inFlight: ctx.inFlight }),
    ...(ctx.quotaMs === undefined ? {} : { quotaMs: ctx.quotaMs }),
    ...(ctx.budgetOutcome === undefined ? {} : { budgetOutcome: ctx.budgetOutcome }),
    ...(ctx.ledgerMs === undefined ? {} : { ledgerMs: ctx.ledgerMs }),
  };
}

// What decide's call to the store did (M6 plan D3, D6).
function placementFields(ctx: RequestContext): Partial<LogFields> {
  return {
    ...(ctx.pin === undefined ? {} : { pin: ctx.pin }),
    ...(ctx.pinBroken === undefined ? {} : { pinBroken: ctx.pinBroken }),
    ...(ctx.whenFull === undefined ? {} : { whenFull: ctx.whenFull }),
    ...(ctx.cheaperHadRoom === undefined ? {} : { cheaperHadRoom: ctx.cheaperHadRoom }),
  };
}

// Why the tier was chosen or refused: every configured tier with its outcome (M6 plan D7).
function decisionFields(ctx: RequestContext): Partial<LogFields> {
  return {
    ...placementFields(ctx),
    ...(ctx.tierOutcomes === undefined ? {} : { tiers: ctx.tierOutcomes }),
    ...(ctx.complexity?.score === undefined ? {} : { complexityScore: ctx.complexity.score }),
  };
}

// For the edge, which asks every second whether to send this router requests (ADR 0035). Not logged as
// a refusal: nobody was refused.
async function ready(scope: RequestScope, deps: HandlerDeps): Promise<Response> {
  const settings = await loadSettings(deps);
  if (settings === undefined) return Response.json({ status: "misconfigured" }, { status: 503 });
  const hasKeys = await keyCache(scope, deps, settings.auth).ready();
  return hasKeys
    ? Response.json({ status: "ok" })
    : Response.json({ status: "no signing keys" }, { status: 503 });
}

async function route(request: Request, scope: RequestScope, deps: HandlerDeps): Promise<Response> {
  const path = new URL(request.url).pathname;
  if (path === "/healthz") {
    if (request.method !== "GET")
      return reject(scope, deps, "METHOD_NOT_ALLOWED", { allow: "GET" });
    return Response.json({ status: "ok" });
  }
  if (path === "/readyz") {
    if (request.method !== "GET")
      return reject(scope, deps, "METHOD_NOT_ALLOWED", { allow: "GET" });
    return ready(scope, deps);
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
