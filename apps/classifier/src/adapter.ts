// The one model adapter (M5 plan D7, D11): the configured yes/no checks as one decision request to
// the model server, and each answer at or above its check's threshold as that check's flag. It
// uses only the shared decision-request shape; no model or vendor is named here.
import {
  ModelResponseSchema,
  type ClassifierConfig,
  type ModelFailure,
  type ModelRequest,
} from "@llm-router/contracts";
import { TIMED_OUT, withDeadline } from "@llm-router/spin-support/deadline";

export type Flags = { dataClasses: string[]; safetyCategories: string[] };
export type ModelResult = { ok: true; flags: Flags } | { ok: false; failure: ModelFailure };

export type ModelDeps = { fetch: typeof fetch; origin: string; path: string };

export function modelRequest(config: ClassifierConfig, text: string): ModelRequest {
  return {
    state: text,
    questions: Object.fromEntries(
      config.model.checks.map((check) => [
        check.name,
        { type: "noul" as const, instructions: check.question },
      ]),
    ),
  };
}

// Each check whose answer reached its threshold raises its configured flag. A check with no answer
// is a contract failure: the server did not answer what was asked.
export function flagsFrom(
  config: ClassifierConfig,
  answers: Record<string, { noul: number }>,
): Flags | undefined {
  const dataClasses = new Set<string>();
  const safetyCategories = new Set<string>();
  for (const check of config.model.checks) {
    const answer = Object.hasOwn(answers, check.name) ? answers[check.name] : undefined;
    if (answer === undefined) return undefined;
    if (answer.noul < check.threshold) continue;
    if (check.flags_class !== undefined) dataClasses.add(check.flags_class);
    if (check.flags_category !== undefined) safetyCategories.add(check.flags_category);
  }
  return { dataClasses: [...dataClasses], safetyCategories: [...safetyCategories] };
}

// Never throws. Bounded by model.timeout_ms.
export async function askModel(
  config: ClassifierConfig,
  text: string,
  deps: ModelDeps,
): Promise<ModelResult> {
  const attempt = async () => {
    const response = await deps.fetch(`${deps.origin}${deps.path}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(modelRequest(config, text)),
    });
    return { status: response.status, text: await response.text() };
  };
  let answer: { status: number; text: string } | typeof TIMED_OUT;
  try {
    answer = await withDeadline(attempt(), config.model.timeout_ms);
  } catch {
    return { ok: false, failure: "connect" };
  }
  if (answer === TIMED_OUT) return { ok: false, failure: "timeout" };
  if (answer.status >= 500) return { ok: false, failure: "unavailable" };
  if (answer.status === 401 || answer.status === 403) return { ok: false, failure: "auth" };
  if (answer.status !== 200) return { ok: false, failure: "contract" };
  try {
    const parsed = ModelResponseSchema.parse(JSON.parse(answer.text));
    const flags = flagsFrom(config, parsed.answers);
    return flags === undefined ? { ok: false, failure: "contract" } : { ok: true, flags };
  } catch {
    return { ok: false, failure: "contract" };
  }
}
