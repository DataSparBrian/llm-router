// What region B's keys can do in region A of the running stack: nothing (M9 plan D5 and D13). Each
// call names region A and is well formed, as a thief holding region B's keys would send it.
import { execFileSync } from "node:child_process";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { importHmacKey } from "@llm-router/auth/assertion";
import { signedJson } from "@llm-router/auth/signed-request";
import { describe, expect, it } from "vitest";
import { devHostLabel } from "../../scripts/gen-keys.ts";
import { asAdmin } from "../redis/redis.ts";
import {
  GATEWAY,
  ISSUER,
  ISSUER_B,
  JAEGER_B,
  MOCK_B,
  ROOT,
  ROUTER,
  ROUTER_B,
  chat,
  devKeys,
  kidOf,
  requestToken,
  requestsByModel,
  servicesInTrace,
  signedToken,
  signingKeyFile,
} from "./stack.ts";

const local = (variable: string, port: string) =>
  `http://127.0.0.1:${process.env[variable] ?? port}`;
const LEDGER_A = local("LEDGER_A_PORT", "3006");
const LEDGER_GLOBAL = local("LEDGER_GLOBAL_PORT", "3008");
const CLASSIFIER_A = local("CLASSIFIER_A_PORT", "3012");

type Keys = Record<string, string>; // kid to key
const keysOf = (region: string, file: string) => devKeys(`${region}/${file}.json`) as Keys;
const ledgerKeysOf = (region: string, audience: string) =>
  (devKeys(`${region}/ledger.json`) as Record<string, Keys>)[audience] ?? {};
const firstOf = (keys: Keys) => Object.entries(keys)[0] ?? ["", ""];

type Call = { url: string; path: string; body: unknown; audience: string; region: string };

async function send(call: Call, kid: string, key: string): Promise<Response> {
  const raw = new Uint8Array(Buffer.from(key, "base64url"));
  const { audience, region } = call;
  const signer = { kid, key: await importHmacKey(raw, "sign"), audience, region };
  const init = await signedJson("POST", call.path, call.body, signer, randomUUID(), Date.now());
  const response = await fetch(`${call.url}${call.path}`, init);
  await response.text();
  return response;
}

const messages = [{ role: "user", content: "hello" }];
const SERVICES: [string, Call, (region: string) => Keys][] = [
  [
    "gateway",
    {
      url: GATEWAY,
      path: "/v1/tiers/small/chat/completions",
      body: { messages, stream: false },
      audience: process.env.GATEWAY_AUDIENCE ?? "llm-router-gateway",
      region: "region-a",
    },
    (region) => keysOf(region, "assertion"),
  ],
  [
    "classifier",
    {
      url: CLASSIFIER_A,
      path: "/v1/classify",
      body: { messages },
      audience: "classifier",
      region: "region-a",
    },
    (region) => keysOf(region, "classifier"),
  ],
  [
    "ledger",
    {
      url: LEDGER_A,
      path: "/v1/reservations",
      body: {
        reservationKey: randomUUID(),
        tenant: "dev-tenant-a",
        amountMicro: 1,
        holdMs: 1000,
      },
      audience: "ledger",
      region: "region-a",
    },
    (region) => ledgerKeysOf(region, "ledger"),
  ],
];

describe("region A, called with region B's keys", () => {
  it.each(SERVICES)("the %s refuses the call", async (_, call, keys) => {
    const [kidA, keyA] = firstOf(keys("region-a"));
    const [kidB, keyB] = firstOf(keys("region-b"));
    // The same call with region A's key passes the signature check, so the key is what is refused.
    expect((await send(call, kidA, keyA)).status).not.toBe(401);
    for (const kid of [kidB, kidA]) {
      const refused = await send(call, kid, keyB);
      expect(refused.status).toBe(401);
      expect(refused.headers.get("x-llm-router-reason")).toBe("ASSERTION_INVALID");
    }
  });

  it("the global ledger grants nothing for region A, and answers for region B", async () => {
    const [kid, key] = firstOf(ledgerKeysOf("region-b", "ledger-global"));
    const month = new Date().toISOString().slice(0, 7);
    const grant = (region: string) => ({
      url: LEDGER_GLOBAL,
      path: "/v1/leases/grant",
      // No budget is set for this tenant, so the accepted call grants nothing either.
      body: { region, tenant: "no-such-tenant", month, shortfallMicro: 1 },
      audience: "ledger-global",
      region: "global",
    });
    expect((await send(grant("region-a"), kid, key)).status).toBe(401);
    expect((await send(grant("region-b"), kid, key)).status).toBe(200);
  });

  it("the router refuses a token that region B's issuer could sign", async () => {
    const forged = await signedToken(signingKeyFile("signing.json", "region-b"));
    const response = await chat(ROUTER, {}, { authorization: `Bearer ${forged}` });
    expect(response.status).toBe(401);
    await response.text();
  });
});

describe("one issuer per region", () => {
  it("each publishes its own keys and none of the other's", async () => {
    const kids = async (issuer: string) => {
      const response = await fetch(`${issuer}/.well-known/jwks.json`);
      return ((await response.json()) as { keys: { kid: string }[] }).keys.map((key) => key.kid);
    };
    expect(await kids(ISSUER)).toEqual([signingKeyFile("signing.json").kid]);
    expect(await kids(ISSUER_B)).toEqual([signingKeyFile("signing.json", "region-b").kid]);
    expect(kidOf(await requestToken("dev-client-b"))).toBe(
      signingKeyFile("signing.json", "region-b").kid,
    );
  });
});

it("region A's builds hold nothing of a tenant that only region B serves", () => {
  const built = (region: string, app: string) =>
    readFileSync(join(ROOT, ".stack/build", region, `apps/${app}/dist/${app}.wasm`));
  const secret = (devKeys("clients.json") as Record<string, string>)["dev-client-b"] ?? "";
  const ofTenantB = {
    router: devHostLabel("dev-tenant-b"),
    issuer: createHash("sha256").update(secret).digest("hex"),
  };
  for (const [app, text] of Object.entries(ofTenantB)) {
    expect(built("region-b", app).includes(text), `region-b ${app}`).toBe(true);
    expect(built("region-a", app).includes(text), `region-a ${app}`).toBe(false);
  }
});

// Every address and every file under .stack that a service was started with.
function reachOf(service: string): Set<string> {
  const read = (file: string) => readFileSync(join(ROOT, ".stack", file), "utf8");
  let text = read(`run/${service}.cmd`);
  if (service.startsWith("router")) text += read(`${service}-runtime-config.toml`);
  return new Set(text.match(/127\.0\.0\.1:\d+|\.stack\/[\w./-]+/g));
}

describe("what the processes are given", () => {
  const A = ["router", "gateway", "ledger-a", "classifier-a", "issuer"];
  const B = ["router-b", "gateway-b", "ledger-b", "classifier-b", "issuer-b"];
  const reach = (services: string[]) => services.flatMap((service) => [...reachOf(service)]);
  const inBoth = (one: string[], other: string[]) => [
    ...new Set(one.filter((value) => other.includes(value))),
  ];
  const globalLedger = new URL(LEDGER_GLOBAL).host;

  it("regions A and B share the global ledger's address, and nothing else", () => {
    expect(reach(A).length).toBeGreaterThan(20);
    expect(inBoth(reach(A), reach(B))).toEqual([globalLedger]);
  });

  it("the global ledger is given nothing of a region", () => {
    expect(inBoth(reach(["ledger-global"]), [...reach(A), ...reach(B)])).toEqual([globalLedger]);
  });
});

describe("the containers", () => {
  type Service = { networks?: Record<string, unknown>; volumes?: { source: string }[] };
  const compose = ["compose", "-f", "deploy/local/compose.yaml", "--profile", "edge"];
  const { services } = JSON.parse(
    execFileSync("docker", [...compose, "config", "--format", "json"], {
      cwd: ROOT,
      encoding: "utf8",
    }),
  ) as { services: Record<string, Service> };

  it("each is on one region's network, or the global ledger's; the edges use the host's", () => {
    const on = (network: string) =>
      Object.keys(services).filter((name) => network in (services[name]?.networks ?? {}));
    expect(on("region-a").sort()).toEqual(
      ["collector", "jaeger", "ledger-db-proxy", "postgres", "proxy", "redis"].sort(),
    );
    expect(on("region-b")).toHaveLength(6);
    expect(on("global")).toHaveLength(4);
    for (const [name, { networks }] of Object.entries(services)) {
      expect(Object.keys(networks ?? {}), name).toHaveLength(name.startsWith("edge-") ? 0 : 1);
    }
  });

  it("each can read the generated files of its own place only", () => {
    const places = ["region-a", "region-b", "global"];
    for (const [name, { networks, volumes }] of Object.entries(services)) {
      const own = name.startsWith("edge-") ? `region-${name.at(-1) ?? ""}` : undefined;
      const place = own ?? Object.keys(networks ?? {})[0] ?? "";
      expect(places).toContain(place);
      const generated = (volumes ?? []).filter(({ source }) => source.includes("/.stack/"));
      for (const { source } of generated) expect(source, name).toMatch(new RegExp(`/${place}$`));
    }
  });
});

it("a request in region B leaves no trace, quota use or provider call in A", async () => {
  const traceId = randomBytes(16).toString("hex");
  const total = (counts: Record<string, number>) =>
    Object.values(counts).reduce((sum, count) => sum + count, 0);
  // Every admission takes its slots with ZADD. The keys themselves expire within seconds.
  const slotsTaken = (region: "region-a" | "region-b") => {
    const stats = asAdmin(["INFO", "commandstats"], region).output;
    return Number(/cmdstat_zadd:calls=(\d+)/.exec(stats)?.[1] ?? 0);
  };
  const before = {
    a: total(await requestsByModel()),
    b: total(await requestsByModel(MOCK_B)),
    quotaA: slotsTaken("region-a"),
    quotaB: slotsTaken("region-b"),
  };
  const response = await chat(
    ROUTER_B,
    { stream: false },
    {
      authorization: `Bearer ${await requestToken("dev-client-b")}`,
      traceparent: `00-${traceId}-${randomBytes(8).toString("hex")}-01`,
    },
  );
  expect(response.status).toBe(200);
  await response.text();
  expect(total(await requestsByModel(MOCK_B))).toBe(before.b + 1);
  expect(total(await requestsByModel())).toBe(before.a);

  const services = ["llm-router-edge", "llm-router-gateway"];
  const seenInB = await servicesInTrace(traceId, 30_000, services, JAEGER_B);
  expect([...seenInB]).toEqual(expect.arrayContaining(services));
  expect((await servicesInTrace(traceId, 1_000, services)).size).toBe(0);

  expect(slotsTaken("region-b")).toBeGreaterThan(before.quotaB);
  expect(slotsTaken("region-a")).toBe(before.quotaA);
}, 60_000);
