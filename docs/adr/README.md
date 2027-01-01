# Architecture decision records

| ADR | Decision | Status |
|---|---|---|
| [0001](0001-record-architecture-decisions.md) | Record architecture decisions | Accepted |
| [0002](0002-typescript-on-spin-for-the-edge-router.md) | TypeScript on Spin for the edge router | Accepted |
| [0003](0003-service-boundaries.md) | Separate services only where scaling, failure, secrets, state or ownership differ | Accepted; quota state superseded by 0018, rule detectors by 0021 |
| [0004](0004-residency-by-key-placement.md) | Residency by key placement | Accepted; detailed by 0031, Encrypted Client Hello left out |
| [0005](0005-signed-short-lived-tokens-verified-locally.md) | Signed short-lived tokens, verified locally | Accepted; key storage deferred by 0032 |
| [0006](0006-reserve-then-settle-budgets.md) | Reserve then settle budgets | Accepted; store chosen in 0019 |
| [0007](0007-fail-closed-for-restricted-data.md) | Fail closed for restricted data | Accepted; partly superseded by 0020 |
| [0008](0008-retry-only-before-the-first-token.md) | Retry only before the first token | Accepted; detailed by 0026 and 0028 |
| [0009](0009-no-tls-early-data-for-inference.md) | No TLS early data for inference | Accepted |
| [0010](0010-no-semantic-response-cache.md) | No semantic response cache | Accepted |
| [0011](0011-lanes-are-token-scoped-entitlements.md) | Lanes are token-scoped entitlements | Accepted; addendum partly superseded by 0023 |
| [0012](0012-build-order-walking-skeleton-first.md) | Build order: walking skeleton first | Accepted |
| [0013](0013-config-validation-enforces-the-fallback-rule.md) | Config validation enforces the fallback rule | Accepted; extended by 0020 |
| [0014](0014-config-validated-at-build-time.md) | Config is validated at build time and embedded in each app | Accepted; host labels by 0031 |
| [0015](0015-token-profile-and-lifetime.md) | Token profile and lifetime | Accepted; key service deferred by 0032 |
| [0016](0016-router-to-gateway-hmac-assertion.md) | The router signs each request to the gateway with an HMAC assertion | Accepted |
| [0017](0017-signing-keys-cached-in-key-value-store.md) | The issuer's public keys are cached in the Spin key-value store | Accepted |
| [0018](0018-quota-state-in-regional-redis.md) | Quota state lives in one Redis per region, reached through a local proxy | Accepted |
| [0019](0019-budget-ledger-in-postgres-with-regional-leases.md) | The budget ledger is PostgreSQL behind a ledger service, with regional leases | Accepted; extended by the M6 plan, Task 0b, and by 0026; latency target superseded by 0029; time limits and failed grants by 0033 |
| [0020](0020-data-class-from-tenant-detectors.md) | A request's data class comes from tenant detectors, before routing | Accepted; decision 7 superseded by 0024 |
| [0021](0021-detectors-in-the-router-model-beside-the-call.md) | Detectors run in the router; an optional model runs beside the provider call | Accepted; timing superseded by 0022 |
| [0022](0022-model-check-after-the-answer.md) | The model check runs after the answer, one outbound call at a time | Accepted |
| [0023](0023-funnel-health-and-capacity.md) | decide is a funnel, with tier health per node and tier capacity by lane | Accepted; decision 2 amended by 0026, decision 3 by 0025 |
| [0024](0024-policy-pins-and-floor.md) | Tiers are ranked by price or capability, sessions are pinned, tenants may set a floor | Accepted; decision 3 amended by 0025 |
| [0025](0025-a-pinned-session-keeps-a-healthy-tier.md) | A pinned session keeps its healthy tier when a cheaper one is down | Accepted |
| [0026](0026-the-router-retries-and-who-pays.md) | The router retries before the answer starts; quick failures are free to the tenant | Accepted |
| [0027](0027-one-common-schema-one-adapter-per-protocol.md) | One common chat schema, one gateway adapter per provider protocol | Accepted |
| [0028](0028-idempotency-keys-without-stored-answers.md) | An idempotency key allows one started answer; no answer is stored | Accepted |
| [0029](0029-priced-latency-target-40-ms.md) | The router may add 40 ms at p95 on a priced tier | Accepted |
| [0030](0030-output-check-in-front-of-the-gateway.md) | Answers are checked for credentials by a component in front of the gateway | Accepted |
| [0031](0031-each-region-decrypts-only-its-own-hostnames.md) | Each region decrypts only its own hostnames | Accepted |
| [0032](0032-secrets-from-files-key-service-later.md) | Secrets are read from files at start; the key service comes later | Accepted |
| [0033](0033-a-failed-grant-is-not-the-regional-ledgers-failure.md) | A failed grant is not the regional ledger's failure | Accepted |
| [0034](0034-the-edge-limits-open-requests.md) | The edge limits open requests, and refuses in the API's format | Accepted |
| [0035](0035-several-routers-behind-one-edge.md) | Several routers behind one edge: readiness, draining, what stays single | Accepted |

Open decisions (no ADR yet) are listed in `docs/roadmap.md` against the milestone that settles them.
