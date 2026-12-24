// The classifier's deploy variables (ADR 0014: origins and keys are never build config).
import { parseAssertionKeys } from "@llm-router/auth/assertion";
import { parseOrigin } from "@llm-router/spin-support/origin";

export type Settings = {
  modelOrigin: string;
  modelPath: string;
  keys: Map<string, Uint8Array<ArrayBuffer>>;
  audience: string;
  region: string;
};

const NAME = /^[A-Za-z0-9._-]{1,64}$/;
const PATH = /^\/[A-Za-z0-9/_.-]{0,255}$/;

// undefined when any variable is missing or malformed (CONFIG_INVALID).
export function loadSettings(getVariable: (name: string) => string | null): Settings | undefined {
  const modelOrigin = parseOrigin(getVariable("model_origin"));
  const modelPath = getVariable("model_path") ?? "";
  const keys = parseAssertionKeys(getVariable("assertion_keys"));
  const audience = getVariable("classifier_audience") ?? "";
  const region = getVariable("region") ?? "";
  if (modelOrigin === undefined || !PATH.test(modelPath) || keys === undefined) return undefined;
  if (!NAME.test(audience) || !NAME.test(region)) return undefined;
  return { modelOrigin, modelPath, keys, audience, region };
}
