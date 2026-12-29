import type { AdapterName } from "@llm-router/contracts";
import { openai } from "./openai.ts";
import type { Adapter } from "./types.ts";

const BY_NAME: Partial<Record<AdapterName, Adapter>> = { openai };

export function adapterFor(name: AdapterName): Adapter | undefined {
  return BY_NAME[name];
}
