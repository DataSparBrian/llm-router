import { compileDetectors } from "@llm-router/detect/detectors";
import { createLogger } from "@llm-router/contracts";
import { describe, expect, it, vi } from "vitest";
import { handleRequest, type HandlerDeps } from "../src/handler.ts";
import {
  AUTH_VARIABLES,
  LEDGER_ORIGIN,
  FakeRedis,
  MemoryStore,
  TOKEN,
  routerConfig,
  seededStore,
  tokenWith,
} from "./helpers.ts";

const CHAT = "http://t-00000000000a.region-a.example.com/v1/chat/completions";
const BODY = JSON.stringify({ messages: [{ role: "user", content: "hello" }], stream: false });

function setup(
  options: {
    nowMs?: number;
    variables?: Record<string, string>;
    store?: () => MemoryStore;
    jwksUp?: boolean;
  } = {},
) {
  const lines: string[] = [];
  const redis = new FakeRedis();
  const breakerStore = new MemoryStore();
  const variables: Record<string, string> = {
    gateway_origin: "http://gateway.test:3001",
    ...AUTH_VARIABLES,
    ...options.variables,
  };
  const fetchStub = vi.fn((url: string | URL | Request) => {
    const target = url instanceof Request ? url.url : url.toString();
    if (target.endsWith("/.well-known/jwks.json")) {
      return options.jwksUp === true
        ? Promise.resolve(new Response("{}", { status: 500 }))
        : Promise.reject(new TypeError("connection refused"));
    }
    if (target.startsWith(LEDGER_ORIGIN)) {
      return Promise.resolve(
        target.endsWith("/settle")
          ? Response.json({ settledMicro: 1 })
          : Response.json({ outcome: "reserved", month: "2026-12" }, { status: 201 }),
      );
    }
    return Promise.resolve(
      Response.json(
        { choices: [{ message: { content: "hi" } }] },
        { headers: { "x-llm-router-reason": "FORWARDED" } },
      ),
    );
  });
  const deps: HandlerDeps = {
    config: routerConfig(),
    detectors: compileDetectors(routerConfig()),
    getVariable: (name) => (Object.hasOwn(variables, name) ? (variables[name] ?? null) : null),
    fetch: fetchStub,
    log: createLogger((line) => lines.push(line)),
    newId: () => "generated-id-0001",
    now: () => options.nowMs ?? 0,
    openStore: options.store ?? seededStore,
    openBreakerStore: () => breakerStore,
    openRedis: redis.open,
    monotonicMs: () => 0,
    random: () => 0,
  };
  const events = () => lines.map((line) => JSON.parse(line) as Record<string, unknown>);
  return { deps, lines, events, fetchStub, redis };
}

const request = (authorization?: string | string[], body: BodyInit = BODY) => {
  const headers = new Headers({ "content-type": "application/json" });
  for (const value of [authorization ?? []].flat()) headers.append("authorization", value);
  return new Request(CHAT, { method: "POST", headers, body });
};

function reason(response: Response) {
  return { status: response.status, reason: response.headers.get("x-llm-router-reason") };
}

describe("token check", () => {
  it("accepts a valid token, with the scheme in any case, and logs who called", async () => {
    for (const scheme of ["Bearer", "bearer", "BEARER"]) {
      const { deps, events } = setup();
      const response = await handleRequest(request(`${scheme} ${TOKEN}`), deps);
      expect(response.status).toBe(200);
      expect(events().find((e) => e.event === "route_decided")).toMatchObject({
        tenant: "tenant-a",
        sub: "client-a",
        kid: "key-1",
        jti: "token-0001",
      });
    }
  });

  it.each([
    ["no header", undefined],
    ["an empty header", ""],
    ["another scheme", `Basic ${TOKEN}`],
    ["two spaces", `Bearer  ${TOKEN}`],
    ["whitespace inside the token", `Bearer ${TOKEN.slice(0, 10)} ${TOKEN.slice(10)}`],
    ["two Authorization headers", [`Bearer ${TOKEN}`, `Bearer ${TOKEN}`]],
    ["a 4097-byte header", `Bearer ${"a".repeat(4090)}`],
  ])("%s is 401 AUTH_REQUIRED with a Bearer challenge", async (_label, authorization) => {
    const { deps, fetchStub } = setup();
    const response = await handleRequest(request(authorization), deps);
    expect(reason(response)).toEqual({ status: 401, reason: "AUTH_REQUIRED" });
    expect(response.headers.get("www-authenticate")).toBe('Bearer realm="llm-router"');
    expect(fetchStub).not.toHaveBeenCalled();
  });

  it("never reads the body of an unauthenticated request", async () => {
    let pulled = 0;
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        pulled++;
        controller.enqueue(new TextEncoder().encode(BODY));
        controller.close();
      },
    });
    const { deps } = setup();
    const response = await handleRequest(
      new Request(CHAT, { method: "POST", body, duplex: "half" } as RequestInit),
      deps,
    );
    expect(response.status).toBe(401);
    expect(pulled).toBeLessThanOrEqual(1); // the stream's first pull may be eager; it is never read to the end
  });

  it.each([
    ["expired", {}, 2_000_000],
    ["wrong_region", { region: "region-b" }, 0],
    ["wrong_issuer", { iss: "other-issuer" }, 0],
    ["wrong_audience", { aud: "other" }, 0],
  ])(
    "a token that is %s is 401 TOKEN_INVALID, cause in the log only",
    async (failure, claims, nowMs) => {
      const { deps, events } = setup({ nowMs });
      const response = await handleRequest(request(`Bearer ${await tokenWith(claims)}`), deps);
      expect(reason(response)).toEqual({ status: 401, reason: "TOKEN_INVALID" });
      expect(response.headers.get("www-authenticate")).toBe(
        'Bearer realm="llm-router", error="invalid_token"',
      );
      expect(await response.text()).not.toContain(failure);
      expect(events().find((e) => e.event === "request_failed")).toMatchObject({
        authFailure: failure,
        kid: "key-1",
      });
    },
  );

  it("a trailing dot or a forged signature is TOKEN_INVALID", async () => {
    const { deps } = setup();
    expect(reason(await handleRequest(request(`Bearer ${TOKEN}.`), deps))).toEqual({
      status: 401,
      reason: "TOKEN_INVALID",
    });
    const [h, p] = TOKEN.split(".");
    const forged = `${h ?? ""}.${p ?? ""}.${"A".repeat(86)}`;
    expect(reason(await handleRequest(request(`Bearer ${forged}`), deps))).toEqual({
      status: 401,
      reason: "TOKEN_INVALID",
    });
  });

  it("a token without the chat scope is 403 INSUFFICIENT_SCOPE", async () => {
    const { deps, fetchStub } = setup();
    const response = await handleRequest(
      request(`Bearer ${await tokenWith({ scope: "admin" })}`),
      deps,
    );
    expect(reason(response)).toEqual({ status: 403, reason: "INSUFFICIENT_SCOPE" });
    expect(response.headers.get("www-authenticate")).toContain('error="insufficient_scope"');
    expect(fetchStub).not.toHaveBeenCalled();
  });

  it("no usable keys and the issuer unreachable is 503 AUTH_UNAVAILABLE with Retry-After", async () => {
    for (const jwksUp of [false, true]) {
      const { deps } = setup({ store: () => new MemoryStore(), jwksUp });
      const response = await handleRequest(request(`Bearer ${TOKEN}`), deps);
      expect(reason(response)).toEqual({ status: 503, reason: "AUTH_UNAVAILABLE" });
      expect(response.headers.get("retry-after")).toBe("2");
    }
  });

  it("/readyz: 200 with usable keys, 503 without or when misconfigured, and no refusal is logged", async () => {
    const ask = async (options: Parameters<typeof setup>[0]) => {
      const { deps, events } = setup(options);
      const response = await handleRequest(new Request("http://127.0.0.1/readyz"), deps);
      expect(events().some((e) => e.event === "request_failed")).toBe(false);
      return response.status;
    };
    expect(await ask({})).toBe(200);
    expect(await ask({ store: () => new MemoryStore() })).toBe(503);
    expect(await ask({ variables: { gateway_origin: "not an origin" } })).toBe(503);
  });

  it("/healthz needs no token", async () => {
    const { deps } = setup();
    expect((await handleRequest(new Request("http://router.test/healthz"), deps)).status).toBe(200);
  });

  it.each([
    ["a plain-http, non-loopback issuer", { issuer_origin: "http://issuer.example.com" }],
    ["no issuer", { issuer_origin: "" }],
    ["a bad region", { region: "region a" }],
    ["a bad cache age", { key_cache_fresh_s: "0" }],
  ])("%s is 500 CONFIG_INVALID", async (_label, variables) => {
    const { deps } = setup({ variables });
    expect(reason(await handleRequest(request(`Bearer ${TOKEN}`), deps))).toEqual({
      status: 500,
      reason: "CONFIG_INVALID",
    });
  });

  it("no log line contains the token's payload or signature", async () => {
    const { deps, lines } = setup();
    await handleRequest(request(`Bearer ${TOKEN}`), deps);
    await handleRequest(request(`Bearer ${await tokenWith({ region: "region-b" })}`), deps);
    const all = lines.join("\n");
    expect(all).toContain('"authFailure":"wrong_region"'); // positive control
    const [, payload, signature] = TOKEN.split(".");
    expect(all).not.toContain(payload);
    expect(all).not.toContain(signature);
  });
});
