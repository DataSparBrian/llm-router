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
export const ISSUER = local(env("ISSUER_PORT", "3004"));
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

// Dev key material from `npm run gen:dev`.
export function devKeys(file: string): Record<string, unknown> {
  return JSON.parse(
    readFileSync(join(ROOT, env("STACK_DIR", ".stack"), "keys", file), "utf8"),
  ) as Record<string, unknown>;
}

const tokens = new Map<string, Promise<string>>();

// A token from the stack's issuer for one of the dev clients, fetched once per test file.
export function token(client = "dev-client-a"): Promise<string> {
  let pending = tokens.get(client);
  if (pending === undefined) {
    const secrets = devKeys("clients.json") as Record<string, string>;
    pending = fetch(`${ISSUER}/oauth/token`, {
      method: "POST",
      headers: {
        authorization: `Basic ${btoa(`${client}:${secrets[client] ?? ""}`)}`,
        "content-type": "application/x-www-form-urlencoded",
      },
      body: "grant_type=client_credentials",
    }).then(async (response) => {
      if (!response.ok) throw new Error(`token request failed: ${String(response.status)}`);
      return ((await response.json()) as { access_token: string }).access_token;
    });
    tokens.set(client, pending);
  }
  return pending;
}

// Sends a chat request with a valid token unless headers set authorization themselves.
export async function chat(
  base: string,
  body: Record<string, unknown>,
  headers: Record<string, string> = {},
): Promise<Response> {
  return fetch(`${base}/v1/chat/completions`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      authorization: `Bearer ${await token()}`,
      ...headers,
    },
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
