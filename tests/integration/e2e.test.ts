import { randomBytes } from "node:crypto";
import { CHUNKS } from "@llm-router/mock-provider";
import { describe, expect, it } from "vitest";
import {
  PROMPT_MARKER,
  ROUTER,
  ROUTER_NO_COLLECTOR,
  ROUTER_NO_GATEWAY,
  armFault,
  chat,
  logLines,
  readLog,
  servicesInTrace,
} from "./stack.ts";

// Runs against the stack from scripts/stack-up.sh (see docs/runbooks/local.md). The tests share
// one mock provider, so they run in order and each arms at most one fault.
const COMPLETED_ID = "e2e-completed-0001";
const MID_STREAM_ID = "e2e-mid-stream-0001";
const LOGGED_APPS = ["router", "gateway"];

async function timed<T>(work: () => Promise<T>): Promise<{ value: T; ms: number }> {
  const started = Date.now();
  const value = await work();
  return { value, ms: Date.now() - started };
}

describe("end to end through router, gateway and mock provider", () => {
  it("streams five chunks and [DONE] with the three router headers", async () => {
    const response = await chat(ROUTER, { stream: true }, { "x-request-id": COMPLETED_ID });
    expect(response.status).toBe(200);
    expect(response.headers.get("x-request-id")).toBe(COMPLETED_ID);
    expect(response.headers.get("x-llm-router-tier")).toBe("small");
    expect(response.headers.get("x-llm-router-reason")).toBe("POLICY_CHEAPEST");
    const text = await response.text();
    for (const chunk of CHUNKS) expect(text).toContain(`"content":"${chunk}"`);
    expect(text.trimEnd().endsWith("data: [DONE]")).toBe(true);
  });

  it("returns the joined content for stream:false", async () => {
    const response = await chat(ROUTER, { stream: false });
    expect(response.status).toBe(200);
    expect(response.headers.get("x-llm-router-tier")).toBe("small");
    const body = (await response.json()) as { choices: { message: { content: string } }[] };
    expect(body.choices[0]?.message.content).toBe(CHUNKS.join(""));
  });

  it("ends a stream the provider breaks mid-way with an error event and no [DONE]", async () => {
    await armFault("mid-stream");
    const text = await (
      await chat(ROUTER, { stream: true }, { "x-request-id": MID_STREAM_ID })
    ).text();
    expect(text).toContain('"code":"UPSTREAM_ERROR"');
    expect(text).not.toContain("[DONE]");
  });

  it("ends a stalled stream with an error event within 3 s", async () => {
    await armFault("stall");
    const { value: text, ms } = await timed(async () =>
      (await chat(ROUTER, { stream: true })).text(),
    );
    expect(text).toContain('"code":"UPSTREAM_ERROR"');
    expect(ms).toBeLessThan(3000);
  });

  it("returns 502 UPSTREAM_ERROR within 3 s when the provider sends no headers", async () => {
    await armFault("slow-headers");
    const { value: response, ms } = await timed(() => chat(ROUTER, { stream: true }));
    expect(response.status).toBe(502);
    expect(response.headers.get("x-llm-router-reason")).toBe("UPSTREAM_ERROR");
    expect(ms).toBeLessThan(3000);
  });

  it("returns 502 UPSTREAM_ERROR, never a partial body, for truncated JSON", async () => {
    await armFault("truncated-json");
    const response = await chat(ROUTER, { stream: false });
    expect(response.status).toBe(502);
    expect(response.headers.get("x-llm-router-reason")).toBe("UPSTREAM_ERROR");
    expect(await response.json()).toMatchObject({ error: { code: "UPSTREAM_ERROR" } });
  });

  it("calls the provider again when it fails before the first token (ADR 0026)", async () => {
    for (const mode of ["before-first-token", "drop-before-headers", "drop-before-content"]) {
      await armFault(mode);
      const requestId = `e2e-retried-${mode}`;
      const response = await chat(ROUTER, { stream: true }, { "x-request-id": requestId });
      expect(response.status, mode).toBe(200);
      expect(response.headers.get("x-llm-router-reason"), mode).toBe("POLICY_CHEAPEST");
      expect((await response.text()).trimEnd().endsWith("data: [DONE]"), mode).toBe(true);
      const lines = logLines("router").filter((line) => line.requestId === requestId);
      expect(lines.filter((line) => line.event === "attempt_failed")).toHaveLength(1);
    }
  });

  it("returns 502 GATEWAY_UNAVAILABLE when the gateway is unreachable", async () => {
    const response = await chat(ROUTER_NO_GATEWAY, { stream: true });
    expect(response.status).toBe(502);
    expect(response.headers.get("x-llm-router-reason")).toBe("GATEWAY_UNAVAILABLE");
  });

  it("records one trace across router, ledger, gateway and classifier and logs its trace id with the decision", async () => {
    const traceId = randomBytes(16).toString("hex");
    const response = await chat(
      ROUTER,
      { stream: true },
      { traceparent: `00-${traceId}-${randomBytes(8).toString("hex")}-01` },
    );
    expect(response.status).toBe(200);
    await response.text();

    // A paid tier: the router reserves and settles in its region's ledger inside the same trace;
    // the dev config samples every request for the model check (ADR 0022).
    const expected = [
      "llm-router-classifier",
      "llm-router-edge",
      "llm-router-gateway",
      "llm-router-ledger",
    ];
    const services = await servicesInTrace(traceId, 30_000, expected);
    expect([...services].sort()).toEqual(expected);
    const decided = logLines("router").find(
      (line) => line.traceId === traceId && line.event === "route_decided",
    );
    expect(decided).toMatchObject({ reason: "POLICY_CHEAPEST", tier: "small" });
  }, 40_000);

  it("keeps serving when the trace collector is unreachable", async () => {
    const response = await chat(ROUTER_NO_COLLECTOR, { stream: true });
    expect(response.status).toBe(200);
    expect((await response.text()).trimEnd().endsWith("data: [DONE]")).toBe(true);
  });

  it("wrote structured logs in both apps, none containing the prompt", () => {
    for (const app of LOGGED_APPS) {
      const completed = logLines(app).some(
        (line) => line.requestId === COMPLETED_ID && line.event === "request_completed",
      );
      expect(completed, `${app} logged the completed test request`).toBe(true);
      expect(readLog(app)).not.toContain(PROMPT_MARKER);
      expect(readLog(app), `${app} logged no answer text`).not.toContain(CHUNKS[0]);
    }
    for (const app of LOGGED_APPS) {
      const failed = logLines(app).find(
        (line) => line.requestId === MID_STREAM_ID && line.event === "request_failed",
      );
      expect(failed, `${app} logged the broken stream as failed`).toMatchObject({
        reason: "UPSTREAM_ERROR",
      });
    }
    for (const app of ["router-no-gateway", "router-no-collector"]) {
      expect(readLog(app)).not.toContain(PROMPT_MARKER);
    }
  });
});
