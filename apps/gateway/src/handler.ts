import {
  ChatRequestSchema,
  MAX_REQUEST_BODY_BYTES,
  ConfigError,
  HEADER,
  errorResponse,
  isValidRequestId,
  parseGatewayConfig,
  traceIdFromTraceparent,
  type ErrorReason,
  type GatewayConfig,
  type LogFields,
  type Logger,
} from "@llm-router/contracts";
import { readBodyText } from "@llm-router/spin-support/body";
import { forward, type Timeouts } from "./forward.ts";

export type HandlerDeps = {
  readConfig: () => string;
  getVariable: (name: string) => string | null;
  fetch: typeof fetch;
  log: Logger;
  newId: () => string;
  now: () => number;
};

const CHAT_PATH = /^\/v1\/tiers\/([^/]+)\/chat\/completions$/;
const TIER_NAME = /^[a-z][a-z0-9_]*$/;
const MILLISECONDS = /^[1-9][0-9]{0,6}$/;

const TIMEOUT_VARIABLES = {
  headersMs: { name: "upstream_headers_timeout_ms", fallback: 10_000 },
  idleMs: { name: "upstream_idle_timeout_ms", fallback: 30_000 },
  totalMs: { name: "upstream_total_timeout_ms", fallback: 120_000 },
} as const;

class InvalidSetting extends Error {}

// Spin returns declared defaults itself; the fallbacks only matter when a variable is undeclared.
export function readTimeouts(getVariable: (name: string) => string | null): Timeouts {
  const read = (setting: { name: string; fallback: number }) => {
    const value = getVariable(setting.name);
    if (value === null) return setting.fallback;
    if (!MILLISECONDS.test(value)) throw new InvalidSetting(setting.name);
    return Number(value);
  };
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
): Response {
  const response = errorResponse(reason, scope.requestId, options);
  deps.log.error({
    ...logBase(scope),
    event: "request_failed",
    reason,
    status: response.status,
    durationMs: deps.now() - scope.startedAt,
  });
  return response;
}

// A missing or invalid config file or timeout variable is CONFIG_INVALID; any other failure
// (for example the host failing to answer a variable lookup) propagates as INTERNAL_ERROR.
function loadSettings(
  deps: HandlerDeps,
): { config: GatewayConfig; timeouts: Timeouts } | undefined {
  let text: string;
  try {
    text = deps.readConfig();
  } catch {
    return undefined;
  }
  try {
    return { config: parseGatewayConfig(text), timeouts: readTimeouts(deps.getVariable) };
  } catch (error) {
    if (error instanceof ConfigError || error instanceof InvalidSetting) return undefined;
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

async function handleChat(
  request: Request,
  tier: string,
  scope: RequestScope,
  deps: HandlerDeps,
): Promise<Response> {
  const settings = loadSettings(deps);
  if (settings === undefined) return reject(scope, deps, "CONFIG_INVALID");
  if (!TIER_NAME.test(tier)) return reject(scope, deps, "UNKNOWN_TIER");

  const body = await readChatRequest(request);
  if (typeof body === "string") return reject(scope, deps, body);

  return forward(
    { ...scope, tier, body },
    { ...settings, getVariable: deps.getVariable, fetch: deps.fetch, log: deps.log, now: deps.now },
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
