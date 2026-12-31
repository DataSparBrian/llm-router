// The gateway app's only public entrance (ADR 0030). It passes every request on to the gateway
// component unchanged and checks the answer for credentials on its way back.
import {
  HEADER,
  MAX_REQUEST_BODY_BYTES,
  errorResponse,
  isValidRequestId,
  sseErrorEvent,
  traceIdFromTraceparent,
  type ErrorReason,
  type LogFields,
  type Logger,
} from "@llm-router/contracts";
import { checkComplete, checkStream } from "@llm-router/output-check/answer";
import type { Found } from "@llm-router/output-check/redact";
import { readBodyBytes } from "@llm-router/spin-support/body";
import { isEventStream } from "@llm-router/spin-support/sse";

// The gateway component, reached in memory (apps/gateway/spin.toml).
export const GATEWAY_ORIGIN = "http://gateway.spin.internal";

export type CheckDeps = { fetch: typeof fetch; log: Logger; newId: () => string };

type Scope = Pick<LogFields, "requestId" | "traceId" | "tier">;

const TIER_PATH = /^\/v1\/tiers\/([^/]+)\//u;

function scopeOf(request: Request, path: string, deps: CheckDeps): Scope {
  const inbound = request.headers.get(HEADER.requestId);
  const traceId = traceIdFromTraceparent(request.headers.get("traceparent"));
  const tier = TIER_PATH.exec(path)?.[1];
  return {
    requestId: inbound !== null && isValidRequestId(inbound) ? inbound : deps.newId(),
    ...(traceId === undefined ? {} : { traceId }),
    ...(tier === undefined ? {} : { tier }),
  };
}

function reject(scope: Scope, deps: CheckDeps, reason: ErrorReason): Response {
  const response = errorResponse(reason, scope.requestId);
  deps.log.error({ ...scope, event: "request_failed", reason, status: response.status });
  return response;
}

function logFound(scope: Scope, deps: CheckDeps, found: Found): void {
  for (const [credentialFormat, credentials] of found) {
    deps.log.warn({ ...scope, event: "output_redacted", credentialFormat, credentials });
  }
}

function checkedStream(answer: Response, scope: Scope, deps: CheckDeps): Response {
  if (answer.body === null) return reject(scope, deps, "INTERNAL_ERROR");
  const body = checkStream(answer.body, {
    errorEvent: sseErrorEvent("INTERNAL_ERROR", scope.requestId),
    onEnd: (found, failed) => {
      logFound(scope, deps, found);
      if (failed) {
        deps.log.error({
          ...scope,
          event: "request_failed",
          reason: "INTERNAL_ERROR",
          status: 200,
        });
      }
    },
  });
  return new Response(body, { status: answer.status, headers: answer.headers });
}

async function checkedComplete(answer: Response, scope: Scope, deps: CheckDeps): Promise<Response> {
  const result = checkComplete(await answer.text());
  if (result === undefined) return reject(scope, deps, "INTERNAL_ERROR");
  logFound(scope, deps, result.found);
  const headers = new Headers(answer.headers);
  headers.delete("content-length"); // the text may have changed
  return new Response(result.json, { status: answer.status, headers });
}

async function passThrough(
  request: Request,
  url: URL,
  scope: Scope,
  deps: CheckDeps,
): Promise<Response> {
  const body = await readBodyBytes(request, MAX_REQUEST_BODY_BYTES);
  if (body === "too_large") return reject(scope, deps, "BODY_TOO_LARGE");
  const answer = await deps.fetch(`${GATEWAY_ORIGIN}${url.pathname}${url.search}`, {
    method: request.method,
    headers: request.headers,
    ...(body.byteLength === 0 ? {} : { body }),
  });
  // Every error the gateway sends has a fixed text of our own.
  if (!answer.ok) return answer;
  return isEventStream(answer.headers.get("content-type"))
    ? checkedStream(answer, scope, deps)
    : checkedComplete(answer, scope, deps);
}

export async function handleCheck(request: Request, deps: CheckDeps): Promise<Response> {
  const url = new URL(request.url);
  const scope = scopeOf(request, url.pathname, deps);
  try {
    return await passThrough(request, url, scope, deps);
  } catch {
    return reject(scope, deps, "INTERNAL_ERROR");
  }
}
