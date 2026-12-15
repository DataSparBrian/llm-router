import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";

// Addresses of the stack started by scripts/stack-up.sh; same variables and defaults as
// scripts/stack-env.sh.
const env = (name: string, fallback: string) => process.env[name] ?? fallback;
const local = (port: string) => `http://127.0.0.1:${port}`;

export const ROOT = resolve(import.meta.dirname, "../..");
export const MOCK = local(env("MOCK_PORT", "8090"));
export const GATEWAY = local(env("GATEWAY_PORT", "3001"));
export const ROUTER = local(env("ROUTER_PORT", "3000"));
export const ROUTER_NO_GATEWAY = local(env("ROUTER_NO_GATEWAY_PORT", "3002"));
export const ROUTER_NO_COLLECTOR = local(env("ROUTER_NO_COLLECTOR_PORT", "3003"));
export const JAEGER = local(env("JAEGER_QUERY_PORT", "16686"));
const LOG_DIR = join(ROOT, env("STACK_DIR", ".stack"), "logs");

export const PROMPT_MARKER = "SECRET-PROMPT-7f3a";

export function readLog(app: string): string {
  return readFileSync(join(LOG_DIR, `${app}.log`), "utf8");
}

export function logLines(app: string): Record<string, unknown>[] {
  return readLog(app)
    .split("\n")
    .filter((line) => line.startsWith("{"))
    .map((line) => JSON.parse(line) as Record<string, unknown>);
}

export async function armFault(mode: string): Promise<void> {
  const response = await fetch(`${MOCK}/__control/next-fault`, {
    method: "POST",
    body: JSON.stringify({ mode }),
  });
  if (!response.ok) throw new Error(`could not arm ${mode}: ${String(response.status)}`);
}

export function chat(
  base: string,
  body: Record<string, unknown>,
  headers: Record<string, string> = {},
): Promise<Response> {
  return fetch(`${base}/v1/chat/completions`, {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify({ messages: [{ role: "user", content: PROMPT_MARKER }], ...body }),
  });
}

type JaegerTrace = {
  spans: unknown[];
  processes: Record<string, { serviceName: string }>;
};

// Polls Jaeger's query API until the trace exists, then returns the service names in it.
export async function servicesInTrace(traceId: string, timeoutMs: number): Promise<Set<string>> {
  const deadline = Date.now() + timeoutMs;
  let services = new Set<string>();
  while (Date.now() < deadline) {
    const response = await fetch(`${JAEGER}/api/traces/${traceId}`);
    if (response.ok) {
      const body = (await response.json()) as { data?: JaegerTrace[] };
      const trace = body.data?.[0];
      if (trace !== undefined) {
        services = new Set(Object.values(trace.processes).map((p) => p.serviceName));
        if (services.has("llm-router-edge") && services.has("llm-router-gateway")) return services;
      }
    }
    await new Promise((done) => setTimeout(done, 500));
  }
  return services;
}
