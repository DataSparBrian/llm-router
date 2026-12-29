// The anthropic adapter against the real Claude Messages API, by hand (ADR 0027, decision 7).
// It costs money, so it is never run in CI. The key is read from stdin and only held in memory;
// the output has counts, times, statuses and event shapes, never text, ids or the key.
//   node scripts/claude-check.ts <model> [cases] [origin] < key
// cases: run only the cases whose name contains this text ("all": every case).
import { readFileSync } from "node:fs";
import { createLogger, type ChatRequest, type Effort } from "@llm-router/contracts";
import { eventData } from "@llm-router/spin-support/sse";
import { forward } from "../apps/gateway/src/forward.ts";

const MAX_REQUESTS = 30;
const MAX_OUTPUT_TOKENS = 40_000; // the sum of every request's max_tokens
const SAFE_VALUES = new Set(["type", "role", "stop_reason"]); // the only strings ever printed

type Json = Record<string, unknown>;
type Seen = {
  status?: number;
  errorType?: unknown;
  headersMs?: number;
  events: string[]; // in order, repeats counted
  firstMs: Record<string, number>;
  shapes: Record<string, unknown>;
  longestGapMs: number;
};

const [model = "", cases = "all", origin = "https://api.anthropic.com"] = process.argv.slice(2);
const key = readFileSync(0, "utf8").trim();
if (model === "" || key === "")
  throw new Error("usage: claude-check.ts <model> [cases] [origin] < key");

let requests = 0;
let outputTokens = 0;
const say = (name: string, result: object) => {
  console.log(JSON.stringify({ case: name, ...result }));
};

// The structure of a value: strings replaced unless the field is safe, numbers kept.
function shape(value: unknown, field = ""): unknown {
  if (typeof value === "string") return SAFE_VALUES.has(field) ? value : "<text>";
  if (Array.isArray(value)) return value.map((entry) => shape(entry));
  if (typeof value !== "object" || value === null) return value;
  return Object.fromEntries(Object.entries(value).map(([name, v]) => [name, shape(v, name)]));
}

async function limitedFetch(url: string, init: RequestInit): Promise<Response> {
  const sent = JSON.parse(init.body as string) as { max_tokens?: number };
  requests += 1;
  outputTokens += sent.max_tokens ?? 0;
  if (requests > MAX_REQUESTS || outputTokens > MAX_OUTPUT_TOKENS) throw new Error("over the cap");
  return fetch(url, init);
}

function note(seen: Seen, event: Json, atMs: number): void {
  const inner = (event.delta ?? event.content_block) as Json | undefined;
  const name = [event.type, inner?.type].filter((part) => typeof part === "string").join(":");
  const last = seen.events.at(-1);
  if (last?.split(" x")[0] === name) {
    seen.events[seen.events.length - 1] =
      `${name} x${String(Number(last.split(" x")[1] ?? 1) + 1)}`;
  } else {
    seen.events.push(name);
  }
  seen.firstMs[name] ??= atMs;
  seen.shapes[name] ??= shape(event);
}

// Reads a copy of the provider's own stream, beside the adapter.
async function watch(body: ReadableStream<Uint8Array>, seen: Seen, started: number) {
  let buffer = "";
  let previous = performance.now();
  const decoder = new TextDecoder();
  for await (const bytes of body) {
    const now = performance.now();
    seen.longestGapMs = Math.max(seen.longestGapMs, Math.round(now - previous));
    previous = now;
    buffer += decoder.decode(bytes, { stream: true });
    const events = buffer.split(/\r?\n\r?\n/u);
    buffer = events.pop() ?? "";
    for (const event of events) {
      const data = eventData(event);
      if (data !== "") note(seen, JSON.parse(data) as Json, Math.round(now - started));
    }
  }
}

const skipped = (name: string) => cases !== "all" && !name.includes(cases);

type Options = { model?: string; key?: string; effort?: Effort };

async function run(name: string, body: ChatRequest, options: Options = {}): Promise<void> {
  if (skipped(name)) return;
  const seen: Seen = { events: [], firstMs: {}, shapes: {}, longestGapMs: 0 };
  let watching: Promise<void> = Promise.resolve();
  const started = performance.now();
  const response = await forward(
    { tier: "claude", body, requestId: "claude-check-1", startedAt: Date.now() },
    {
      config: {
        tiers: {
          claude: {
            origin_variable: "origin",
            base_path: "/v1",
            model: options.model ?? model,
            adapter: "anthropic",
            api_key_variable: "key",
            ...(options.effort === undefined ? {} : { effort: options.effort }),
          },
        },
      },
      getVariable: (variable) => (variable === "origin" ? origin : (options.key ?? key)),
      fetch: async (url, init) => {
        const answer = await limitedFetch(url as string, init ?? {});
        seen.status = answer.status;
        seen.headersMs = Math.round(performance.now() - started);
        const copy = answer.clone();
        if (!answer.ok) {
          const error = (await copy.json().catch(() => ({}))) as { error?: { type?: unknown } };
          seen.errorType = error.error?.type;
        } else if (body.stream === true && copy.body !== null) {
          watching = watch(copy.body, seen, started);
        } else {
          seen.shapes.message = shape(await copy.json());
        }
        return answer;
      },
      timeouts: { headersMs: 30_000, idleMs: 45_000, totalMs: 120_000 },
      log: createLogger(() => undefined),
      now: () => Date.now(),
    },
  );
  const text = await response.text();
  await watching.catch(() => undefined);
  say(name, {
    status: response.status,
    reason: response.headers.get("x-llm-router-reason"),
    class: response.headers.get("x-llm-router-upstream"),
    dropped: response.headers.get("x-llm-router-dropped"),
    totalMs: Math.round(performance.now() - started),
    ...summary(text, body.stream === true),
    provider: seen,
  });
}

// What the client would have received: its finish reason, usage and how much text, not the text.
function summary(text: string, stream: boolean): object {
  const events = stream ? text.split("\n\n") : [text];
  const values = events
    .map((event) => (stream ? eventData(event) : event))
    .filter((data) => data.startsWith("{"))
    .map((data) => JSON.parse(data) as Json);
  let characters = 0;
  let finish: unknown;
  let usage: unknown;
  for (const value of values) {
    usage = value.usage ?? usage;
    const choice = ((value.choices ?? []) as Json[])[0];
    const part = (choice?.delta ?? choice?.message) as { content?: string } | undefined;
    characters += part?.content?.length ?? 0;
    finish = choice?.finish_reason ?? finish;
  }
  const comments = stream
    ? { started: text.split(": started").length - 1, pings: text.split(": ping").length - 1 }
    : {};
  return { characters, finish, usage, done: text.includes("data: [DONE]"), ...comments };
}

// Calls the provider directly, past the adapter, to check a claim about the API itself.
async function direct(name: string, path: string, body: object): Promise<void> {
  if (skipped(name)) return;
  const response = await limitedFetch(`${origin}/v1/${path}`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-api-key": key,
      "anthropic-version": "2026-10-21",
    },
    body: JSON.stringify({ model, ...body }),
  });
  say(name, {
    status: response.status,
    body: shape(await response.json().catch(() => null)),
  });
}

const user = (content: string) => ({ role: "user", content }) as const;
const HELLO = [user("Reply with the single word hello.")];
const COUNT = [user("Count from 1 to 30 in digits, separated by spaces, and write nothing else.")];
const PUZZLE = [
  user(
    "Find every way to place 8 queens on a chessboard so that none attacks another and queen 1 " +
      "is on a1. Check each one, then give only the number of ways.",
  ),
];
const SYSTEM = [{ role: "system", content: "Answer in French." } as const, ...HELLO];

for (const stream of [false, true]) {
  const kind = stream ? "stream" : "complete";
  await run(`${kind}: end_turn`, { messages: HELLO, max_tokens: 400, stream });
  await run(`${kind}: system message`, { messages: SYSTEM, max_tokens: 400, stream });
  await run(`${kind}: stop_sequence`, { messages: COUNT, max_tokens: 600, stop: " 7", stream });
  await run(`${kind}: max_tokens`, { messages: COUNT, max_tokens: 12, stream }, { effort: "low" });
  await run(`${kind}: dropped fields`, {
    messages: HELLO,
    max_tokens: 400,
    temperature: 0,
    top_p: 0.5,
    user: "example",
    stream,
  });
  await run(`${kind}: wrong key`, { messages: HELLO, max_tokens: 16, stream }, { key: "wrong" });
  await run(
    `${kind}: unknown model`,
    { messages: HELLO, max_tokens: 16, stream },
    { model: "no-such-model" },
  );
}
await direct("the provider's own prompt count", "messages/count_tokens", { messages: HELLO });
await direct("temperature sent anyway", "messages", {
  messages: HELLO,
  max_tokens: 16,
  temperature: 0,
});
// Does hidden thinking use up max_tokens? If so: finish length and little or no text.
await run("small limit, much thinking", { messages: PUZZLE, max_tokens: 200 }, { effort: "max" });
await run(
  "long thinking, streamed",
  { messages: PUZZLE, max_tokens: 24_000, stream: true },
  { effort: "high" },
);
say("total", { requests, maxTokensAsked: outputTokens });
