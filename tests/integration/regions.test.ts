// What region B's keys can do in region A of the running stack: nothing (M9 plan D5 and D13). Each
// call names region A and is well formed, as a thief holding region B's keys would send it.
import { createHash, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { importHmacKey } from "@llm-router/auth/assertion";
import { signedJson } from "@llm-router/auth/signed-request";
import { describe, expect, it } from "vitest";
import { devHostLabel } from "../../scripts/gen-keys.ts";
import {
  GATEWAY,
  ISSUER,
  ISSUER_B,
  ROOT,
  ROUTER,
  chat,
  devKeys,
  kidOf,
  requestToken,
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
