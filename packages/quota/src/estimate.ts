// The token charge at admission (plan D4). Input: UTF-8 bytes of all message content / 4,
// rounded up. Output: the request's own cap, the larger of max_completion_tokens and max_tokens;
// with neither, the default, which the router then sets as max_completion_tokens so the charge is
// a real cap. Not corrected after the call: settling real cost is M4.
import type { ChatRequest } from "@llm-router/contracts";

const encoder = new TextEncoder();

export function estimateTokens(
  body: ChatRequest,
  defaultOutput: number,
): { tokens: number; setOutputCap?: number } {
  let bytes = 0;
  for (const message of body.messages) bytes += encoder.encode(message.content).length;
  const input = Math.ceil(bytes / 4);
  const caps = [body.max_completion_tokens, body.max_tokens].filter((v) => v !== undefined);
  if (caps.length === 0) return { tokens: input + defaultOutput, setOutputCap: defaultOutput };
  return { tokens: input + Math.max(...caps) };
}
