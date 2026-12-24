// The optional model check (M5 plan D3, D7; ADRs 0021 and 0022). For a sampled request the router
// sends the scanned texts to its region's classifier service after the answer, before the stream
// closes. The answer never changes routing: its flags are logged for review. The call is bounded
// by classifier_timeout_ms from its start, so it delays the end of the answer by at most that.
import {
  ClassifyResponseSchema,
  type ClassifyRequest,
  type ClassifyResponse,
  type LogFields,
  type Logger,
  type ModelFailure,
  type RouterConfig,
} from "@llm-router/contracts";
import { signedJson, type Signer } from "@llm-router/auth/signed-request";
import type { Breaker } from "@llm-router/spin-support/breaker";
import { TIMED_OUT, withDeadline } from "@llm-router/spin-support/deadline";

export const CLASSIFY_PATH = "/v1/classify";

export type ClassifierSettings = {
  origin: string;
  signer: Signer;
  timeoutMs: number; // classifier_timeout_ms, counted from the start of the call
};

export type ClassifyResult =
  { ok: true; reply: ClassifyResponse } | { ok: false; failure: ModelFailure };

// connect, timeout and unavailable count toward the breaker; the rest are defects.
export function countsTowardClassifierBreaker(failure: ModelFailure): boolean {
  return failure === "connect" || failure === "timeout" || failure === "unavailable";
}

// Never throws: a failure comes back as one of the model failure classes.
export async function classify(
  settings: ClassifierSettings,
  request: ClassifyRequest,
  deps: { fetch: typeof fetch; nowMs: () => number },
): Promise<ClassifyResult> {
  const attempt = async () => {
    const init = await signedJson(
      "POST",
      CLASSIFY_PATH,
      request,
      settings.signer,
      request.requestId,
      deps.nowMs(),
    );
    const response = await deps.fetch(`${settings.origin}${CLASSIFY_PATH}`, init);
    return { status: response.status, text: await response.text() };
  };
  let answer: { status: number; text: string } | typeof TIMED_OUT;
  try {
    answer = await withDeadline(attempt(), settings.timeoutMs);
  } catch {
    return { ok: false, failure: "connect" };
  }
  if (answer === TIMED_OUT) return { ok: false, failure: "timeout" };
  if (answer.status >= 500) return { ok: false, failure: "unavailable" };
  if (answer.status === 401) return { ok: false, failure: "auth" };
  if (answer.status !== 200) return { ok: false, failure: "contract" };
  try {
    return { ok: true, reply: ClassifyResponseSchema.parse(JSON.parse(answer.text)) };
  } catch {
    return { ok: false, failure: "contract" };
  }
}

// A uniform draw in [0, 1) from the platform's random source (plan D7).
export function randomUnit(): number {
  const value = new Uint32Array(1);
  crypto.getRandomValues(value);
  return (value[0] ?? 0) / 2 ** 32;
}

export function isSampled(config: RouterConfig, random: () => number): boolean {
  const { enabled, sample_rate: rate } = config.classifier;
  return enabled && rate > 0 && random() < rate;
}

export type ModelCheckDeps = {
  settings: ClassifierSettings;
  config: RouterConfig;
  breaker: () => Breaker;
  fetch: typeof fetch;
  nowMs: () => number;
  monotonicMs: () => number;
  log: Logger;
};

// Starts the check and returns a promise for its end, which logs the outcome and never rejects.
// With the breaker open it makes no call and returns at once (plan D10).
export function startModelCheck(
  request: ClassifyRequest,
  base: Pick<LogFields, "requestId" | "traceId" | "tenant">,
  deps: ModelCheckDeps,
): Promise<void> {
  const breaker = deps.breaker();
  if (breaker.allow() === "open") return Promise.resolve();
  const started = deps.monotonicMs();
  return classify(deps.settings, request, deps).then((result) => {
    const modelMs = Math.max(0, deps.monotonicMs() - started);
    const fields = { ...base, modelMs };
    if (!result.ok) {
      deps.log.error({ ...fields, event: "model_unavailable", modelFailure: result.failure });
      if (countsTowardClassifierBreaker(result.failure) && breaker.failure()) {
        deps.log.error({ ...fields, event: "classifier_breaker_open" });
      }
      return;
    }
    if (breaker.success()) deps.log.info({ ...fields, event: "classifier_breaker_closed" });
    if (!result.reply.complete) {
      deps.log.error({ ...fields, event: "model_unavailable", modelFailure: "incomplete" });
      return;
    }
    // Only configured names are logged; anything else in the reply is dropped and counted.
    const { dataClasses, safetyCategories } = result.reply.flags;
    const classes = dataClasses.filter((name) => Object.hasOwn(deps.config.data_classes, name));
    const categories = safetyCategories.filter((name) =>
      deps.config.safety_categories.includes(name),
    );
    if (classes.length < dataClasses.length || categories.length < safetyCategories.length) {
      // No modelMs here: the call's time is on the line below, once per call.
      deps.log.error({ ...base, event: "model_unavailable", modelFailure: "contract" });
    }
    if (classes.length + categories.length === 0) {
      deps.log.info({ ...fields, event: "model_checked" });
      return;
    }
    deps.log.info({
      ...fields,
      event: "model_flagged",
      flagSource: "model",
      ...(classes.length > 0 ? { dataClasses: classes } : {}),
      ...(categories.length > 0 ? { safetyCategories: categories } : {}),
    });
  });
}
