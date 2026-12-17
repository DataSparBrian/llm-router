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
const TierSchema = z.strictObject({
  price_in: price,
  price_out: price,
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

const TenantLimitsSchema = z.strictObject({
  requests_per_minute: perMinute.optional(),
  tokens_per_minute: perMinute.optional(),
});

export const RouterConfigSchema = z
  .strictObject({
    tiers: z.record(name, TierSchema),
    data_classes: z.record(name, z.array(name)),
    fallback_data_class: name,
    auth: AuthIdentitySchema,
    quotas: QuotasSchema,
    // Per-tenant overrides of quotas.default, looked up with Object.hasOwn.
    tenants: z.record(identifier, TenantLimitsSchema).default({}),
  })
  .superRefine((config, ctx) => {
    if (Object.keys(config.tiers).length === 0) {
      ctx.addIssue({ code: "custom", message: "at least one tier is required", path: ["tiers"] });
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

export const GatewayConfigSchema = z.strictObject({
  tiers: z.record(
    name,
    z.strictObject({
      origin_variable: name,
      base_path: z.string().regex(/^\/[A-Za-z0-9/_-]*$/),
      model: z.string().min(1),
      api_key_variable: name.optional(),
    }),
  ),
});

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
      .array(JwkSchema)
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

function formatPath(section: string, path: readonly PropertyKey[]): string {
  let text = section;
  for (const key of path) {
    text += typeof key === "number" ? `[${String(key)}]` : `.${String(key)}`;
  }
  return text;
}

// Each parser validates only its own top-level section and ignores the others.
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

export function parseIssuerConfig(yamlText: string): IssuerConfig {
  return parseSection(yamlText, "issuer", IssuerConfigSchema);
}
