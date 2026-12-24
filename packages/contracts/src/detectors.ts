// Tenant detectors (M5 plan D8): the config shape and the build-time rules that bound their work.
// gen-config also times each pattern (scripts/gen-config.ts); the router compiles them at build.
import { z } from "zod";

export const MAX_DETECTORS_PER_TENANT = 64;
export const MAX_PHRASES_PER_DETECTOR = 256;
export const MAX_PHRASES_PER_FIRST_WORD = 32;
export const MAX_WORDS_PER_PHRASE = 8;
export const MAX_PATTERNS_PER_TENANT = 8;
export const MAX_PATTERN_LENGTH = 256;
// A pattern quantifier may repeat at most this many times.
export const MAX_REPEAT = 64;
// The product of (largest repeat + 1) over a pattern's quantifiers. It bounds how many ways a
// pattern can match at one position, so one pattern cannot backtrack for long.
export const MAX_REPEAT_PRODUCT = 10_000;

export const BUILTIN_DETECTORS = ["payment_card", "iban", "private_key", "email"] as const;
export type BuiltinDetector = (typeof BUILTIN_DETECTORS)[number];

// A word is a run of letters and digits; anything else separates words (plan D8).
const NOT_WORD = /[^\p{L}\p{N}]+/u;

export function phraseWords(phrase: string): string[] {
  return phrase
    .toLowerCase()
    .split(NOT_WORD)
    .filter((word) => word.length > 0);
}

const name = z.string().regex(/^[a-z][a-z0-9_]*$/);

export const DetectorSchema = z
  .strictObject({
    name,
    keywords: z.array(z.string().min(1).max(200)).min(1).max(MAX_PHRASES_PER_DETECTOR).optional(),
    pattern: z.string().min(1).max(MAX_PATTERN_LENGTH).optional(),
    ignore_case: z.boolean().optional(),
    builtin: z.enum(BUILTIN_DETECTORS).optional(),
    data_class: name.optional(),
    safety: name.optional(),
  })
  .superRefine((detector, ctx) => {
    const kinds = ["keywords", "pattern", "builtin"].filter((key) => Object.hasOwn(detector, key));
    if (kinds.length !== 1) {
      ctx.addIssue({ code: "custom", message: "needs exactly one of keywords, pattern, builtin" });
    }
    const effects = ["data_class", "safety"].filter((key) => Object.hasOwn(detector, key));
    if (effects.length !== 1) {
      ctx.addIssue({ code: "custom", message: "needs exactly one of data_class, safety" });
    }
    if (detector.ignore_case !== undefined && detector.pattern === undefined) {
      ctx.addIssue({ code: "custom", message: "ignore_case applies only to a pattern" });
    }
    detector.keywords?.forEach((phrase, index) => {
      const count = phraseWords(phrase).length;
      if (count < 1 || count > MAX_WORDS_PER_PHRASE) {
        ctx.addIssue({
          code: "custom",
          message: `a phrase needs 1 to ${String(MAX_WORDS_PER_PHRASE)} words`,
          path: ["keywords", index],
        });
      }
    });
    if (detector.pattern !== undefined) {
      const problem = patternProblem(detector.pattern);
      if (problem !== undefined) {
        ctx.addIssue({ code: "custom", message: problem, path: ["pattern"] });
      }
    }
  });

export type Detector = z.infer<typeof DetectorSchema>;

// Checks a pattern against the rule in plan D8 and returns what is wrong, or undefined. It reads
// the source one character at a time; anything it does not recognise is refused.
export function patternProblem(source: string): string | undefined {
  if (source.length > MAX_PATTERN_LENGTH) return "pattern is too long";
  try {
    new RegExp(source, "u");
  } catch {
    return "not a valid regular expression";
  }
  const groups: { quantified: boolean; alternation: boolean }[] = [];
  let product = 1;
  // Whether the item just read can take a quantifier, and whether it was a group that holds one.
  let previous: "none" | "atom" | "plain-group" | "busy-group" = "none";
  let index = 0;
  const markQuantified = () => {
    const current = groups.at(-1);
    if (current !== undefined) current.quantified = true;
  };
  while (index < source.length) {
    const char = source[index] ?? "";
    if (char === "\\") {
      const problem = escapeProblem(source[index + 1]);
      if (problem !== undefined) return problem;
      index += escapeLength(source, index);
      previous = "atom";
      continue;
    }
    if (char === "[") {
      const end = classEnd(source, index);
      if (typeof end === "string") return end;
      index = end;
      previous = "atom";
      continue;
    }
    if (char === "(") {
      if (source[index + 1] === "?") {
        if (source[index + 2] !== ":") return "only (?: groups are allowed";
        index += 3;
      } else {
        index += 1;
      }
      groups.push({ quantified: false, alternation: false });
      previous = "none";
      continue;
    }
    if (char === ")") {
      const group = groups.pop();
      if (group === undefined) return "unbalanced parenthesis";
      if (group.quantified) markQuantified();
      if (group.alternation) {
        const outer = groups.at(-1);
        if (outer !== undefined) outer.alternation = true;
      }
      previous = group.quantified || group.alternation ? "busy-group" : "plain-group";
      index += 1;
      continue;
    }
    if (char === "|") {
      const current = groups.at(-1);
      if (current !== undefined) current.alternation = true;
      previous = "none";
      index += 1;
      continue;
    }
    if (char === "*" || char === "+") return "* and + are not allowed; use {m,n} with n at most 64";
    if (char === "^" || char === "$") return "^ and $ are not allowed";
    if (char === "?" || char === "{") {
      if (previous === "none") return "a quantifier needs something to repeat";
      if (previous === "busy-group") {
        return "a group that holds a quantifier or | cannot be repeated";
      }
      let largest = 1;
      if (char === "{") {
        const bounds = /^\{(\d{1,2})(?:,(\d{1,2}))?\}/.exec(source.slice(index));
        if (bounds === null) return "use {m} or {m,n} with n at most 64";
        const low = Number(bounds[1]);
        const high = bounds[2] === undefined ? low : Number(bounds[2]);
        if (high > MAX_REPEAT || low > high) return "use {m} or {m,n} with n at most 64";
        largest = high;
        index += bounds[0].length;
      } else {
        index += 1;
      }
      if (source[index] === "?") index += 1; // a lazy quantifier is allowed
      product *= largest + 1;
      if (product > MAX_REPEAT_PRODUCT) return "the pattern's quantifiers allow too many repeats";
      markQuantified();
      previous = "none";
      continue;
    }
    previous = "atom";
    index += 1;
  }
  if (groups.length > 0) return "unbalanced parenthesis";
  return undefined;
}

const SIMPLE_ESCAPES = new Set([
  "d",
  "D",
  "w",
  "W",
  "s",
  "S",
  "b",
  "B",
  "t",
  "n",
  "r",
  "f",
  "v",
  "0",
]);

function escapeProblem(next: string | undefined): string | undefined {
  if (next === undefined) return "a pattern cannot end with \\";
  if (/[1-9]/.test(next) || next === "k") return "backreferences are not allowed";
  if (next === "p" || next === "P") return "\\p{} is not allowed";
  if (next === "c") return "\\c is not allowed";
  if (SIMPLE_ESCAPES.has(next) || next === "x" || next === "u") return undefined;
  if (/[A-Za-z]/.test(next)) return `\\${next} is not allowed`;
  return undefined; // an escaped punctuation character
}

function escapeLength(source: string, index: number): number {
  const next = source[index + 1];
  if (next === "x") return 4;
  if (next === "u") {
    if (source[index + 2] === "{") return source.indexOf("}", index) - index + 1;
    return 6;
  }
  return 2;
}

// The index just after a character class that starts at start, or what is wrong with it.
function classEnd(source: string, start: number): number | string {
  let index = start + 1;
  if (source[index] === "^") index += 1;
  while (index < source.length) {
    const char = source[index];
    if (char === "]") return index + 1;
    if (char === "\\") {
      const problem = escapeProblem(source[index + 1]);
      if (problem !== undefined) return problem;
      index += escapeLength(source, index);
      continue;
    }
    if (char === "[") return "nested classes are not allowed";
    index += 1;
  }
  return "unclosed character class";
}

// Fixed adversarial texts of 64 KiB, used by gen-config to time each pattern (plan D8).
export function adversarialTexts(): string[] {
  const size = 65_536;
  const fill = (unit: string) => unit.repeat(Math.ceil(size / unit.length)).slice(0, size);
  return [
    fill("a"),
    fill("0"),
    fill("a0"),
    fill("a "),
    fill("0 "),
    fill("0-"),
    fill("aA0-_ ."),
    fill("1234567890123456 "),
    fill("x@x."),
  ];
}

// Characters a pattern may repeat over, to build texts from: every literal character in its source
// and a set of common ones (space, tab, newline, a digit, letters, punctuation). Two quantifiers
// over the same character ("z{0,64}z{0,64}!") stay within the rule above but try every split of a
// long run of it at every position; a 64 KiB run of that character shows it (M5 review).
const COMMON_CHARS = [" ", "\t", "\n", "0", "a", "A", "z", "_", "-", ".", "#", "@", "/", ":"];
const META = new Set(Array.from("\\^$.|?*+()[]{}"));

export function patternTexts(pattern: string): string[] {
  const size = 65_536;
  const chars = new Set(COMMON_CHARS);
  for (const char of Array.from(pattern)) if (!META.has(char)) chars.add(char);
  return [...chars].slice(0, 64).map((char) => char.repeat(size));
}
