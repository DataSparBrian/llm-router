import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { createHealth } from "../src/health.ts";
import { parseRouterConfig, type RouterConfig } from "@llm-router/contracts";
import { stringify, parse } from "yaml";
import { DEFAULT_LANE_SHARES, createLogger } from "@llm-router/contracts";
import type { RedisConn, RedisParameter, RedisResult } from "@llm-router/quota/admit";
import { MOVE_SCRIPT, PLACE_SCRIPT, RELEASE_SCRIPT } from "@llm-router/quota/script";
import { ANSWERED_SCRIPT, CLAIM_SCRIPT, FREE_SCRIPT } from "@llm-router/quota/idempotency";
import { createBreaker } from "@llm-router/spin-support/breaker";
import type { LedgerFailure, ReserveRequest, ReserveResponse } from "@llm-router/contracts";
import { compileDetectors } from "@llm-router/detect/detectors";
import type {
  LedgerDeps,
  PipelineDeps,
  QuotaDeps,
  RequestContext,
  ScreenDeps,
} from "../src/pipeline.ts";

const EXAMPLE = parse(
  readFileSync(new URL("../../../config/example.yaml", import.meta.url), "utf8"),
) as { router: unknown };

// The tenants most tests send as. They prefer small, the example's first priced tier, so these
// tests exercise the ledger; by the default rule a simple request goes to the free tier (ADR 0024).
const PREFER_SMALL = { prefer: ["small"] };
const TEST_TENANTS = ["anonymous", "tenant-a"];
// Requests in the tests go to tenant-a's hostname (harness.ts).
const HOST_LABELS: Record<string, object> = { "tenant-a": { host_label: "t-00000000000a" } };

export function routerConfig(overrides: Record<string, unknown> = {}): RouterConfig {
  const router = { ...(EXAMPLE.router as Record<string, unknown>), ...overrides };
  const tenants = { ...(router.tenants as Record<string, object> | undefined) };
  for (const tenant of TEST_TENANTS) {
    tenants[tenant] = { ...PREFER_SMALL, ...HOST_LABELS[tenant], ...tenants[tenant] };
  }
  router.tenants = tenants;
  return parseRouterConfig(stringify({ router }));
}

// Config validation refuses a fallback class that allows no tier (ADR 0020), so this builds the
// example with overrides and no validation, to test decide's NO_ALLOWED_TIER defence.
export function unvalidatedRouterConfig(overrides: Partial<RouterConfig>): RouterConfig {
  return { ...routerConfig(), ...overrides };
}

// A stand-in for the quota proxy: records every call, answers admissions with admitReply
// (or throws it), placements with placeReply, slot moves with moveReply, releases with 1, and the
// idempotency scripts with their own replies. `order` names every call in turn.
const int = (n: number): RedisResult => ({ tag: "int64", val: BigInt(n) });
const decode = (p: RedisParameter | undefined) =>
  p?.tag === "binary" ? new TextDecoder().decode(p.val) : String(p?.val);

export class FakeRedis {
  urls: string[] = [];
  admits: string[][] = [];
  releases: string[][] = [];
  places: string[][] = [];
  moves: string[][] = [];
  admitReply: number[] | Error = [1, 0, 1];
  // { code, tier, pin, pinned, moved, cheaper had room, full }: placed on the first candidate, no pin.
  placeReply: number[] | Error = [1, 1, 0, 0, 0, 0, 0];
  moveReply: number[] | Error = [1];
  claims: string[][] = [];
  answered: string[][] = [];
  frees: string[][] = [];
  claimReply: number[] | Error = [1];
  answeredReply: number[] | Error = [1];
  freeReply: number[] | Error = [1];
  order: string[] = [];
  openError: Error | undefined;

  open = (url: string): RedisConn => {
    this.urls.push(url);
    if (this.openError !== undefined) throw this.openError;
    return {
      execute: (_command, args) => {
        const decoded = args.map(decode);
        if (decoded[0] === RELEASE_SCRIPT) {
          this.order.push("release");
          this.releases.push(decoded.slice(2));
          return [int(1)];
        }
        const [name, calls, reply] = this.script(decoded[0]);
        this.order.push(name);
        calls.push(decoded.slice(1));
        if (reply instanceof Error) throw reply;
        return reply.map(int);
      },
    };
  };

  private script(script: string | undefined): [string, string[][], number[] | Error] {
    if (script === PLACE_SCRIPT) return ["place", this.places, this.placeReply];
    if (script === MOVE_SCRIPT) return ["move", this.moves, this.moveReply];
    if (script === CLAIM_SCRIPT) return ["claim", this.claims, this.claimReply];
    if (script === ANSWERED_SCRIPT) return ["answered", this.answered, this.answeredReply];
    if (script === FREE_SCRIPT) return ["free", this.frees, this.freeReply];
    return ["admit", this.admits, this.admitReply];
  }
}

export function quotaDeps(redis = new FakeRedis(), store = new MemoryStore()): QuotaDeps {
  return {
    open: () => redis.open("redis://test"),
    breaker: () =>
      createBreaker(
        store,
        { name: "quota", failureThreshold: 3, openMs: 5_000, probeMs: 2_000 },
        () => 0,
      ),
    site: "site-test",
    siteMaxInFlight: 100,
    tierCapacity: {},
    laneShares: DEFAULT_LANE_SHARES,
    random: () => 0,
    holdMs: 1_000,
    log: createLogger(() => undefined),
    monotonicMs: () => 0,
  };
}

// A stand-in for the region's ledger at the LedgerDeps level: records every call and answers
// reserves from reserveReplies in order (a failure class string fails the call), then reserved.
export class FakeLedger {
  reserves: ReserveRequest[] = [];
  settles: { key: string; tenant: string; actualMicro: number }[] = [];
  reserveReplies: (ReserveResponse | LedgerFailure)[] = [];
  settleFailure: LedgerFailure | undefined;

  reserve = (request: ReserveRequest) => {
    this.reserves.push(request);
    const next = this.reserveReplies.shift() ?? { outcome: "reserved", month: "2026-12" };
    return Promise.resolve(
      typeof next === "string"
        ? { ok: false as const, failure: next }
        : { ok: true as const, reply: next },
    );
  };

  settle = (key: string, tenant: string, actualMicro: number) => {
    this.settles.push({ key, tenant, actualMicro });
    return Promise.resolve(
      this.settleFailure === undefined
        ? { ok: true as const, reply: { settledMicro: actualMicro } }
        : { ok: false as const, failure: this.settleFailure },
    );
  };
}

let keys = 0;
export function ledgerDeps(ledger = new FakeLedger(), store = new MemoryStore()): LedgerDeps {
  return {
    reserve: ledger.reserve,
    settle: ledger.settle,
    breaker: () =>
      createBreaker(
        store,
        { name: "ledger", failureThreshold: 3, openMs: 5_000, probeMs: 2_000 },
        () => 0,
      ),
    timeoutMs: 300,
    settleTimeoutMs: 300,
    holdMs: 61_000,
    newKey: () => {
      keys += 1;
      return `00000000-0000-4000-8000-${String(keys).padStart(12, "0")}`;
    },
    log: createLogger(() => undefined),
    monotonicMs: () => 0,
  };
}

export const CONTEXT: RequestContext = {
  requestId: "req-12345678",
  tenantId: "anonymous",
  body: { messages: [{ role: "user", content: "hello" }] },
};

// Auth fixture for handler tests: one signing key, its JWKS already in a fresh key cache, and a
// valid token. The handler clock in these tests starts at 0, so tokens are issued at time 0.
import { signToken } from "@llm-router/auth/jws";
import type { Jwk, TokenClaimsInput } from "@llm-router/contracts";
import type { KeyStore } from "@llm-router/spin-support/key-store";
import { ENTRY_KEY } from "../src/keys.ts";

// The router-to-gateway HMAC key is generated per run, so no key material is in the repo.
export const ASSERTION_RAW = new Uint8Array(randomBytes(32));
export const ASSERTION_KID = "hmac-test-1";
export const GATEWAY_AUDIENCE = "gateway-test";

// The proxy password contains characters that must be percent-encoded in the URL.
export const QUOTA_PASSWORD = `SECRET-proxy/${randomBytes(6).toString("hex")}+word=1`;

// The router's ledger signing key, generated per run like the gateway's.
export const LEDGER_RAW = new Uint8Array(randomBytes(32));
export const LEDGER_ORIGIN = "http://ledger.test:3006";

// The router's classifier signing key (ADR 0021). Read only when the model check is on.
export const CLASSIFIER_RAW = new Uint8Array(randomBytes(32));
export const CLASSIFIER_ORIGIN = "http://classifier.test:3012";

export const AUTH_VARIABLES = {
  host_domain: "example.com",
  classifier_origin: CLASSIFIER_ORIGIN,
  classifier_audience: "classifier",
  classifier_kid: "classifier-test-1",
  classifier_key: Buffer.from(CLASSIFIER_RAW).toString("base64url"),
  ledger_origin: LEDGER_ORIGIN,
  ledger_audience: "ledger",
  ledger_kid: "ledger-test-1",
  ledger_key: Buffer.from(LEDGER_RAW).toString("base64url"),
  ledger_timeout_ms: "50",
  ledger_settle_timeout_ms: "50",
  quota_store_address: "redis://127.0.0.1:6380",
  quota_store_password: QUOTA_PASSWORD,
  site_id: "site-test",
  site_max_in_flight: "100",
  issuer_origin: "http://127.0.0.1:3004",
  region: "region-a",
  assertion_kid: ASSERTION_KID,
  assertion_key: Buffer.from(ASSERTION_RAW).toString("base64url"),
  gateway_audience: GATEWAY_AUDIENCE,
};

export const CLAIMS: TokenClaimsInput = {
  iss: "example-issuer",
  aud: "llm-router",
  sub: "client-a",
  tenant: "tenant-a",
  scope: "chat",
  region: "region-a",
  iat: 0,
  exp: 900,
  jti: "token-0001",
};

const pair = await crypto.subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"]);
const exported = (await crypto.subtle.exportKey("jwk", pair.publicKey)) as { x: string };
export const PUBLIC_JWK: Jwk = {
  kty: "OKP",
  crv: "Ed25519",
  x: exported.x,
  kid: "key-1",
  use: "sig",
  alg: "EdDSA",
};

export function tokenWith(claims: Partial<TokenClaimsInput> = {}, kid = "key-1"): Promise<string> {
  return signToken({ ...CLAIMS, ...claims }, kid, pair.privateKey);
}

export const TOKEN = await tokenWith();

export class MemoryStore implements KeyStore {
  data = new Map<string, string>();
  get(key: string) {
    const value = this.data.get(key);
    return value === undefined ? null : new TextEncoder().encode(value);
  }
  set(key: string, value: string) {
    this.data.set(key, value);
  }
}

export function seededStore(): MemoryStore {
  const store = new MemoryStore();
  store.set(
    ENTRY_KEY,
    JSON.stringify({ jwks: { keys: [PUBLIC_JWK] }, fetchedAtMs: 0, lastAttemptMs: 0 }),
  );
  return store;
}

// Screening deps: the config's detectors compiled as the router's entry point does, and a clock
// that does not move unless a test passes one.
export function screenDeps(
  config: RouterConfig = routerConfig(),
  log = createLogger(() => undefined),
  monotonicMs: () => number = () => 0,
): ScreenDeps {
  return { detectors: compileDetectors(config), log, monotonicMs };
}

// Defined last: quotaDeps needs MemoryStore.
export const DEPS: PipelineDeps = {
  config: routerConfig(),
  quota: quotaDeps(),
  ledger: ledgerDeps(),
  screen: screenDeps(),
  health: createHealth(
    new MemoryStore(),
    { failureThreshold: 3, openMs: 5000, probeClaimMs: 12_000 },
    () => 0,
  ),
};
