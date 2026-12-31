// Checks a model's answer in the common format, streamed or complete (M8 plan D6, D7). Everything is
// parsed and written anew, so nothing that was not looked at is passed on.
import { eventData, isDoneEvent, isErrorEvent, takeEvent } from "@llm-router/spin-support/sse";
import { createRedactor, redactWhole, type Found, type Redactor } from "./redact.ts";

type Json = string | number | boolean | null | Json[] | JsonObject;
type JsonObject = { [name: string]: Json };

// Where a text field is inside a choice's delta: names, and numbers for entries of a list.
type Path = (string | number)[];
type TextField = { path: Path; redactor: Redactor };

export type StreamOptions = {
  errorEvent: string; // sent when the check fails; built with contracts' sseErrorEvent
  // Called once, when the stream is over. failed: an event could not be checked.
  onEnd: (found: Found, failed: boolean) => void;
};

// Fields of a delta that arrive whole and must not be split: holding back the end of an id would
// change it.
const WHOLE_FIELDS = new Set(["id", "name", "role", "type"]);
const KNOWN_COMMENT = /^: ?(started|ping)$/u;
const PING = ": ping\n\n";
const encoder = new TextEncoder();

function isObject(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function addFound(total: Found, found: Found): void {
  for (const [name, count] of found) total.set(name, (total.get(name) ?? 0) + count);
}

const dataEvent = (value: Json) => `data: ${JSON.stringify(value)}\n\n`;

// The object with every field's value changed, in the same order.
function mapFields(value: JsonObject, change: (name: string, entry: Json) => Json): JsonObject {
  return Object.fromEntries(
    Object.entries(value).map(([name, entry]) => [name, change(name, entry)]),
  );
}

// The value with every string replaced by what `change` makes of it.
function mapStrings(value: Json, path: Path, change: (text: string, path: Path) => string): Json {
  if (typeof value === "string") return change(value, path);
  if (Array.isArray(value)) {
    return value.map((entry, position) => {
      // A streamed list entry names its own place, as a tool call does.
      const place = isObject(entry) && typeof entry.index === "number" ? entry.index : position;
      return mapStrings(entry, [...path, place], change);
    });
  }
  if (!isObject(value)) return value;
  return mapFields(value, (name, entry) => mapStrings(entry, [...path, name], change));
}

// A delta that holds only `text`, at `path`.
function deltaWith(path: Path, text: string): Json {
  const [first, ...rest] = path;
  if (first === undefined) return text;
  const inner = deltaWith(rest, text);
  if (typeof first === "string") return { [first]: inner };
  return [isObject(inner) ? { index: first, ...inner } : inner];
}

const hasText = (value: Json | undefined): boolean =>
  typeof value === "string"
    ? value !== ""
    : typeof value === "object" && value !== null && Object.values(value).some(hasText);

// The token list repeats the answer in pieces that cannot be checked one by one.
const withoutLogprobs = (choice: JsonObject): JsonObject =>
  "logprobs" in choice ? { ...choice, logprobs: null } : choice;

// Turns the events of one stream into checked events.
class AnswerCheck {
  readonly found: Found = new Map();
  private readonly choices = new Map<number, Map<string, TextField>>();
  private lastEvent: JsonObject = {};

  // Throws for an event that cannot be checked.
  event(event: string): string {
    if (!/^data:/mu.test(event)) {
      return KNOWN_COMMENT.test(event) ? `${event}\n\n` : PING;
    }
    if (isDoneEvent(event)) return `${this.rest()}data: [DONE]\n\n`;
    const value = JSON.parse(eventData(event)) as Json;
    if (!isObject(value)) throw new Error("not an object");
    if (isErrorEvent(event)) return this.rest() + dataEvent(this.whole(value));
    if (!Array.isArray(value.choices)) return dataEvent(this.whole(value));

    const results = value.choices.map((choice, position) => this.choice(choice, position));
    const checked = mapFields(value, (name, entry) =>
      name === "choices" ? results.map((result) => result.choice) : this.whole(entry),
    );
    this.lastEvent = { ...checked, usage: null };
    // Nothing is left to send: only show that the stream is alive.
    const allHeld = results.length > 0 && results.every((result) => result.allHeld);
    if (allHeld && !isObject(value.usage)) return PING;
    return results.map((result) => result.before).join("") + dataEvent(checked);
  }

  // One checked choice, the events that must go before it, and whether all its text is held.
  private choice(
    choice: Json,
    position: number,
  ): { choice: Json; before: string; allHeld: boolean } {
    if (!isObject(choice)) throw new Error("not a choice");
    const index = typeof choice.index === "number" ? choice.index : position;
    const finishes = typeof choice.finish_reason === "string" && choice.finish_reason !== "";
    const seen = new Set<string>();
    const checked = mapFields(withoutLogprobs(choice), (name, entry) =>
      name === "delta" ? this.delta(index, entry, finishes, seen) : this.whole(entry),
    );
    return {
      choice: checked,
      before: finishes ? this.restOfChoice(index, seen) : "",
      allHeld: !finishes && hasText(choice.delta) && !hasText(checked.delta),
    };
  }

  // What is still held, as events of its own.
  rest(): string {
    return [...this.choices.keys()].map((index) => this.restOfChoice(index, new Set())).join("");
  }

  private whole(value: Json): Json {
    return mapStrings(value, [], (text) => {
      const result = redactWhole(text);
      addFound(this.found, result.found);
      return result.text;
    });
  }

  private delta(index: number, delta: Json, finishes: boolean, seen: Set<string>): Json {
    const fields = this.choices.get(index) ?? new Map<string, TextField>();
    this.choices.set(index, fields);
    return mapStrings(delta, [], (text, path) => {
      const name = path.at(-1);
      if (typeof name === "string" && WHOLE_FIELDS.has(name)) return this.whole(text) as string;
      const key = JSON.stringify(path);
      const field = fields.get(key) ?? { path, redactor: createRedactor() };
      fields.set(key, field);
      seen.add(key);
      const sent = field.redactor.push(text);
      return finishes ? sent + this.finish(field) : sent;
    });
  }

  private finish(field: TextField): string {
    const text = field.redactor.end();
    addFound(this.found, field.redactor.found);
    return text;
  }

  // Ends the fields of a choice that were not `seen` in its last event.
  private restOfChoice(index: number, seen: Set<string>): string {
    let events = "";
    for (const [key, field] of this.choices.get(index) ?? []) {
      if (seen.has(key)) continue;
      const text = this.finish(field);
      if (text === "") continue;
      const choice = { index, delta: deltaWith(field.path, text), finish_reason: null };
      events += dataEvent({ ...this.lastEvent, choices: [choice] });
    }
    this.choices.delete(index);
    return events;
  }

  // Counts what was found in fields that have not ended.
  countOpenFields(): void {
    for (const fields of this.choices.values()) {
      for (const field of fields.values()) addFound(this.found, field.redactor.found);
    }
    this.choices.clear();
  }
}

// Relays the gateway's checked events. It ends after [DONE] or an error event. When the gateway's
// stream breaks it only closes, and the router reports the failure as it does without the check.
export function checkStream(
  body: ReadableStream<Uint8Array>,
  options: StreamOptions,
): ReadableStream<Uint8Array> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  const check = new AnswerCheck();
  let buffer = "";
  let ended = false;

  const end = (failed = false): void => {
    if (ended) return;
    ended = true;
    reader.cancel().catch(() => undefined);
    check.countOpenFields();
    options.onEnd(check.found, failed);
  };

  // Sends one checked event. An event that cannot be checked ends the stream with the error event.
  const relay = (controller: ReadableStreamDefaultController<Uint8Array>, event: string): void => {
    let checked: string;
    let failed = false;
    try {
      checked = check.event(event);
    } catch {
      checked = options.errorEvent;
      failed = true;
    }
    controller.enqueue(encoder.encode(checked));
    if (failed || isDoneEvent(event) || isErrorEvent(event)) {
      end(failed);
      controller.close();
    }
  };

  const closeEarly = (controller: ReadableStreamDefaultController<Uint8Array>): void => {
    const rest = check.rest();
    if (rest !== "") controller.enqueue(encoder.encode(rest));
    end();
    controller.close();
  };

  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      for (;;) {
        const next = takeEvent(buffer);
        if (next !== undefined) {
          buffer = next.rest;
          relay(controller, next.event);
          return;
        }
        let result: ReadableStreamReadResult<Uint8Array>;
        try {
          result = await reader.read();
        } catch {
          closeEarly(controller);
          return;
        }
        if (result.done) {
          // A final [DONE] without its blank line still counts, as in watchSse.
          if (isDoneEvent(buffer.trim())) relay(controller, buffer.trim());
          else closeEarly(controller);
          return;
        }
        buffer += decoder.decode(result.value, { stream: true });
      }
    },
    cancel() {
      end();
    },
  });
}

// Checks a stream:false answer. undefined: it is not a JSON object.
export function checkComplete(json: string): { json: string; found: Found } | undefined {
  let value: Json;
  try {
    value = JSON.parse(json) as Json;
  } catch {
    return undefined;
  }
  if (!isObject(value)) return undefined;
  const found: Found = new Map();
  const checked = mapStrings(value, [], (text) => {
    const result = redactWhole(text);
    addFound(found, result.found);
    return result.text;
  }) as JsonObject;
  if (Array.isArray(checked.choices)) {
    checked.choices = checked.choices.map((choice) =>
      isObject(choice) ? withoutLogprobs(choice) : choice,
    );
  }
  return { json: JSON.stringify(checked), found };
}
