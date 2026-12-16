import { describe, expect, test } from "vitest";
import { estimateTokens } from "../src/estimate.ts";
import { bucketCapacity } from "../src/script.ts";

const user = (content: string) => ({ role: "user" as const, content });

describe("estimateTokens", () => {
  test("input is UTF-8 bytes of every message / 4, rounded up; the default cap is set", () => {
    // 5 + 3 bytes = 8 -> 2; "é" is 2 bytes, so 9 bytes -> 3
    expect(estimateTokens({ messages: [user("hello"), user("abc")] }, 1024)).toEqual({
      tokens: 2 + 1024,
      setOutputCap: 1024,
    });
    expect(estimateTokens({ messages: [user("hello"), user("abé")] }, 1024).tokens).toBe(3 + 1024);
  });

  test("the request's own cap is charged, the larger of the two, and nothing is set", () => {
    const body = { messages: [user("abcd")], max_tokens: 50, max_completion_tokens: 200 };
    expect(estimateTokens(body, 1024)).toEqual({ tokens: 1 + 200 });
    expect(estimateTokens({ messages: [user("abcd")], max_tokens: 300 }, 1024)).toEqual({
      tokens: 1 + 300,
    });
  });

  test("a bucket holds 10 seconds of its rate, at least 1", () => {
    expect(bucketCapacity(600)).toBe(100);
    expect(bucketCapacity(1_000_000)).toBeCloseTo(166_666.67, 1);
    expect(bucketCapacity(5)).toBe(1);
  });
});
