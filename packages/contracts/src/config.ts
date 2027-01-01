import { parse } from "yaml";
import { z } from "zod";
import { JwkSchema, MAX_JWKS_KEYS, MAX_TOKEN_LIFETIME_S } from "./auth.ts";
import { MAX_MESSAGES, MAX_REQUEST_BODY_BYTES, MAX_TOKENS_CAP } from "./chat.ts";
import {
  DEFAULT_RESERVE_OVERHEAD_TOKENS,
  MAX_PRICE_MICRO,
  MAX_RESERVE_OVERHEAD_TOKENS,
  TOKENS_PER_MESSAGE,
  worstCaseMicro,
} from "./ledger.ts";
import { LANES } from "./quota.ts";
import { HOST_LABEL, REGION_NAME, WRONG_REGION_ACTIONS } from "./regions.ts";
import { ADAPTERS, EFFORTS, UNSUPPORTED_FIELD_RULES } from "./provider.ts";
import { MAX_TIERS, PREFER_RULES, WHEN_FULL_POLICIES } from "./decide.ts";
import {
  DEFAULT_MAX_SCAN_BYTES,
  DEFAULT_MODEL_MAX_TEXT_BYTES,
  DEFAULT_MODEL_TIMEOUT_MS,
  DEFAULT_SCAN_DEADLINE_MS,
  SAFETY_ACTIONS,
} from "./classifier.ts";
import {
  DetectorSchema,
  MAX_DETECTORS_PER_TENANT,
  MAX_PATTERNS_PER_TENANT,
  MAX_PHRASES_PER_FIRST_WORD,
  phraseWords,
} from "./detectors.ts";

export class ConfigError extends Error {
  readonly path: string;

  constructor(path: string, message: string) {
    super(`${path}: ${message}`);
    this.name = "ConfigError";
    this.path = path;
  }
}

const name = z.string().regex(/^[a-z][a-z0-9_]*$/);

const has = (record: object, key: string): boolean => Object.hasOwn(record, key);

const identifier = z.string().regex(/^[A-Za-z0-9._-]{1,64}$/);
// The regions something exists in, each named once (ADR 0031). gen-config checks the names.
const regionName = z.string().regex(REGION_NAME);
const regionList = z
  .array(regionName)
  .min(1)
  .refine((regions) => new Set(regions).size === regions.length, {
    error: "a region is listed twice",
  });
const scopeName = z.string().regex(/^[a-z0-9:_-]{1,32}$/);

// Who issues tokens and for whom. Shared by the issuer and the router; gen-config checks they match.
const AuthIdentitySchema = z.strictObject({ issuer_id: identifier, audience: identifier });

// Quota limits (M3, ADR 0018). Build-time config: a change is a rebuild and redeploy (ADR 0014).
// Site settings (site id, site in-flight capacity) are deploy variables, not config.
const perMinute = z.int().positive();
const QuotasSchema = z.strictObject({
  default: z.strictObject({
    requests_per_minute: perMinute,
    tokens_per_minute: perMinute,
    // A tenant's in-flight cap as a share of the site's capacity.
    max_in_flight_share: z.number().gt(0).lte(1),
  }),
  // Output tokens charged, and set as max_completion_tokens, when a request sets no limit.
  default_output_tokens: z.int().positive(),
  // Lanes refused 503 QUOTA_UNAVAILABLE when the quota store fails or the breaker is open; other
  // lanes are admitted without limits (ADR 0018, amendment 1). Every lane listed = fail closed.
  refuse_on_store_failure: z.array(z.enum(LANES)).default(["flex", "batch"]),
});
// Prices (M4 plan D5): micro-units per million tokens; both 0 is a free tier, which never calls the
// budget ledger. reserve_overhead_tokens covers what a provider's chat template adds to the input.
const price = z.int().min(0).max(MAX_PRICE_MICRO).default(0);
// capability (M6 plan D5): a rank, higher is more capable, unique across tiers. decide ranks by it
// for complex requests, a downgrade picks the most capable tier that fits, and min_tier compares
// with it.
const TierSchema = z.strictObject({
  price_in: price,
  price_out: price,
  capability: z.int().positive(),
  reserve_overhead_tokens: z
    .int()
    .min(0)
    .max(MAX_RESERVE_OVERHEAD_TOKENS)
    .default(DEFAULT_RESERVE_OVERHEAD_TOKENS),
});

// The largest input estimate any accepted request can produce: every body byte as a token, the
// most messages, and the tier's overhead.
export function largestInputTokens(overheadTokens: number): number {
  return MAX_REQUEST_BODY_BYTES + MAX_MESSAGES * TOKENS_PER_MESSAGE + overheadTokens;
}

// Per-tenant settings: quota overrides (M3) and screening (M5, ADR 0020).
// host_label and regions say where the tenant is served and under which name (ADR 0031). They are
// optional here because an app reads only its own part; gen-config refuses a source without them,
// and the router refuses every request of a tenant without a label.
const TenantSchema = z.strictObject({
  host_label: z
    .string()
    .regex(HOST_LABEL, { error: 'must be "t-" and 12 random characters from 0-9 and a-f' })
    .optional(),
  regions: regionList.optional(),
  requests_per_minute: perMinute.optional(),
  tokens_per_minute: perMinute.optional(),
  // The class for text no detector matches (plan D2). Not set: fallback_data_class.
  baseline_data_class: name.optional(),
  safety_action: z.enum(SAFETY_ACTIONS).default("flag"),
  detectors: z.array(DetectorSchema).max(MAX_DETECTORS_PER_TENANT).default([]),
  // decide (M6, ADR 0024). prefer replaces the complexity rule for this tenant; min_tier removes
  // every tier less capable; when_full: cheaper lets a request whose chosen tier is full move to a
  // tier no costlier (plan D3).
  prefer: z.union([z.enum(PREFER_RULES), z.array(name).min(1).max(MAX_TIERS)]).optional(),
  min_tier: name.optional(),
  when_full: z.enum(WHEN_FULL_POLICIES).default("refuse"),
  // A request field the chosen provider refuses, such as temperature (M7, ADR 0027): left out and
  // named in x-llm-router-dropped, or the request is refused 400 before the call.
  unsupported_fields: z.enum(UNSUPPORTED_FIELD_RULES).default("drop"),
});

// Screening limits (plan D6, D10) and the optional model check (plan D7).
const MAX_SCAN_BYTES_LIMIT = 1_048_576;

export const RouterConfigSchema = z
  .strictObject({
    tiers: z.record(name, TierSchema),
    data_classes: z.record(name, z.array(name)),
    fallback_data_class: name,
    auth: AuthIdentitySchema,
    quotas: QuotasSchema,
    // Per-tenant overrides of quotas.default, looked up with Object.hasOwn.
    tenants: z.record(identifier, TenantSchema).default({}),
    // Text over this many UTF-8 bytes, all scanned strings together, is not scanned.
    max_scan_bytes: z.int().min(1024).max(MAX_SCAN_BYTES_LIMIT).default(DEFAULT_MAX_SCAN_BYTES),
    scan_deadline_ms: z.int().min(1).max(1000).default(DEFAULT_SCAN_DEADLINE_MS),
    // The router build refuses a Wasm file larger than this, in MiB: detector tables are compiled
    // into it (M6 plan Task 0c). 150 is a placeholder until start-up time is measured (M5 did not).
    max_wasm_mb: z.int().min(1).max(1000).default(150),
    safety_categories: z.array(name).max(64).default([]),
    classifier: z
      .strictObject({
        enabled: z.boolean().default(false),
        // Share of requests sent to the model check, drawn per request.
        sample_rate: z.number().min(0).max(1).default(0),
      })
      .default({ enabled: false, sample_rate: 0 }),
  })
  .superRefine((config, ctx) => {
    if (Object.keys(config.tiers).length === 0) {
      ctx.addIssue({ code: "custom", message: "at least one tier is required", path: ["tiers"] });
    }
    if (Object.keys(config.tiers).length > MAX_TIERS) {
      ctx.addIssue({
        code: "custom",
        message: `at most ${String(MAX_TIERS)} tiers`,
        path: ["tiers"],
      });
    }
    const ranks = new Map<number, string>();
    for (const [tier, row] of Object.entries(config.tiers)) {
      const other = ranks.get(row.capability);
      if (other !== undefined) {
        ctx.addIssue({
          code: "custom",
          message: `capability ${String(row.capability)} is also "${other}"'s`,
          path: ["tiers", tier, "capability"],
        });
      }
      ranks.set(row.capability, tier);
    }
    // With today's bounds this always holds; it guards a later change to the bounds.
    for (const [tier, row] of Object.entries(config.tiers)) {
      const largest = largestInputTokens(row.reserve_overhead_tokens);
      if (worstCaseMicro(row, largest, MAX_TOKENS_CAP) === undefined) {
        ctx.addIssue({
          code: "custom",
          message: "worst-case cost at the largest request is not a safe integer",
          path: ["tiers", tier],
        });
      }
    }
    for (const [dataClass, tiers] of Object.entries(config.data_classes)) {
      tiers.forEach((tier, index) => {
        if (!has(config.tiers, tier)) {
          ctx.addIssue({
            code: "custom",
            message: `unknown tier "${tier}"`,
            path: ["data_classes", dataClass, index],
          });
        } else if (tiers.indexOf(tier) !== index) {
          ctx.addIssue({
            code: "custom",
            message: `tier "${tier}" is listed twice`,
            path: ["data_classes", dataClass, index],
          });
        }
      });
    }
    config.safety_categories.forEach((category, index) => {
      if (config.safety_categories.indexOf(category) !== index) {
        ctx.addIssue({
          code: "custom",
          message: `category "${category}" is listed twice`,
          path: ["safety_categories", index],
        });
      }
    });
    for (const [tenant, settings] of Object.entries(config.tenants)) {
      for (const issue of tenantIssues(settings, config)) {
        ctx.addIssue({
          code: "custom",
          message: issue.message,
          path: ["tenants", tenant, ...issue.path],
        });
      }
    }
    if (!has(config.data_classes, config.fallback_data_class)) {
      ctx.addIssue({
        code: "custom",
        message: "must name a data class",
        path: ["fallback_data_class"],
      });
      return;
    }
    // ADR 0013: the fallback class must be the most restrictive. Every tier it allows
    // must also be allowed by every other data class.
    const fallbackTiers = config.data_classes[config.fallback_data_class] ?? [];
    // ADR 0020: the fallback class must allow a tier, so a request whose class cannot be
    // determined is still served (on the most restricted tiers).
    if (fallbackTiers.length === 0) {
      ctx.addIssue({
        code: "custom",
        message: "the fallback class must allow at least one tier",
        path: ["data_classes", config.fallback_data_class],
      });
      return;
    }
    for (const [dataClass, tiers] of Object.entries(config.data_classes)) {
      if (!fallbackTiers.every((tier) => tiers.includes(tier))) {
        ctx.addIssue({
          code: "custom",
          message: `must be the most restrictive class, but allows a tier that "${dataClass}" does not`,
          path: ["fallback_data_class"],
        });
        return;
      }
    }
  });

type Issue = { message: string; path: (string | number)[] };

// A tenant's decide settings (M6 plan D5, D8): prefer names configured tiers once each; min_tier
// is a configured tier, and the fallback class (a subset of every class, ADR 0013) keeps a tier at
// or above it, so no request of the tenant is left with nothing.
function decideIssues(
  tenant: z.infer<typeof TenantSchema>,
  config: {
    tiers: Record<string, { capability: number }>;
    data_classes: Record<string, string[]>;
    fallback_data_class: string;
  },
): Issue[] {
  const issues: Issue[] = [];
  if (Array.isArray(tenant.prefer)) {
    tenant.prefer.forEach((tier, index) => {
      if (!has(config.tiers, tier)) {
        issues.push({ message: `unknown tier "${tier}"`, path: ["prefer", index] });
      } else if (tenant.prefer?.indexOf(tier) !== index) {
        issues.push({ message: `tier "${tier}" is listed twice`, path: ["prefer", index] });
      }
    });
  }
  if (tenant.min_tier !== undefined) {
    const floor = has(config.tiers, tenant.min_tier)
      ? config.tiers[tenant.min_tier]?.capability
      : undefined;
    if (floor === undefined) {
      issues.push({ message: `unknown tier "${tenant.min_tier}"`, path: ["min_tier"] });
    } else {
      const fallback = has(config.data_classes, config.fallback_data_class)
        ? (config.data_classes[config.fallback_data_class] ?? [])
        : [];
      const kept = fallback.some(
        (tier) => has(config.tiers, tier) && (config.tiers[tier]?.capability ?? 0) >= floor,
      );
      if (!kept) {
        issues.push({
          message: `the fallback class "${config.fallback_data_class}" has no tier at or above "${tenant.min_tier}"`,
          path: ["min_tier"],
        });
      }
    }
  }
  return issues;
}

// The rules for one tenant's screening settings (plan D2, D4, D8).
function tenantIssues(
  tenant: z.infer<typeof TenantSchema>,
  config: {
    tiers: Record<string, { capability: number }>;
    data_classes: Record<string, string[]>;
    safety_categories: string[];
    fallback_data_class: string;
  },
): Issue[] {
  const issues: Issue[] = [...decideIssues(tenant, config)];
  const names = new Set<string>();
  const phrasesByFirstWord = new Map<string, number>();
  let patterns = 0;
  tenant.detectors.forEach((detector, index) => {
    const path = ["detectors", index];
    if (names.has(detector.name)) {
      issues.push({
        message: `detector "${detector.name}" is defined twice`,
        path: [...path, "name"],
      });
    }
    names.add(detector.name);
    if (detector.data_class !== undefined && !has(config.data_classes, detector.data_class)) {
      issues.push({
        message: `unknown data class "${detector.data_class}"`,
        path: [...path, "data_class"],
      });
    }
    if (detector.safety !== undefined && !config.safety_categories.includes(detector.safety)) {
      issues.push({
        message: `unknown safety category "${detector.safety}"`,
        path: [...path, "safety"],
      });
    }
    if (detector.pattern !== undefined) patterns += 1;
    for (const phrase of detector.keywords ?? []) {
      const first = phraseWords(phrase)[0];
      if (first === undefined) continue;
      const count = (phrasesByFirstWord.get(first) ?? 0) + 1;
      phrasesByFirstWord.set(first, count);
      if (count === MAX_PHRASES_PER_FIRST_WORD + 1) {
        issues.push({
          message: `more than ${String(MAX_PHRASES_PER_FIRST_WORD)} phrases start with "${first}"`,
          path: [...path, "keywords"],
        });
      }
    }
  });
  if (patterns > MAX_PATTERNS_PER_TENANT) {
    issues.push({
      message: `at most ${String(MAX_PATTERNS_PER_TENANT)} patterns`,
      path: ["detectors"],
    });
  }
  const baseline = tenant.baseline_data_class;
  if (baseline !== undefined) {
    if (!has(config.data_classes, baseline)) {
      issues.push({ message: `unknown data class "${baseline}"`, path: ["baseline_data_class"] });
    } else if (
      baseline !== config.fallback_data_class &&
      !tenant.detectors.some((detector) => detector.data_class !== undefined)
    ) {
      issues.push({
        message: "a baseline other than the fallback class needs at least one data-class detector",
        path: ["baseline_data_class"],
      });
    }
  }
  if (tenant.safety_action === "block" && !tenant.detectors.some((d) => d.safety !== undefined)) {
    issues.push({ message: "block needs at least one safety detector", path: ["safety_action"] });
  }
  return issues;
}

// The classifier service's own section (plan D7, D11). It holds no origin or key (ADR 0014):
// the model server's address is the Spin variable model_origin.
export const ClassifierConfigSchema = z.strictObject({
  model: z.strictObject({
    regions: regionList.optional(), // as for a gateway tier
    timeout_ms: z.int().min(1).max(10_000).default(DEFAULT_MODEL_TIMEOUT_MS),
    max_text_bytes: z
      .int()
      .min(256)
      .max(MAX_SCAN_BYTES_LIMIT)
      .default(DEFAULT_MODEL_MAX_TEXT_BYTES),
    checks: z
      .array(
        z
          .strictObject({
            name,
            flags_class: name.optional(),
            flags_category: name.optional(),
            question: z.string().min(1).max(1000),
            // The model's score at or above which the check raises its flag. Set from labelled
            // data; a model's score is not a calibrated probability (plan D3).
            threshold: z.number().gt(0).lte(1),
          })
          .refine(
            (check) => (check.flags_class === undefined) !== (check.flags_category === undefined),
            {
              error: "needs exactly one of flags_class, flags_category",
            },
          ),
      )
      .max(16)
      .refine((checks) => new Set(checks.map((c) => c.name)).size === checks.length, {
        error: "check names must be unique",
      }),
  }),
});

export const GatewayConfigSchema = z.strictObject({
  tiers: z.record(
    name,
    z
      .strictObject({
        origin_variable: name,
        base_path: z.string().regex(/^\/[A-Za-z0-9/_-]*$/),
        model: z.string().min(1),
        api_key_variable: name.optional(),
        // The protocol the tier's provider speaks (M7, ADR 0027).
        adapter: z.enum(ADAPTERS).default("openai"),
        effort: z.enum(EFFORTS).optional(),
        // Where the tier's provider runs, as the operator declares it (ADR 0031): the regions whose
        // origin variable points to a provider in that same region. Required by gen-config.
        regions: regionList.optional(),
      })
      .refine((tier) => tier.effort === undefined || tier.adapter === "anthropic", {
        error: "only for adapter: anthropic",
        path: ["effort"],
      }),
  ),
});

// Every region of the deployment, and what its edge does with a connection for another region: close
// it, or pass it on still encrypted (ADR 0031).
export const RegionsConfigSchema = z
  .record(
    regionName,
    z.strictObject({ wrong_region: z.enum(WRONG_REGION_ACTIONS).default("close") }),
  )
  .refine((regions) => Object.keys(regions).length > 0, {
    error: "at least one region is required",
  });

// The public half of a retired signing key, and the region whose issuer signed with it. Another
// region's issuer must never publish it, or that region's routers would trust it (M9 plan D5).
const RetiredKeySchema = z.intersection(z.looseObject({ region: regionName }), JwkSchema);

// Clients authenticate with a 256-bit random secret; only its SHA-256 is stored (M2 plan, Task 4).
// Adding a client changes config, so it needs a rebuild of the issuer (ADR 0014).
export const IssuerConfigSchema = z
  .strictObject({
    issuer_id: identifier,
    audience: identifier,
    default_lifetime_s: z.number().int().min(60).max(MAX_TOKEN_LIFETIME_S),
    max_lifetime_s: z.number().int().min(60).max(MAX_TOKEN_LIFETIME_S),
    scopes: z.array(scopeName).min(1).max(16),
    previous_public_keys: z
      .array(RetiredKeySchema)
      .max(MAX_JWKS_KEYS - 2)
      .default([]),
    clients: z.record(
      identifier,
      z.strictObject({
        secret_sha256: z.string().regex(/^[0-9a-f]{64}$/),
        tenant: identifier,
        scopes: z.array(scopeName).min(1).max(16),
        region: identifier,
      }),
    ),
  })
  .superRefine((config, ctx) => {
    if (config.default_lifetime_s > config.max_lifetime_s) {
      ctx.addIssue({
        code: "custom",
        message: "must not exceed max_lifetime_s",
        path: ["default_lifetime_s"],
      });
    }
    for (const [clientId, client] of Object.entries(config.clients)) {
      client.scopes.forEach((scope, index) => {
        if (!config.scopes.includes(scope)) {
          ctx.addIssue({
            code: "custom",
            message: `unknown scope "${scope}"`,
            path: ["clients", clientId, "scopes", index],
          });
        }
      });
    }
  });

export type RouterConfig = z.infer<typeof RouterConfigSchema>;
export type IssuerConfig = z.infer<typeof IssuerConfigSchema>;
export type GatewayConfig = z.infer<typeof GatewayConfigSchema>;
export type RegionsConfig = z.infer<typeof RegionsConfigSchema>;
export type ClassifierConfig = z.infer<typeof ClassifierConfigSchema>;

function formatPath(section: string, path: readonly PropertyKey[]): string {
  let text = section;
  for (const key of path) {
    text += typeof key === "number" ? `[${String(key)}]` : `.${String(key)}`;
  }
  return text;
}

// Each parser validates only its own top-level section and ignores the others.
// The path of the first "__proto__" key in a parsed document, if any. Record schemas drop such a
// key without an error, so a tenant named "__proto__" would silently lose its settings.
function protoKeyPath(
  value: unknown,
  path: (string | number)[] = [],
): (string | number)[] | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  for (const key of Object.keys(value)) {
    if (key === "__proto__") return [...path, key];
    const found = protoKeyPath((value as Record<string, unknown>)[key], [...path, key]);
    if (found !== undefined) return found;
  }
  return undefined;
}

function parseSection<T>(yamlText: string, section: string, schema: z.ZodType<T>): T {
  let document: unknown;
  try {
    document = parse(yamlText);
  } catch {
    throw new ConfigError("(document)", "not valid YAML");
  }
  const value: unknown =
    typeof document === "object" && document !== null && Object.hasOwn(document, section)
      ? (document as Record<string, unknown>)[section]
      : undefined;
  if (value === undefined) throw new ConfigError(section, "section is missing");
  const proto = protoKeyPath(value);
  if (proto !== undefined) {
    throw new ConfigError(formatPath(section, proto), "__proto__ cannot be used as a name");
  }
  const result = schema.safeParse(value);
  if (!result.success) {
    const issue = result.error.issues[0];
    throw new ConfigError(formatPath(section, issue?.path ?? []), issue?.message ?? "invalid");
  }
  return result.data;
}

export function parseRouterConfig(yamlText: string): RouterConfig {
  return parseSection(yamlText, "router", RouterConfigSchema);
}

export function parseGatewayConfig(yamlText: string): GatewayConfig {
  return parseSection(yamlText, "gateway", GatewayConfigSchema);
}

export function parseClassifierConfig(yamlText: string): ClassifierConfig {
  return parseSection(yamlText, "classifier", ClassifierConfigSchema);
}

export function parseRegionsConfig(yamlText: string): RegionsConfig {
  return parseSection(yamlText, "regions", RegionsConfigSchema);
}

export function parseIssuerConfig(yamlText: string): IssuerConfig {
  return parseSection(yamlText, "issuer", IssuerConfigSchema);
}
