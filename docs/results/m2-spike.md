# Spin spike results (M2 Task 1)

Date: 2026-12-15. Commit: `5e94309` (branch `m2/task-1-spike`; spike code was not merged). Machine: the dedicated test machine from the M1 baseline (20-core Arm, Linux), Spin 4.3.1, Node.js 24.24.0, k6 2.4.0. First probes ran in a 2-core cloud workspace.

## Results

| # | Question | Result | Evidence |
|---|---|---|---|
| 1 | Root cause of the `random_get` trap on asymmetric `importKey` | Fixed by upgrading | With `componentize-js` 0.23.0 (the version `@spinframework/build-tools` 2.1.3 resolves), ECDSA and RSASSA `importKey` trap in `random_get` whether the import runs in the request handler or at module top level, and Ed25519 is not implemented. With `componentize-js` 0.25.0 pinned through npm `overrides`, Ed25519 and ECDSA P-256 import, sign and verify work in the request handler |
| 1a | Ed25519 correctness | Pass | RFC 8037 appendix A.4 public key and signature verify; one changed byte of the signing input fails |
| 2 | Pure-JavaScript verify library | Not needed | Branch 1 succeeded |
| 3 | Spin key-value store from JavaScript (`@spinframework/spin-kv` 1.0.1) | Pass, with limits | Store label `auth-keys` declared in the manifest and runtime config. A 3.7 KB value written by one request is read by the next request's instance. `get` 0.1–0.6 ms, `open` about 0.65 ms. No atomic or compare-and-swap operation in this API (`get`, `set`, `delete`, `exists`, `getKeys`, `getJson`, `setJson`). Opening an undeclared label throws. A value that is not UTF-8 fails `TextDecoder` with `fatal: true`, so corruption is detectable |
| 4 | HMAC-SHA256 and SHA-256 cost | Pass | The first crypto call in a request costs about 1 ms (runtime set-up); after that HMAC sign 0.1 ms, verify under 0.1 ms. SHA-256 of 1 KB under 1 ms; of 1 MiB 3.7–5.6 ms (cloud workspace) |
| 5 | Can the issuer sign in Spin? | Yes | Ed25519 PKCS8 `importKey` 1.5 ms, `sign` 0.1 ms; the signature verifies with the matching public JWK |

## Latency budget

Budget from the plan: the M2 auth path may add at most 6 ms p95 across router and gateway. The probe ran the whole path in one request: store `get` and JSON parse, Ed25519 JWK import and token verify, claims parse, SHA-256 of the body, HMAC import and sign (router side), then SHA-256 of the body again, HMAC import and verify (gateway side). It compares against `/noop`, which reads the body only.

| Run (1 KB body) | `/noop` p95 | `/auth` p95 | Added p95 |
|---|---|---|---|
| Sequential, 300 requests (time to first byte) | 1.86 ms | 6.47 ms | 4.61 ms |
| 50 req/s for 60 s, 3,000 requests (server wait time) | 1.91 ms | 5.04 ms | **3.13 ms** |

In-guest time for the auth steps alone, sequential: median 2.83 ms, p95 3.80 ms. 0% failed requests and 0 dropped iterations at 50 req/s.

**Go.** The auth path fits the 6 ms budget at the load-test body size. With a 1 MiB body (the maximum), the two SHA-256 hashes raise the in-guest cost to a p95 of 14.3 ms. That cost scales with body size, and is small next to model time for a prompt that large. It is recorded here, not budgeted.

## Decisions taken from this spike

1. Algorithm stays **Ed25519 (`EdDSA`)**, as ADR 0005 says. Details are in ADR 0015.
2. `@bytecodealliance/componentize-js` is pinned to **0.25.0**, as a root dev dependency plus an npm `overrides` entry. `@spinframework/build-tools` 2.1.3 declares `^0.23.0`. The whole M1 suite passes with 0.25.0: 176 unit tests, 11 Spin smoke tests and 11 end-to-end tests against the real stack. Remove the override when a build-tools release depends on 0.25 or later.
3. The issuer runs in Spin, like the router and gateway.
4. The key-cache refresh rule is best effort (ADR 0017), since the store has no compare-and-swap.
5. `@spinframework/spin-kv` 1.0.1 is added to the router. Same publisher and repository as the already-used `spin-variables`; no install scripts, no runtime dependencies.
