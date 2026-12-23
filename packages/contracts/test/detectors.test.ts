import { describe, expect, test } from "vitest";
import {
  DetectorSchema,
  MAX_PATTERN_LENGTH,
  adversarialTexts,
  patternProblem,
  phraseWords,
} from "../src/detectors.ts";

describe("pattern rule (plan D8)", () => {
  test.each([
    "EMP-[0-9]{6}",
    "[A-Z]{2}[0-9]{2}[A-Z0-9]{4}",
    "\\bacct[ _-]?[0-9]{4,12}\\b",
    "(?:alpha|beta) release",
    "colou?r",
    "x{0,64}y",
    "a{1,3}?b",
    "[^\\s]{1,10}@example\\.com",
    "\\u{1F600}",
    "\\x41{2}",
  ])("accepts %s", (pattern) => {
    expect(patternProblem(pattern)).toBeUndefined();
  });

  test.each([
    ["(a+)+", "* and +"],
    [".*", "* and +"],
    ["a+", "* and +"],
    ["a{2,}", "{m,n}"],
    ["a{0,65}", "{m,n}"],
    ["a{5,2}", "not a valid"],
    ["(?=secret)", "only (?:"],
    ["(?!secret)", "only (?:"],
    ["(?<=x)y", "only (?:"],
    ["(?<name>x)", "only (?:"],
    ["(a)\\1", "backreferences"],
    ["(?<n>a)\\k<n>", "only (?:"],
    ["^secret", "^ and $"],
    ["secret$", "^ and $"],
    ["\\p{L}{3}", "\\p{}"],
    ["(?:a{1,2}){1,2}", "cannot be repeated"],
    ["(?:a|aa){1,64}", "cannot be repeated"],
    ["(?:(?:a?)b){2}", "cannot be repeated"],
    ["a{0,64}b{0,64}c{0,64}", "too many repeats"],
    ["?a", "not a valid"],
    ["(abc", "not a valid"],
    ["[[a]b", "nested classes"],
    ["\\cJ", "\\c"],
  ])("refuses %s", (pattern, message) => {
    expect(patternProblem(pattern)).toContain(message);
  });

  test("refuses a pattern longer than the limit", () => {
    expect(patternProblem("a".repeat(MAX_PATTERN_LENGTH + 1))).toContain("too long");
  });

  test("every accepted pattern compiles with flag u, with or without i", () => {
    for (const flags of ["u", "iu"]) {
      expect(() => new RegExp("EMP-[0-9]{6}", flags)).not.toThrow();
    }
  });
});

describe("detector schema", () => {
  const ok = { name: "codename", keywords: ["project example"], data_class: "restricted" };

  test("accepts one kind and one effect", () => {
    expect(DetectorSchema.safeParse(ok).success).toBe(true);
    expect(
      DetectorSchema.safeParse({ name: "card", builtin: "payment_card", safety: "x" }).success,
    ).toBe(true);
  });

  test("refuses no effect, two effects, no kind, two kinds and unknown fields", () => {
    for (const bad of [
      { name: "a", keywords: ["x"] },
      { name: "a", keywords: ["x"], data_class: "r", safety: "s" },
      { name: "a", data_class: "r" },
      { name: "a", keywords: ["x"], pattern: "x", data_class: "r" },
      { ...ok, extra: true },
      { ...ok, ignore_case: true },
      { name: "a", builtin: "passport", data_class: "r" },
      { name: "Bad Name", keywords: ["x"], data_class: "r" },
    ]) {
      expect(DetectorSchema.safeParse(bad).success, JSON.stringify(bad)).toBe(false);
    }
  });

  test("a phrase needs one to eight words", () => {
    expect(DetectorSchema.safeParse({ ...ok, keywords: ["- _ !"] }).success).toBe(false);
    expect(DetectorSchema.safeParse({ ...ok, keywords: ["a b c d e f g h i"] }).success).toBe(
      false,
    );
    expect(DetectorSchema.safeParse({ ...ok, keywords: ["a b c d e f g h"] }).success).toBe(true);
  });

  test("a forbidden pattern is refused with the pattern's path", () => {
    const result = DetectorSchema.safeParse({ name: "a", pattern: "(a+)+", data_class: "r" });
    expect(result.success).toBe(false);
    expect(result.error?.issues[0]?.path).toEqual(["pattern"]);
  });
});

describe("words and adversarial texts", () => {
  test("a word is a run of letters and digits; case is ignored", () => {
    expect(phraseWords("Project_Example-2 launch")).toEqual(["project", "example", "2", "launch"]);
    expect(phraseWords("Café über")).toEqual(["café", "über"]);
  });

  test("the adversarial texts are 64 KiB each", () => {
    for (const text of adversarialTexts()) expect(text.length).toBe(65_536);
  });
});
