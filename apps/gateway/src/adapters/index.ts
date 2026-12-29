import type { AdapterName } from "@llm-router/contracts";
import { anthropic } from "./anthropic.ts";
import { openai } from "./openai.ts";
import type { Adapter } from "./types.ts";

const BY_NAME: Record<AdapterName, Adapter> = { openai, anthropic };

export function adapterFor(name: AdapterName): Adapter {
  return BY_NAME[name];
}
