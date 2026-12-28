// Tier health (M6 plan D2, ADR 0023): one breaker per tier, in each router node's breaker store,
// plus one for the router's own path to the gateway. Every Spin request runs in a fresh
// instance, and requests last seconds, so this does not keep what it read at the start of a
// request: it reads the state again just before each write. The store has no compare-and-swap,
// so two instances writing in the same instant can still lose one update; reading just before
// writing keeps that window to the write itself. Rules that keep a late write harmless:
//   - a failure never lowers the count, and a straggler's failure does not restart an open tier;
//   - only the probe's own outcome closes an open tier, never a request that started earlier.
// A store that cannot be read or written leaves every tier closed, so a store fault can never
// take tiers out of rotation (as M3's breaker).
import { UPSTREAM_CLASSES, type UpstreamClass } from "@llm-router/contracts";
import type { KeyStore } from "@llm-router/spin-support/key-store";

export type HealthSettings = {
  failureThreshold: number; // counted failures that open a tier
  openMs: number; // how long an open tier stays out before one probe
  probeClaimMs: number; // how long a probe's claim keeps other requests out: the headers timeout
};

// closed: route to it. half_open: route to it, and the request it is chosen for claims the probe.
// open: removed.
export type TierStatus = "closed" | "half_open" | "open";

export type Health = {
  status(tier: string): TierStatus;
  // For the tier a half-open tier was chosen as: true if this request is now its probe.
  claimProbe(tier: string): boolean;
  // Each returns the change it made, for logging: "opened" or "closed", otherwise undefined.
  success(tier: string, probe: boolean): "closed" | undefined;
  failure(tier: string, probe: boolean): "opened" | undefined;
  gatewaySuccess(): "closed" | undefined;
  gatewayFailure(): "opened" | undefined;
  // True once a read or write of the store failed in this request, for logging.
  storeFailed(): boolean;
};

// Whether a provider failure, as the gateway classed it, counts against the tier. Only an error
// the request caused (client), or a failure after the provider's headers (no class), does not.
export function upstreamCount(upstream: string | null): boolean {
  return (
    upstream !== null &&
    (UPSTREAM_CLASSES as readonly string[]).includes(upstream) &&
    (upstream as UpstreamClass) !== "client"
  );
}

type State = { failures: number; openedAtMs?: number; probeAtMs?: number };

const GATEWAY_KEY = "gateway";
const tierKey = (tier: string) => `tier:${tier}`;

function parse(bytes: Uint8Array | null): State {
  if (bytes === null) return { failures: 0 };
  const value: unknown = JSON.parse(new TextDecoder().decode(bytes));
  if (typeof value !== "object" || value === null) return { failures: 0 };
  const { failures, openedAtMs, probeAtMs } = value as Record<string, unknown>;
  return {
    failures: typeof failures === "number" && failures >= 0 ? failures : 0,
    ...(typeof openedAtMs === "number" ? { openedAtMs } : {}),
    ...(typeof probeAtMs === "number" ? { probeAtMs } : {}),
  };
}

export function createHealth(
  store: KeyStore,
  settings: HealthSettings,
  nowMs: () => number,
): Health {
  let failed = false;

  const read = (key: string): State | undefined => {
    try {
      return parse(store.get(key));
    } catch {
      failed = true;
      return undefined;
    }
  };
  const write = (key: string, state: State): void => {
    try {
      store.set(key, JSON.stringify(state));
    } catch {
      failed = true;
    }
  };

  const statusOf = (state: State | undefined): TierStatus => {
    if (state?.openedAtMs === undefined) return "closed";
    const now = nowMs();
    if (now < state.openedAtMs + settings.openMs) return "open";
    if (state.probeAtMs !== undefined && now < state.probeAtMs + settings.probeClaimMs) {
      return "open";
    }
    return "half_open";
  };

  // A counted failure. An open tier stays as it is unless this was its probe, which opens it
  // again from now.
  const fail = (key: string, probe: boolean): "opened" | undefined => {
    const state = read(key);
    if (state === undefined) return undefined;
    const now = nowMs();
    if (state.openedAtMs !== undefined) {
      if (!probe) return undefined;
      write(key, { failures: settings.failureThreshold, openedAtMs: now });
      return "opened";
    }
    const failures = state.failures + 1;
    if (failures < settings.failureThreshold) {
      write(key, { failures });
      return undefined;
    }
    write(key, { failures, openedAtMs: now });
    return "opened";
  };

  // A success. closeOpen: whether this success may close an open breaker.
  const succeed = (key: string, closeOpen: boolean): "closed" | undefined => {
    const state = read(key);
    if (state === undefined) return undefined;
    if (state.openedAtMs !== undefined) {
      if (!closeOpen) return undefined;
      write(key, { failures: 0 });
      return "closed";
    }
    if (state.failures > 0) write(key, { failures: 0 });
    return undefined;
  };

  return {
    status: (tier) => statusOf(read(tierKey(tier))),
    claimProbe(tier) {
      const key = tierKey(tier);
      const state = read(key);
      if (state === undefined || statusOf(state) !== "half_open") return false;
      write(key, { ...state, probeAtMs: nowMs() });
      return true;
    },
    success: (tier, probe) => succeed(tierKey(tier), probe),
    failure: (tier, probe) => fail(tierKey(tier), probe),
    // The gateway's breaker removes no tier and is never probed: any success closes it.
    gatewaySuccess: () => succeed(GATEWAY_KEY, true),
    gatewayFailure: () => fail(GATEWAY_KEY, false),
    storeFailed: () => failed,
  };
}
