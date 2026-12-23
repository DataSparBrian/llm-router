// Classification contracts (M5, ADRs 0020 and 0021). The router's judge stage screens text with
// tenant detectors; the optional classifier service asks a self-hosted model and returns flags.
import { z } from "zod";

// The classifier's assertion audience (ADR 0016 reused). It has its own keys.
export const CLASSIFIER_AUDIENCE = "classifier";

// A tenant's response to a rule-based safety finding (plan D4).
export const SAFETY_ACTIONS = ["off", "flag", "block"] as const;
export type SafetyAction = (typeof SAFETY_ACTIONS)[number];

// The safety verdict logged for a request.
export const SAFETY_VERDICTS = ["clear", "flagged", "blocked", "undetermined"] as const;
export type SafetyVerdict = (typeof SAFETY_VERDICTS)[number];

// Where a request's data classes came from: a detector matched, nothing matched (the tenant's
// baseline), or screening failed (the fallback class).
export const DATA_CLASS_SOURCES = ["detector", "baseline", "fallback"] as const;
export type DataClassSource = (typeof DATA_CLASS_SOURCES)[number];

// Why the judge stage could not screen a request (plan D10). Each gives the fallback class.
export const SCREEN_FAILURES = ["oversize", "incomplete", "error"] as const;
export type ScreenFailure = (typeof SCREEN_FAILURES)[number];

// Who raised a flag: a detector before routing, or the model beside the provider call.
export const FLAG_SOURCES = ["detector", "model"] as const;
export type FlagSource = (typeof FLAG_SOURCES)[number];

export const COMPLEXITY_BANDS = ["low", "high"] as const;
export type ComplexityBand = (typeof COMPLEXITY_BANDS)[number];

// Why a model check gave no flags. connect, timeout and unavailable are outages and count toward
// the router's classifier breaker; auth and contract are defects; incomplete is text the
// classifier did not send to the model because it was over model.max_text_bytes.
export const MODEL_FAILURES = [
  "connect",
  "timeout",
  "unavailable",
  "auth",
  "contract",
  "incomplete",
] as const;
export type ModelFailure = (typeof MODEL_FAILURES)[number];

// Defaults (plan D6, D10).
export const DEFAULT_MAX_SCAN_BYTES = 65_536;
export const DEFAULT_SCAN_DEADLINE_MS = 50;
export const DEFAULT_MODEL_TIMEOUT_MS = 400;
export const DEFAULT_MODEL_MAX_TEXT_BYTES = 8_192;
// A request's scanned strings: the joined message contents, user, and up to four stop strings.
export const MAX_SCANNED_TEXTS = 6;
// The classifier's body limit: a scanned text of at most 1 MiB (the largest max_scan_bytes), at
// the worst JSON escaping (6 bytes for one control character), with room for the other fields.
export const MAX_CLASSIFY_BODY_BYTES = 8 * 1_048_576;
// Most class or category names one request can carry in a reply or a log line.
export const MAX_FLAGS = 16;

const identifier = z.string().regex(/^[A-Za-z0-9._-]{1,64}$/);
const requestId = z.string().regex(/^[A-Za-z0-9-]{8,64}$/);
export const FLAG_NAME = /^[a-z][a-z0-9_]*$/;
const flagList = z
  .array(z.string().regex(FLAG_NAME))
  .max(MAX_FLAGS)
  .refine((list) => new Set(list).size === list.length, { error: "duplicate name" });

// Router to classifier. The texts are the request's scanned strings (plan D9).
export const ClassifyRequestSchema = z.strictObject({
  tenant: identifier,
  requestId,
  texts: z.array(z.string()).min(1).max(MAX_SCANNED_TEXTS),
});

// Classifier to router. complete is false when the text was not sent to the model; the router
// logs only flags that name a configured class or category (plan, Global constraints).
export const ClassifyResponseSchema = z.strictObject({
  complete: z.boolean(),
  flags: z.strictObject({ dataClasses: flagList, safetyCategories: flagList }),
});

// Classifier to model server: the common decision-request shape (plan D11). Only yes/no
// questions are used.
export const ModelRequestSchema = z.strictObject({
  state: z.string(),
  questions: z.record(
    z.string().regex(FLAG_NAME),
    z.strictObject({ type: z.literal("noul"), instructions: z.string().min(1) }),
  ),
});

// Model server to classifier. Servers add fields of their own (model, usage, probabilities), so
// unknown fields are ignored; noul is the probability of "yes".
export const ModelResponseSchema = z.object({
  answers: z.record(z.string(), z.object({ noul: z.number().min(0).max(1) })),
});

export type ClassifyRequest = z.infer<typeof ClassifyRequestSchema>;
export type ClassifyResponse = z.infer<typeof ClassifyResponseSchema>;
export type ModelRequest = z.infer<typeof ModelRequestSchema>;
export type ModelResponse = z.infer<typeof ModelResponseSchema>;
