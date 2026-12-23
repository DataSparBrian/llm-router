// The classifier service (ADR 0021): POST /v1/classify runs the configured model checks on a
// sampled request's scanned texts and returns the flags raised. It sends text only to the model
// server, at most model.max_text_bytes of it, and never logs or returns text.
import {
  ASSERTION_HEADER,
  ClassifyRequestSchema,
  HEADER,
  MAX_CLASSIFY_BODY_BYTES,
  errorResponse,
  isValidRequestId,
  traceIdFromTraceparent,
  type AssertionFailure,
  type ClassifierConfig,
  type ClassifyResponse,
  type ErrorReason,
  type LogFields,
  type Logger,
} from "@llm-router/contracts";
import {
  checkAssertion,
  checkAssertionHeader,
  importHmacKey,
  sha256Base64url,
} from "@llm-router/auth/assertion";
import { readBodyText } from "@llm-router/spin-support/body";
import { askModel } from "./adapter.ts";
import { loadSettings } from "./settings.ts";

export type HandlerDeps = {
  config: ClassifierConfig; // validated at build time and embedded (ADR 0014)
  getVariable: (name: string) => string | null;
  fetch: typeof fetch;
  log: Logger;
  newId: () => string;
  now: () => number;
  monotonicMs: () => number;
};

const CLASSIFY_PATH = "/v1/classify";
const MODEL_RETRY_AFTER_S = 2;
const encoder = new TextEncoder();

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
  options: { allow?: string; retryAfterS?: number } = {},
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

function reply(scope: RequestScope, body: ClassifyResponse): Response {
  return Response.json(body, { headers: { [HEADER.requestId]: scope.requestId } });
}

async function classify(
  request: Request,
  scope: RequestScope,
  deps: HandlerDeps,
): Promise<Response> {
  const settings = loadSettings(deps.getVariable);
  if (settings === undefined) {
    await request.body?.cancel().catch(() => undefined);
    return reject(scope, deps, "CONFIG_INVALID");
  }
  const denied = (assertionFailure: AssertionFailure) =>
    reject(scope, deps, "ASSERTION_INVALID", {}, { assertionFailure });

  // The header's shape and timestamp before the body is read; the signature once its hash is known.
  const header = checkAssertionHeader(
    request.headers.get(ASSERTION_HEADER),
    Math.floor(deps.now() / 1000),
  );
  if (!header.ok) {
    await request.body?.cancel().catch(() => undefined);
    return denied(header.failure);
  }
  const text = await readBodyText(request, MAX_CLASSIFY_BODY_BYTES);
  if (!text.ok) {
    return reject(scope, deps, text.problem === "too_large" ? "BODY_TOO_LARGE" : "INVALID_REQUEST");
  }
  const url = new URL(request.url);
  const verdict = await checkAssertion(
    header.parsed,
    {
      method: request.method,
      pathAndQuery: url.pathname + url.search,
      requestId: request.headers.get(HEADER.requestId) ?? "",
      audience: settings.audience,
      region: settings.region,
      bodySha256: await sha256Base64url(encoder.encode(text.text)),
    },
    async (kid) => {
      const raw = settings.keys.get(kid);
      return raw === undefined ? undefined : importHmacKey(raw, "verify");
    },
  );
  if (!verdict.ok) return denied(verdict.failure);

  let value: unknown;
  try {
    value = JSON.parse(text.text);
  } catch {
    return reject(scope, deps, "INVALID_REQUEST");
  }
  const parsed = ClassifyRequestSchema.safeParse(value);
  if (!parsed.success) return reject(scope, deps, "INVALID_REQUEST");
  const tenant = parsed.data.tenant;
  const state = parsed.data.texts.join("\n");

  // Text over the limit is not sent to the model (plan, Task 2 interfaces).
  if (encoder.encode(state).length > deps.config.model.max_text_bytes) {
    deps.log.info({
      ...logBase(scope),
      tenant,
      event: "request_completed",
      status: 200,
      modelFailure: "incomplete",
      durationMs: deps.now() - scope.startedAt,
    });
    return reply(scope, { complete: false, flags: { dataClasses: [], safetyCategories: [] } });
  }

  const started = deps.monotonicMs();
  const result = await askModel(deps.config, state, {
    fetch: deps.fetch,
    origin: settings.modelOrigin,
    path: settings.modelPath,
  });
  const modelMs = Math.max(0, deps.monotonicMs() - started);
  if (!result.ok) {
    return reject(
      scope,
      deps,
      "MODEL_UNAVAILABLE",
      { retryAfterS: MODEL_RETRY_AFTER_S },
      { tenant, modelFailure: result.failure, modelMs },
    );
  }
  deps.log.info({
    ...logBase(scope),
    tenant,
    event: "request_completed",
    status: 200,
    modelMs,
    durationMs: deps.now() - scope.startedAt,
  });
  return reply(scope, { complete: true, flags: result.flags });
}

async function route(request: Request, scope: RequestScope, deps: HandlerDeps): Promise<Response> {
  const path = new URL(request.url).pathname;
  if (path === "/healthz") {
    if (request.method !== "GET")
      return reject(scope, deps, "METHOD_NOT_ALLOWED", { allow: "GET" });
    return Response.json({ status: "ok" });
  }
  if (path !== CLASSIFY_PATH) return reject(scope, deps, "NOT_FOUND");
  if (request.method !== "POST")
    return reject(scope, deps, "METHOD_NOT_ALLOWED", { allow: "POST" });
  deps.log.info({ ...logBase(scope), event: "request_received" });
  return classify(request, scope, deps);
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
