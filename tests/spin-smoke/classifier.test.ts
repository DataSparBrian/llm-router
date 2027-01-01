import { readFileSync } from "node:fs";
import { importHmacKey } from "@llm-router/auth/assertion";
import { signedJson } from "@llm-router/auth/signed-request";
import {
  DECISION_PATH,
  DECISION_YES_MARKER,
  startMockProvider,
  type MockProvider,
} from "@llm-router/mock-provider";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { REGION, devKeys, startSpinApp, type SpinApp } from "./spin.ts";

const PROMPT_MARKER = "SECRET-PROMPT-7f3a";
const REQUEST_ID = "classifier-smoke-0001";
let mock: MockProvider;
let classifier: SpinApp;
const keys = () => Object.entries(devKeys("region-a/classifier.json") as Record<string, string>);

beforeAll(async () => {
  mock = await startMockProvider({ port: 0, host: "127.0.0.1" });
  classifier = await startSpinApp("classifier", {
    model_origin: mock.url,
    model_path: DECISION_PATH,
    assertion_keys: keys()
      .map(([kid, raw]) => `${kid}:${raw}`)
      .join(","),
    region: REGION,
  });
}, 90_000);

afterAll(async () => {
  await classifier.stop();
  await mock.close();
});

async function classify(texts: string[], kidIndex = 0): Promise<Response> {
  const [kid = "", raw = ""] = keys()[kidIndex] ?? [];
  const init = await signedJson(
    "POST",
    "/v1/classify",
    { tenant: "dev-tenant-a", requestId: REQUEST_ID, texts },
    {
      kid,
      key: await importHmacKey(new Uint8Array(Buffer.from(raw, "base64url")), "sign"),
      audience: "classifier",
      region: REGION,
    },
    REQUEST_ID,
    Date.now(),
  );
  return fetch(`${classifier.url}/v1/classify`, init);
}

describe("classifier under Spin (ADR 0021)", () => {
  it("answers with no flags when the model scores below every threshold", async () => {
    const response = await classify([PROMPT_MARKER]);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      complete: true,
      flags: { dataClasses: [], safetyCategories: [] },
    });
  });

  it("raises each check's configured flag when the model says yes, with either rotation key", async () => {
    for (const index of [0, 1]) {
      const response = await classify([`${PROMPT_MARKER} ${DECISION_YES_MARKER}`], index);
      const body = (await response.json()) as { flags: { safetyCategories: string[] } };
      expect(body).toMatchObject({ complete: true, flags: { dataClasses: ["restricted"] } });
      expect(body.flags.safetyCategories).toContain("prompt_injection");
    }
  });

  it("refuses an unsigned call 401 and a failing model server 503", async () => {
    const unsigned = await fetch(`${classifier.url}/v1/classify`, {
      method: "POST",
      body: JSON.stringify({ tenant: "t", requestId: REQUEST_ID, texts: ["x"] }),
    });
    expect(unsigned.status).toBe(401);
    await fetch(`${mock.url}/__control/decision`, {
      method: "POST",
      body: JSON.stringify({ status: 503 }),
    });
    const down = await classify(["x"]);
    expect(down.status).toBe(503);
    expect(down.headers.get("x-llm-router-reason")).toBe("MODEL_UNAVAILABLE");
    await fetch(`${mock.url}/__control/reset`, { method: "POST" });
  });

  it("writes prompt-free logs", async () => {
    await classifier.stop();
    const log = readFileSync(classifier.logFile, "utf8");
    expect(log).toContain(`"requestId":"${REQUEST_ID}"`);
    expect(log).not.toContain(PROMPT_MARKER);
  });
});
