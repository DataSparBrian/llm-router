// A circuit breaker whose state lives in a node-local key-value store, because every Spin request
// runs in a fresh instance (plan D8, ADR 0018). One read per request (allow); a write only when
// the state changes, on a counted failure, on a probe claim, or on a success after failures.
// The store has no compare-and-swap, so a probe claim is best effort: two instances can both
// probe in the same instant (as ADR 0017 rule 4). A store that cannot be read or written behaves
// as closed, so a store fault can never switch the protected call off.
import type { KeyStore } from "./key-store.ts";

export type BreakerSettings = {
  name: string; // the store key
  failureThreshold: number; // consecutive counted failures that open it
  openMs: number; // how long it stays open before one probe
  probeMs: number; // how long a probe claim keeps other instances out
};

export type Breaker = {
  // closed: call. probe: call, and this instance's result decides. open: do not call.
  allow(): "closed" | "probe" | "open";
  // Each returns true when this call changed the breaker (closed it, or opened it), for logging.
  success(): boolean;
  failure(): boolean;
};

type State = { failures: number; openedAtMs?: number; probeAtMs?: number };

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

export function createBreaker(
  store: KeyStore,
  settings: BreakerSettings,
  nowMs: () => number,
): Breaker {
  // What allow() read; success and failure decide from it without reading again.
  let state: State = { failures: 0 };
  let probing = false;

  const write = (next: State): void => {
    try {
      store.set(settings.name, JSON.stringify(next));
    } catch {
      // Unwritable store: behave as closed. The next request reads whatever is there.
    }
  };

  return {
    allow() {
      try {
        state = parse(store.get(settings.name));
      } catch {
        state = { failures: 0 };
        return "closed";
      }
      if (state.openedAtMs === undefined) return "closed";
      const now = nowMs();
      if (now < state.openedAtMs + settings.openMs) return "open";
      if (state.probeAtMs !== undefined && now < state.probeAtMs + settings.probeMs) return "open";
      probing = true;
      write({ ...state, probeAtMs: now });
      return "probe";
    },
    success() {
      if (state.failures === 0 && state.openedAtMs === undefined) return false;
      const wasOpen = state.openedAtMs !== undefined;
      state = { failures: 0 };
      write(state);
      return wasOpen;
    },
    failure() {
      const now = nowMs();
      if (probing || state.openedAtMs !== undefined) {
        state = { failures: settings.failureThreshold, openedAtMs: now };
        write(state);
        return true;
      }
      const failures = state.failures + 1;
      state = failures >= settings.failureThreshold ? { failures, openedAtMs: now } : { failures };
      write(state);
      return state.openedAtMs !== undefined;
    },
  };
}
