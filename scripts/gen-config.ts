// Splits one config file into a file per app, validating both before writing anything.
// Usage: node scripts/gen-config.ts [source.yaml]
// Default source: config/local.yaml if it exists (untracked, real values), else config/example.yaml.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { parse, stringify } from "yaml";
import {
  ConfigError,
  parseGatewayConfig,
  parseIssuerConfig,
  parseRouterConfig,
} from "../packages/contracts/src/config.ts";

const root = new URL("../", import.meta.url);

// The apps load separate files, so this is where the cross-file rules are enforced: every tier
// the router can choose must be one the gateway knows how to reach (ADR 0013), and the router
// must expect the issuer and audience the issuer actually puts in its tokens, and a tenant limit
// must name a tenant that exists (a typo would otherwise silently leave the default in force).
export function splitConfig(yamlText: string): { router: string; gateway: string; issuer: string } {
  const routerConfig = parseRouterConfig(yamlText);
  const gatewayConfig = parseGatewayConfig(yamlText);
  const issuerConfig = parseIssuerConfig(yamlText);
  if (routerConfig.auth.issuer_id !== issuerConfig.issuer_id) {
    throw new ConfigError("router.auth.issuer_id", "does not match issuer.issuer_id");
  }
  if (routerConfig.auth.audience !== issuerConfig.audience) {
    throw new ConfigError("router.auth.audience", "does not match issuer.audience");
  }
  const clientTenants = new Set(Object.values(issuerConfig.clients).map((c) => c.tenant));
  for (const tenant of Object.keys(routerConfig.tenants)) {
    if (!clientTenants.has(tenant)) {
      throw new ConfigError(`router.tenants.${tenant}`, "no issuer client belongs to this tenant");
    }
  }
  for (const tier of Object.keys(routerConfig.tiers)) {
    if (!Object.hasOwn(gatewayConfig.tiers, tier)) {
      throw new ConfigError(`gateway.tiers.${tier}`, "router tier is missing from the gateway");
    }
  }
  const document = parse(yamlText) as Record<string, unknown>;
  return {
    router: stringify({ router: document.router }),
    gateway: stringify({ gateway: document.gateway }),
    issuer: stringify({ issuer: document.issuer }),
  };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const local = new URL("config/local.yaml", root);
  const source =
    process.argv[2] ??
    (existsSync(local)
      ? fileURLToPath(local)
      : fileURLToPath(new URL("config/example.yaml", root)));
  const { router, gateway, issuer } = splitConfig(readFileSync(source, "utf8"));
  const header = `# Generated from ${source.replace(fileURLToPath(root), "")} by scripts/gen-config.ts. Do not edit.\n`;
  for (const [file, text] of [
    ["apps/router/config/router.yaml", router],
    ["apps/gateway/config/gateway.yaml", gateway],
    ["apps/issuer/config/issuer.yaml", issuer],
  ] as const) {
    const target = fileURLToPath(new URL(file, root));
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, header + text);
    console.log(`wrote ${file}`);
  }
}
