import { readFileSync } from "node:fs";
import { parseRouterConfig, type RouterConfig } from "@llm-router/contracts";
import { stringify, parse } from "yaml";
import type { PipelineDeps, RequestContext } from "../src/pipeline.ts";

const EXAMPLE = parse(
  readFileSync(new URL("../../../config/example.yaml", import.meta.url), "utf8"),
) as { router: unknown };

export function routerConfig(overrides: Record<string, unknown> = {}): RouterConfig {
  const router = { ...(EXAMPLE.router as Record<string, unknown>), ...overrides };
  return parseRouterConfig(stringify({ router }));
}

export const DEPS: PipelineDeps = { config: routerConfig() };

export const CONTEXT: RequestContext = {
  requestId: "req-12345678",
  tenantId: "anonymous",
  body: { messages: [{ role: "user", content: "hello" }] },
};
