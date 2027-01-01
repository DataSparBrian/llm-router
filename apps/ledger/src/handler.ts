// The ledger service (ADR 0019): one Spin app, two roles. Every route but /healthz needs an
// ADR 0016 assertion for its audience; the header is checked before the body is read, the
// signature once the body's hash is known, and only then is the body parsed.
import {
  ASSERTION_HEADER,
  BudgetRequestSchema,
  ExpireRequestSchema,
  GrantRequestSchema,
  GrantResponseSchema,
  HEADER,
  RESERVATION_KEY,
  ReserveRequestSchema,
  SettleRequestSchema,
  errorResponse,
  isValidRequestId,
  traceIdFromTraceparent,
  type AssertionFailure,
  type ErrorReason,
  type GrantRequest,
  type LedgerAudience,
  type LogFields,
  type Logger,
} from "@llm-router/contracts";
import {
  checkAssertion,
  checkAssertionHeader,
  importHmacKey,
  sha256Base64url,
} from "@llm-router/auth/assertion";
import { signedJson } from "@llm-router/auth/signed-request";
import { readBodyText } from "@llm-router/spin-support/body";
import { TIMED_OUT, withDeadline } from "@llm-router/spin-support/deadline";
import type { z } from "zod";
import { DbError, type GlobalDb, type RegionalDb } from "./db.ts";
import * as global from "./global.ts";
import type { Note, Outcome } from "./outcome.ts";
import * as regional from "./regional.ts";
import { loadSettings, type Keys, type RegionalSettings, type Settings } from "./settings.ts";

export type HandlerDeps = {
  getVariable: (name: string) => string | null;
  fetch: typeof fetch;
  log: Logger;
  newId: () => string;
  now: () => number;
  regionalDb: (address: string) => RegionalDb;
  globalDb: (address: string) => GlobalDb;
};

export const MAX_LEDGER_BODY_BYTES = 16_384;
const encoder = new TextEncoder();
const TENANT = /^[A-Za-z0-9._-]{1,64}$/;
const MONTH = /^[0-9]{4}-(0[1-9]|1[0-2])$/;

type Scope = { requestId: string; traceId?: string; startedAt: number };

type Call = {
  settings: Settings;
  kid: string; // the id of the key that signed the call
  params: string[]; // path captures, already checked
  query: URLSearchParams;
  body: unknown; // parsed by the route's schema
  scope: Scope;
  deps: HandlerDeps;
  note: (note: Note) => void;
};

type Route = {
  role: Settings["role"];
  method: "GET" | "POST" | "PUT";
  path: RegExp;
  audience: "caller" | "admin";
  schema?: z.ZodType;
  emptyBody?: "allowed"; // the body may be absent (parsed as {})
  run: (call: Call) => Promise<Outcome>;
};

const KEY_PART = RESERVATION_KEY.source.slice(1, -1);

const ROUTES: Route[] = [
  {
    role: "regional",
    method: "POST",
    path: /^\/v1\/reservations$/,
    audience: "caller",
    schema: ReserveRequestSchema,
    run: (call) =>
      regional.reserve(call.body as z.infer<typeof ReserveRequestSchema>, regionalDeps(call)),
  },
  {
    role: "regional",
    method: "POST",
    path: new RegExp(`^/v1/reservations/(${KEY_PART})/settle$`, "u"),
    audience: "caller",
    schema: SettleRequestSchema,
    run: (call) =>
      regional.settle(
        call.params[0] ?? "",
        call.body as z.infer<typeof SettleRequestSchema>,
        regionalDeps(call),
      ),
  },
  {
    role: "regional",
    method: "POST",
    path: /^\/v1\/admin\/expire$/,
    audience: "admin",
    schema: ExpireRequestSchema,
    emptyBody: "allowed",
    run: (call) =>
      regional.expire(call.body as z.infer<typeof ExpireRequestSchema>, regionalDeps(call)),
  },
  {
    role: "regional",
    method: "GET",
    path: /^\/v1\/admin\/spend\/([A-Za-z0-9._-]{1,64})$/,
    audience: "admin",
    run: (call) => regional.spend(call.params[0] ?? "", month(call), regionalDeps(call)),
  },
  {
    role: "global",
    method: "POST",
    path: /^\/v1\/leases\/grant$/,
    audience: "caller",
    schema: GrantRequestSchema,
    run: (call) => global.grant(call.body as GrantRequest, callerRegion(call), globalDeps(call)),
  },
  {
    role: "global",
    method: "PUT",
    path: /^\/v1\/admin\/budgets\/([A-Za-z0-9._-]{1,64})$/,
    audience: "admin",
    schema: BudgetRequestSchema,
    run: (call) =>
      global.setBudget(
        call.params[0] ?? "",
        call.body as z.infer<typeof BudgetRequestSchema>,
        globalDeps(call),
      ),
  },
  {
    role: "global",
    method: "GET",
    path: /^\/v1\/admin\/spend\/([A-Za-z0-9._-]{1,64})$/,
    audience: "admin",
    run: (call) => global.spend(call.params[0] ?? "", month(call), globalDeps(call)),
  },
];

function month(call: Call): string | null {
  return call.query.get("month");
}

function regionalDeps(call: Call): regional.RegionalDeps {
  const settings = call.settings as RegionalSettings;
  return {
    db: call.deps.regionalDb(settings.dbAddress),
    region: settings.region,
    grant: (request) => callGlobal(request, settings, call.scope, call.deps),
    note: call.note,
  };
}

function callerRegion(call: Call): string | undefined {
  const settings = call.settings;
  return settings.role === "global" ? settings.callerRegions.get(call.kid) : undefined;
}

function globalDeps(call: Call): global.GlobalDeps {
  const settings = call.settings;
  return {
    db: call.deps.globalDb(settings.dbAddress),
    sharePpm: settings.role === "global" ? settings.leaseChunkSharePpm : 0,
    note: call.note,
  };
}

// The regional ledger's call to the global ledger. global_timeout_ms counts from the arrival of the
// reserve, not from this call: the router is waiting too, and if it gave up first it would take the
// failure for this ledger's own (ADR 0033).
export async function callGlobal(
  request: GrantRequest,
  settings: RegionalSettings,
  scope: Scope,
  deps: HandlerDeps,
): Promise<regional.GrantResult> {
  const { origin, kid, key, timeoutMs } = settings.global;
  const leftMs = timeoutMs - (deps.now() - scope.startedAt);
  if (leftMs <= 0) return { ok: false, failure: "timeout" };
  const signer = {
    kid,
    key: await importHmacKey(key, "sign"),
    audience: "ledger-global",
    region: "global",
  };
  const path = "/v1/leases/grant";
  const init = await signedJson("POST", path, request, signer, scope.requestId, deps.now());
  const attempt = async () => {
    const response = await deps.fetch(`${origin}${path}`, init);
    return { status: response.status, text: await response.text() };
  };
  let answer: { status: number; text: string } | typeof TIMED_OUT;
  try {
    answer = await withDeadline(attempt(), leftMs);
  } catch {
    return { ok: false, failure: "connect" };
  }
  if (answer === TIMED_OUT) return { ok: false, failure: "timeout" };
  if (answer.status >= 500) return { ok: false, failure: "unavailable" };
  if (answer.status === 401) return { ok: false, failure: "auth" };
  if (answer.status === 409) return { ok: false, failure: "conflict" };
  if (answer.status !== 200) return { ok: false, failure: "contract" };
  try {
    return { ok: true, reply: GrantResponseSchema.parse(JSON.parse(answer.text)) };
  } catch {
    return { ok: false, failure: "contract" };
  }
}

function logBase(scope: Scope): Pick<LogFields, "requestId" | "traceId"> {
  return scope.traceId === undefined
    ? { requestId: scope.requestId }
    : { requestId: scope.requestId, traceId: scope.traceId };
}

function headers(scope: Scope): Record<string, string> {
  return { [HEADER.requestId]: scope.requestId };
}

function reject(
  scope: Scope,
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

function audienceOf(route: Route, settings: Settings): { name: LedgerAudience; keys: Keys } {
  if (route.audience === "admin") return { name: "ledger-admin", keys: settings.adminKeys };
  return {
    name: settings.role === "regional" ? "ledger" : "ledger-global",
    keys: settings.callerKeys,
  };
}

function parseBody(route: Route, text: string): { ok: true; value: unknown } | { ok: false } {
  if (route.schema === undefined) return text === "" ? { ok: true, value: {} } : { ok: false };
  let value: unknown = {};
  if (text !== "" || route.emptyBody !== "allowed") {
    try {
      value = JSON.parse(text);
    } catch {
      return { ok: false };
    }
  }
  const parsed = route.schema.safeParse(value);
  return parsed.success ? { ok: true, value: parsed.data } : { ok: false };
}

async function handle(
  request: Request,
  route: Route,
  params: string[],
  settings: Settings,
  scope: Scope,
  deps: HandlerDeps,
): Promise<Response> {
  const audience = audienceOf(route, settings);
  const denied = (assertionFailure: AssertionFailure) =>
    reject(scope, deps, "ASSERTION_INVALID", {}, { assertionFailure });
  const header = checkAssertionHeader(
    request.headers.get(ASSERTION_HEADER),
    Math.floor(deps.now() / 1000),
  );
  if (!header.ok) {
    await request.body?.cancel().catch(() => undefined);
    return denied(header.failure);
  }
  const text = await readBodyText(request, MAX_LEDGER_BODY_BYTES);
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
      audience: audience.name,
      region: settings.region,
      bodySha256: await sha256Base64url(encoder.encode(text.text)),
    },
    async (kid) => {
      const raw = audience.keys.get(kid);
      return raw === undefined ? undefined : importHmacKey(raw, "verify");
    },
  );
  if (!verdict.ok) return denied(verdict.failure);

  const body = parseBody(route, text.text);
  const monthParam = url.searchParams.get("month");
  if (!body.ok || (monthParam !== null && !MONTH.test(monthParam))) {
    return reject(scope, deps, "INVALID_REQUEST");
  }
  const notes: Note[] = [];
  let outcome: Outcome;
  try {
    outcome = await route.run({
      settings,
      kid: header.parsed.kid,
      params,
      query: url.searchParams,
      body: body.value,
      scope,
      deps,
      note: (note) => notes.push(note),
    });
  } catch (error) {
    if (error instanceof DbError && error.kind === "unavailable") {
      outcome = { error: "LEDGER_UNAVAILABLE", ledgerFailure: "unavailable" };
      notes.push({ event: "ledger_unavailable", ledgerFailure: "unavailable" });
    } else {
      throw error;
    }
  }
  const durationMs = deps.now() - scope.startedAt;
  for (const note of notes) {
    const line = { ...logBase(scope), ...note, durationMs };
    if (note.event === "ledger_unavailable") deps.log.error(line);
    else deps.log.info(line);
  }
  if ("error" in outcome) {
    const outage = outcome.error === "LEDGER_UNAVAILABLE" || outcome.error === "GRANT_UNAVAILABLE";
    const retry = outage ? { retryAfterS: 2 } : {};
    const { error, ...fields } = outcome;
    return reject(scope, deps, error, retry, fields);
  }
  deps.log.info({
    ...logBase(scope),
    event: "request_completed",
    status: outcome.status,
    durationMs,
  });
  if (outcome.status === 204) return new Response(null, { status: 204, headers: headers(scope) });
  return Response.json(outcome.body, { status: outcome.status, headers: headers(scope) });
}

async function route(request: Request, scope: Scope, deps: HandlerDeps): Promise<Response> {
  const path = new URL(request.url).pathname;
  if (path === "/healthz") {
    if (request.method !== "GET")
      return reject(scope, deps, "METHOD_NOT_ALLOWED", { allow: "GET" });
    return Response.json({ status: "ok" });
  }
  const settings = loadSettings(deps.getVariable);
  if (settings === undefined) return reject(scope, deps, "CONFIG_INVALID");
  const matches = ROUTES.filter((r) => r.role === settings.role && r.path.test(path));
  if (matches.length === 0) return reject(scope, deps, "NOT_FOUND");
  const chosen = matches.find((r) => r.method === request.method);
  if (chosen === undefined) {
    await request.body?.cancel().catch(() => undefined);
    return reject(scope, deps, "METHOD_NOT_ALLOWED", {
      allow: matches.map((r) => r.method).join(", "),
    });
  }
  const params = (chosen.path.exec(path) ?? []).slice(1);
  if (params.some((value) => !TENANT.test(value) && !RESERVATION_KEY.test(value))) {
    return reject(scope, deps, "INVALID_REQUEST");
  }
  return handle(request, chosen, params, settings, scope, deps);
}

export async function handleRequest(request: Request, deps: HandlerDeps): Promise<Response> {
  const inbound = request.headers.get(HEADER.requestId);
  const traceId = traceIdFromTraceparent(request.headers.get("traceparent"));
  const scope: Scope = {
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
