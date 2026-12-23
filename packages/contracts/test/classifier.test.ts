import { describe, expect, test } from "vitest";
import {
  ClassifyRequestSchema,
  ClassifyResponseSchema,
  MAX_FLAGS,
  ModelRequestSchema,
  ModelResponseSchema,
} from "../src/classifier.ts";

describe("classifier wire contracts", () => {
  const request = { tenant: "example-tenant", requestId: "req-12345678", texts: ["hello"] };
  const response = { complete: true, flags: { dataClasses: [], safetyCategories: ["x"] } };

  test("a classify request needs a tenant, request id and 1 to 6 texts; nothing else", () => {
    expect(ClassifyRequestSchema.safeParse(request).success).toBe(true);
    for (const bad of [
      { ...request, texts: [] },
      { ...request, texts: Array.from({ length: 7 }, () => "t") },
      { ...request, requestId: "short" },
      { ...request, tenant: "bad tenant" },
      { ...request, model: "m" },
    ]) {
      expect(ClassifyRequestSchema.safeParse(bad).success, JSON.stringify(bad)).toBe(false);
    }
  });

  test("a classify response carries bounded, unique flag names and nothing else", () => {
    expect(ClassifyResponseSchema.safeParse(response).success).toBe(true);
    const names = Array.from({ length: MAX_FLAGS + 1 }, (_, i) => `c${String(i)}`);
    for (const bad of [
      { ...response, flags: { dataClasses: names, safetyCategories: [] } },
      { ...response, flags: { dataClasses: ["a", "a"], safetyCategories: [] } },
      { ...response, flags: { dataClasses: ["Some text"], safetyCategories: [] } },
      { ...response, flags: { dataClasses: [], safetyCategories: [], extra: [] } },
      { ...response, text: "echo" },
      { flags: response.flags },
    ]) {
      expect(ClassifyResponseSchema.safeParse(bad).success, JSON.stringify(bad)).toBe(false);
    }
  });

  test("a model request asks only yes/no questions with named keys", () => {
    const ok = { state: "text", questions: { injection: { type: "noul", instructions: "q?" } } };
    expect(ModelRequestSchema.safeParse(ok).success).toBe(true);
    for (const bad of [
      { ...ok, questions: { injection: { type: "choice", instructions: "q?" } } },
      { ...ok, questions: { "Bad Key": { type: "noul", instructions: "q?" } } },
      { ...ok, model: "m" },
    ]) {
      expect(ModelRequestSchema.safeParse(bad).success).toBe(false);
    }
  });

  test("a model response is read for noul scores in 0 to 1; extra fields are ignored", () => {
    const ok = { model: "any", answers: { injection: { noul: 0.7, extra: 1 } }, usage: {} };
    const parsed = ModelResponseSchema.safeParse(ok);
    expect(parsed.success).toBe(true);
    expect(parsed.data?.answers.injection?.noul).toBe(0.7);
    for (const bad of [
      { answers: { injection: { noul: 1.2 } } },
      { answers: { injection: { noul: "0.5" } } },
      { answers: { injection: {} } },
      {},
    ]) {
      expect(ModelResponseSchema.safeParse(bad).success).toBe(false);
    }
  });
});
