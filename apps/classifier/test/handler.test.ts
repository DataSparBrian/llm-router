import { randomBytes, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { importHmacKey } from "@llm-router/auth/assertion";
import { signedJson } from "@llm-router/auth/signed-request";
import { createLogger, parseClassifierConfig, type ClassifierConfig } from "@llm-router/contracts";
import { describe, expect, it, vi } from "vitest";
import { handleRequest, type HandlerDeps } from "../src/handler.ts";

const example = readFileSync(new URL("../../../config/example.yaml", import.meta.url), "utf8");
const CONFIG = parseClassifierConfig(example); // checks: restricted_data (class), injection (category)
const RAW = new Uint8Array(randomBytes(32));
const MODEL_ORIGIN = "http://model.test:8000";
const VARIABLES: Record<string, string> = {
  model_origin: MODEL_ORIGIN,
  model_path: "/v1/decide",
  assertion_keys: `classifier-test-1:${Buffer.from(RAW).toString("base64url")}`,
  classifier_audience: "classifier",
  region: "region-a",
};
const NOW = 1_000_000;
const REQUEST_ID = "classify-0001";

type Setup = {
  model?: (body: Record<string, unknown>) => Promise<Response>;
  config?: ClassifierConfig;
  variables?: Record<string, string>;
};

function setup(options: Setup = {}) {
  const lines: string[] = [];
  const modelCalls: Record<string, unknown>[] = [];
  const fetchStub = vi.fn((url: string | URL | Request, init?: RequestInit) => {
    const body = JSON.parse(init?.body as string) as Record<string, unknown>;
    modelCalls.push({
      url: url instanceof Request ? url.url : url.toString(),
      ...body,
    });
    return options.model
      ? options.model(body)
      : Promise.resolve(answers({ restricted_data: 0.1, injection: 0.1 }));
  });
  const variables = options.variables ?? VARIABLES;
  const deps: HandlerDeps = {
    config: options.config ?? CONFIG,
    getVariable: (name) => (Object.hasOwn(variables, name) ? (variables[name] ?? null) : null),
    fetch: fetchStub,
    log: createLogger((line) => lines.push(line)),
    newId: () => "generated-0001",
    now: () => NOW,
    monotonicMs: () => 0,
  };
  return { deps, lines, modelCalls };
}

function answers(scores: Record<string, number>): Response {
  return Response.json({
    model: "any",
    answers: Object.fromEntries(Object.entries(scores).map(([k, v]) => [k, { noul: v }])),
  });
}

async function signed(
  body: unknown,
  signer: { audience?: string; key?: Uint8Array<ArrayBuffer> } = {},
) {
  const init = await signedJson(
    "POST",
    "/v1/classify",
    body,
    {
      kid: "classifier-test-1",
      key: await importHmacKey(signer.key ?? RAW, "sign"),
      audience: signer.audience ?? "classifier",
      region: "region-a",
    },
    REQUEST_ID,
    NOW,
  );
  return new Request("http://classifier.test/v1/classify", init);
}

const REQUEST = { tenant: "tenant-a", requestId: REQUEST_ID, texts: ["hello", "user"] };

describe("authentication (ADR 0016)", () => {
  it("a missing, wrong-audience or wrongly keyed assertion is 401, and the model is not called", async () => {
    const plain = new Request("http://classifier.test/v1/classify", {
      method: "POST",
      body: JSON.stringify(REQUEST),
    });
    for (const request of [
      plain,
      await signed(REQUEST, { audience: "ledger" }),
      await signed(REQUEST, { key: new Uint8Array(randomBytes(32)) }),
    ]) {
      const s = setup();
      const response = await handleRequest(request, s.deps);
      expect(response.status).toBe(401);
      expect(response.headers.get("x-llm-router-reason")).toBe("ASSERTION_INVALID");
      expect(s.modelCalls).toHaveLength(0);
    }
  });

  it("missing variables are CONFIG_INVALID", async () => {
    const s = setup({ variables: { ...VARIABLES, model_path: "no-slash" } });
    expect((await handleRequest(await signed(REQUEST), s.deps)).status).toBe(500);
  });
});

describe("model checks (D3, D7)", () => {
  it("sends the texts joined by newlines and the configured questions; nothing else", async () => {
    const s = setup();
    const response = await handleRequest(await signed(REQUEST), s.deps);
    expect(response.status).toBe(200);
    expect(s.modelCalls[0]).toEqual({
      url: `${MODEL_ORIGIN}/v1/decide`,
      state: "hello\nuser",
      questions: {
        restricted_data: { type: "noul", instructions: CONFIG.model.checks[0]?.question },
        injection: { type: "noul", instructions: CONFIG.model.checks[1]?.question },
      },
    });
  });

  it("an answer at or above a check's threshold raises its flag; below it, none", async () => {
    const s = setup({
      model: () => Promise.resolve(answers({ restricted_data: 0.5, injection: 0.49 })),
    });
    const response = await handleRequest(await signed(REQUEST), s.deps);
    expect(await response.json()).toEqual({
      complete: true,
      flags: { dataClasses: ["restricted"], safetyCategories: [] },
    });
    const both = setup({
      model: () => Promise.resolve(answers({ restricted_data: 0.9, injection: 0.9 })),
    });
    expect(await (await handleRequest(await signed(REQUEST), both.deps)).json()).toEqual({
      complete: true,
      flags: { dataClasses: ["restricted"], safetyCategories: ["prompt_injection"] },
    });
  });

  it("text over max_text_bytes is not sent and gives complete: false", async () => {
    const s = setup();
    const big = { ...REQUEST, texts: ["x".repeat(CONFIG.model.max_text_bytes + 1)] };
    const response = await handleRequest(await signed(big), s.deps);
    expect(await response.json()).toEqual({
      complete: false,
      flags: { dataClasses: [], safetyCategories: [] },
    });
    expect(s.modelCalls).toHaveLength(0);
  });

  it("a model server that fails, is slow or answers wrongly gives 503 MODEL_UNAVAILABLE", async () => {
    const fast = { ...CONFIG, model: { ...CONFIG.model, timeout_ms: 30 } };
    const cases: [() => Promise<Response>, string][] = [
      [() => Promise.reject(new Error("connection refused")), "connect"],
      [() => new Promise<Response>(() => undefined), "timeout"],
      [() => Promise.resolve(new Response("", { status: 502 })), "unavailable"],
      [() => Promise.resolve(new Response("", { status: 403 })), "auth"],
      [() => Promise.resolve(answers({ restricted_data: 0.9 })), "contract"],
      [() => Promise.resolve(new Response("not json")), "contract"],
    ];
    for (const [model, failure] of cases) {
      const s = setup({ model, config: fast });
      const started = Date.now();
      const response = await handleRequest(await signed(REQUEST), s.deps);
      expect(Date.now() - started).toBeLessThan(1_000);
      expect(response.status, failure).toBe(503);
      expect(response.headers.get("x-llm-router-reason")).toBe("MODEL_UNAVAILABLE");
      expect(response.headers.get("retry-after")).toBe("2");
      const line = s.lines.map((l) => JSON.parse(l) as Record<string, unknown>).at(-1);
      expect(line).toMatchObject({ event: "request_failed", modelFailure: failure });
    }
  });
});

describe("input and privacy", () => {
  it("malformed bodies are 400 without a model call", async () => {
    for (const body of [{ ...REQUEST, texts: [] }, { ...REQUEST, extra: 1 }, "not an object"]) {
      const s = setup();
      expect((await handleRequest(await signed(body), s.deps)).status).toBe(400);
      expect(s.modelCalls).toHaveLength(0);
    }
  });

  it("no reply or log line carries request text, on any outcome", async () => {
    const marker = `SECRET-PROMPT-${randomUUID()}`;
    const fast = { ...CONFIG, model: { ...CONFIG.model, timeout_ms: 30 } };
    for (const [model, texts] of [
      [() => Promise.resolve(answers({ restricted_data: 0.9, injection: 0.9 })), [marker]],
      [() => Promise.resolve(new Response(marker, { status: 500 })), [marker]],
      [() => Promise.resolve(new Response(marker)), [marker]],
      [undefined, ["x".repeat(9000) + marker]],
    ] as const) {
      const s = setup({ ...(model === undefined ? {} : { model }), config: fast });
      const response = await handleRequest(await signed({ ...REQUEST, texts }), s.deps);
      expect(await response.text()).not.toContain(marker);
      for (const line of s.lines) expect(line).not.toContain(marker);
    }
  });

  it("healthz answers without variables; other paths and methods are refused", async () => {
    const s = setup({ variables: {} });
    expect((await handleRequest(new Request("http://c.test/healthz"), s.deps)).status).toBe(200);
    expect((await handleRequest(new Request("http://c.test/other"), s.deps)).status).toBe(404);
    expect((await handleRequest(new Request("http://c.test/v1/classify"), s.deps)).status).toBe(
      405,
    );
  });
});
