import { spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, writeFileSync } from "node:fs";
import { createServer as createHttpServer } from "node:http";
import { createServer, type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

export const ROOT = resolve(import.meta.dirname, "../..");

export async function freePort(): Promise<number> {
  return new Promise((done, fail) => {
    const server = createServer();
    server.once("error", fail);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      const port = typeof address === "object" && address !== null ? address.port : 0;
      server.close(() => {
        done(port);
      });
    });
  });
}

export type SpinApp = { url: string; logFile: string; stop(): Promise<void> };

// Each instance gets its own key-value files in a new temporary directory. Shared files let one
// test's state (an open breaker from a router whose classifier is unreachable) leak into another
// router, and into the next run, so results depended on order and timing.
function ownStores(runtimeConfig: string): string {
  const dir = mkdtempSync(join(tmpdir(), "llm-router-smoke-"));
  const text = readFileSync(runtimeConfig, "utf8").replaceAll('path = ".spin/', `path = "${dir}/`);
  const file = join(dir, "runtime-config.toml");
  writeFileSync(file, text);
  return file;
}

// Starts `spin up` for an already built app. Variables are passed as SPIN_VARIABLE_* so they
// never appear on a command line. Output goes to .stack/logs/<name>.log.
export async function startSpinApp(
  app: string,
  variables: Record<string, string>,
  name = app, // names the log file when one app runs twice
): Promise<SpinApp> {
  const appDir = join(ROOT, "apps", app);
  // The ledger has no build-time config: its settings are all deploy variables.
  for (const required of app === "ledger" ? ["dist"] : ["dist", "config"]) {
    if (!existsSync(join(appDir, required))) {
      throw new Error(`apps/${app}/${required} is missing: run npm run gen:config and the build`);
    }
  }
  const port = await freePort();
  const logDir = join(ROOT, ".stack", "logs");
  mkdirSync(logDir, { recursive: true });
  const logFile = join(logDir, `${name}-smoke.log`);
  const output = openSync(logFile, "w");
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const [name, value] of Object.entries(variables)) {
    env[`SPIN_VARIABLE_${name.toUpperCase()}`] = value;
  }
  const runtimeConfig = join(appDir, "runtime-config.toml");
  const args = ["up", "--from", appDir, "--listen", `127.0.0.1:${String(port)}`];
  if (existsSync(runtimeConfig)) args.push("--runtime-config-file", ownStores(runtimeConfig));
  const child: ChildProcess = spawn("spin", args, { env, stdio: ["ignore", output, output] });
  const url = `http://127.0.0.1:${String(port)}`;
  await waitForHealth(url, child);
  return {
    url,
    logFile,
    stop: () =>
      new Promise((done) => {
        if (child.exitCode !== null || child.signalCode !== null) {
          done();
          return;
        }
        child.once("exit", () => {
          done();
        });
        child.kill("SIGTERM");
      }),
  };
}

async function waitForHealth(url: string, child: ChildProcess): Promise<void> {
  const deadline = Date.now() + 60_000;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) throw new Error(`spin up exited with ${String(child.exitCode)}`);
    try {
      const response = await fetch(`${url}/healthz`);
      if (response.ok) return;
    } catch {
      // not listening yet
    }
    await new Promise((done) => setTimeout(done, 250));
  }
  child.kill("SIGTERM");
  throw new Error("spin app did not become healthy within 60 s");
}

// Dev key material from `npm run gen:dev`.
export function devKeys(file: string): Record<string, unknown> {
  return JSON.parse(readFileSync(join(ROOT, ".stack", "keys", file), "utf8")) as Record<
    string,
    unknown
  >;
}

export async function startIssuer(): Promise<SpinApp> {
  const signing = devKeys("region-a/signing.json") as { kid: string; privateJwk: object };
  return startSpinApp("issuer", {
    signing_key: JSON.stringify(signing.privateJwk),
    signing_kid: signing.kid,
  });
}

// A token for one of the dev clients, from a running issuer.
export async function devToken(issuerUrl: string, client = "dev-client-a"): Promise<string> {
  const secrets = devKeys("clients.json") as Record<string, string>;
  const response = await fetch(`${issuerUrl}/oauth/token`, {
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

export const GATEWAY_AUDIENCE = "llm-router-gateway";
export const REGION = "region-a";

// Router-to-gateway assertion settings from .stack/keys/region-a/assertion.json (ADR 0016): the gateway
// accepts every key there; the router signs with the first.
export function assertionVariables(app: "gateway" | "router"): Record<string, string> {
  const keys = Object.entries(devKeys("region-a/assertion.json") as Record<string, string>);
  const [kid, key] = keys[0] ?? ["", ""];
  const shared = { gateway_audience: GATEWAY_AUDIENCE, region: REGION };
  return app === "gateway"
    ? { ...shared, assertion_keys: keys.map(([id, raw]) => `${id}:${raw}`).join(",") }
    : { ...shared, assertion_kid: kid, assertion_key: key };
}

// Quota settings for a router with no quota store: nothing listens on port 1, so every call fails
// to connect and the router must fail open (ADR 0018). The password is a marker for log checks.
// Generated per run, so no secret-shaped literal is in the repository.
export const QUOTA_PASSWORD_MARKER = `SECRET-quota-${randomUUID()}`;
export const DEAD_QUOTA_VARIABLES = {
  quota_store_address: "redis://127.0.0.1:1",
  quota_store_password: QUOTA_PASSWORD_MARKER,
  site_id: "smoke",
  site_max_in_flight: "100",
};

// A stand-in for the region's ledger, for the router smoke tests: answers every reserve
// `reserved` and every settle, and records them with the time each answer was sent. It does not
// check assertions; the ledger's own smoke tests do.
export type FakeLedgerCall = { path: string; body: Record<string, unknown>; answeredAt: number };
export async function startFakeLedger(): Promise<{
  url: string;
  calls: FakeLedgerCall[];
  connections: () => number; // opened so far
  close: () => Promise<void>;
}> {
  const calls: FakeLedgerCall[] = [];
  let connections = 0;
  const server = createHttpServer((request, response) => {
    let text = "";
    request.on("data", (chunk: Buffer) => (text += chunk.toString()));
    request.on("end", () => {
      const path = request.url ?? "";
      const body = JSON.parse(text === "" ? "{}" : text) as Record<string, unknown>;
      const settle = path.endsWith("/settle");
      const reply = settle
        ? { settledMicro: body.actualMicro }
        : { outcome: "reserved", month: "2026-12" };
      response.writeHead(settle ? 200 : 201, { "content-type": "application/json" });
      response.end(JSON.stringify(reply));
      calls.push({ path, body, answeredAt: Date.now() });
    });
  });
  server.on("connection", () => {
    connections += 1;
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${String(port)}`,
    calls,
    connections: () => connections,
    close: () =>
      new Promise((resolve) =>
        server.close(() => {
          resolve();
        }),
      ),
  };
}

// The router's ledger settings: its signing key for audience `ledger`, from .stack/keys/region-a.
export function ledgerVariables(origin: string): Record<string, string> {
  const keys = devKeys("region-a/ledger.json") as Record<string, Record<string, string>>;
  const [kid, key] = Object.entries(keys.ledger ?? {})[0] ?? ["", ""];
  return { ledger_origin: origin, ledger_kid: kid, ledger_key: key };
}

// A stand-in for the region's classifier service (M5 Task 5), for the router smoke tests: answers
// every classify call after delayMs with the flags set, and records when each call arrived and was
// answered. It does not check assertions; the classifier's own smoke tests do.
export type FakeClassifierCall = {
  body: Record<string, unknown>;
  receivedAt: number;
  answeredAt: number;
};
export async function startFakeClassifier(): Promise<{
  url: string;
  calls: FakeClassifierCall[];
  set: (options: { delayMs?: number; dataClasses?: string[] }) => void;
  close: () => Promise<void>;
}> {
  const calls: FakeClassifierCall[] = [];
  let delayMs = 0;
  let dataClasses: string[] = [];
  const server = createHttpServer((request, response) => {
    const receivedAt = Date.now();
    let text = "";
    request.on("data", (chunk: Buffer) => (text += chunk.toString()));
    request.on("end", () => {
      setTimeout(() => {
        response.writeHead(200, { "content-type": "application/json" });
        response.end(
          JSON.stringify({ complete: true, flags: { dataClasses, safetyCategories: [] } }),
        );
        const body = JSON.parse(text === "" ? "{}" : text) as Record<string, unknown>;
        calls.push({ body, receivedAt, answeredAt: Date.now() });
      }, delayMs);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${String(port)}`,
    calls,
    set: (options) => {
      delayMs = options.delayMs ?? delayMs;
      dataClasses = options.dataClasses ?? dataClasses;
    },
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => {
          resolve();
        });
      }),
  };
}

export const CLASSIFIER_TIMEOUT_MS = 500;

export function classifierVariables(origin: string): Record<string, string> {
  const keys = devKeys("region-a/classifier.json") as Record<string, string>;
  const [kid, key] = Object.entries(keys)[0] ?? ["", ""];
  return {
    classifier_origin: origin,
    classifier_kid: kid,
    classifier_key: key,
    classifier_audience: "classifier",
    classifier_timeout_ms: String(CLASSIFIER_TIMEOUT_MS),
  };
}
