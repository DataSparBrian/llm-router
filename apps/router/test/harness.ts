// A whole router request in a unit test: a gateway, ledger, classifier and quota store that the test
// scripts, and everything the router logged or called.
import { compileDetectors } from "@llm-router/detect/detectors";
import { createLogger, errorBody, type RouterConfig } from "@llm-router/contracts";
import type { KeyStore } from "@llm-router/spin-support/key-store";
import { scripted, type Step } from "@llm-router/spin-support/testing";
import { expect, vi } from "vitest";
import type { HandlerDeps } from "../src/handler.ts";
import {
  AUTH_VARIABLES,
  CLASSIFIER_ORIGIN,
  FakeRedis,
  LEDGER_ORIGIN,
  MemoryStore,
  TOKEN,
  routerConfig,
  seededStore,
} from "./helpers.ts";

export const PROMPT = "SECRET-PROMPT-7f3a";
export const CHAT = "http://t-00000000000a.region-a.example.com/v1/chat/completions";
export const SSE_OK = [
  'data: {"choices":[{"delta":{"content":"mock-0 "}}]}\n\n',
  "data: [DONE]\n\n",
];
export const VALID = { messages: [{ role: "user", content: PROMPT }], stream: true };

export const gatewaySse = (steps: Step[] = SSE_OK) =>
  new Response(scripted(steps).stream, {
    status: 200,
    headers: { "content-type": "text/event-stream", "x-llm-router-reason": "FORWARDED" },
  });

export const gatewayError = (status: number, reason: string) =>
  new Response(JSON.stringify({ error: { code: reason, message: PROMPT } }), {
    status,
    headers: { "content-type": "application/json", "x-llm-router-reason": reason },
  });

export type FetchCall = { url: string; init: RequestInit };
export type LedgerCall = { path: string; body: Record<string, unknown>; headers: Headers };

// The region's ledger over HTTP: reserves answer `reserve` (in order, then reserved), settles 200.
export type LedgerAnswer = Record<string, unknown> | "connect" | "timeout" | "unavailable" | "auth";
export function ledgerResponse(answer: LedgerAnswer, status: number): Promise<Response> {
  if (answer === "connect") return Promise.reject(new TypeError("connection refused"));
  if (answer === "timeout") return new Promise(() => undefined);
  if (answer === "unavailable") return Promise.resolve(new Response("{}", { status: 503 }));
  if (answer === "auth") return Promise.resolve(new Response("{}", { status: 401 }));
  return Promise.resolve(Response.json(answer, { status }));
}

export function setup(
  options: {
    respond?: (url: string) => Promise<Response>;
    variables?: Record<string, string>;
    config?: RouterConfig;
    store?: () => KeyStore;
    redis?: FakeRedis;
    breakerStore?: MemoryStore;
    reserve?: LedgerAnswer[];
    settle?: LedgerAnswer;
    classify?: () => Promise<Response>;
    random?: () => number;
    now?: () => number;
  } = {},
) {
  const classifierCalls: FetchCall[] = [];
  const reserveAnswers = [...(options.reserve ?? [])];
  const ledgerCalls: LedgerCall[] = [];
  const lines: string[] = [];
  const redis = options.redis ?? new FakeRedis();
  const breakerStore = options.breakerStore ?? new MemoryStore();
  const calls: FetchCall[] = [];
  const variables: Record<string, string> = {
    ...AUTH_VARIABLES,
    ...(options.variables ?? {
      gateway_origin: "http://gateway.test:3001",
      gateway_headers_timeout_ms: "1000",
      gateway_idle_timeout_ms: "1000",
      gateway_total_timeout_ms: "1000",
    }),
  };
  const fetchStub = vi.fn((url: string | URL | Request, init?: RequestInit) => {
    const target = url instanceof Request ? url.url : url.toString();
    if (target.startsWith(CLASSIFIER_ORIGIN)) {
      classifierCalls.push({ url: target, init: init ?? {} });
      return options.classify
        ? options.classify()
        : Promise.resolve(
            Response.json({ complete: true, flags: { dataClasses: [], safetyCategories: [] } }),
          );
    }
    if (target.startsWith(LEDGER_ORIGIN)) {
      const path = target.slice(LEDGER_ORIGIN.length);
      const body = JSON.parse(new TextDecoder().decode(init?.body as Uint8Array)) as Record<
        string,
        unknown
      >;
      ledgerCalls.push({ path, body, headers: new Headers(init?.headers) });
      if (path.endsWith("/settle")) {
        return ledgerResponse(options.settle ?? { settledMicro: body.actualMicro }, 200);
      }
      return ledgerResponse(
        reserveAnswers.shift() ?? { outcome: "reserved", month: "2026-12" },
        201,
      );
    }
    calls.push({ url: target, init: init ?? {} });
    return options.respond ? options.respond(target) : Promise.resolve(gatewaySse());
  });
  const config = options.config ?? routerConfig();
  const deps: HandlerDeps = {
    config,
    detectors: compileDetectors(config),
    getVariable: vi.fn((name: string) =>
      Object.hasOwn(variables, name) ? (variables[name] ?? null) : null,
    ),
    fetch: fetchStub,
    log: createLogger((line) => lines.push(line)),
    newId: () => "generated-id-0001",
    now: options.now ?? (() => 0),
    openStore: options.store ?? seededStore,
    openBreakerStore: () => breakerStore,
    openRedis: redis.open,
    monotonicMs: () => 0,
    random: options.random ?? (() => 0),
  };
  const events = () => lines.map((line) => JSON.parse(line) as Record<string, unknown>);
  const reserves = () => ledgerCalls.filter((c) => c.path === "/v1/reservations");
  const settles = () => ledgerCalls.filter((c) => c.path.endsWith("/settle"));
  return {
    deps,
    calls,
    lines,
    events,
    fetchStub,
    redis,
    breakerStore,
    ledgerCalls,
    reserves,
    settles,
    classifierCalls,
  };
}

export const chat = (body: unknown, headers: Record<string, string> = {}) =>
  new Request(CHAT, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      authorization: `Bearer ${TOKEN}`,
      ...headers,
    },
    body: typeof body === "string" ? body : JSON.stringify(body),
  });

export async function expectError(response: Response, status: number, code: string) {
  expect(response.status).toBe(status);
  expect(response.headers.get("x-llm-router-reason")).toBe(code);
  expect(response.headers.get("x-request-id")).toBe("generated-id-0001");
  expect(response.headers.has("x-llm-router-tier")).toBe(false);
  const text = await response.text();
  expect(text).not.toContain(PROMPT);
  expect(JSON.parse(text)).toEqual(errorBody(code as never, "generated-id-0001"));
}
