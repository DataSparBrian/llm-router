import { ChatRequestSchema, type ChatRequest } from "@llm-router/contracts";
import { describe, expect, test } from "vitest";
import { z } from "zod";
import { complexity, complexityScore } from "../src/complexity.ts";
import { fold } from "../src/fold.ts";
import { SCANNED_FIELDS, UNSCANNED_FIELDS, scannedTexts, utf8Bytes } from "../src/texts.ts";

const user = (content: string) => ({ role: "user" as const, content });

describe("scanned texts (D9)", () => {
  test("message contents joined by newlines, then user, then each stop string", () => {
    const body: ChatRequest = {
      model: "not-scanned",
      messages: [
        { role: "system", content: "sys" },
        user("u1"),
        { role: "assistant", content: "a1" },
      ],
      user: "end-user",
      stop: ["s1", "s2"],
    };
    expect(scannedTexts(body)).toEqual({
      texts: ["sys\nu1\na1", "end-user", "s1", "s2"],
      bytes: 9 + 8 + 2 + 2,
    });
    expect(scannedTexts({ messages: [user("x")], stop: "halt" }).texts).toEqual(["x", "halt"]);
  });

  test("bytes are UTF-8, before folding", () => {
    expect(utf8Bytes("aé€😀")).toBe(1 + 2 + 3 + 4);
    expect(utf8Bytes("\uD800")).toBe(3); // a lone surrogate, as TextEncoder would replace it
    expect(scannedTexts({ messages: [user("ｆ\u200B")] }).bytes).toBe(6);
    for (const text of ["plain", "aé€😀", "ｆ\u200B"]) {
      expect(utf8Bytes(text)).toBe(new TextEncoder().encode(text).length);
    }
  });

  test("every ChatRequest field is either scanned or listed as not scanned", () => {
    const fields = Object.keys(ChatRequestSchema.shape).sort();
    expect([...SCANNED_FIELDS, ...UNSCANNED_FIELDS].sort()).toEqual(fields);
  });

  test("every string field the schema accepts is scanned, except model", () => {
    const json = z.toJSONSchema(ChatRequestSchema) as {
      properties: Record<string, unknown>;
    };
    const holdsString = (schema: unknown): boolean => JSON.stringify(schema).includes('"string"');
    const stringFields = Object.entries(json.properties)
      .filter(([, schema]) => holdsString(schema))
      .map(([name]) => name)
      .sort();
    expect(stringFields).toEqual(["messages", "model", "stop", "user"]);
    expect(SCANNED_FIELDS).not.toContain("model");
  });
});

describe("fold (D9)", () => {
  test("full-width ASCII becomes ASCII; invisible and direction characters go", () => {
    expect(fold("ＥＭＰ－１２３")).toBe("EMP-123");
    const invisible = [
      0xad, 0x34f, 0x200b, 0x200f, 0x202a, 0x202e, 0x2060, 0x2064, 0x2066, 0x2069, 0xfeff,
    ];
    expect(fold(invisible.map((c) => `a${String.fromCharCode(c)}`).join(""))).toBe("a".repeat(11));
  });

  test("case and other characters are kept; text with nothing to fold is returned as is", () => {
    const text = "Mixed Case é 😀 \u3000";
    expect(fold(text)).toBe(text);
  });
});

describe("complexity (D5)", () => {
  const messages = (count: number, content = "x") =>
    Array.from({ length: count }, () => user(content));

  test("0 points is low; 1 is near and counts as low (ADR 0024); 2 or more is high", () => {
    expect(complexity({ messages: messages(1) })).toEqual({ band: "low", near: false, score: 0 });
    expect(complexity({ messages: messages(6) })).toEqual({ band: "low", near: true, score: 1 });
    expect(complexity({ messages: messages(1, "x".repeat(8192)) })).toEqual({
      band: "high",
      near: false,
      score: 2,
    });
  });

  test("each point", () => {
    expect(complexityScore({ messages: messages(1, "x".repeat(2047)) })).toBe(0);
    expect(complexityScore({ messages: messages(1, "x".repeat(2048)) })).toBe(1);
    expect(complexityScore({ messages: messages(1, "x".repeat(8192)) })).toBe(2);
    expect(complexityScore({ messages: messages(5) })).toBe(0);
    expect(complexityScore({ messages: messages(6) })).toBe(1);
    expect(complexityScore({ messages: messages(1, "see\n```ts\nx\n```") })).toBe(1);
    expect(complexityScore({ messages: messages(6, "x".repeat(2000) + "```") })).toBe(4);
  });
});
