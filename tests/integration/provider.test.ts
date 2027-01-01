// M7 exit proof (docs/plans/2026-12-29-m7-provider-gateway.md, Task 6), against router-provider of
// scripts/stack-up.sh. Each tier has a provider process of its own, which this file starts and
// really kills, before and after the answer started.
//
// A complex request ranks the most capable tier first: large, small, economy for dev-client-decide,
// and frontier (the Claude-format provider), large, small, economy for dev-client-provider.
import { spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { join } from "node:path";
import { CHUNKS } from "@llm-router/mock-provider";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import {
  GATEWAY_PROVIDER,
  PROMPT_MARKER,
  ROOT,
  ROUTER_PROVIDER,
  eventually,
  gatewayHeaders,
  logLines,
  metricValue,
  token,
} from "./stack.ts";
import { routerFetch } from "../support/router-fetch.ts";

const PORTS = {
  small: process.env.PROVIDER_SMALL_PORT ?? "8091",
  large: process.env.PROVIDER_LARGE_PORT ?? "8092",
  frontier: process.env.PROVIDER_FRONTIER_PORT ?? "8093",
  economy: process.env.PROVIDER_ECONOMY_PORT ?? "8094",
};
type Tier = keyof typeof PORTS;
const TIERS = Object.keys(PORTS) as Tier[];
const RESTRICTED = "RSTR-123456"; // restricted for both tenants; only small may see that class

type Line = Record<string, unknown>;
const sleep = (ms: number) => new Promise((done) => setTimeout(done, ms));

// Provider processes.
const providers = new Map<Tier, ChildProcess>();

async function callsTo(tier: Tier): Promise<number> {
  const response = await fetch(`http://127.0.0.1:${PORTS[tier]}/__control/stats`);
  return ((await response.json()) as { chat_requests: number }).chat_requests;
}

async function startProvider(tier: Tier): Promise<void> {
  const cli = join(ROOT, "packages", "mock-provider", "src", "cli.ts");
  providers.set(tier, spawn("node", [cli, "--port", PORTS[tier]], { stdio: "ignore" }));
  for (let i = 0; i < 100; i += 1) {
    try {
      await callsTo(tier);
      return;
    } catch {
      await sleep(100);
    }
  }
  throw new Error(`the provider of ${tier} did not start`);
}

async function kill(tier: Tier): Promise<void> {
  const provider = providers.get(tier);
  providers.delete(tier);
  if (provider === undefined) return;
  const gone = once(provider, "exit");
  provider.kill("SIGKILL");
  await gone;
}

async function arm(tier: Tier, mode: string): Promise<void> {
  const url = `http://127.0.0.1:${PORTS[tier]}/__control/next-fault`;
  const response = await fetch(url, { method: "POST", body: JSON.stringify({ mode }) });
  if (!response.ok) throw new Error(`could not arm ${mode} on ${tier}`);
}

// The provider holds the request and has sent nothing: kill it now.
async function killWhileItWorks(tier: Tier): Promise<void> {
  for (let i = 0; i < 200 && (await callsTo(tier)) === 0; i += 1) await sleep(10);
  expect(await callsTo(tier)).toBe(1);
  await kill(tier);
}

// Requests to the router.
type Request = { client: string; text?: string; key?: string };
type Sent = { requestId: string; response: Response };

async function send(request: Request): Promise<Sent> {
  const requestId = `provider-${randomUUID()}`;
  // Six messages and a code block make the request complex.
  const content = `${PROMPT_MARKER} ${request.text ?? ""}\n\`\`\`x\`\`\``;
  const response = await routerFetch(`${ROUTER_PROVIDER}/v1/chat/completions`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      authorization: `Bearer ${await token(request.client)}`,
      "x-request-id": requestId,
      ...(request.key === undefined ? {} : { "idempotency-key": request.key }),
    },
    body: JSON.stringify({
      messages: Array.from({ length: 6 }, () => ({ role: "user", content })),
      max_tokens: 16,
      stream: true,
    }),
  });
  return { requestId, response };
}

const outcome = ({ response }: Sent) => ({
  status: response.status,
  tier: response.headers.get("x-llm-router-tier"),
  reason: response.headers.get("x-llm-router-reason"),
});

// The answer's text, from every chunk the client received.
function answerText(sse: string): string {
  return sse
    .split("\n")
    .filter((line) => line.startsWith("data: {"))
    .map((line) => JSON.parse(line.slice(6)) as { choices?: { delta?: { content?: string } }[] })
    .map((chunk) => chunk.choices?.[0]?.delta?.content ?? "")
    .join("");
}
const count = (text: string, part: string) => text.split(part).length - 1;

// The router's lines for one request, once its last line is written.
async function linesOf({ requestId }: Sent): Promise<Line[]> {
  let lines: Line[] = [];
  await eventually(() => {
    lines = logLines("router-provider").filter((line) => line.requestId === requestId);
    return Promise.resolve(
      lines.some((line) => line.event === "request_completed" || line.event === "request_failed"),
    );
  }, 5_000);
  return lines;
}
const named = (lines: Line[], event: string) => lines.filter((line) => line.event === event);
const callsOf = (lines: Line[]) => named(lines, "upstream_started").map((line) => line.tier);

beforeEach(async () => {
  // A fresh process per test, so every count starts at 0.
  for (const tier of TIERS) await kill(tier);
  await Promise.all(TIERS.map(startProvider));
});
afterAll(async () => {
  for (const tier of TIERS) await kill(tier);
});

describe.each([
  { format: "OpenAI", client: "dev-client-decide", first: "large", next: "small" },
  { format: "Claude", client: "dev-client-provider", first: "frontier", next: "large" },
] as const)("a killed provider that speaks the $format format", ({ client, first, next }) => {
  it("before the answer: another tier gives one whole answer, settled once", async () => {
    await arm(first, "slow-headers");
    const pending = send({ client });
    await killWhileItWorks(first);
    const sent = await pending;
    expect(outcome(sent)).toEqual({ status: 200, tier: next, reason: "MOVED_AFTER_FAILURE" });
    const text = await sent.response.text();
    expect(answerText(text)).toBe(CHUNKS.join(""));
    expect(count(text, "[DONE]")).toBe(1);
    expect(text).not.toContain('"error"');

    const lines = await linesOf(sent);
    expect(callsOf(lines)).toEqual([first, first, next]);
    expect(await callsTo(next)).toBe(1);
    const settled = named(lines, "reservation_settled");
    expect(settled).toHaveLength(1);
    expect(settled[0]).toMatchObject({ tier: next });
    expect(settled[0]?.costMicro).toBeGreaterThan(0);
    expect(settled[0]?.costMicro).toBeLessThan(Number(settled[0]?.reservedMicro));
  });

  it("after the answer started: the text so far, one error event, and no second call", async () => {
    await arm(first, "stall");
    const sent = await send({ client });
    expect(outcome(sent)).toMatchObject({ status: 200, tier: first });
    expect(await callsTo(first)).toBe(1);
    await kill(first);
    const text = await sent.response.text();
    expect(answerText(text)).toBe(CHUNKS[0]);
    expect(count(text, '"error"')).toBe(1);
    expect(text).not.toContain("[DONE]");

    const lines = await linesOf(sent);
    expect(callsOf(lines)).toEqual([first]);
    for (const tier of TIERS.filter((other) => other !== first)) {
      expect(await callsTo(tier), tier).toBe(0);
    }
    expect(named(lines, "reservation_settled")).toHaveLength(1);
  });
});

it("restricted text goes to no tier its class forbids, although its only tier is killed", async () => {
  await arm("small", "slow-headers");
  const pending = send({ client: "dev-client-provider", text: RESTRICTED });
  await killWhileItWorks("small");
  const sent = await pending;
  expect(sent.response.status).toBe(502);
  const lines = await linesOf(sent);
  expect(callsOf(lines)).toEqual(["small", "small"]);
  for (const tier of ["large", "frontier", "economy"] as const) {
    expect(await callsTo(tier), tier).toBe(0);
  }
  expect(named(lines, "reservation_settled")).toEqual([expect.objectContaining({ costMicro: 0 })]);
});

describe("a repeated idempotency key", () => {
  it("makes no second call, also when the first request had to move", async () => {
    const request = { client: "dev-client-decide", key: randomUUID() };
    await arm("large", "slow-headers");
    const pending = send(request);
    await killWhileItWorks("large");
    const first = await pending;
    expect(first.response.status).toBe(200);
    await first.response.text();
    const repeat = await send(request);
    expect(outcome(repeat)).toMatchObject({ status: 409, reason: "IDEMPOTENCY_ANSWERED" });
    expect(callsOf(await linesOf(repeat))).toEqual([]);
    expect(await callsTo("small")).toBe(1);
  });

  it("works again after a request that got no answer", async () => {
    const request = { client: "dev-client-decide", key: randomUUID() };
    for (const tier of TIERS) await kill(tier);
    expect((await send(request)).response.status).toBe(502);
    await Promise.all(TIERS.map(startProvider));
    const again = await send(request);
    expect(again.response.status).toBe(200);
    expect(answerText(await again.response.text())).toBe(CHUNKS.join(""));
  });
});

it("one dropped connection: the same tier answers on the second call", async () => {
  await arm("large", "drop-before-headers");
  const sent = await send({ client: "dev-client-decide" });
  expect(outcome(sent)).toMatchObject({ status: 200, tier: "large" });
  expect(outcome(sent).reason).not.toBe("MOVED_AFTER_FAILURE");
  expect(answerText(await sent.response.text())).toBe(CHUNKS.join(""));
  expect(callsOf(await linesOf(sent))).toEqual(["large", "large"]);
});

// Last: it opens every tier's breaker.
it("every provider killed: 502, nothing charged, and every tier's breaker opens", async () => {
  for (const tier of TIERS) await kill(tier);
  const opened = new Set<unknown>();
  const statuses: number[] = [];
  for (let i = 0; i < 12 && opened.size < TIERS.length; i += 1) {
    const sent = await send({ client: "dev-client-provider" });
    statuses.push(sent.response.status);
    const lines = await linesOf(sent);
    expect(callsOf(lines).length).toBeLessThanOrEqual(3);
    for (const line of named(lines, "reservation_settled")) expect(line.costMicro).toBe(0);
    for (const line of named(lines, "tier_breaker_open")) opened.add(line.tier);
  }
  expect([...opened].sort()).toEqual([...TIERS].sort());
  expect(new Set(statuses)).toEqual(new Set([502]));

  await Promise.all(TIERS.map(startProvider));
  const recovered = await eventually(
    async () => (await send({ client: "dev-client-provider" })).response.status === 200,
    15_000,
  );
  expect(recovered).toBe(true);
}, 60_000);

it("the metrics show the failed calls, the saved requests and the possible provider cost", async () => {
  const series: [string, Record<string, string>][] = [
    ["llm_router_attempts_total", { event: "upstream_started", tier: "large", attempt: "2" }],
    ["llm_router_attempts_total", { event: "attempt_failed", upstreamClass: "connect" }],
    ["llm_router_saved_requests_total", { tier: "small", reason: "MOVED_AFTER_FAILURE" }],
    ["llm_router_saved_requests_total", { tier: "large", reason: "POLICY_CAPABLE" }],
    ["llm_router_unbilled_micro_total", { tier: "large" }],
    ["llm_router_log_events_total", { reason: "IDEMPOTENCY_ANSWERED" }],
  ];
  for (const [name, labels] of series) {
    const counted = await eventually(async () => (await metricValue(name, labels)) > 0, 20_000);
    expect(counted, `${name} ${JSON.stringify(labels)}`).toBe(true);
  }
}, 60_000);

// The runtime can end a request without an answer when its connection is refused
// (packages/spin-support/src/outbound.ts). Calls that overlap showed it, about 1 in 50.
it("a refused provider connection is always 502 UPSTREAM_ERROR from the gateway", async () => {
  await kill("large");
  const path = "/v1/tiers/large/chat/completions";
  const body = JSON.stringify({ messages: [{ role: "user", content: PROMPT_MARKER }] });
  const outcomes: Record<string, number> = {};
  const callFiftyTimes = async () => {
    for (let i = 0; i < 50; i += 1) {
      const headers = await gatewayHeaders(path, body, `provider-${randomUUID()}`);
      const response = await fetch(`${GATEWAY_PROVIDER}${path}`, { method: "POST", headers, body });
      const code = /"code":"(\w+)"/.exec(await response.text())?.[1] ?? "no code";
      const outcome = `${response.status.toString()} ${code}`;
      outcomes[outcome] = (outcomes[outcome] ?? 0) + 1;
    }
  };
  await Promise.all(Array.from({ length: 8 }, callFiftyTimes));
  expect(outcomes).toEqual({ "502 UPSTREAM_ERROR": 400 });
});
