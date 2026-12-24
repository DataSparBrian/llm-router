// Tenant detectors (M5 plan D8, D10): compiled once when the router is built, then run on each
// request's scanned texts. No I/O; work is bounded by the config limits and a deadline.
import {
  phraseWords,
  type BuiltinDetector,
  type RouterConfig,
  type SafetyAction,
} from "@llm-router/contracts";
import { BUILTINS } from "./builtin.ts";
import { fold } from "./fold.ts";

// What a match does: add a data class, or flag a safety category.
export type Effect = { kind: "class" | "safety"; name: string };

type Phrase = { words: string[]; effect: Effect };

export type CompiledTenant = {
  baseline: string;
  safetyAction: SafetyAction;
  // Keyword phrases filed under their first word (lower case).
  phrases: Map<string, Phrase[]>;
  patterns: { regex: RegExp; effect: Effect }[];
  builtins: { kind: BuiltinDetector; effect: Effect }[];
};

export type CompiledDetectors = {
  tenants: Map<string, CompiledTenant>;
  // For a tenant with no settings: the fallback class and no detectors.
  defaults: CompiledTenant;
};

// The keyword pass checks the deadline every this many words (plan D10).
export const WORDS_PER_CHECK = 1024;

function emptyTenant(baseline: string): CompiledTenant {
  return { baseline, safetyAction: "flag", phrases: new Map(), patterns: [], builtins: [] };
}

// Build time. A tenant whose safety action is off gets no safety detectors, so none run (D4).
export function compileDetectors(config: RouterConfig): CompiledDetectors {
  const tenants = new Map<string, CompiledTenant>();
  for (const [tenant, settings] of Object.entries(config.tenants)) {
    const compiled = emptyTenant(settings.baseline_data_class ?? config.fallback_data_class);
    compiled.safetyAction = settings.safety_action;
    for (const detector of settings.detectors) {
      const effect: Effect =
        detector.safety !== undefined
          ? { kind: "safety", name: detector.safety }
          : { kind: "class", name: detector.data_class ?? config.fallback_data_class };
      if (effect.kind === "safety" && settings.safety_action === "off") continue;
      for (const phrase of detector.keywords ?? []) {
        const words = phraseWords(phrase);
        const first = words[0];
        if (first === undefined) continue;
        const filed = compiled.phrases.get(first) ?? [];
        filed.push({ words, effect });
        compiled.phrases.set(first, filed);
      }
      if (detector.pattern !== undefined) {
        const flags = detector.ignore_case === true ? "iu" : "u";
        compiled.patterns.push({ regex: new RegExp(detector.pattern, flags), effect });
      }
      if (detector.builtin !== undefined) {
        compiled.builtins.push({ kind: detector.builtin, effect });
      }
    }
    tenants.set(tenant, compiled);
  }
  return { tenants, defaults: emptyTenant(config.fallback_data_class) };
}

export function tenantDetectors(compiled: CompiledDetectors, tenant: string): CompiledTenant {
  return compiled.tenants.get(tenant) ?? compiled.defaults;
}

export type JudgeOptions = { now: () => number; deadlineMs: number };

export type JudgeResult =
  | { complete: true; matchedClasses: string[]; safetyCategories: string[] }
  | { complete: false; failure: "incomplete" };

const NOT_WORD = /[^\p{L}\p{N}]+/u;

class PastDeadline extends Error {}

// Runs the tenant's detectors on each text (already chosen by scannedTexts). Lists come back in
// the order first matched, without duplicates. Throws only on a bug; the caller treats that as
// screening failed.
export function judgeText(
  texts: readonly string[],
  tenant: CompiledTenant,
  options: JudgeOptions,
): JudgeResult {
  const start = options.now();
  const checkDeadline = () => {
    if (options.now() - start > options.deadlineMs) throw new PastDeadline();
  };
  const classes = new Set<string>();
  const categories = new Set<string>();
  const record = (effect: Effect) => {
    (effect.kind === "class" ? classes : categories).add(effect.name);
  };
  const recorded = (effect: Effect) =>
    (effect.kind === "class" ? classes : categories).has(effect.name);
  try {
    for (const raw of texts) {
      const text = fold(raw);
      if (tenant.phrases.size > 0) scanKeywords(text, tenant.phrases, record, checkDeadline);
      for (const { regex, effect } of tenant.patterns) {
        if (recorded(effect)) continue;
        checkDeadline();
        if (regex.test(text)) record(effect);
      }
      for (const { kind, effect } of tenant.builtins) {
        if (recorded(effect)) continue;
        checkDeadline();
        if (BUILTINS[kind](text)) record(effect);
      }
    }
  } catch (error) {
    if (error instanceof PastDeadline) return { complete: false, failure: "incomplete" };
    throw error;
  }
  return { complete: true, matchedClasses: [...classes], safetyCategories: [...categories] };
}

// Whole-word match: each word of the text is looked up by itself, and a phrase filed under it
// must continue with the next words of the text.
function scanKeywords(
  text: string,
  phrases: Map<string, Phrase[]>,
  record: (effect: Effect) => void,
  checkDeadline: () => void,
): void {
  // One native split; empty strings (text that starts or ends with a separator) are skipped below.
  const words = text.toLowerCase().split(NOT_WORD);
  for (let index = 0; index < words.length; index += 1) {
    if (index % WORDS_PER_CHECK === 0) checkDeadline();
    const word = words[index] ?? "";
    if (word === "") continue;
    const filed = phrases.get(word);
    if (filed === undefined) continue;
    for (const phrase of filed) {
      if (phraseAt(words, index, phrase.words)) record(phrase.effect);
    }
  }
}

function phraseAt(words: readonly string[], index: number, phrase: readonly string[]): boolean {
  if (index + phrase.length > words.length) return false;
  for (let offset = 1; offset < phrase.length; offset += 1) {
    if (words[index + offset] !== phrase[offset]) return false;
  }
  return true;
}
