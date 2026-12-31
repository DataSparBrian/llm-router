import { watchSse } from "@llm-router/spin-support/sse";
import { BREAK, HANG, readText, scripted, type Step } from "@llm-router/spin-support/testing";
import { describe, expect, it } from "vitest";
import { MAX_HELD_BYTES, holdUntilStarted } from "../src/started.ts";

const chunk = (value: unknown) => `data: ${JSON.stringify(value)}\n\n`;
const delta = (fields: object, finish: string | null = null) =>
  chunk({ choices: [{ index: 0, delta: fields, finish_reason: finish }] });
const ROLE = delta({ role: "assistant", content: "" });
const TEXT = delta({ content: "héllo" });
const DONE = "data: [DONE]\n\n";
const ERROR = chunk({ error: { code: "UPSTREAM_ERROR" } });
const GATEWAY_FAULT = chunk({ error: { code: "INTERNAL_ERROR" } });

const hold = (steps: Step[], limitMs = 30) => {
  const upstream = scripted(steps);
  return { result: holdUntilStarted(upstream.stream, limitMs), state: upstream.state };
};

// What the client gets once the held stream is released.
async function released(steps: Step[]): Promise<string> {
  const held = await hold(steps).result;
  if (!held.started) throw new Error(`not started: ${held.why}`);
  return readText(watchSse(held.source, { idleMs: 50, errorEvent: "", upstreamErrorEvent: "end" }));
}

describe("holdUntilStarted (ADR 0026, decision 5)", () => {
  it("holds a chunk that only names the role, comments and usage", async () => {
    const quiet = [ROLE, ": ping\n\n", chunk({ choices: [], usage: { prompt_tokens: 1 } })];
    expect(await hold([...quiet, HANG]).result).toEqual({ started: false, why: "timeout" });
  });

  it.each([
    ["content", TEXT],
    ["other text, such as reasoning", delta({ reasoning_content: "hm" })],
    ["a finish reason", delta({}, "stop")],
    ["[DONE]", DONE],
    ["the comment an adapter sends", ": started\n\n"],
  ])("starts at %s", async (_name, event) => {
    expect((await hold([ROLE, event, HANG]).result).started).toBe(true);
  });

  it("releases everything in order, byte for byte", async () => {
    const whole = [": ping\n\n", ROLE, TEXT, delta({ content: "b" }), DONE].join("");
    expect(await released([ROLE, TEXT, TEXT, DONE])).toBe(ROLE + TEXT + TEXT + DONE);
    // Split in the middle of events, and all in one piece.
    expect(await released([whole.slice(0, 40), whole.slice(40, 150), whole.slice(150)])).toBe(
      whole,
    );
    expect(await released([whole])).toBe(whole);
  });

  it("a [DONE] without its blank line at the end of the stream still counts", async () => {
    expect(await released([ROLE, "data: [DONE]"])).toBe(`${ROLE}data: [DONE]`);
  });

  it("starts once more than 64 KiB is held", async () => {
    expect(MAX_HELD_BYTES).toBe(65_536);
    const comment = (bytes: number) => `:${"x".repeat(bytes - 3)}\n\n`;
    const atLimit = await hold([comment(MAX_HELD_BYTES), HANG]).result;
    expect(atLimit).toEqual({ started: false, why: "timeout" });
    expect((await hold([comment(MAX_HELD_BYTES), ":\n\n", HANG]).result).started).toBe(true);
  });

  it("an error event, an end, a break or a timeout before content gives nothing to send", async () => {
    const cases: [Step[], string][] = [
      [[ROLE, ERROR, HANG], "error_event"],
      [[ROLE + ERROR, HANG], "error_event"],
      [[ROLE, GATEWAY_FAULT, HANG], "gateway_error"],
      [[ROLE], "ended"],
      [[], "ended"],
      [[ROLE, BREAK], "ended"],
      [[ROLE, HANG], "timeout"],
    ];
    for (const [steps, why] of cases) {
      const { result, state } = hold(steps);
      expect(await result).toEqual({ started: false, why });
      if (why !== "ended") expect(state.cancelled).toBe(true);
    }
  });

  it("content before an error in the same piece has started", async () => {
    expect(await released([TEXT + ERROR])).toBe(TEXT + ERROR);
  });
});
