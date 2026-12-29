import {
  ASSERTION_HEADER,
  ChatRequestSchema,
  MAX_REQUEST_BODY_BYTES,
  HEADER,
  errorResponse,
  isValidRequestId,
  traceIdFromTraceparent,
  type AssertionFailure,
  type ErrorReason,
  type GatewayConfig,
  type LogFields,
  type Logger,
} from "@llm-router/contracts";
import {
  checkAssertion,
  checkAssertionHeader,
  importHmacKey,
  parseAssertionKeys,
  sha256Base64url,
} from "@llm-router/auth/assertion";
import { readBodyText } from "@llm-router/spin-support/body";
import { InvalidSetting, readMilliseconds } from "@llm-router/spin-support/settings";
import { forward, type Timeouts } from "./forward.ts";

export type HandlerDeps = {
  config: GatewayConfig; // validated at build time and embedded (ADR 0014)
  getVariable: (name: string) => string | null;
  fetch: typeof fetch;
  log: Logger;
  newId: () => string;
  now: () => number;
};

const CHAT_PATH = /^\/v1\/tiers\/([^/]+)\/chat\/completions$/;
const TIER_NAME = /^[a-z][a-z0-9_]*$/;
const NAME = /^[A-Za-z0-9._-]{1,64}$/; // gateway_audience and region
const encoder = new TextEncoder();
const TIMEOUT_VARIABLES = {
  headersMs: { name: "upstream_headers_timeout_ms", fallback: 10_000 },
  // A Claude model that is thinking sends a ping only every 30 s (docs/results/m7-claude-check.md).
  idleMs: { name: "upstream_idle_timeout_ms", fallback: 45_000 },
  totalMs: { name: "upstream_total_timeout_ms", fallback: 120_000 },
} as const;

export function readTimeouts(getVariable: (name: string) => string | null): Timeouts {
  const read = (setting: { name: string; fallback: number }) =>
    readMilliseconds(getVariable, setting.name, setting.fallback);
  return {
    headersMs: read(TIMEOUT_VARIABLES.headersMs),
    idleMs: read(TIMEOUT_VARIABLES.idleMs),
    totalMs: read(TIMEOUT_VARIABLES.totalMs),
  };
}

type RequestScope = {
  requestId: string;
  traceId?: string;
  startedAt: number;
};

function logBase(scope: RequestScope): Pick<LogFields, "requestId" | "traceId"> {
  return scope.traceId === undefined
    ? { requestId: scope.requestId }
    : { requestId: scope.requestId, traceId: scope.traceId };
}

function reject(
  scope: RequestScope,
  deps: HandlerDeps,
  reason: ErrorReason,
  options: { allow?: string } = {},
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

type AssertionSettings = {
  keys: Map<string, Uint8Array<ArrayBuffer>>;
  audience: string;
  region: string;
};
type Settings = { config: GatewayConfig; timeouts: Timeouts; assertion: AssertionSettings };

// An invalid timeout or assertion variable (a key under 32 bytes included) is CONFIG_INVALID; any
// other failure (for example the host failing to answer a variable lookup) propagates as
// INTERNAL_ERROR. The tier config itself cannot be invalid here: it is validated when the
// component is built (ADR 0014).
function loadSettings(deps: HandlerDeps): Settings | undefined {
  try {
    const keys = parseAssertionKeys(deps.getVariable("assertion_keys"));
    const audience = deps.getVariable("gateway_audience") ?? "";
    const region = deps.getVariable("region") ?? "";
    if (keys === undefined || !NAME.test(audience) || !NAME.test(region)) return undefined;
    return {
      config: deps.config,
      timeouts: readTimeouts(deps.getVariable),
      assertion: { keys, audience, region },
    };
  } catch (error) {
    if (error instanceof InvalidSetting) return undefined;
    throw error;
  }
}

function parseChatRequest(text: string) {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return "INVALID_REQUEST";
  }
  const parsed = ChatRequestSchema.safeParse(value);
  return parsed.success ? parsed.data : "INVALID_REQUEST";
}

async function handleChat(
  request: Request,
  tier: string,
  scope: RequestScope,
  deps: HandlerDeps,
): Promise<Response> {
  const settings = loadSettings(deps);
  if (settings === undefined) return reject(scope, deps, "CONFIG_INVALID");
  const denied = (assertionFailure: AssertionFailure) =>
    reject(scope, deps, "ASSERTION_INVALID", {}, { assertionFailure });

  // The header's shape and timestamp are checked before the body is read, the signature once the
  // body's hash is known, and only then the tier (ADR 0016), so an unsigned caller learns nothing
  // about tier names.
  const header = checkAssertionHeader(
    request.headers.get(ASSERTION_HEADER),
    Math.floor(deps.now() / 1000),
  );
  if (!header.ok) {
    await request.body?.cancel().catch(() => undefined);
    return denied(header.failure);
  }
  const text = await readBodyText(request, MAX_REQUEST_BODY_BYTES);
  if (!text.ok) {
    return reject(scope, deps, text.problem === "too_large" ? "BODY_TOO_LARGE" : "INVALID_REQUEST");
  }
  const url = new URL(request.url);
  const { keys, audience, region } = settings.assertion;
  const verdict = await checkAssertion(
    header.parsed,
    {
      method: request.method,
      pathAndQuery: url.pathname + url.search,
      requestId: request.headers.get(HEADER.requestId) ?? "",
      audience,
      region,
      // The text was decoded strictly, so re-encoding gives the bytes sent (a leading BOM, which
      // the decoder drops, makes the hash differ and the request fail; the router sends none).
      bodySha256: await sha256Base64url(encoder.encode(text.text)),
    },
    async (kid) => {
      const raw = keys.get(kid);
      return raw === undefined ? undefined : importHmacKey(raw, "verify");
    },
  );
  if (!verdict.ok) return denied(verdict.failure);

  if (!TIER_NAME.test(tier)) return reject(scope, deps, "UNKNOWN_TIER");
  const body = parseChatRequest(text.text);
  if (typeof body === "string") return reject(scope, deps, body);

  return forward(
    {
      ...scope,
      tier,
      body,
      unsupportedFields: request.headers.get(HEADER.unsupported) === "refuse" ? "refuse" : "drop",
    },
    {
      config: settings.config,
      timeouts: settings.timeouts,
      getVariable: deps.getVariable,
      fetch: deps.fetch,
      log: deps.log,
      now: deps.now,
    },
  );
}

async function route(request: Request, scope: RequestScope, deps: HandlerDeps): Promise<Response> {
  const path = new URL(request.url).pathname;
  if (path === "/healthz") {
    if (request.method !== "GET")
      return reject(scope, deps, "METHOD_NOT_ALLOWED", { allow: "GET" });
    return Response.json({ status: "ok" });
  }

  const chat = CHAT_PATH.exec(path);
  if (chat === null) return reject(scope, deps, "NOT_FOUND");
  if (request.method !== "POST") {
    return reject(scope, deps, "METHOD_NOT_ALLOWED", { allow: "POST" });
  }

  deps.log.info({ ...logBase(scope), event: "request_received" });
  return handleChat(request, chat[1] ?? "", scope, deps);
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
