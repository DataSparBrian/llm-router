// M5 exit proof and drills (docs/plans/2026-12-17-m5-classifier.md, Task 6), against the stack from
// scripts/stack-up.sh. The stack's config (scripts/gen-keys.ts) gives dev-tenant-open the baseline
// open [large, economy, small] and a detector for RSTR-<6 digits> as restricted [small]; every
// request is sampled for the model check. afterAll repairs the classifier and the ledger.
import { randomInt, randomUUID } from "node:crypto";
import { afterAll, describe, expect, it } from "vitest";
import {
  ROUTER,
  classifierDrill,
  eventually,
  ledgerAdmin,
  ledgerDrill,
  logLines,
  requestsByModel,
  token,
  warmKeys,
} from "./stack.ts";
import { routerFetch } from "../support/router-fetch.ts";

afterAll(() => {
  classifierDrill("repair");
  ledgerDrill("repair");
}, 120_000);

const CLASSIFIER_TIMEOUT_MS = 500; // classifier_timeout_ms default (apps/router/spin.toml)
const BREAKER_OPEN_MS = 5_000; // CLASSIFIER_BREAKER in apps/router/src/handler.ts
const sleep = (ms: number) => new Promise((done) => setTimeout(done, ms));

// A generated restricted reference, different every time (no fixed secret-shaped literal).
const restricted = () => `RSTR-${String(randomInt(100_000, 1_000_000))}`;

type Sent = {
  status: number;
  tier: string | null;
  reason: string | null;
  firstByteMs: number;
  totalMs: number;
};

async function send(client: string, body: Record<string, unknown>): Promise<Sent> {
  const started = Date.now();
  const response = await routerFetch(`${ROUTER}/v1/chat/completions`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${await token(client)}` },
    body: JSON.stringify(body),
  });
  const reader = response.body?.getReader();
  let firstByteMs = Date.now() - started;
  if (reader !== undefined) {
    const first = await reader.read();
    firstByteMs = Date.now() - started;
    if (!first.done) while (!(await reader.read()).done);
  }
  return {
    status: response.status,
    tier: response.headers.get("x-llm-router-tier"),
    reason: response.headers.get("x-llm-router-reason"),
    firstByteMs,
    totalMs: Date.now() - started,
  };
}

const user = (content: string) => ({ role: "user", content });

// Every scanned field (plan D9), with and without the restricted reference.
function bodies(sensitive: string): Record<string, Record<string, unknown>> {
  return {
    "user message": { messages: [user(`please summarise case ${sensitive}`)] },
    "system message": {
      messages: [{ role: "system", content: `context ${sensitive}` }, user("summarise")],
    },
    "assistant message": {
      messages: [user("hi"), { role: "assistant", content: `about ${sensitive}` }, user("more")],
    },
    "user field": { messages: [user("summarise")], user: `client ${sensitive}` },
    "stop string": { messages: [user("summarise")], stop: ["END", `stop ${sensitive}`] },
  };
}

// Requests per model the mock saw during `run`.
async function modelsDuring(run: () => Promise<void>): Promise<Record<string, number>> {
  const before = await requestsByModel();
  await run();
  const after = await requestsByModel();
  const delta: Record<string, number> = {};
  for (const [model, count] of Object.entries(after)) {
    const added = count - (before[model] ?? 0);
    if (added > 0) delta[model] = added;
  }
  return delta;
}

describe("M5 exit proof: detected restricted text never reaches a forbidden tier", () => {
  it("first choice: in every scanned field, only small; the same texts without it reach large", async () => {
    for (const stream of [true, false]) {
      const detected = await modelsDuring(async () => {
        for (const [field, body] of Object.entries(bodies(restricted()))) {
          const sent = await send("dev-client-open", { ...body, stream });
          expect(sent, field).toMatchObject({ status: 200, tier: "small" });
        }
      });
      expect(detected).toEqual({ "small-model": 5 });

      const control = await modelsDuring(async () => {
        for (const [field, body] of Object.entries(bodies("REF-12"))) {
          const sent = await send("dev-client-open", { ...body, stream });
          expect(sent, field).toMatchObject({ status: 200, tier: "large" });
        }
      });
      expect(control).toEqual({ "large-model": 5 });
    }
  });

  it("budget downgrade: restricted text is refused rather than moved to the free tier", async () => {
    // dev-tenant-thrifty (baseline open) has budget 0 before its first request, so its region
    // never holds a slice: small does not fit, and economy, which would, is forbidden.
    ledgerAdmin("budget", "dev-tenant-thrifty", "0", "downgrade");
    const detected = await modelsDuring(async () => {
      const sent = await send("dev-client-thrifty", bodies(restricted())["user message"] ?? {});
      expect(sent).toMatchObject({ status: 402, reason: "BUDGET_EXHAUSTED" });
    });
    expect(detected).toEqual({});
    const control = await modelsDuring(async () => {
      const sent = await send("dev-client-thrifty", bodies("REF-12")["user message"] ?? {});
      expect(sent).toMatchObject({ status: 200, tier: "economy", reason: "BUDGET_DOWNGRADED" });
    });
    expect(control).toEqual({ "economy-model": 1 });
  });

  it("oversize: text too large to scan gets the fallback class (small), not the baseline", async () => {
    const big = { messages: [user("x ".repeat(33_000))] };
    const sent = await modelsDuring(async () => {
      expect(await send("dev-client-open", big)).toMatchObject({ status: 200, tier: "small" });
    });
    expect(sent).toEqual({ "small-model": 1 });
  });
});

describe("M5 failure modes", () => {
  const plain = () => ({ messages: [user(`hello ${randomUUID()}`)], stream: true });

  // Served on the same tier, first byte not held back by the check.
  async function servedNormally(): Promise<Sent> {
    const sent = await send("dev-client-a", plain());
    expect(sent).toMatchObject({ status: 200, tier: "small" });
    expect(sent.firstByteMs).toBeLessThan(CLASSIFIER_TIMEOUT_MS);
    return sent;
  }

  async function breakerClosedAgain(): Promise<boolean> {
    return eventually(async () => {
      await send("dev-client-a", plain());
      return logLines("router").some(
        (line) =>
          line.event === "classifier_breaker_closed" && Date.parse(String(line.time)) > repairedAt,
      );
    }, 20_000);
  }
  let repairedAt = 0;

  it("classifier stopped: served; failures logged as connect; the breaker opens, then closes after repair", async () => {
    classifierDrill("stop");
    try {
      for (let i = 0; i < 4; i += 1) {
        const sent = await servedNormally();
        expect(sent.totalMs).toBeLessThan(CLASSIFIER_TIMEOUT_MS + 1_000);
      }
      const lines = logLines("router");
      expect(
        lines.some((l) => l.event === "model_unavailable" && l.modelFailure === "connect"),
      ).toBe(true);
      expect(lines.some((l) => l.event === "classifier_breaker_open")).toBe(true);
    } finally {
      classifierDrill("start");
    }
    repairedAt = Date.now();
    await sleep(BREAKER_OPEN_MS);
    expect(await breakerClosedAgain()).toBe(true);
  }, 60_000);

  it("classifier paused: each answer ends at most the timeout late until the breaker opens, then on time", async () => {
    const baseline = (await servedNormally()).totalMs;
    classifierDrill("pause");
    try {
      const late: number[] = [];
      for (let i = 0; i < 3; i += 1) late.push((await servedNormally()).totalMs);
      for (const ms of late) {
        expect(ms).toBeGreaterThanOrEqual(CLASSIFIER_TIMEOUT_MS - 50);
        expect(ms).toBeLessThan(CLASSIFIER_TIMEOUT_MS + 1_000);
      }
      // The breaker is open now: no call, so nothing to wait for.
      const open = await servedNormally();
      expect(open.totalMs).toBeLessThan(baseline + 200);
      expect(
        logLines("router").some(
          (l) => l.event === "model_unavailable" && l.modelFailure === "timeout",
        ),
      ).toBe(true);
    } finally {
      classifierDrill("resume");
    }
    repairedAt = Date.now();
    await sleep(BREAKER_OPEN_MS);
    expect(await breakerClosedAgain()).toBe(true);
  }, 60_000);

  it("a wrong key is logged as auth, and requests are served", async () => {
    const since = Date.now();
    classifierDrill("wrong-key");
    try {
      await servedNormally();
      expect(
        logLines("router").some(
          (l) =>
            l.event === "model_unavailable" &&
            l.modelFailure === "auth" &&
            Date.parse(String(l.time)) >= since,
        ),
      ).toBe(true);
    } finally {
      classifierDrill("right-key");
    }
  }, 60_000);

  it("one tenant's large texts do not slow another tenant", async () => {
    await warmKeys();
    const heavy = Array.from({ length: 8 }, () =>
      send("dev-client-table", { messages: [user("x ".repeat(32_000))], stream: true }),
    );
    const others = await Promise.all(Array.from({ length: 4 }, () => servedNormally()));
    await Promise.all(heavy);
    for (const sent of others) expect(sent.totalMs).toBeLessThan(2_000);
  });

  it("a block tenant gets 413 for text too large to screen", async () => {
    const sent = await send("dev-client-table", { messages: [user("x".repeat(70_000))] });
    expect(sent).toMatchObject({ status: 413, reason: "TEXT_TOO_LARGE_TO_SCREEN" });
  });

  it("a free_first tenant is served economy during a ledger outage; a paid tenant is refused", async () => {
    ledgerDrill("stop", "ledger-a");
    try {
      expect(await send("dev-client-free", plain())).toMatchObject({
        status: 200,
        tier: "economy",
      });
      expect(await send("dev-client-a", plain())).toMatchObject({
        status: 503,
        reason: "BUDGET_UNAVAILABLE",
      });
    } finally {
      ledgerDrill("start", "ledger-a");
    }
  }, 60_000);
});
