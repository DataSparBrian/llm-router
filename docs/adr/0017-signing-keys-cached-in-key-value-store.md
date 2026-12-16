# ADR 0017: The issuer's public keys are cached in the Spin key-value store

Status: Accepted
Date: 2026-12-15

## Context

ADR 0005 requires routers to verify tokens locally against cached public keys, and to keep verifying when the issuer is down. Spin creates a new instance for every request, so memory does not survive between requests. The Spin key-value store does persist across instances, costs under 1 ms per read (`docs/results/m2-spike.md`), and has no compare-and-swap.

## Decision

The router keeps the issuer's JWKS in a dedicated store, label `auth-keys`, under one key holding `{ jwks, fetchedAtMs, lastAttemptMs }`. The JWKS is validated when fetched and stored only in its validated form. The rules:

1. `issuer_origin` must be https, except a loopback origin.
2. Fetch: 2 s deadline, HTTP 200 only, no redirects, body read stops at 64 KB, validated with `JwksSchema`: 1–10 Ed25519 signing keys, unique `kid`s, no private members. An invalid response is logged `key_cache_refresh_failed` and the previous cache stays.
3. The cache is fresh for `key_cache_fresh_s` (default 300).
4. A refresh is triggered by a stale cache or an unknown `kid`, at most once per 30 s, by writing `lastAttemptMs` before the fetch. This is best effort: without compare-and-swap, several instances can each fetch once in the same window.
5. With no usable keys (cold start), each instance fetches at most once per 2 s. Requests without keys get 503 `AUTH_UNAVAILABLE` with `Retry-After: 2`.
6. If the refresh fails, a cache up to `key_cache_stale_s` old (default 86400) is still used, and `key_cache_stale` is logged.
7. Store errors: a corrupt value counts as missing. If `get` fails, the router makes one direct fetch, then answers 503. If `set` fails, the request is still served and `key_cache_store_error` is logged.

## Consequences

- An issuer outage of up to `key_cache_stale_s` does not stop verification. This is the exit proof of M2.
- A key removed from the issuer stays usable for up to `key_cache_stale_s` if someone blocks router-to-issuer traffic. The runbook has a "purge the key cache" step for a compromised key.
- The store is now part of the trust root: anyone who can write to it can add a signing key. It uses its own label so no later feature shares it.
- Rotation: publish the next key at least `key_cache_fresh_s` before the issuer starts signing with it.
