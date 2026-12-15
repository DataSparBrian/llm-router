import {
  ChatRequestSchema,
  ConfigError,
  HEADER,
  MAX_REQUEST_BODY_BYTES,
  errorResponse,
  isValidRequestId,
  parseRouterConfig,
  traceIdFromTraceparent,
  type ErrorReason,
  type LogFields,
  type Logger,
  type RouterConfig,
} from "@llm-router/contracts";
import { readBodyText } from "@llm-router/spin-support/body";
import { parseOrigin } from "@llm-router/spin-support/origin";
import { InvalidSetting, readMilliseconds } from "@llm-router/spin-support/settings";
import { runPipeline } from "./pipeline.ts";
import { serve, type Timeouts } from "./serve.ts";
import { STAGES } from "./stages/index.ts";

export type HandlerDeps = {
  readConfig: () => string;
  getVariable: (name: string) => string | null;
  fetch: typeof fetch;
  log: Logger;
  newId: () => string;
  now: () => number;
};

const CHAT_PATH = "/v1/chat/completions";
const TIMEOUT_VARIABLES = {
  headersMs: { name: "gateway_headers_timeout_ms", fallback: 12_000 },
  idleMs: { name: "gateway_idle_timeout_ms", fallback: 35_000 },
  totalMs: { name: "gateway_total_timeout_ms", fallback: 125_000 },
} as const;

type Settings = { config: RouterConfig; gatewayOrigin: string; timeouts: Timeouts };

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

// A missing or invalid config file, gateway origin or timeout is CONFIG_INVALID; any other
// failure (for example the host failing a variable lookup) propagates as INTERNAL_ERROR.
function loadSettings(deps: HandlerDeps): Settings | undefined {
  let text: string;
  try {
    text = deps.readConfig();
  } catch {
    return undefined;
  }
  try {
    const config = parseRouterConfig(text);
    const gatewayOrigin = parseOrigin(deps.getVariable("gateway_origin"));
    if (gatewayOrigin === undefined) return undefined;
    const read = (setting: { name: string; fallback: number }) =>
      readMilliseconds(deps.getVariable, setting.name, setting.fallback);
    const timeouts = {
      headersMs: read(TIMEOUT_VARIABLES.headersMs),
      idleMs: read(TIMEOUT_VARIABLES.idleMs),
      totalMs: read(TIMEOUT_VARIABLES.totalMs),
    };
    return { config, gatewayOrigin, timeouts };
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
  scope: RequestScope,
  deps: HandlerDeps,
): Promise<Response> {
  deps.log.info({ ...logBase(scope), event: "request_received" });
  const settings = loadSettings(deps);
  if (settings === undefined) return reject(scope, deps, "CONFIG_INVALID");

  const body = await readChatRequest(request);
  if (typeof body === "string") return reject(scope, deps, body);

  const result = await runPipeline(
    STAGES,
    { ...logBase(scope), tenantId: "anonymous", body },
    { config: settings.config },
  );
  if (!result.ok) return reject(scope, deps, result.reason);
  const decision = result.ctx.decision;
  if (decision === undefined) return reject(scope, deps, "INTERNAL_ERROR");

  deps.log.info({
    ...logBase(scope),
    event: "route_decided",
    tier: decision.tier,
    reason: decision.reason,
  });
  return serve(
    { ...scope, tier: decision.tier, reason: decision.reason, body },
    {
      gatewayOrigin: settings.gatewayOrigin,
      fetch: deps.fetch,
      timeouts: settings.timeouts,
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
