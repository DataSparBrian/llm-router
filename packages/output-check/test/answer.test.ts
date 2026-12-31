import { describe, expect, it } from "vitest";
import { sseErrorEvent } from "@llm-router/contracts";
import { eventData, takeEvent } from "@llm-router/spin-support/sse";
import { checkComplete, checkStream } from "../src/answer.ts";
import { REMOVED, redactWhole, type Found } from "../src/redact.ts";
import { ORDINARY, SAMPLES, filler, privateKey } from "./samples.ts";

const TOKEN = `ghp_${filler(36)}`;
const DONE = "data: [DONE]\n\n";
const ERROR = sseErrorEvent("INTERNAL_ERROR", "req-12345678");
const encoder = new TextEncoder();

type Delta = Record<string, unknown>;
type Choice = { index: number; delta: Delta; finish_reason: string | null };

function chunk(delta: Delta, finish: string | null = null, index = 0): string {
  const choices = [{ index, delta, finish_reason: finish }];
  return `data: ${JSON.stringify({ id: "chatcmpl-1", model: "m", choices })}\n\n`;
}

function source(parts: string[], failure?: Error): ReadableStream<Uint8Array> {
  let index = 0;
  return new ReadableStream({
    pull(controller) {
      const part = parts[index];
      index += 1;
      if (part !== undefined) controller.enqueue(encoder.encode(part));
      else if (failure !== undefined) controller.error(failure);
      else controller.close();
    },
  });
}

async function run(parts: string[], failure?: Error) {
  const ends: Found[] = [];
  const failures: boolean[] = [];
  const checked = checkStream(source(parts, failure), {
    errorEvent: ERROR,
    onEnd: (found, failed) => {
      ends.push(found);
      failures.push(failed);
    },
  });
  const text = await new Response(checked).text();
  const events: string[] = [];
  let rest = text;
  for (let next = takeEvent(rest); next !== undefined; next = takeEvent(rest)) {
    events.push(next.event);
    rest = next.rest;
  }
  expect(rest).toBe("");
  const choices = events
    .filter((event) => event.startsWith("data: {"))
    .flatMap((event) => (JSON.parse(eventData(event)) as { choices?: Choice[] }).choices ?? []);
  return { text, events, choices, ends, failures };
}

const joined = (choices: Choice[], field: string, index = 0) =>
  choices
    .filter((choice) => choice.index === index)
    .map((choice) => (choice.delta[field] ?? "") as string)
    .join("");

describe("checkStream", () => {
  it("removes every format sent one character at a time", async () => {
    for (const [format, value] of SAMPLES) {
      const text = `see ${value}, ok`;
      const parts = Array.from({ length: text.length }, (_, at) =>
        chunk({ content: text.charAt(at) }),
      );
      const result = await run([...parts, chunk({}, "stop"), DONE]);
      expect(joined(result.choices, "content")).toBe(`see ${REMOVED}, ok`);
      expect(result.ends).toEqual([new Map([[format, 1]])]);
    }
  });

  it("keeps ordinary text whole, sends the held end before the finish reason", async () => {
    for (const text of ORDINARY) {
      const middle = Math.floor(text.length / 2);
      const parts = [text.slice(0, middle), text.slice(middle)].map((content) =>
        chunk({ content }),
      );
      const { choices, events } = await run([...parts, chunk({}, "stop"), DONE]);
      expect(joined(choices, "content")).toBe(text);
      expect(choices.at(-1)).toEqual({ index: 0, delta: {}, finish_reason: "stop" });
      expect(events.at(-1)).toBe("data: [DONE]");
    }
  });

  it("puts the held end into the event that finishes, if that has the same field", async () => {
    const { choices } = await run([
      chunk({ content: "a gh" }),
      chunk({ content: "p_x" }, "stop"),
      DONE,
    ]);
    expect(choices).toEqual([
      { index: 0, delta: { content: "a " }, finish_reason: null },
      { index: 0, delta: { content: "ghp_x" }, finish_reason: "stop" },
    ]);
  });

  it("holds each field and each choice by itself", async () => {
    const [head, tail] = [TOKEN.slice(0, 10), TOKEN.slice(10)];
    const { choices } = await run([
      chunk({ content: head, reasoning_content: "I am" }),
      chunk({ content: head }, null, 1),
      chunk({ reasoning_content: " thinking." }),
      chunk({ content: `${tail} a` }),
      chunk({ content: " b" }, null, 1),
      chunk({}, "stop"),
      chunk({}, "stop", 1),
      DONE,
    ]);
    expect(joined(choices, "reasoning_content")).toBe("I am thinking.");
    expect(joined(choices, "content")).toBe(`${REMOVED} a`);
    expect(joined(choices, "content", 1)).toBe(`${head} b`);
  });

  it("checks a tool call's arguments and sends its id and name whole", async () => {
    const call = (fields: object) => chunk({ tool_calls: [{ index: 1, ...fields }] });
    const { choices } = await run([
      call({ id: "call-s", type: "function", function: { name: "run-gh", arguments: "" } }),
      call({ function: { arguments: `{"key":"${TOKEN.slice(0, 20)}` } }),
      call({ function: { arguments: `${TOKEN.slice(20)}","x":"gh` } }),
      chunk({}, "tool_calls"),
      DONE,
    ]);
    type Call = { index: number; id?: string; function?: { name?: string; arguments?: string } };
    const calls = choices.flatMap((choice) => (choice.delta.tool_calls ?? []) as Call[]);
    expect(calls.every((entry) => entry.index === 1)).toBe(true);
    expect(calls[0]).toMatchObject({ id: "call-s", function: { name: "run-gh" } });
    const args = calls.map((entry) => entry.function?.arguments ?? "").join("");
    expect(args).toBe(`{"key":"${REMOVED}","x":"gh`);
  });

  it("checks strings outside the choices, and drops token probabilities", async () => {
    const event = {
      system_fingerprint: TOKEN,
      choices: [{ index: 0, delta: { content: "a" }, logprobs: { content: [{ token: "g" }] } }],
    };
    const { text } = await run([`data: ${JSON.stringify(event)}\n\n`, DONE]);
    expect(text).toContain(`"system_fingerprint":"${REMOVED}"`);
    expect(text).toContain('"logprobs":null');
  });

  it("passes usage on unchanged", async () => {
    const usage = `data: {"choices":[],"usage":{"prompt_tokens":3,"completion_tokens":2}}\n\n`;
    const { events } = await run([chunk({ content: "a" }, "stop"), usage, DONE]);
    expect(events[1]).toBe(usage.trim());
  });

  it("sends a ping for an event whose text is all held", async () => {
    const { events } = await run([
      chunk({ role: "assistant", content: "" }),
      chunk({ content: "ghp_" }),
      chunk({ content: " a" }),
      chunk({}, "stop"),
      DONE,
    ]);
    expect(events[0]).toContain("assistant");
    expect(events[1]).toBe(": ping");
    expect(events[2]).toContain('"ghp_ a"');
  });

  it("keeps two known comments, hides others, and drops event and id lines", async () => {
    const { events } = await run([
      ": started\n\n",
      `: ${TOKEN}\n\n`,
      `event: ${TOKEN}\nid: ${TOKEN}\n${chunk({ content: "a" })}`,
      DONE,
    ]);
    expect(events.slice(0, 2)).toEqual([": started", ": ping"]);
    expect(events[2]).toBe(chunk({ content: "a" }).trim());
  });

  it("finds a credential split inside an event and next to a multi-byte character", async () => {
    const bytes = encoder.encode(chunk({ content: `\u{1F511}${TOKEN}\u00e9` }) + DONE);
    for (let at = 1; at < bytes.length; at += 7) {
      const parts = [bytes.slice(0, at), bytes.slice(at)];
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          for (const part of parts) controller.enqueue(part);
          controller.close();
        },
      });
      const checked = checkStream(body, { errorEvent: ERROR, onEnd: () => undefined });
      expect(await new Response(checked).text()).toContain(`\u{1F511}${REMOVED}\u00e9`);
    }
  });

  it("ends with the error event when an event cannot be read, and sends nothing of it", async () => {
    for (const bad of [`data: ${TOKEN}\n\n`, "data: 7\n\n", 'data: {"choices":[1]}\n\n']) {
      const { text, ends, failures } = await run([
        chunk({ content: "a" }),
        bad,
        chunk({ content: "b" }),
      ]);
      expect(text).toBe(chunk({ content: "a" }) + ERROR);
      expect(failures).toEqual([true]);
      expect(ends).toHaveLength(1);
    }
  });

  it("sends the held text, then the gateway's error event, and stops there", async () => {
    const failed = sseErrorEvent("UPSTREAM_ERROR", "req-12345678");
    const { choices, text } = await run([
      chunk({ content: "a gh" }),
      failed,
      chunk({ content: "b" }),
    ]);
    expect(joined(choices, "content")).toBe("a gh");
    expect(text.endsWith(failed)).toBe(true);
  });

  it("closes without an ending of its own when the gateway's stream breaks", async () => {
    for (const failure of [undefined, new Error("gone")]) {
      const { choices, events, ends } = await run([chunk({ content: `a ${TOKEN}` })], failure);
      expect(joined(choices, "content")).toBe(`a ${REMOVED}`);
      expect(events.join()).not.toContain("DONE");
      expect(ends).toHaveLength(1);
    }
  });
});

describe("checkComplete", () => {
  const answer = (message: object) =>
    JSON.stringify({ id: "x", choices: [{ index: 0, message, finish_reason: "stop" }] });

  it("finds a credential after the JSON escapes are undone", () => {
    const key = answer({ content: privateKey() });
    expect(key).toContain("\\n");
    expect(checkComplete(key)?.json).toBe(answer({ content: REMOVED }));
    const escaped = answer({ content: SAMPLES[0]?.[1] }).replaceAll("-", "\\u002d");
    expect(checkComplete(escaped)?.json).toBe(answer({ content: REMOVED }));
  });

  it("checks nested strings and counts what it removed", () => {
    const message = {
      content: null,
      tool_calls: [{ function: { arguments: `{"a":"${TOKEN}"}` } }],
    };
    const result = checkComplete(answer(message));
    expect(result?.json).not.toContain(TOKEN);
    expect(result?.found).toEqual(new Map([["github_token", 1]]));
  });

  it("does not let a repeated name hide a value", () => {
    expect(checkComplete(`{"a":"${TOKEN}","a":"b"}`)?.json).toBe('{"a":"b"}');
  });

  it("leaves an ordinary answer as it is", () => {
    for (const content of ORDINARY) {
      expect(redactWhole(content).text).toBe(content);
      expect(checkComplete(answer({ content }))?.json).toBe(answer({ content }));
    }
  });

  it("gives nothing for text that is not a JSON object", () => {
    for (const text of ["", TOKEN, "[]", "7", "null"]) expect(checkComplete(text)).toBeUndefined();
  });
});
