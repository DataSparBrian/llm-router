// Splits one config file into a file per app, validating both before writing anything.
// Usage: node scripts/gen-config.ts [source.yaml]
// Default source: config/local.yaml if it exists (untracked, real values), else config/example.yaml.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { parse, stringify } from "yaml";
import { parseGatewayConfig, parseRouterConfig } from "../packages/contracts/src/config.ts";

const root = new URL("../", import.meta.url);

export function splitConfig(yamlText: string): { router: string; gateway: string } {
  const document = parse(yamlText) as Record<string, unknown>;
  const router = stringify({ router: document.router });
  const gateway = stringify({ gateway: document.gateway });
  parseRouterConfig(router);
  parseGatewayConfig(gateway);
  return { router, gateway };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const local = new URL("config/local.yaml", root);
  const source =
    process.argv[2] ??
    (existsSync(local)
      ? fileURLToPath(local)
      : fileURLToPath(new URL("config/example.yaml", root)));
  const { router, gateway } = splitConfig(readFileSync(source, "utf8"));
  const header = `# Generated from ${source.replace(fileURLToPath(root), "")} by scripts/gen-config.ts. Do not edit.\n`;
  for (const [file, text] of [
    ["apps/router/config/router.yaml", router],
    ["apps/gateway/config/gateway.yaml", gateway],
  ] as const) {
    const target = fileURLToPath(new URL(file, root));
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, header + text);
    console.log(`wrote ${file}`);
  }
}
