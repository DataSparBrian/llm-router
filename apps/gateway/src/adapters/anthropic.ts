import {
  DROPPABLE_FIELDS,
  type ChatMessage,
  type ChatRequest,
  type DroppedField,
} from "@llm-router/contracts";
import { eventData, type TranslatedEvent } from "@llm-router/spin-support/sse";
import { joinPath, type Adapter, type AdapterContext } from "./types.ts";

// The Claude Messages API, translated to and from the common format (ADR 0027). The mapping table
// is in docs/plans/2026-12-29-m7-provider-gateway.md.
const API_VERSION = "2026-10-21";

type JsonObject = Record<string, unknown>;
type FinishReason = "stop" | "length" | "content_filter";
type Usage = { prompt_tokens: number; completion_tokens: number; total_tokens: number };

const FINISH_REASONS = new Map<unknown, FinishReason>([
  ["end_turn", "stop"],
  ["stop_sequence", "stop"],
  ["max_tokens", "length"],
  ["model_context_window_exceeded", "length"],
  ["refusal", "content_filter"],
]);

function isObject(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseObject(text: string): JsonObject | undefined {
  try {
    const value: unknown = JSON.parse(text);
    return isObject(value) ? value : undefined;
  } catch {
    return undefined;
  }
}

function textOf(value: unknown): string {
  return typeof value === "string" ? value : "";
}

function finishReason(stopReason: unknown, context: AdapterContext): FinishReason {
  const known = FINISH_REASONS.get(stopReason);
  if (known === undefined) context.onUnknownStop();
  return known ?? "stop";
}

function isCount(value: unknown): value is number {
  return Number.isSafeInteger(value) && (value as number) >= 0;
}

// Every prompt token, cached or not; undefined when the provider gave no valid count.
function promptTokens(usage: unknown): number | undefined {
  if (!isObject(usage)) return undefined;
  const counts = [
    usage.input_tokens,
    usage.cache_creation_input_tokens ?? 0,
    usage.cache_read_input_tokens ?? 0,
  ];
  return counts.every(isCount) ? counts.reduce((sum, count) => sum + count, 0) : undefined;
}

function commonUsage(input: number | undefined, output: unknown): Usage | undefined {
  if (input === undefined || !isCount(output)) return undefined;
  return { prompt_tokens: input, completion_tokens: output, total_tokens: input + output };
}

// Claude has no system role inside the conversation, so all system text goes in its own field.
function splitSystem(messages: readonly ChatMessage[]) {
  const system = messages.filter((message) => message.role === "system");
  return {
    system: system.map((message) => message.content).join("\n"),
    conversation: messages.filter((message) => message.role !== "system"),
  };
}

function canAnswer(conversation: readonly ChatMessage[]): boolean {
  return (
    conversation.some((message) => message.role === "user") &&
    conversation.at(-1)?.role !== "assistant"
  );
}

function droppedFrom(body: ChatRequest): DroppedField[] {
  return DROPPABLE_FIELDS.filter((field) => body[field] !== undefined);
}

function completeAnswer(text: string, context: AdapterContext): string | undefined {
  const message = parseObject(text);
  if (message?.type !== "message" || !Array.isArray(message.content)) return undefined;
  const blocks = message.content.filter(isObject).filter((block) => block.type === "text");
  const usage = isObject(message.usage)
    ? commonUsage(promptTokens(message.usage), message.usage.output_tokens)
    : undefined;
  return JSON.stringify({
    id: textOf(message.id),
    object: "chat.completion",
    created: context.nowS,
    model: textOf(message.model),
    choices: [
      {
        index: 0,
        message: { role: "assistant", content: blocks.map((block) => textOf(block.text)).join("") },
        finish_reason: finishReason(message.stop_reason, context),
      },
    ],
    ...(usage === undefined ? {} : { usage }),
  });
}

// Translates one stream, event by event. Unknown events, and thinking text, give nothing.
function streamTranslator(context: AdapterContext): (event: string) => TranslatedEvent {
  let id = "";
  let model = "";
  let started = false;
  let input: number | undefined;
  let output: unknown;
  let stopReason: unknown;

  const chunk = (choices: unknown[], extra: object = {}): string => {
    const base = { id, object: "chat.completion.chunk", created: context.nowS, model };
    return `data: ${JSON.stringify({ ...base, choices, ...extra })}\n\n`;
  };
  const deltaChunk = (delta: object, finish: FinishReason | null = null): string =>
    chunk([{ index: 0, delta, finish_reason: finish }]);

  const messageStart = (event: JsonObject): TranslatedEvent => {
    const message = isObject(event.message) ? event.message : {};
    id = textOf(message.id);
    model = textOf(message.model);
    input = promptTokens(message.usage);
    return { events: [deltaChunk({ role: "assistant", content: "" })] };
  };

  // Any first block, a hidden one included, means the provider is at work (D8).
  const blockStart = (): TranslatedEvent => {
    if (started) return { events: [] };
    started = true;
    return { events: [": started\n\n"] };
  };

  const blockDelta = (event: JsonObject): TranslatedEvent => {
    const delta = isObject(event.delta) ? event.delta : {};
    const text = delta.type === "text_delta" ? textOf(delta.text) : "";
    return { events: text === "" ? [] : [deltaChunk({ content: text })] };
  };

  const messageDelta = (event: JsonObject): TranslatedEvent => {
    if (isObject(event.delta)) stopReason = event.delta.stop_reason ?? stopReason;
    if (isObject(event.usage)) output = event.usage.output_tokens ?? output; // cumulative
    return { events: [] };
  };

  const messageStop = (): TranslatedEvent => {
    const usage = commonUsage(input, output);
    return {
      events: [
        deltaChunk({}, finishReason(stopReason, context)),
        ...(usage === undefined ? [] : [chunk([], { usage })]),
        "data: [DONE]\n\n",
      ],
      ended: "done",
    };
  };

  return (raw) => {
    const data = eventData(raw);
    if (data === "") return { events: [] };
    const event = parseObject(data);
    if (event === undefined) return { events: [], ended: "error" }; // part of the answer is lost
    switch (event.type) {
      case "message_start":
        return messageStart(event);
      case "content_block_start":
        return blockStart();
      case "content_block_delta":
        return blockDelta(event);
      case "message_delta":
        return messageDelta(event);
      case "message_stop":
        return messageStop();
      case "ping":
        return { events: [": ping\n\n"] };
      case "error":
        return { events: [], ended: "error" };
      default:
        return { events: [] };
    }
  };
}

export const anthropic: Adapter = {
  request(body, tier, key) {
    const { system, conversation } = splitSystem(body.messages);
    const maxTokens = body.max_completion_tokens ?? body.max_tokens;
    if (maxTokens === undefined || !canAnswer(conversation)) return "UNSUPPORTED_REQUEST";
    const stop = typeof body.stop === "string" ? [body.stop] : body.stop;
    return {
      path: joinPath(tier.base_path, "messages"),
      headers: {
        "anthropic-version": API_VERSION,
        ...(key === undefined ? {} : { "x-api-key": key }),
      },
      body: JSON.stringify({
        model: tier.model,
        max_tokens: maxTokens,
        ...(system === "" ? {} : { system }),
        messages: conversation,
        ...(stop === undefined ? {} : { stop_sequences: stop }),
        ...(tier.effort === undefined ? {} : { output_config: { effort: tier.effort } }),
        ...(body.stream === true ? { stream: true } : {}),
      }),
      dropped: droppedFrom(body),
    };
  },

  complete: completeAnswer,
  events: streamTranslator,
};
