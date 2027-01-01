import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { importHmacKey, signAssertion } from "@llm-router/auth/assertion";
import { signToken } from "@llm-router/auth/jws";
import { parseRouterConfig } from "@llm-router/contracts";
import { routerFetch } from "../support/router-fetch.ts";

// Addresses of the stack started by scripts/stack-up.sh; same variables and defaults as
// scripts/stack-env.sh.
const env = (name: string, fallback: string) => process.env[name] ?? fallback;
const local = (port: string) => `http://127.0.0.1:${port}`;

export const ROOT = resolve(import.meta.dirname, "../..");
export const MOCK = local(env("MOCK_PORT", "8090")); // region-a's provider, as every name without B
export const MOCK_B = local(env("MOCK_B_PORT", "8095"));
export const GATEWAY = local(env("GATEWAY_PORT", "3001"));
export const GATEWAY_PROVIDER = local(env("GATEWAY_PROVIDER_PORT", "3016"));
export const ROUTER = local(env("ROUTER_PORT", "3000"));
export const ROUTER_NO_GATEWAY = local(env("ROUTER_NO_GATEWAY_PORT", "3002"));
export const ROUTER_NO_COLLECTOR = local(env("ROUTER_NO_COLLECTOR_PORT", "3003"));
export const JAEGER = local(env("JAEGER_QUERY_PORT", "16686"));
export const JAEGER_B = local(env("JAEGER_QUERY_B_PORT", "16687"));
export const ISSUER = local(env("ISSUER_PORT", "3004")); // region-a's
export const ISSUER_B = local(env("ISSUER_B_PORT", "3017"));
export const ROUTER_NO_ISSUER = local(env("ROUTER_NO_ISSUER_PORT", "3005"));
export const METRICS = local(env("METRICS_PORT", "8889"));
export const METRICS_B = local(env("METRICS_B_PORT", "8890"));
export const ROUTER_NO_LEDGER = local(env("ROUTER_NO_LEDGER_PORT", "3009"));
export const ROUTER_B = local(env("ROUTER_B_PORT", "3010"));
export const ROUTER_DECIDE = local(env("ROUTER_DECIDE_PORT", "3014"));
export const ROUTER_PROVIDER = local(env("ROUTER_PROVIDER_PORT", "3015"));
export const KEY_CACHE_FRESH_S = Number(env("KEY_CACHE_FRESH_S", "2"));
export const STACK_DIR = join(ROOT, env("STACK_DIR", ".stack"));
const LOG_DIR = join(STACK_DIR, "logs");

export const PROMPT_MARKER = "SECRET-PROMPT-7f3a";

export function readLog(app: string): string {
  return readFileSync(join(LOG_DIR, `${app}.log`), "utf8");
}

// Spin can write two instances' lines without a newline between them under load, so a line is
// split again where one object ends and the next begins.
export function logLines(app: string): Record<string, unknown>[] {
  return readLog(app)
    .split("\n")
    .filter((line) => line.startsWith("{"))
    .flatMap((line) => line.split(/(?<=\})(?=\{"time":)/u))
    .map((line) => JSON.parse(line) as Record<string, unknown>);
}

export async function armFault(mode: string): Promise<void> {
  const response = await fetch(`${MOCK}/__control/next-fault`, {
    method: "POST",
    body: JSON.stringify({ mode }),
  });
  if (!response.ok) throw new Error(`could not arm ${mode}: ${String(response.status)}`);
}

// Dev key material from `npm run gen:dev`, for example "region-a/signing.json".
export function devKeys(file: string): Record<string, unknown> {
  return JSON.parse(
    readFileSync(join(ROOT, env("STACK_DIR", ".stack"), "keys", file), "utf8"),
  ) as Record<string, unknown>;
}

// A new token for one of the dev clients, from the issuer of its region.
export async function requestToken(client = "dev-client-a"): Promise<string> {
  const secrets = devKeys("clients.json") as Record<string, string>;
  const issuer = client === "dev-client-b" ? ISSUER_B : ISSUER;
  const response = await fetch(`${issuer}/oauth/token`, {
    method: "POST",
    headers: {
      authorization: `Basic ${btoa(`${client}:${secrets[client] ?? ""}`)}`,
      "content-type": "application/x-www-form-urlencoded",
    },
    body: "grant_type=client_credentials",
  });
  if (!response.ok) throw new Error(`token request failed: ${String(response.status)}`);
  return ((await response.json()) as { access_token: string }).access_token;
}

const tokens = new Map<string, Promise<string>>();

// The same, fetched once per test file.
export function token(client = "dev-client-a"): Promise<string> {
  let pending = tokens.get(client);
  if (pending === undefined) {
    pending = requestToken(client);
    tokens.set(client, pending);
  }
  return pending;
}

type SigningKeyFile = { kid: string; privateJwk: JsonWebKey; publicJwk: JsonWebKey };

// Signs a token directly with a key file from .stack/keys (or any Ed25519 private JWK), for
// tokens the issuer would never hand out: expired ones, or ones signed with an unpublished key.
export async function signedToken(
  signer: { kid: string; privateJwk: JsonWebKey },
  claims: { iat?: number; exp?: number; tenant?: string; region?: string } = {},
): Promise<string> {
  // The issuer and audience the router was built with (gen-config writes this file).
  const { auth } = parseRouterConfig(
    readFileSync(join(ROOT, "apps", "router", "config", "router.yaml"), "utf8"),
  );
  const nowS = Math.floor(Date.now() / 1000);
  const key = await crypto.subtle.importKey("jwk", signer.privateJwk, "Ed25519", false, ["sign"]);
  return signToken(
    {
      iss: auth.issuer_id,
      aud: auth.audience,
      sub: "dev-client-a",
      tenant: claims.tenant ?? "dev-tenant-a",
      scope: "chat",
      region: claims.region ?? env("REGION", "region-a"),
      iat: claims.iat ?? nowS,
      exp: claims.exp ?? nowS + 300,
      jti: randomUUID(),
    },
    signer.kid,
    key,
  );
}

export const signingKeyFile = (file: "signing.json" | "next.json", region = "region-a") =>
  devKeys(`${region}/${file}`) as SigningKeyFile;

export function kidOf(token: string): string {
  const header = token.split(".")[0] ?? "";
  return (JSON.parse(Buffer.from(header, "base64url").toString("utf8")) as { kid: string }).kid;
}

// Runs scripts/ledger-admin.ts with the stack's ports and returns its JSON answer.
export function ledgerAdmin(...args: string[]): Record<string, unknown> {
  const output = execFileSync("node", [join(ROOT, "scripts", "ledger-admin.ts"), ...args], {
    cwd: ROOT,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
  return JSON.parse(output) as Record<string, unknown>;
}

// Runs scripts/ledger.sh (a drill or a repair).
export function ledgerDrill(...args: string[]): void {
  execFileSync(join(ROOT, "scripts", "ledger.sh"), args, { cwd: ROOT, stdio: "pipe" });
}

// Runs scripts/issuer.sh (stop, or start with a signer and an optional publish-next).
export function issuer(...args: string[]): void {
  execFileSync(join(ROOT, "scripts", "issuer.sh"), args, { stdio: "pipe" });
}

// Retries until check returns true or the time runs out; returns whether it succeeded.
export async function eventually(check: () => Promise<boolean>, timeoutMs: number) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await check()) return true;
    await new Promise((done) => setTimeout(done, 1000));
  }
  return false;
}

// Sends a chat request with a valid token unless headers set authorization themselves.
export async function chat(
  base: string,
  body: Record<string, unknown>,
  headers: Record<string, string> = {},
): Promise<Response> {
  return routerFetch(`${base}/v1/chat/completions`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      authorization: `Bearer ${await token()}`,
      ...headers,
    },
    body: JSON.stringify({ messages: [{ role: "user", content: PROMPT_MARKER }], ...body }),
  });
}

// Call before a burst of requests. The test profile lets the signing keys expire after 45 s; when
// they do, one request fetches them again and any others at that moment get 503 (ADR 0017). Keys
// older than 30 s are refreshed by this request, so the burst has at least 15 s. Each region has keys of its own.
export async function warmKeys(): Promise<void> {
  const regionB = { authorization: `Bearer ${await requestToken("dev-client-b")}` };
  const responses = await Promise.all([chat(ROUTER, {}), chat(ROUTER_B, {}, regionB)]);
  for (const response of responses) await response.text();
}

type JaegerTrace = {
  spans: unknown[];
  processes: Record<string, { serviceName: string }>;
};

// Polls Jaeger's query API until the trace holds spans from every expected service (or the time
// runs out), then returns the service names in it.
export async function servicesInTrace(
  traceId: string,
  timeoutMs: number,
  expected: readonly string[],
  jaeger = JAEGER,
): Promise<Set<string>> {
  const deadline = Date.now() + timeoutMs;
  let services = new Set<string>();
  while (Date.now() < deadline) {
    const response = await fetch(`${jaeger}/api/traces/${traceId}`);
    if (response.ok) {
      const body = (await response.json()) as { data?: JaegerTrace[] };
      const trace = body.data?.[0];
      if (trace !== undefined) {
        services = new Set(Object.values(trace.processes).map((p) => p.serviceName));
        if (expected.every((name) => services.has(name))) return services;
      }
    }
    await new Promise((done) => setTimeout(done, 500));
  }
  return services;
}

// The sum of a Prometheus series over every label set that has all the given labels, read from
// the Collector's endpoint (deploy/local/otel-collector.yaml). 0 if the series is absent.
export async function metricValue(name: string, labels: Record<string, string> = {}) {
  const text = await (await fetch(`${METRICS}/metrics`)).text();
  let total = 0;
  for (const line of text.split("\n")) {
    if (!line.startsWith(`${name}{`) && !line.startsWith(`${name} `)) continue;
    if (!Object.entries(labels).every(([key, value]) => line.includes(`${key}="${value}"`)))
      continue;
    total += Number(line.slice(line.lastIndexOf(" ") + 1));
  }
  return total;
}

// Every line of region A's metrics that comes from its edge.
export async function edgeMetrics(): Promise<string> {
  const text = await (await fetch(`${METRICS}/metrics`)).text();
  return text
    .split("\n")
    .filter((line) => line.startsWith("llm_router_edge_"))
    .join("\n");
}

// Drills on region-a's classifier service (scripts/classifier.sh).
export function classifierDrill(...args: string[]): void {
  execFileSync(join(ROOT, "scripts", "classifier.sh"), args, { cwd: ROOT, stdio: "pipe" });
}

// Makes every request for one model fail with this status; 0 clears it. The gateway sends a tier's
// own model name, so this fails one tier.
export async function failModel(model: string, status: number): Promise<void> {
  const response = await fetch(`${MOCK}/__control/model-fault`, {
    method: "POST",
    body: JSON.stringify({ model, status }),
  });
  if (!response.ok) throw new Error(`could not set a fault on ${model}`);
}

// Runs work while a router's breaker store cannot be read or written: its one table is renamed.
export async function withoutBreakerStore(app: string, work: () => Promise<void>): Promise<void> {
  const file = join(STACK_DIR, `${app}-breaker.db`);
  const rename = (from: string, to: string) => {
    const db = new DatabaseSync(file);
    db.exec(`ALTER TABLE ${from} RENAME TO ${to}`);
    db.close();
  };
  rename("spin_key_value", "spin_key_value_away");
  try {
    await work();
  } finally {
    rename("spin_key_value_away", "spin_key_value");
  }
}

// The mock provider's chat requests by model name, which the gateway sets per tier.
export async function requestsByModel(mock = MOCK): Promise<Record<string, number>> {
  const stats = (await (await fetch(`${mock}/__control/stats`)).json()) as {
    by_model: Record<string, number>;
  };
  return stats.by_model;
}

// Headers of a call to region-a's gateway, signed as its routers sign.
export async function gatewayHeaders(
  path: string,
  body: string,
  requestId: string,
): Promise<Record<string, string>> {
  const keys = devKeys("region-a/assertion.json") as Record<string, string>;
  const [kid, key] = Object.entries(keys)[0] ?? ["", ""];
  const claims = {
    method: "POST",
    pathAndQuery: path,
    requestId,
    audience: process.env.GATEWAY_AUDIENCE ?? "llm-router-gateway",
    region: process.env.REGION ?? "region-a",
    bodySha256: createHash("sha256").update(body).digest("base64url"),
  };
  const hmac = await importHmacKey(new Uint8Array(Buffer.from(key, "base64url")), "sign");
  return {
    "content-type": "application/json",
    "x-request-id": requestId,
    "x-llm-router-assertion": await signAssertion(claims, kid, hmac, Math.floor(Date.now() / 1000)),
  };
}
