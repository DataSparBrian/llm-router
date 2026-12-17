import { spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, openSync, readFileSync } from "node:fs";
import { createServer } from "node:net";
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
  if (existsSync(runtimeConfig)) args.push("--runtime-config-file", runtimeConfig);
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
  const signing = devKeys("signing.json") as { kid: string; privateJwk: object };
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

// Router-to-gateway assertion settings from .stack/keys/assertion.json (ADR 0016): the gateway
// accepts every key there; the router signs with the first.
export function assertionVariables(app: "gateway" | "router"): Record<string, string> {
  const keys = Object.entries(devKeys("assertion.json") as Record<string, string>);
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
