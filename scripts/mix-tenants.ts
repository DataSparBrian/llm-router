// Writes the load mix's tenants for tests/load/mix.k6.js, with the secrets and hostnames of the local
// stack, and gives each a budget (M10 plan, Task 3).
//   node scripts/mix-tenants.ts <file> <requests expected in the run>
// ONLY_TENANT=<tenant> leaves out all others.
import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { MIX_TENANTS, devHostLabel, type MixUse } from "./gen-keys.ts";

const AMPLE_MICRO = 1_000_000_000_000;
// A small-budget tenant's request reserves about 313 and costs 42 (1 KiB in, at most 200 tokens out).
// The global ledger hands out 0.01% of the allowance at a time (STACK_MIX in scripts/stack-env.sh):
// 100 of this, so such a tenant asks again every two or three requests. The others get one large slice.
const SMALL_MICRO = 1_000_000;
const USUAL_COST_MICRO = 42;

export function allowanceFor(use: MixUse, requests: number): number {
  if (use !== "small-budget") return AMPLE_MICRO;
  const own = Math.ceil(requests / MIX_TENANTS.length);
  return Math.max(SMALL_MICRO, 2 * own * USUAL_COST_MICRO);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const [file, requests] = process.argv.slice(2);
  if (file === undefined || !/^[0-9]+$/u.test(requests ?? "")) {
    console.error("usage: mix-tenants.ts <file> <requests expected in the run>");
    process.exit(2);
  }
  const root = new URL("../", import.meta.url);
  const secrets = JSON.parse(
    readFileSync(new URL(".stack/keys/clients.json", root), "utf8"),
  ) as Record<string, string>;
  const domain = process.env.HOST_DOMAIN ?? "example.com";
  const admin = (...args: string[]) =>
    JSON.parse(
      execFileSync("node", [fileURLToPath(new URL("ledger-admin.ts", import.meta.url)), ...args], {
        encoding: "utf8",
      }),
    ) as { grantedMicro: number };
  const only = process.env.ONLY_TENANT ?? "";
  const chosen = MIX_TENANTS.filter(({ tenant }) => only === "" || tenant === only);
  if (chosen.length === 0) throw new Error(`ONLY_TENANT ${only} is no tenant of the mix`);
  const tenants = chosen.map(({ tenant, region, use }) => {
    // On top of what earlier runs on this stack were granted.
    const granted = admin("spend", tenant).grantedMicro;
    const allowance =
      use === "small-budget" ? granted + allowanceFor(use, Number(requests)) : AMPLE_MICRO;
    admin("budget", tenant, String(allowance), "stop");
    const host = `${devHostLabel(tenant)}.${region}.${domain}`;
    return { tenant, region, use, host, secret: secrets[tenant] };
  });
  writeFileSync(file, JSON.stringify({ domain, tenants }), { mode: 0o600 });
}
