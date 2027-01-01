// The issuer's public signing keys, cached in the Spin key-value store (ADR 0017). Each request
// runs in a fresh instance, so memory cannot hold them; the store can.
import { importVerifyKey } from "@llm-router/auth/jws";
import { JwksSchema, type Jwk, type LogFields } from "@llm-router/contracts";
import { readBodyText } from "@llm-router/spin-support/body";
import { TIMED_OUT, withDeadline } from "@llm-router/spin-support/deadline";
import type { KeyStore } from "@llm-router/spin-support/key-store";
import { isLoopback, parseOrigin } from "@llm-router/spin-support/origin";

export const STORE_LABEL = "auth-keys";
export const ENTRY_KEY = "jwks";
export const JWKS_PATH = "/.well-known/jwks.json";
export const FETCH_DEADLINE_MS = 2_000;
export const MAX_JWKS_BYTES = 65_536;
export const REFRESH_GAP_MS = 30_000; // at most one refresh per 30 s while a usable cache exists
export const COLD_RETRY_GAP_MS = 2_000; // with no usable keys, retry every 2 s

export type KeyCacheSettings = { issuerOrigin: string; freshMs: number; staleMs: number };

export type KeyCacheDeps = {
  openStore: () => KeyStore;
  fetch: typeof fetch;
  nowMs: () => number;
  log: (fields: Pick<LogFields, "event" | "kid">) => void;
};

type Entry = { jwks: { keys: Jwk[] }; fetchedAtMs: number; lastAttemptMs: number };

export type KeyLookupResult = CryptoKey | "unavailable" | undefined;

// The issuer origin must be https, except on this machine (ADR 0017 rule 1).
export function parseIssuerOrigin(value: string | null): string | undefined {
  const origin = parseOrigin(value);
  if (origin === undefined) return undefined;
  return origin.startsWith("https://") || isLoopback(origin) ? origin : undefined;
}

const decoder = new TextDecoder("utf-8", { fatal: true });

// The claim written by a cold refresh has no keys, so decodeEntry ignores it; its timestamp
// still throttles the next attempt.
function readLastAttempt(bytes: Uint8Array | null): number | undefined {
  if (bytes === null) return undefined;
  try {
    const value = JSON.parse(decoder.decode(bytes)) as { lastAttemptMs?: unknown };
    return typeof value.lastAttemptMs === "number" ? value.lastAttemptMs : undefined;
  } catch {
    return undefined;
  }
}

// A cheap shape check, not a full schema parse: the entry was validated with JwksSchema before
// it was written. Anything unexpected counts as no entry (ADR 0017 rule 7).
function decodeEntry(bytes: Uint8Array | null): Entry | undefined {
  if (bytes === null) return undefined;
  let value: unknown;
  try {
    value = JSON.parse(decoder.decode(bytes));
  } catch {
    return undefined;
  }
  if (typeof value !== "object" || value === null) return undefined;
  const entry = value as Partial<Entry>;
  const keys = entry.jwks?.keys;
  const isKey = (k: unknown) =>
    typeof k === "object" &&
    k !== null &&
    typeof (k as Jwk).kid === "string" &&
    typeof (k as Jwk).x === "string";
  if (
    !Array.isArray(keys) ||
    keys.length === 0 ||
    !keys.every(isKey) ||
    typeof entry.fetchedAtMs !== "number" ||
    typeof entry.lastAttemptMs !== "number"
  ) {
    return undefined;
  }
  return entry as Entry;
}

async function fetchJwks(
  settings: KeyCacheSettings,
  deps: KeyCacheDeps,
): Promise<{ keys: Jwk[] } | undefined> {
  const work = (async () => {
    const response = await deps.fetch(`${settings.issuerOrigin}${JWKS_PATH}`, {
      redirect: "manual",
    });
    if (response.status !== 200) {
      await response.body?.cancel().catch(() => undefined);
      return undefined;
    }
    const body = await readBodyText(response, MAX_JWKS_BYTES);
    if (!body.ok) return undefined;
    const parsed = JwksSchema.safeParse(JSON.parse(body.text));
    return parsed.success ? parsed.data : undefined;
  })();
  const result = await withDeadline(
    work.catch(() => undefined),
    FETCH_DEADLINE_MS,
  );
  return result === TIMED_OUT ? undefined : result;
}

// One cache view per request, which refreshes at most once.
export function createKeyCache(settings: KeyCacheSettings, deps: KeyCacheDeps) {
  let loaded = false;
  let store: KeyStore | undefined;
  let entry: Entry | undefined;
  let lastAttemptMs = 0;
  let storeReadable = true;
  let refreshTried = false;
  let staleLogged = false;
  const imported = new Map<string, Promise<CryptoKey>>();

  function load(): void {
    if (loaded) return;
    loaded = true;
    try {
      store = deps.openStore();
      const bytes = store.get(ENTRY_KEY);
      entry = decodeEntry(bytes);
      lastAttemptMs = entry?.lastAttemptMs ?? readLastAttempt(bytes) ?? 0;
    } catch {
      storeReadable = false;
      deps.log({ event: "key_cache_store_error" });
    }
  }

  function write(next: Entry): void {
    try {
      store?.set(ENTRY_KEY, JSON.stringify(next));
    } catch {
      deps.log({ event: "key_cache_store_error" });
    }
  }

  const age = (now: number) => (entry === undefined ? Infinity : now - entry.fetchedAtMs);

  async function refresh(now: number): Promise<void> {
    refreshTried = true;
    if (storeReadable) {
      // Claim the refresh slot before fetching, so concurrent instances back off (best effort:
      // the store has no compare-and-swap).
      const claimed: Entry =
        entry === undefined
          ? { jwks: { keys: [] }, fetchedAtMs: 0, lastAttemptMs: now }
          : { ...entry, lastAttemptMs: now };
      if (entry !== undefined) entry = claimed;
      write(claimed);
    }
    const jwks = await fetchJwks(settings, deps);
    if (jwks === undefined) {
      deps.log({ event: "key_cache_refresh_failed" });
      return;
    }
    entry = { jwks, fetchedAtMs: now, lastAttemptMs: now };
    if (storeReadable) write(entry);
    deps.log({ event: "key_cache_refreshed" });
  }

  // Whether tokens can be verified, for /readyz (ADR 0035): fetches the keys if there are none to use.
  async function ready(): Promise<boolean> {
    load();
    const now = deps.nowMs();
    if (age(now) > settings.staleMs && now - lastAttemptMs >= COLD_RETRY_GAP_MS) await refresh(now);
    return age(now) <= settings.staleMs;
  }

  async function getKey(kid: string): Promise<KeyLookupResult> {
    load();
    const now = deps.nowMs();
    const usable = age(now) <= settings.staleMs;
    const fresh = age(now) <= settings.freshMs;
    const known = usable && entry?.jwks.keys.some((k) => k.kid === kid) === true;
    if (!refreshTried && (!fresh || !known)) {
      const gap = usable ? REFRESH_GAP_MS : COLD_RETRY_GAP_MS;
      if (!storeReadable || now - lastAttemptMs >= gap) await refresh(now);
    }
    if (age(now) > settings.staleMs) return "unavailable";
    if (age(now) > settings.freshMs && !staleLogged) {
      staleLogged = true;
      deps.log({ event: "key_cache_stale" });
    }
    const jwk = entry?.jwks.keys.find((k) => k.kid === kid);
    if (jwk === undefined) return undefined;
    let key = imported.get(kid);
    if (key === undefined) {
      key = importVerifyKey(jwk);
      imported.set(kid, key);
    }
    return key;
  }

  return { getKey, ready };
}

export type KeyCache = ReturnType<typeof createKeyCache>;
