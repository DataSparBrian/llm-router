// Requests through the edges of the running stack (ADR 0031): the edge's own behaviour is tested in
// tests/edge; this checks that it, the router and the issuer fit together.
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { rmSync } from "node:fs";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterAll, describe, expect, it } from "vitest";
import { EDGE_A, EDGE_B, chatThroughEdge, tokenFromEdge } from "../support/edge-client.ts";
import { tenantHost } from "../support/router-fetch.ts";
import {
  MOCK,
  PROMPT_MARKER,
  ROOT,
  STACK_DIR,
  edgeMetrics,
  eventually,
  ledgerDrill,
  logLines,
  metricValue,
  requestToken,
} from "./stack.ts";

const inA = tenantHost("dev-tenant-a");
const chat = (port: number, name: string, token: string, requestId: string) =>
  chatThroughEdge(port, name, {
    token,
    prompt: PROMPT_MARKER,
    headers: { "x-request-id": requestId },
  });

// How many of these requests each of region A's two routers logged.
const servedBy = (requestIds: string[]): number[] =>
  ["router", "router-2"].map((app) => {
    const logged = new Set(logLines(app).map((line) => line.requestId));
    return requestIds.filter((id) => logged.has(id)).length;
  });

describe("through the edge", () => {
  it.each([
    ["region A's edge", EDGE_A],
    ["region B's edge, which passes the connection on", EDGE_B],
  ])("a region A client gets a token and a streamed answer: %s", async (_, port) => {
    const token = await tokenFromEdge();
    const requestId = randomUUID();
    const response = await chat(port, inA, token, requestId);
    expect(response.status).toBe(200);
    expect(response.headers.get("x-request-id")).toBe(requestId);
    expect((await response.text()).trimEnd().endsWith("data: [DONE]")).toBe(true);
    const logged = await eventually(
      () => Promise.resolve(servedBy([requestId]).some((count) => count > 0)),
      5_000,
    );
    expect(logged, "one of region A's routers logged the client's request id").toBe(true);
    expect(logLines("router-b").some((line) => line.requestId === requestId)).toBe(false);
  });

  it("a region B client gets its token from region B's own issuer, and an answer", async () => {
    const token = await tokenFromEdge(EDGE_B, "dev-client-b", "region-b");
    const response = await chat(
      EDGE_B,
      tenantHost("dev-tenant-b", "region-b"),
      token,
      randomUUID(),
    );
    expect(response.status).toBe(200);
    await response.text();
  });

  it("the edge's counters reach its region's collector, without a hostname", async () => {
    const requests = () =>
      metricValue("llm_router_edge_cluster_upstream_rq_total", { envoy_cluster_name: "router" });
    const before = await requests();
    await (await chat(EDGE_A, inA, await tokenFromEdge(), randomUUID())).text();
    expect(await eventually(async () => (await requests()) > before, 20_000)).toBe(true);
    expect(await edgeMetrics()).not.toContain("example.com");
  }, 30_000);

  it("another tenant's hostname is refused by the router", async () => {
    const other = tenantHost("dev-tenant-std");
    const response = await chat(EDGE_A, other, await tokenFromEdge(), randomUUID());
    expect(response.status).toBe(421);
    expect(response.headers.get("x-llm-router-reason")).toBe("MISDIRECTED_REQUEST");
    await response.text();
  });
});

// ADR 0035. Each test leaves both routers running and listed.
describe("two routers behind region A's edge", () => {
  const node = (...args: string[]) =>
    promisify(execFile)(join(ROOT, "scripts/router-node.sh"), args, { cwd: ROOT });
  const inFree = tenantHost("dev-tenant-free"); // served by the free tier, so without the ledger

  type Answer = { requestId: string; status: number; reason: string | null; whole: boolean };
  async function ask(name: string, token: string): Promise<Answer> {
    const requestId = randomUUID();
    const response = await chat(EDGE_A, name, token, requestId);
    const text = await response.text().catch(() => "cut off");
    return {
      requestId,
      status: response.status,
      reason: response.headers.get("x-llm-router-reason"),
      whole: text.trimEnd().endsWith("data: [DONE]"),
    };
  }
  const askMany = (count: number, name: string, token: string) =>
    Promise.all(Array.from({ length: count }, () => ask(name, token)));
  const pace = (gapMs?: number) =>
    fetch(`${MOCK}/__control/pace`, { method: "POST", body: JSON.stringify({ gapMs }) });
  const ids = (answers: Answer[]) => answers.map(({ requestId }) => requestId);
  const allServed = (answers: Answer[]) => {
    expect(answers.filter(({ status, whole }) => status !== 200 || !whole)).toEqual([]);
  };
  const pause = (ms: number) => new Promise((done) => setTimeout(done, ms));

  afterAll(async () => {
    await pace();
  });

  it("one stopped: new requests are served at once, and it comes back", async () => {
    const token = await requestToken("dev-client-free");
    await node("stop", "1");
    try {
      const answers = await askMany(10, inFree, token);
      allServed(answers);
      await pause(500); // for the log
      expect(servedBy(ids(answers))).toEqual([0, 10]);
    } finally {
      await node("start", "1");
    }
    const after = await askMany(10, inFree, token);
    allServed(after);
    await pause(500);
    for (const count of servedBy(ids(after))) expect(count).toBeGreaterThan(0);
  }, 90_000);

  it("one drained while answers are open: none is cut off, and new requests are served", async () => {
    const token = await requestToken("dev-client-free");
    await pace(500); // an answer then takes about 2.5 s
    try {
      const open = askMany(10, inFree, token);
      await pause(1_000);
      const drained = node("drain", "1");
      await pause(1_000);
      const during = await askMany(5, inFree, token);
      const opened = await open;
      await drained;
      allServed([...opened, ...during]);
      const [onFirst] = servedBy(ids(opened));
      expect(onFirst, "router 1 had open answers").toBeGreaterThan(0);
      expect(servedBy(ids(during))).toEqual([0, 5]);
      allServed(await askMany(5, inFree, token));
    } finally {
      await pace();
      await node("start", "1");
    }
  }, 90_000);

  it("the regional ledger stopped: both stay in use and free requests are served", async () => {
    const paid = await tokenFromEdge();
    const free = await requestToken("dev-client-free");
    ledgerDrill("stop", "ledger-a");
    try {
      const refused = await askMany(10, inA, paid);
      expect(new Set(refused.map(({ reason }) => reason))).toEqual(new Set(["BUDGET_UNAVAILABLE"]));
      await pause(2_500); // two readiness checks
      const answers = await askMany(20, inFree, free);
      allServed(answers);
      await pause(500);
      for (const count of servedBy(ids(answers))) expect(count).toBeGreaterThan(0);
    } finally {
      ledgerDrill("repair");
    }
    await pause(5_000); // the routers' ledger breakers
  }, 90_000);

  it("both stopped, one back without any signing key: its first burst is served", async () => {
    const token = await requestToken("dev-client-free");
    await Promise.all([node("stop", "1"), node("stop", "2")]);
    try {
      const [refused] = await askMany(1, inFree, token);
      expect(refused).toMatchObject({ status: 503, reason: "SITE_UNAVAILABLE" });
      for (const end of ["", "-shm", "-wal"]) {
        rmSync(join(STACK_DIR, `router-2-auth-keys.db${end}`), { force: true });
      }
      await node("start", "2");
      allServed(await askMany(20, inFree, token));
    } finally {
      await node("start", "1");
    }
  }, 90_000);
});
