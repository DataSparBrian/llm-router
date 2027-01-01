// Writes a copy of the dev config in which exactly <tenants> tenants carry the largest set of
// detectors; all others have a few. For scripts/startup-time.sh.
//   node scripts/startup-time.ts <config> <tenants> <new config>
import { readFileSync, writeFileSync } from "node:fs";
import { parse, stringify } from "yaml";
import { loadDetectors } from "./gen-keys.ts";

type Config = {
  router: {
    max_wasm_mb: number;
    tenants: Record<string, { detectors?: unknown }>;
  };
};
const [from = "", count = "", to = ""] = process.argv.slice(2);
const config = parse(readFileSync(from, "utf8"), { maxAliasCount: -1 }) as Config;
config.router.max_wasm_mb = 1000; // what the limit should be is the question
// Two tenants never have the same lists, and a build with equal ones comes out smaller.
const ownWords = (detectors: Record<string, unknown>[], n: number) =>
  detectors.map((detector) =>
    Array.isArray(detector.keywords)
      ? { ...detector, keywords: detector.keywords.map((word) => `own${String(n)}${String(word)}`) }
      : detector,
  );
let left = Number(count);
for (const [name, tenant] of Object.entries(config.router.tenants)) {
  const large = Array.isArray(tenant.detectors) && tenant.detectors.length > 10;
  // A tenant may have a class of its own only with a detector for it, so one is left.
  if (large) tenant.detectors = loadDetectors().slice(0, 1);
  if (left > 0 && /^(dev-tenant-load|mix-a)/u.test(name)) {
    tenant.detectors = ownWords(loadDetectors(), left);
    left -= 1;
  }
}
writeFileSync(to, stringify(config), { mode: 0o600 });
