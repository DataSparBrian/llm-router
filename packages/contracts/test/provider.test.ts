import { describe, expect, test } from "vitest";
import { droppedFieldsHeader, isIdempotencyKey, parseDroppedFields } from "../src/provider.ts";

describe("Idempotency-Key", () => {
  test("is 1 to 64 letters, digits, dots, underscores or dashes", () => {
    for (const good of ["a", "order-42_retry.1", "x".repeat(64)]) {
      expect(isIdempotencyKey(good), good).toBe(true);
    }
    for (const bad of ["", "x".repeat(65), "a b", "a\n", '"quoted"', "clé", undefined, 7]) {
      expect(isIdempotencyKey(bad), String(bad)).toBe(false);
    }
  });
});

describe("x-llm-router-dropped", () => {
  test("lists the dropped fields, and reads back only known names", () => {
    expect(droppedFieldsHeader(["temperature", "top_p"])).toBe("temperature,top_p");
    expect(parseDroppedFields("temperature,top_p")).toEqual(["temperature", "top_p"]);
    expect(parseDroppedFields(null)).toEqual([]);
    expect(parseDroppedFields("temperature,<script>,temperature")).toEqual(["temperature"]);
  });
});
