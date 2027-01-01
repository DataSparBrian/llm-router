// Operator commands for the budget ledgers (ADR 0019), signed with a ledger-admin key.
//   node scripts/ledger-admin.ts budget <tenant> <allowanceMicro> <stop|downgrade|overage> [capMicro]
//   node scripts/ledger-admin.ts spend <tenant> [global|region-a|region-b] [YYYY-MM]
//   node scripts/ledger-admin.ts expire <region-a|region-b> [maxRows]
// Ledgers: LEDGER_GLOBAL_ORIGIN, LEDGER_A_ORIGIN, LEDGER_B_ORIGIN (default: the local stack's
// ports from scripts/stack-env.sh). Key: LEDGER_ADMIN_KID and LEDGER_ADMIN_KEY, or else the first
// ledger-admin key in .stack/keys/<ledger>/ledger.json. Prints the ledger's JSON answer; exits 1 on an error.
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { importHmacKey, parseAssertionKey } from "../packages/auth/src/assertion.ts";
import { signedJson } from "../packages/auth/src/signed-request.ts";
import { BudgetRequestSchema } from "../packages/contracts/src/ledger.ts";

export type Ledger = "global" | "region-a" | "region-b";
export type Command = {
  ledger: Ledger;
  method: "GET" | "POST" | "PUT";
  path: string;
  body?: unknown;
};

const TENANT = /^[A-Za-z0-9._-]{1,64}$/;
const MONTH = /^[0-9]{4}-(0[1-9]|1[0-2])$/;
const LEDGERS: readonly string[] = ["global", "region-a", "region-b"];

function micro(text: string | undefined, what: string): number {
  if (text === undefined || !/^[0-9]{1,16}$/.test(text) || !Number.isSafeInteger(Number(text))) {
    throw new Error(`${what} must be a whole number of micro-units`);
  }
  return Number(text);
}

function tenant(text: string | undefined): string {
  if (text === undefined || !TENANT.test(text)) throw new Error("tenant must match [A-Za-z0-9._-]");
  return text;
}

// Turns command-line arguments into one ledger request. Throws with a usage message.
export function parseCommand(args: string[]): Command {
  const [name, ...rest] = args;
  if (name === "budget") {
    const [who, allowance, policy, cap] = rest;
    const body = BudgetRequestSchema.parse({
      allowanceMicro: micro(allowance, "allowance"),
      policy,
      ...(cap === undefined ? {} : { overageCapMicro: micro(cap, "cap") }),
    });
    return { ledger: "global", method: "PUT", path: `/v1/admin/budgets/${tenant(who)}`, body };
  }
  if (name === "spend") {
    const [who, ledger = "global", month] = rest;
    if (!LEDGERS.includes(ledger)) throw new Error("ledger must be global, region-a or region-b");
    if (month !== undefined && !MONTH.test(month)) throw new Error("month must be YYYY-MM");
    const query = month === undefined ? "" : `?month=${month}`;
    return {
      ledger: ledger as Ledger,
      method: "GET",
      path: `/v1/admin/spend/${tenant(who)}${query}`,
    };
  }
  if (name === "expire") {
    const [ledger, maxRows] = rest;
    if (ledger !== "region-a" && ledger !== "region-b") {
      throw new Error("expire runs on a regional ledger: region-a or region-b");
    }
    const body = maxRows === undefined ? {} : { maxRows: micro(maxRows, "maxRows") };
    return { ledger, method: "POST", path: "/v1/admin/expire", body };
  }
  throw new Error("usage: ledger-admin.ts budget|spend|expire ... (see the header of this file)");
}

const ORIGINS: Record<Ledger, [originVariable: string, portVariable: string, port: string]> = {
  global: ["LEDGER_GLOBAL_ORIGIN", "LEDGER_GLOBAL_PORT", "3008"],
  "region-a": ["LEDGER_A_ORIGIN", "LEDGER_A_PORT", "3006"],
  "region-b": ["LEDGER_B_ORIGIN", "LEDGER_B_PORT", "3007"],
};

export function origin(ledger: Ledger, env: NodeJS.ProcessEnv): string {
  const [originVariable, portVariable, port] = ORIGINS[ledger];
  return env[originVariable] ?? `http://127.0.0.1:${env[portVariable] ?? port}`;
}

function adminKey(
  ledger: Ledger,
  env: NodeJS.ProcessEnv,
): { kid: string; raw: Uint8Array<ArrayBuffer> } {
  let kid = env.LEDGER_ADMIN_KID ?? null;
  let key = env.LEDGER_ADMIN_KEY ?? null;
  if (kid === null || key === null) {
    const file = new URL(
      `../${env.STACK_DIR ?? ".stack"}/keys/${ledger}/ledger.json`,
      import.meta.url,
    );
    const keys = JSON.parse(readFileSync(file, "utf8")) as Record<string, Record<string, string>>;
    const first = Object.entries(keys["ledger-admin"] ?? {})[0];
    kid = first?.[0] ?? null;
    key = first?.[1] ?? null;
  }
  const parsed = parseAssertionKey(kid, key);
  if (parsed === undefined) throw new Error("no valid ledger-admin key");
  return parsed;
}

export async function run(command: Command, env: NodeJS.ProcessEnv): Promise<Response> {
  const { kid, raw } = adminKey(command.ledger, env);
  const signer = {
    kid,
    key: await importHmacKey(raw, "sign"),
    audience: "ledger-admin",
    region: command.ledger,
  };
  const init = await signedJson(
    command.method,
    command.path,
    command.body,
    signer,
    randomUUID(),
    Date.now(),
  );
  return fetch(`${origin(command.ledger, env)}${command.path}`, {
    ...init,
    signal: AbortSignal.timeout(5000),
  });
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  try {
    const response = await run(parseCommand(process.argv.slice(2)), process.env);
    const text = await response.text();
    console.log(text === "" ? JSON.stringify({ status: response.status }) : text);
    if (!response.ok) process.exitCode = 1;
  } catch (error) {
    console.error(error instanceof Error ? error.message : "failed");
    process.exitCode = 1;
  }
}
