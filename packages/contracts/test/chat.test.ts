import { describe, expect, test } from "vitest";
import { ChatRequestSchema } from "../src/chat.ts";

const minimal = { messages: [{ role: "user", content: "hi" }] };

function accepts(body: unknown): boolean {
  return ChatRequestSchema.safeParse(body).success;
}

describe("ChatRequestSchema", () => {
  test("accepts a minimal request", () => {
    expect(accepts(minimal)).toBe(true);
  });

  test("accepts the documented optional fields", () => {
    expect(
      accepts({
        ...minimal,
        model: "any",
        stream: true,
        stream_options: { include_usage: true },
        max_tokens: 10,
        temperature: 0.7,
        top_p: 0.9,
        stop: ["a", "b"],
      }),
    ).toBe(true);
    expect(accepts({ ...minimal, stop: "end" })).toBe(true);
  });

  test("rejects empty messages", () => {
    expect(accepts({ messages: [] })).toBe(false);
  });

  test("rejects the tool role, which is outside M1 scope", () => {
    expect(accepts({ messages: [{ role: "tool", content: "x" }] })).toBe(false);
  });

  test.each([0, 1.5])("rejects max_tokens %s", (value) => {
    expect(accepts({ ...minimal, max_tokens: value })).toBe(false);
  });

  test("rejects temperature above 2", () => {
    expect(accepts({ ...minimal, temperature: 2.5 })).toBe(false);
  });

  test("rejects top_p above 1", () => {
    expect(accepts({ ...minimal, top_p: 1.5 })).toBe(false);
  });

  test("rejects more than four stop strings", () => {
    expect(accepts({ ...minimal, stop: ["a", "b", "c", "d", "e"] })).toBe(false);
  });

  test("rejects unknown top-level fields", () => {
    expect(accepts({ ...minimal, modle: "typo" })).toBe(false);
  });
});

describe("common client fields", () => {
  test("accepts user, max_completion_tokens and n = 1", () => {
    expect(accepts({ ...minimal, user: "u-1", max_completion_tokens: 50, n: 1 })).toBe(true);
  });

  test("rejects n other than 1 and max_tokens above the cap", () => {
    expect(accepts({ ...minimal, n: 2 })).toBe(false);
    expect(accepts({ ...minimal, max_tokens: 1_000_001 })).toBe(false);
  });
});
