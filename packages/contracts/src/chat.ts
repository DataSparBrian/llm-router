import { z } from "zod";

// The accepted subset of the OpenAI chat-completions request.
// Unknown fields are rejected so that typos surface as 400s instead of being ignored.
// Upper bound for max_tokens and max_completion_tokens, so the public schema shows a real limit.
export const MAX_TOKENS_CAP = 1_000_000;
// Largest request body either app accepts (1 MiB). Both apps read it from here.
export const MAX_REQUEST_BODY_BYTES = 1_048_576;
export const MAX_MESSAGES = 256;

export const ChatMessageSchema = z.strictObject({
  role: z.enum(["system", "user", "assistant"]),
  content: z.string(),
});

export const ChatRequestSchema = z.strictObject({
  model: z.string().min(1).optional(),
  messages: z.array(ChatMessageSchema).min(1).max(MAX_MESSAGES),
  stream: z.boolean().optional(),
  stream_options: z.strictObject({ include_usage: z.boolean().optional() }).optional(),
  max_tokens: z.int().min(1).max(MAX_TOKENS_CAP).optional(),
  max_completion_tokens: z.int().min(1).max(MAX_TOKENS_CAP).optional(),
  n: z.literal(1).optional(),
  user: z.string().max(256).optional(),
  temperature: z.number().min(0).max(2).optional(),
  top_p: z.number().min(0).max(1).optional(),
  stop: z.union([z.string(), z.array(z.string()).min(1).max(4)]).optional(),
});

export type ChatMessage = z.infer<typeof ChatMessageSchema>;
export type ChatRequest = z.infer<typeof ChatRequestSchema>;
