// M9 exit proof (docs/plans/2027-01-01-m9-residency.md, Task 7): what belongs to a tenant of
// region A never reaches region B, also when its connection arrives there. Everything is searched
// twice: region A must hold what region B must not, or the search itself does not work.
import { execFileSync, spawn } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { once } from "node:events";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeAll, describe, expect, it } from "vitest";
import { devHostLabel } from "../../scripts/gen-keys.ts";
import { EDGE_A, EDGE_B, chatThroughEdge, tokenFromEdge } from "../support/edge-client.ts";
import { tenantHost } from "../support/router-fetch.ts";
import {
  JAEGER,
  JAEGER_B,
  METRICS,
  METRICS_B,
  MOCK,
  ROOT,
  STACK_DIR,
  eventually,
  requestToken,
  servicesInTrace,
} from "./stack.ts";

type Region = "region-a" | "region-b";
const SERVICES = {
  "region-a": ["router", "router-2", "gateway", "issuer", "ledger-a", "classifier-a"],
  "region-b": ["router-b", "gateway-b", "issuer-b", "ledger-b", "classifier-b", "mock-b"],
};
const CONTAINERS = {
  "region-a": ["edge-a", "collector", "jaeger", "redis", "proxy", "postgres", "ledger-db-proxy"],
  "region-b": [
    ...["edge-b", "collector-b", "jaeger-b", "redis-b", "proxy-b", "postgres-b"],
    "ledger-db-proxy-b",
  ],
};
const compose = (...args: string[]) =>
  execFileSync(
    "docker",
    ["compose", "-f", "deploy/local/compose.yaml", "--profile", "edge", ...args],
    {
      cwd: ROOT,
      encoding: "utf8",
      maxBuffer: 1 << 28,
    },
  );

// The ports a region's processes listen on, as scripts/stack-env.sh sets them.
const port = (name: string, fallback: string) => process.env[name] ?? fallback;
const PORTS: Record<Region, string[]> = {
  "region-a": [
    ...[port("EDGE_A_PORT", "8443"), port("EDGE_A_PEER_PORT", "8445")],
    ...[port("ROUTER_PORT", "3000"), port("GATEWAY_PORT", "3001"), port("ISSUER_PORT", "3004")],
    ...[port("LEDGER_A_PORT", "3006"), port("CLASSIFIER_A_PORT", "3012")],
    ...[port("MOCK_PORT", "8090"), port("QUOTA_PROXY_PORT", "6380")],
    ...[port("LEDGER_DB_PROXY_PORT", "5433"), port("OTLP_PORT", "4318")],
  ],
  "region-b": [
    ...[port("EDGE_B_PORT", "8444"), port("EDGE_B_PEER_PORT", "8446")],
    ...[port("ROUTER_B_PORT", "3010"), port("GATEWAY_B_PORT", "3011")],
    ...[port("ISSUER_B_PORT", "3017"), port("LEDGER_B_PORT", "3007")],
    ...[port("CLASSIFIER_B_PORT", "3013"), port("MOCK_B_PORT", "8095")],
    ...[port("QUOTA_PROXY_B_PORT", "6381"), port("LEDGER_DB_PROXY_B_PORT", "5434")],
    port("OTLP_B_PORT", "4319"),
  ],
};
// What edge B sends on to region A arrives at this port: region B handled it too.
const PASSED_ON = port("EDGE_A_PEER_PORT", "8445");

// Runs work while all traffic between the stack's processes is recorded, by port.
async function recorded(work: () => Promise<void>): Promise<(ports: string[]) => string> {
  const dir = mkdtempSync(join(tmpdir(), "llm-router-capture-"));
  const command = ["python3", join(ROOT, "tests/support/capture.py"), dir];
  if (process.getuid?.() !== 0) command.unshift("sudo", "-n");
  const capture = spawn(command[0] ?? "", command.slice(1), { stdio: ["pipe", "pipe", "inherit"] });
  const ended = once(capture, "exit");
  const ready = await Promise.race([once(capture.stdout, "data"), ended]);
  if (!String(ready[0]).startsWith("ready")) throw new Error("the capture did not start");
  await work();
  await new Promise((done) => setTimeout(done, 6_000)); // telemetry is sent in batches
  capture.stdin.end();
  await ended;
  const flows = readdirSync(dir).map((name) => ({
    ports: name.split("-"),
    data: readFileSync(join(dir, name), "latin1"),
  }));
  rmSync(dir, { recursive: true });
  return (ports) =>
    flows
      .filter((flow) => flow.ports.some((one) => ports.includes(one)))
      .map(({ ports: [from, to], data }) => `\nport ${from ?? ""} to ${to ?? ""}: ${data}`)
      .join("\n");
}

// What each region wrote since `since`, by kind.
function logSizes(region: Region): Map<string, number> {
  return new Map(SERVICES[region].map((name) => [name, readServiceLog(name).length]));
}
const readServiceLog = (name: string) =>
  readFileSync(join(STACK_DIR, "logs", `${name}.log`), "latin1");

function database(region: Region): string {
  const [service, name] =
    region === "region-a" ? ["postgres", "ledger_region_a"] : ["postgres-b", "ledger_region_b"];
  return compose("exec", "-T", service, "pg_dump", "-U", "postgres", "--data-only", name);
}

// Every trace since then, as text.
async function traces(jaeger: string, since: number): Promise<string> {
  const answer = await fetch(`${jaeger}/api/v3/services`);
  const { services } = (await answer.json()) as { services: string[] };
  const range = {
    "query.start_time_min": new Date(since).toISOString(),
    "query.start_time_max": new Date().toISOString(),
    "query.search_depth": "1000",
  };
  const answers = services.map(async (service) => {
    const query = new URLSearchParams({ "query.service_name": service, ...range });
    return (await fetch(`${jaeger}/api/v3/traces?${query.toString()}`)).text();
  });
  return (await Promise.all(answers)).join("\n");
}

describe("a region A tenant's traffic, also when it arrives at region B", () => {
  const prompt = `PROMPT-${randomUUID()}`;
  const answer = `ANSWER-${randomUUID()}`;
  const requestId = `residency-${randomUUID()}`;
  const traceId = randomBytes(16).toString("hex");
  const label = devHostLabel("dev-tenant-a");
  const ids = { tenant: "dev-tenant-a", client: "dev-client-a", requestId, traceId };
  const all = { prompt, answer, label, ...ids };
  const heldBy: Partial<Record<Region, Record<string, string>>> = {};

  // One request to each edge; edge B passes its connection on to region A. Then a request of
  // region B's own tenant, so its services, stores and telemetry have something to show.
  async function traffic(): Promise<void> {
    for (const edge of [EDGE_A, EDGE_B]) {
      await fetch(`${MOCK}/__control/next-answer`, {
        method: "POST",
        body: JSON.stringify({ chunks: [answer] }),
      });
      const token = await tokenFromEdge(edge);
      const headers = {
        "x-request-id": requestId,
        traceparent: `00-${traceId}-${randomBytes(8).toString("hex")}-01`,
      };
      const response = await chatThroughEdge(edge, tenantHost("dev-tenant-a"), {
        token,
        prompt,
        headers,
      });
      expect(response.status).toBe(200);
      expect(await response.text()).toContain(answer);
    }
    const token = await tokenFromEdge(EDGE_B, "dev-client-b", "region-b");
    const own = await chatThroughEdge(EDGE_B, tenantHost("dev-tenant-b", "region-b"), {
      token,
      prompt: "hello",
      headers: {},
    });
    expect(own.status).toBe(200);
    await own.text();
  }

  beforeAll(async () => {
    const since = Date.now();
    const before = { "region-a": logSizes("region-a"), "region-b": logSizes("region-b") };
    const captured = await recorded(traffic);
    await servicesInTrace(traceId, 30_000, ["llm-router-edge", "llm-router-gateway"]);
    // Envoy writes its log about every 10 s. Edge B passed on two connections: token and chat.
    const logOfEdgeB = () => compose("logs", "--since", new Date(since).toISOString(), "edge-b");
    const complete = () => logOfEdgeB().split('"wrong_region"').length > 2;
    expect(await eventually(() => Promise.resolve(complete()), 20_000)).toBe(true);
    for (const region of ["region-a", "region-b"] as const) {
      const sizes = before[region];
      const seconds = Math.ceil((Date.now() - since) / 1000) + 1;
      heldBy[region] = {
        logs: SERVICES[region].map((s) => readServiceLog(s).slice(sizes.get(s))).join("\n"),
        containerLogs: compose("logs", "--since", `${String(seconds)}s`, ...CONTAINERS[region]),
        traces: await traces(region === "region-a" ? JAEGER : JAEGER_B, since),
        metrics: await (
          await fetch(`${region === "region-a" ? METRICS : METRICS_B}/metrics`)
        ).text(),
        database: database(region),
        captured: captured(PORTS[region]),
        ...(region === "region-b" ? { passedOn: captured([PASSED_ON]) } : {}),
      };
    }
  }, 120_000);

  const found = (region: Region, kind: string, searched: Record<string, string>) =>
    Object.keys(searched).filter((name) =>
      heldBy[region]?.[kind]?.toLowerCase().includes((searched[name] ?? "").toLowerCase()),
    );

  it("region A holds it, so the search works", () => {
    expect(found("region-a", "captured", all).sort()).toEqual(Object.keys(all).sort());
    expect(found("region-a", "logs", all).sort()).toEqual(Object.keys(ids).sort());
    expect(found("region-a", "traces", all)).toContain("traceId");
    expect(found("region-a", "database", all)).toContain("tenant");
  });

  it.each(["logs", "containerLogs", "traces", "metrics", "database"])(
    "region B's %s hold none of it",
    (kind) => {
      expect(heldBy["region-b"]?.[kind]?.length).toBeGreaterThan(100);
      expect(found("region-b", kind, all)).toEqual([]);
    },
  );

  // Where the tenant's id was seen, so that a failure says which connection carried it.
  const seen = (text = "") => {
    const at = text.toLowerCase().indexOf(ids.tenant);
    const flow = text.slice(text.lastIndexOf("\nport ", at), at).slice(0, 40);
    return at < 0 ? "" : JSON.stringify([flow, text.slice(Math.max(0, at - 300), at + 300)]);
  };

  it("region B's captured traffic holds none of it but the server name of a passed-on connection", () => {
    expect(found("region-b", "passedOn", all)).toEqual(["label"]);
    const captured = heldBy["region-b"]?.captured;
    expect(found("region-b", "captured", all), seen(captured)).toEqual(["label"]);
  });
});

it("region A's edge refuses a connection for region B", async () => {
  const token = await requestToken("dev-client-b");
  const request = { token, prompt: "hello", headers: {} };
  const name = tenantHost("dev-tenant-b", "region-b");
  await expect(chatThroughEdge(EDGE_A, name, request)).rejects.toThrow();
});
