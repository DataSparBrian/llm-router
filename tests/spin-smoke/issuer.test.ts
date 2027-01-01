import { readFileSync } from "node:fs";
import { join } from "node:path";
import { importVerifyKey, verifyToken } from "@llm-router/auth/jws";
import { JwksSchema } from "@llm-router/contracts";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ROOT, startSpinApp, type SpinApp } from "./spin.ts";

// Needs `npm run gen:dev` (keys and a config with the dev clients) before the build.
const keys = (file: string) =>
  JSON.parse(readFileSync(join(ROOT, ".stack", "keys", file), "utf8")) as Record<string, unknown>;
const signing = keys("region-a/signing.json") as { kid: string; privateJwk: object };
const next = keys("region-a/next.json") as { kid: string; publicJwk: object };
const signingB = keys("region-b/signing.json") as { kid: string };
const secrets = keys("clients.json") as Record<string, string>;
let issuer: SpinApp;

beforeAll(async () => {
  issuer = await startSpinApp("issuer", {
    signing_key: JSON.stringify(signing.privateJwk),
    signing_kid: signing.kid,
    next_public_key: JSON.stringify(next.publicJwk),
  });
}, 90_000);

afterAll(async () => {
  await issuer.stop();
});

const token = (id: string, secret: string) =>
  fetch(`${issuer.url}/oauth/token`, {
    method: "POST",
    headers: {
      authorization: `Basic ${btoa(`${id}:${secret}`)}`,
      "content-type": "application/x-www-form-urlencoded",
    },
    body: "grant_type=client_credentials",
  });

describe("issuer under Spin", () => {
  it("publishes the current and next keys, and issues a token that verifies against them", async () => {
    const jwksResponse = await fetch(`${issuer.url}/.well-known/jwks.json`);
    expect(jwksResponse.headers.get("cache-control")).toBe("max-age=300");
    const jwks = JwksSchema.parse(await jwksResponse.json());
    // `npm run build` makes one build for every region, so its config names region-b's key too.
    // scripts/build-regions.sh leaves it out (tests/integration/regions.test.ts).
    const expected = [signing.kid, next.kid, signingB.kid];
    expect(jwks.keys.map((k) => k.kid).sort()).toEqual(expected.sort());

    const response = await token("dev-client-a", secrets["dev-client-a"] ?? "");
    expect(response.status).toBe(200);
    const body = (await response.json()) as { access_token: string; expires_in: number };
    const publicKeys = new Map(
      await Promise.all(jwks.keys.map(async (k) => [k.kid, await importVerifyKey(k)] as const)),
    );
    const result = await verifyToken(
      body.access_token,
      (kid) => Promise.resolve(publicKeys.get(kid)),
      {
        issuer: "example-issuer",
        audience: "llm-router",
        region: "region-a",
        nowS: Math.floor(Date.now() / 1000),
      },
    );
    expect(result).toMatchObject({
      ok: true,
      claims: { sub: "dev-client-a", tenant: "dev-tenant-a" },
    });
  });

  it("refuses a wrong secret with invalid_client", async () => {
    const response = await token("dev-client-a", "not-the-secret");
    expect(response.status).toBe(401);
    expect(await response.json()).toEqual({ error: "invalid_client" });
    const log = readFileSync(issuer.logFile, "utf8");
    expect(log).not.toContain(secrets["dev-client-a"]);
  });
});
