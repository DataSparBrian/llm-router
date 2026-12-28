// Complexity score (M5 plan D5). Fixed in code, not config. M5 records the band; M6 uses it.
import type { ComplexityBand } from "@llm-router/contracts";
import type { ChatRequest } from "@llm-router/contracts";
import { utf8Bytes } from "./texts.ts";

const ONE_POINT_BYTES = 2048;
const TWO_POINT_BYTES = 8192;
const MANY_MESSAGES = 6;
const FENCE = "```";

// score: absent when it could not be worked out.
export type Complexity = { band: ComplexityBand; near: boolean; score?: number };

// One point each: message text of 2 KiB or more, 8 KiB or more, six messages or more, a fenced
// code block. 0 is low, 2 or more high; 1 is near the threshold and ranks as low until an outcome
// check on real traffic says otherwise (ADR 0024).
export function complexityScore(body: ChatRequest): number {
  let bytes = 0;
  let fenced = false;
  for (const message of body.messages) {
    bytes += utf8Bytes(message.content);
    if (!fenced && message.content.includes(FENCE)) fenced = true;
  }
  let score = 0;
  if (bytes >= ONE_POINT_BYTES) score += 1;
  if (bytes >= TWO_POINT_BYTES) score += 1;
  if (body.messages.length >= MANY_MESSAGES) score += 1;
  if (fenced) score += 1;
  return score;
}

export function complexity(body: ChatRequest): Complexity {
  const score = complexityScore(body);
  return { band: score >= 2 ? "high" : "low", near: score === 1, score };
}

// What judge records when the score could not be worked out.
export const UNDETERMINED_COMPLEXITY: Complexity = { band: "high", near: false };
