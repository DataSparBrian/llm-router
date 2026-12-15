import { parse } from "yaml";
import { z } from "zod";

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

export const RouterConfigSchema = z
  .strictObject({
    tiers: z.record(name, z.strictObject({})),
    data_classes: z.record(name, z.array(name)),
    fallback_data_class: name,
  })
  .superRefine((config, ctx) => {
    if (Object.keys(config.tiers).length === 0) {
      ctx.addIssue({ code: "custom", message: "at least one tier is required", path: ["tiers"] });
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

export type RouterConfig = z.infer<typeof RouterConfigSchema>;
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
