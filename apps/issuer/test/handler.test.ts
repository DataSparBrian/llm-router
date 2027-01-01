import { createHash, generateKeyPairSync, randomBytes } from "node:crypto";
import { verifyToken, importVerifyKey } from "@llm-router/auth/jws";
import { createLogger, parseIssuerConfig, type Jwk } from "@llm-router/contracts";
import { readFileSync } from "node:fs";
import { stringify, parse } from "yaml";
import { describe, expect, test } from "vitest";
import { handleRequest, MAX_FORM_BYTES, type HandlerDeps } from "../src/handler.ts";

const NOW_MS = 1_800_000_000_000;
const SECRET = randomBytes(32).toString("base64url"); // generated per run
const hash = (text: string) => createHash("sha256").update(text).digest("hex");

const example = parse(
  readFileSync(new URL("../../../config/example.yaml", import.meta.url), "utf8"),
) as {
  issuer: Record<string, unknown>;
};
const config = parseIssuerConfig(
  stringify({
    issuer: {
      ...example.issuer,
      scopes: ["chat", "admin"],
      clients: {
        "client-a": {
          secret_sha256: hash(SECRET),
          tenant: "tenant-a",
          scopes: ["chat", "admin"],
          region: "region-a",
        },
      },
    },
  }),
);

function keyPair(kid: string) {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  return {
    privateJwk: JSON.stringify(privateKey.export({ format: "jwk" })),
    publicJwk: { ...publicKey.export({ format: "jwk" }), kid, use: "sig", alg: "EdDSA" } as Jwk,
  };
}
const current = keyPair("key-1");
const next = keyPair("key-2");

function setup(variables: Record<string, string> = {}) {
  const lines: string[] = [];
  const vars: Record<string, string> = {
    signing_key: current.privateJwk,
    signing_kid: "key-1",
    next_public_key: "",
    ...variables,
  };
  let id = 0;
  const deps: HandlerDeps = {
    config,
    getVariable: (name) => (Object.hasOwn(vars, name) ? (vars[name] ?? null) : null),
    log: createLogger((line) => lines.push(line)),
    newId: () => `generated-id-${String(++id).padStart(4, "0")}`,
    now: () => NOW_MS,
  };
  return { deps, lines };
}

const basic = (id: string, secret: string) =>
  `Basic ${btoa(`${encodeURIComponent(id)}:${encodeURIComponent(secret)}`)}`;

function tokenRequest(
  form: string,
  auth: string | null = basic("client-a", SECRET),
  contentType = "application/x-www-form-urlencoded",
) {
  const headers: Record<string, string> = { "content-type": contentType };
  if (auth !== null) headers.authorization = auth;
  return new Request("http://issuer.test/oauth/token", { method: "POST", headers, body: form });
}

async function expectOAuthError(response: Response, status: number, error: string) {
  expect(response.status).toBe(status);
  expect(await response.json()).toEqual({ error });
  expect(response.headers.get("cache-control")).toBe("no-store");
  expect(response.headers.get("x-request-id")).toMatch(/^generated-id-/);
}

describe("token endpoint", () => {
  test("a valid client gets a token whose claims match its config", async () => {
    const { deps } = setup();
    const response = await handleRequest(tokenRequest("grant_type=client_credentials"), deps);
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    const body = (await response.json()) as {
      access_token: string;
      token_type: string;
      expires_in: number;
      scope: string;
    };
    expect(body).toMatchObject({ token_type: "Bearer", expires_in: 900, scope: "chat admin" });
    const key = await importVerifyKey(current.publicJwk);
    const result = await verifyToken(
      body.access_token,
      (kid) => Promise.resolve(kid === "key-1" ? key : undefined),
      {
        issuer: "example-issuer",
        audience: "llm-router",
        region: "region-a",
        nowS: NOW_MS / 1000,
      },
    );
    expect(result).toMatchObject({
      ok: true,
      claims: {
        sub: "client-a",
        tenant: "tenant-a",
        scope: ["chat", "admin"],
        iat: NOW_MS / 1000,
        exp: NOW_MS / 1000 + 900,
      },
    });
  });

  test("a requested scope narrows the token; one outside the client's is invalid_scope", async () => {
    const { deps } = setup();
    const narrowed = await handleRequest(
      tokenRequest("grant_type=client_credentials&scope=chat"),
      deps,
    );
    expect(((await narrowed.json()) as { scope: string }).scope).toBe("chat");
    await expectOAuthError(
      await handleRequest(tokenRequest("grant_type=client_credentials&scope=chat%20billing"), deps),
      400,
      "invalid_scope",
    );
    await expectOAuthError(
      await handleRequest(tokenRequest("grant_type=client_credentials&scope=Chat"), deps),
      400,
      "invalid_scope",
    );
  });

  test("wrong secret, unknown client, missing or malformed Basic auth are invalid_client", async () => {
    const { deps } = setup();
    for (const auth of [
      basic("client-a", "wrong"),
      basic("client-x", SECRET),
      null,
      "Bearer abc",
      "Basic !!!",
      `Basic ${btoa("no-colon")}`,
      `Basic ${btoa(":secret")}`,
    ]) {
      const response = await handleRequest(
        tokenRequest("grant_type=client_credentials", auth),
        deps,
      );
      await expectOAuthError(response, 401, "invalid_client");
      expect(response.headers.get("www-authenticate")).toBe('Basic realm="llm-router"');
    }
  });

  test("client authentication comes before any other check", async () => {
    const { deps } = setup();
    await expectOAuthError(
      await handleRequest(tokenRequest("grant_type=password", basic("client-a", "wrong")), deps),
      401,
      "invalid_client",
    );
  });

  test("grant and body errors", async () => {
    const { deps } = setup();
    await expectOAuthError(
      await handleRequest(tokenRequest("grant_type=password"), deps),
      400,
      "unsupported_grant_type",
    );
    await expectOAuthError(
      await handleRequest(tokenRequest("scope=chat"), deps),
      400,
      "invalid_request",
    );
    await expectOAuthError(
      await handleRequest(
        tokenRequest("grant_type=client_credentials&grant_type=client_credentials"),
        deps,
      ),
      400,
      "invalid_request",
    );
    await expectOAuthError(
      await handleRequest(
        tokenRequest("grant_type=client_credentials", undefined, "application/json"),
        deps,
      ),
      400,
      "invalid_request",
    );
    const big = `grant_type=client_credentials&pad=${"a".repeat(MAX_FORM_BYTES)}`;
    await expectOAuthError(await handleRequest(tokenRequest(big), deps), 400, "invalid_request");
  });

  test("missing or invalid signing variables are server_error, never a token", async () => {
    for (const variables of [
      { signing_key: "" },
      { signing_key: "{}" },
      { signing_kid: "bad kid" },
      { next_public_key: '{"kty":"OKP"}' },
      {
        signing_key: JSON.stringify({
          ...(JSON.parse(current.privateJwk) as object),
          d: "A".repeat(43),
        }),
      },
    ]) {
      const { deps } = setup(variables);
      const response = await handleRequest(tokenRequest("grant_type=client_credentials"), deps);
      expect(response.status).toBe(500);
      expect(await response.json()).toEqual({ error: "server_error" });
    }
  });

  test("no log line contains the client secret or the token", async () => {
    const { deps, lines } = setup();
    const ok = await handleRequest(tokenRequest("grant_type=client_credentials"), deps);
    const token = ((await ok.json()) as { access_token: string }).access_token;
    await handleRequest(
      tokenRequest("grant_type=client_credentials", basic("client-a", `${SECRET}x`)),
      deps,
    );
    const all = lines.join("\n");
    expect(all).toContain('"sub":"client-a"'); // positive control: the success was logged
    expect(all).not.toContain(SECRET);
    expect(all).not.toContain(token.split(".")[2]);
    expect(all).not.toContain(token.split(".")[1]);
  });
});

describe("JWKS endpoint", () => {
  test("lists the current, next and previous public keys and no private members", async () => {
    const previous = keyPair("key-0").publicJwk;
    const { deps } = setup({ next_public_key: JSON.stringify(next.publicJwk) });
    deps.config = { ...deps.config, previous_public_keys: [{ ...previous, region: "region-a" }] };
    const response = await handleRequest(
      new Request("http://issuer.test/.well-known/jwks.json"),
      deps,
    );
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("max-age=300");
    const text = await response.text();
    const body = JSON.parse(text) as { keys: Jwk[] };
    expect(body.keys.map((k) => k.kid)).toEqual(["key-1", "key-2", "key-0"]);
    expect(body.keys[0]).toEqual(current.publicJwk);
    expect(text).not.toContain('"d"');
    expect(text).not.toContain("region");
  });
});

describe("routing", () => {
  test("healthz, 404 and 405", async () => {
    const { deps } = setup();
    expect((await handleRequest(new Request("http://issuer.test/healthz"), deps)).status).toBe(200);
    expect((await handleRequest(new Request("http://issuer.test/token"), deps)).status).toBe(404);
    const wrong = await handleRequest(new Request("http://issuer.test/oauth/token"), deps);
    expect(wrong.status).toBe(405);
    expect(wrong.headers.get("allow")).toBe("POST");
  });
});
