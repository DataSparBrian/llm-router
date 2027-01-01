// Helpers for tests against region-a's quota store (deploy/local/compose.yaml: redis and proxy).
// Commands run with redis-cli inside the redis container, so the tests need no Redis client
// package. Passwords travel in the REDISCLI_AUTH environment variable, never in arguments.
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";

export const ROOT = resolve(import.meta.dirname, "../..");
const COMPOSE = join(ROOT, "deploy", "local", "compose.yaml");
const env = (name: string, fallback: string) => process.env[name] ?? fallback;

export const PROXY_ADMIN = `http://127.0.0.1:${env("QUOTA_PROXY_ADMIN_PORT", "9901")}`;

export type QuotaPasswords = { proxy: string; redisRouter: string; redisAdmin: string };

export type Region = "region-a" | "region-b";

export function quotaPasswords(region: Region = "region-a"): QuotaPasswords {
  const file = join(ROOT, env("STACK_DIR", ".stack"), "keys", region, "quota.json");
  return JSON.parse(readFileSync(file, "utf8")) as QuotaPasswords;
}

// Runs one command per last argument through the proxy, all at the same time, and returns their
// one-line replies in no particular order. One shell in the container starts them together.
export function viaProxyAtOnce(args: readonly string[], lastArgs: readonly string[]): string[] {
  const script = `
count=$1; shift
for i in $(seq "$count"); do last="$last $1"; shift; done
for one in $last; do redis-cli --no-auth-warning -h proxy -p 6380 "$@" "$one" & done
wait`;
  const result = spawnSync(
    "docker",
    [
      ...["compose", "-f", COMPOSE, "exec", "-T", "-e", "REDISCLI_AUTH", "redis"],
      ...["sh", "-c", script, "sh", String(lastArgs.length), ...lastArgs, ...args],
    ],
    {
      encoding: "utf8",
      env: { ...process.env, REDISCLI_AUTH: quotaPasswords().proxy },
      timeout: 30_000,
    },
  );
  return result.stdout.trim().split("\n");
}

export type CliResult = { output: string; status: number | null };

// Where redis-cli connects from inside the redis container.
export type Target =
  | { via: "proxy"; password: string }
  | { via: "redis"; user: string; password: string }
  | { via: "redis-anonymous" };

export function cli(
  target: Target,
  args: readonly string[],
  region: Region = "region-a",
): CliResult {
  const connection =
    target.via === "proxy"
      ? ["-h", "proxy", "-p", "6380"]
      : target.via === "redis"
        ? ["--user", target.user]
        : [];
  const password = target.via === "redis-anonymous" ? undefined : target.password;
  const result = spawnSync(
    "docker",
    [
      "compose",
      "-f",
      COMPOSE,
      "exec",
      "-T",
      ...(password === undefined ? [] : ["-e", "REDISCLI_AUTH"]),
      region === "region-b" ? "redis-b" : "redis",
      "redis-cli",
      "--no-auth-warning",
      ...connection,
      ...args,
    ],
    {
      encoding: "utf8",
      env: { ...process.env, ...(password === undefined ? {} : { REDISCLI_AUTH: password }) },
      timeout: 10_000,
    },
  );
  return { output: `${result.stdout}${result.stderr}`.trim(), status: result.status };
}

// The router's view: through the proxy, with the router's proxy password.
export const viaProxy = (args: readonly string[]): CliResult =>
  cli({ via: "proxy", password: quotaPasswords().proxy }, args);

// Operator view: straight to Redis as the admin user (setup and inspection only).
export const asAdmin = (args: readonly string[], region: Region = "region-a"): CliResult =>
  cli({ via: "redis", user: "admin", password: quotaPasswords(region).redisAdmin }, args, region);
