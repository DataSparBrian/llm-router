// Splits one config file into a file per app, validating both before writing anything.
// Usage: node scripts/gen-config.ts [--region name] [--out directory] [source.yaml]
// With --region, the files hold only that region's tenants and clients (ADR 0031). Without it they
// hold every region's. With --out, they go to apps/<app>/config/ under that directory
// (scripts/build-regions.sh) instead of this repository's.
// Default source: config/local.yaml if it exists (untracked, real values), else config/example.yaml.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { parse, stringify } from "yaml";
import {
  ConfigError,
  parseClassifierConfig,
  parseGatewayConfig,
  parseIssuerConfig,
  parseRouterConfig,
  type GatewayConfig,
  type RouterConfig,
} from "../packages/contracts/src/config.ts";
import { adversarialTexts, patternTexts } from "../packages/contracts/src/detectors.ts";
import {
  buildRegions,
  checkRegions,
  issuerForRegions,
  routerForRegions,
} from "./config-regions.ts";

// A pattern may take at most this long on any adversarial text (M5 plan D8). Measured here, in
// Node, as the best of three runs; the router's runtime differs, so this is a guard against
// patterns that backtrack, not a latency figure (Task 7 measures the router).
export const PATTERN_LIMIT_MS = 2;

// Processor time, not time on the clock: on a busy machine the process is paused for several
// milliseconds at a time, and that says nothing about the pattern.
// The best of up to three runs; it stops at the first run within the limit, so a fast pattern
// costs one run and a slow one is not timed more than it needs to be.
function bestPatternMs(regex: RegExp, text: string, limitMs: number): number {
  let best = Number.POSITIVE_INFINITY;
  // A run more than ten times over the limit is not noise: stop there.
  for (let run = 0; run < 3 && (run === 0 || (best > limitMs && best <= limitMs * 10)); run += 1) {
    const start = process.cpuUsage();
    regex.test(text);
    const used = process.cpuUsage(start);
    best = Math.min(best, (used.user + used.system) / 1000);
  }
  return best;
}

// Refuses any tenant pattern that is slow on the fixed adversarial texts.
export function checkPatternTimes(config: RouterConfig, limitMs = PATTERN_LIMIT_MS): void {
  const texts = adversarialTexts();
  for (const [tenant, settings] of Object.entries(config.tenants)) {
    settings.detectors.forEach((detector, index) => {
      if (detector.pattern === undefined) return;
      const regex = new RegExp(detector.pattern, detector.ignore_case === true ? "iu" : "u");
      for (const text of [...texts, ...patternTexts(detector.pattern)]) {
        const ms = bestPatternMs(regex, text, limitMs);
        if (ms <= limitMs) continue;
        throw new ConfigError(
          `router.tenants.${tenant}.detectors[${String(index)}].pattern`,
          `takes ${ms.toFixed(1)} ms on a 64 KiB test text; the limit is ${String(limitMs)} ms`,
        );
      }
    });
  }
}

// The classifier section is optional; with the model check on, it must exist and every check must
// raise a class or category the router knows (ADR 0021).
function checkClassifier(
  yamlText: string,
  routerConfig: RouterConfig,
  document: Record<string, unknown>,
) {
  if (!Object.hasOwn(document, "classifier")) {
    if (routerConfig.classifier.enabled) {
      throw new ConfigError(
        "classifier",
        "section is missing but router.classifier.enabled is true",
      );
    }
    return undefined;
  }
  const classifierConfig = parseClassifierConfig(yamlText);
  classifierConfig.model.checks.forEach((check, index) => {
    const path = `classifier.model.checks[${String(index)}]`;
    if (
      check.flags_class !== undefined &&
      !Object.hasOwn(routerConfig.data_classes, check.flags_class)
    ) {
      throw new ConfigError(`${path}.flags_class`, `unknown data class "${check.flags_class}"`);
    }
    if (
      check.flags_category !== undefined &&
      !routerConfig.safety_categories.includes(check.flags_category)
    ) {
      throw new ConfigError(
        `${path}.flags_category`,
        `unknown safety category "${check.flags_category}"`,
      );
    }
  });
  if (routerConfig.classifier.enabled && classifierConfig.model.checks.length === 0) {
    throw new ConfigError(
      "classifier.model.checks",
      "router.classifier.enabled needs at least one check",
    );
  }
  return stringify({ classifier: document.classifier });
}

const root = new URL("../", import.meta.url);
const GATEWAY_MANIFEST = new URL("apps/gateway/spin.toml", root);

// The lines of one [section] of a Spin manifest, up to the next section.
function manifestSection(manifest: string, section: string): string[] {
  const lines = manifest.split("\n");
  const start = lines.indexOf(`[${section}]`);
  if (start === -1) return [];
  const rest = lines.slice(start + 1);
  const end = rest.findIndex((line) => line.startsWith("["));
  return end === -1 ? rest : rest.slice(0, end);
}

// Every variable a gateway tier names must reach the gateway, and its origin must be one the
// gateway may call (M7 plan D10). Without this check the tier's first request would fail instead.
function checkGatewayVariables(config: GatewayConfig, manifest: string): void {
  const declared = new Set(
    manifestSection(manifest, "component.gateway.variables").map((line) => line.split("=")[0]),
  );
  const component = manifestSection(manifest, "component.gateway").join("\n");
  for (const [tier, row] of Object.entries(config.tiers)) {
    for (const field of ["origin_variable", "api_key_variable"] as const) {
      const variable = row[field];
      if (variable === undefined || declared.has(variable)) continue;
      throw new ConfigError(
        `gateway.tiers.${tier}.${field}`,
        `"${variable}" is not a variable in apps/gateway/spin.toml`,
      );
    }
    if (!component.includes(`"{{ ${row.origin_variable} }}"`)) {
      throw new ConfigError(
        `gateway.tiers.${tier}.origin_variable`,
        `"${row.origin_variable}" is not in allowed_outbound_hosts in apps/gateway/spin.toml`,
      );
    }
  }
}

// The apps load separate files, so this is where the cross-file rules are enforced: every tier
// the router can choose must be one the gateway knows how to reach (ADR 0013), and the router
// must expect the issuer and audience the issuer actually puts in its tokens, a tenant's settings
// must name a tenant that exists (a typo would otherwise silently leave the defaults in force),
// a gateway tier may name only variables its manifest declares, tenant patterns must be fast on adversarial text, model checks must raise known flags,
// and tenants, clients and providers must fit the regions (config-regions.ts).
export function splitConfig(
  yamlText: string,
  gatewayManifest = readFileSync(GATEWAY_MANIFEST, "utf8"),
  region?: string,
): {
  router: string;
  gateway: string;
  issuer: string;
  classifier: string | undefined;
} {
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
  checkGatewayVariables(gatewayConfig, gatewayManifest);
  checkPatternTimes(routerConfig);
  const document = parse(yamlText) as Record<string, unknown>;
  const classifier = checkClassifier(yamlText, routerConfig, document);
  const building = buildRegions(yamlText, region);
  const configs = {
    router: routerConfig,
    gateway: gatewayConfig,
    issuer: issuerConfig,
    classifier: classifier === undefined ? undefined : parseClassifierConfig(classifier),
  };
  checkRegions(yamlText, configs, building);
  const router = document.router as Record<string, unknown>;
  const issuer = document.issuer as Record<string, unknown>;
  return {
    router: stringify({ router: routerForRegions(router, routerConfig, building) }),
    gateway: stringify({ gateway: document.gateway }),
    issuer: stringify({ issuer: issuerForRegions(issuer, issuerConfig, building) }),
    classifier,
  };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const { values, positionals } = parseArgs({
    options: { region: { type: "string" }, out: { type: "string" } },
    allowPositionals: true,
  });
  const local = new URL("config/local.yaml", root);
  const source =
    positionals[0] ??
    (existsSync(local)
      ? fileURLToPath(local)
      : fileURLToPath(new URL("config/example.yaml", root)));
  const { router, gateway, issuer, classifier } = splitConfig(
    readFileSync(source, "utf8"),
    undefined,
    values.region,
  );
  const header = `# Generated from ${source.replace(fileURLToPath(root), "")} by scripts/gen-config.ts. Do not edit.\n`;
  for (const [file, text] of [
    ["apps/router/config/router.yaml", router],
    ["apps/gateway/config/gateway.yaml", gateway],
    ["apps/issuer/config/issuer.yaml", issuer],
    ["apps/classifier/config/classifier.yaml", classifier],
  ] as const) {
    if (text === undefined) continue;
    const target = join(values.out ?? fileURLToPath(root), file);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, header + text);
    console.log(`wrote ${file}`);
  }
}
