# M6: decide and health — implementation plan

Revision 2, 2026-12-25, draft for review. All owner decisions (D3, D5, D6, D8) are settled; D1, D2, D4, D7 and D9 are the implementer's (the owner asked for technical sub-decisions to be made, not asked). Not approved: no code before approval.

For implementers: work task by task, in order; each step is a checkbox. Do not start a task until the previous one is merged. Every task's requirements include the Global constraints below and the M1 to M5 plans' global constraints, which still apply.

**Goal:** `decide` chooses the tier. Starting from the tiers the request's classes allow (M5), it removes tiers that are down or full, ranks what is left by the tenant's tier policy and the request's complexity, honours a session pin, and records why every tier was kept or removed. A tier that fails is taken out of rotation within seconds and put back automatically when it recovers.

**Architecture:** a funnel inside the router's `decide` stage. Each step only removes tiers and records a reason; the last step ranks what remains and picks one. Health is a per-tier circuit breaker in each router node, fed by the outcome of real calls; capacity is a per-tier in-flight count in the regional quota store, admitted in the same Redis script as the site's load band (ADR 0018). `budget` (M4) stays after `decide` and may still downgrade, within a cap.

```mermaid
flowchart LR
  A[allowed by class<br/>M5] --> H[remove unhealthy<br/>tier breakers]
  H --> C[remove full<br/>tier capacity, by lane]
  C --> P{session pin<br/>still a candidate?}
  P -- yes --> T[pinned tier]
  P -- no --> R[rank by policy<br/>and complexity]
  R --> T2[chosen tier]
  T --> B[budget: reserve,<br/>downgrade within cap]
  T2 --> B
```

**Tech stack:** as M5. No new packages.

**Spec:** `docs/roadmap.md` (M6 row and the seven gates); ADRs 0006, 0011 (and its M3 addendum: capacity set aside for Reserved and fair share within a lane come with M6), 0012, 0018, 0019, 0020; the decisions below. Task 2 records them in ADRs 0023 (funnel, health, capacity, explanation) and 0024 (policy, pins, downgrade cap).

## Decisions

| # | Decision | Proposed | Owner |
|---|---|---|---|
| D1 | Funnel order | class (M5) → health → capacity → pin → policy rank → budget (M4). Each step removes tiers with a reason code; none adds one. | proposed |
| D2 | Tier health | One breaker per tier per router node, in the node-local `breaker` store, using `createBreaker` (M3). Counts only failures that say the tier is unwell, before the first byte: gateway cannot be reached, `UPSTREAM_ERROR`, `GATEWAY_ERROR`, no first byte within the tier's timeout. Never counts 4xx, a client that went away, or a stream that broke after its first byte (M7 handles those). Open after 3 failures; half-open after 5 s; then one real request at a time is the probe, every 2 s, and its success closes the breaker (the M3 breaker settings). No synthetic probes: a probe request costs money and needs a prompt. If every allowed tier is open, the request is refused 503 `NO_HEALTHY_TIER` with `Retry-After`. | proposed |
| D3 | Priority when Small is full (roadmap open decision) | **Chosen (b), owner 2026-12-25.** Each tier holds back a share of its capacity that only Reserved and Priority may use: Standard, Flex and Batch fill a tier only up to `tier_max_in_flight × (1 − held_share)`. Reserved and Priority may use all of it. When a tier is full even for them, Reserved spills to the next tier the policy ranks, at that tier's price (logged `spilled`); Priority is removed from that tier like any lane. The share is a per-site Spin variable `tier_held_share` (default 0.2, 0 to 0.5), since capacity is a site fact (ADR 0011 addendum). | owner |
| D4 | Tier capacity | Each site states per-tier capacity in a Spin variable `tier_max_in_flight` (`small:40,large:20`; a tier not listed is unbounded). The in-flight count per tier lives with the site's count in the regional quota store, taken in the same admission script so the two can never disagree. A tier is removed for a lane that its count has reached: the held-back limit for Standard, Flex and Batch, the full limit for Reserved and Priority (D3). | proposed |
| D5 | Tier policy | **Chosen (a), owner 2026-12-25.** Each tier gets a `capability` rank in config (integer, higher is more capable; required once M6 ships). Low complexity picks the cheapest remaining tier (worst-case price for the request, M4), high complexity the most capable, ties to the cheaper; a tenant may set `prefer: cheapest`, `prefer: capable` or `prefer: [ordered tiers]`, which replaces the complexity rule for that tenant (tiers not in its list rank after those in it, by the default rule). M5's "near the threshold counts as high" stands. Reasons: `POLICY_CHEAPEST`, `POLICY_CAPABLE`, `POLICY_TENANT_ORDER`. | owner |
| D6 | Session pin rules (roadmap open decision) | **Chosen: recommended rules, owner 2026-12-25.** A client sends `x-llm-router-session` (opaque, 1 to 64 characters of `[A-Za-z0-9._-]`; anything else is ignored and logged `session_ignored`). The key is SHA-256 of tenant and session, stored in the regional quota store with the tier, a 30-minute TTL renewed by each request; the raw value is never stored or logged. Pins belong to the tenant: any of its tokens with the same session share one. A pin is used only while its tier is still a candidate after class, health and capacity; otherwise the request is ranked anew and the new tier pinned (`pin_broken` with the reason). A budget downgrade moves only that request; the pin stays. The pin wins over the tenant's `prefer` until it expires. Reason `SESSION_PIN`. A pin lookup that fails is treated as no pin (logged), never as a refusal. | owner |
| D7 | Explanation | Every routed request logs one `route_decided` line listing each configured tier with its outcome: `chosen`, `class`, `unhealthy`, `full`, `ranked_lower`, `pin`, `budget`; the response carries the existing `x-llm-router-reason` with a new value per outcome (`POLICY_CHEAPEST`, `POLICY_CAPABLE`, `SESSION_PIN`, `BUDGET_DOWNGRADED`). No text, only tier names and reason codes. | proposed |
| D8 | Downgrade cap (roadmap open decision) | **Chosen (a), owner 2026-12-25.** A tenant may set `min_tier` in `router.tenants.<tenant>`. A budget downgrade (M4) considers only allowed tiers whose `capability` is at least `min_tier`'s; a free tier below it is excluded too. With none that fits, 402 `BUDGET_EXHAUSTED` as today. Not set: no floor (M4 behaviour). Config refuses a `min_tier` that is not a configured tier. The floor applies to budget downgrades only; health, capacity and pins never move a request below it either, since they only remove tiers and a request with no tier at or above the floor is refused (`NO_TIER_AT_MIN`, 503 when the cause is health or capacity, with `Retry-After`). | owner |
| D9 | Fair share within a lane (ADR 0011) | Proposed: defer. In-flight caps per tenant (M3) already stop one tenant filling a lane; weighted fair queuing needs a queue the router does not have. Recorded in ADR 0023 as deferred, with the measurement that would bring it back. | proposed |

## Global constraints

- `decide` makes no network call except the admission script it already shares with `gate`; health is read from the node-local store (under 1 ms, ADR 0017).
- A tier removed for any reason is never called for that request; the exit proof checks the mock's per-model counts (M5 Task 6).
- The explanation names tiers and reason codes only: no text, no session identifier, no token claims beyond the tenant.
- No reply ever names a tier the request was not routed to.
- A probe is a real request; at most one at a time per tier per node.

## Review focus

1. Can any path call a tier that the class, health, capacity or `min_tier` removed? (pin, budget downgrade, Reserved spill, a probe)
2. Can the per-tier counts leak (a slot taken and never released) on any end: refusal after admission, gateway failure, client gone, timeout?
3. Does a single failing request ever count twice toward a breaker, or a client error count at all?
4. Does the explanation account for every configured tier on every routed request, with no text or session value?

## Tasks

### Task 1: Contracts, ADRs 0023 and 0024, config

Files: `docs/adr/0023-funnel-health-and-capacity.md` (D1, D2, D3, D4, D7, D9), `docs/adr/0024-policy-pins-and-downgrade-floor.md` (D5, D6, D8); `packages/contracts/src/{config,codes,log,index}.ts`; `packages/contracts/openapi/router.yaml`; `config/example.yaml`; `scripts/gen-keys.ts` (stack config); `apps/router/spin.toml`.

- [ ] **Step 1:** Tests first. Config: tier `capability` (positive integer, unique, required); tenant `prefer` (`cheapest`, `capable` or a list of configured tiers without duplicates) and `min_tier` (a configured tier); refused otherwise. Reasons `NO_HEALTHY_TIER` (503, `Retry-After`), `NO_TIER_AT_MIN` (503 or 402 per D8), success reasons `POLICY_CHEAPEST`, `POLICY_CAPABLE`, `POLICY_TENANT_ORDER`, `SESSION_PIN`. Log fields `tiers` (map of tier → outcome, bounded by the number of configured tiers; outcomes `chosen`, `class`, `unhealthy`, `full`, `below_min`, `ranked_lower`, `spilled`), `pin` (`used`, `set`, `broken`, `none`, `error`), `pinBroken` (reason). Events `route_decided` (extended), `tier_breaker_open`, `tier_breaker_closed`, `pin_broken`, `session_ignored`. The `x-llm-router-session` request header in the OpenAPI, documented as opaque and never echoed.
- [ ] **Step 2:** Implement; write the ADRs; ADR 0011's status line notes the M6 decisions on held capacity and fair share. Commit `feat(contracts): decide and health contracts; ADRs 0023 and 0024`.

### Task 2: Tier health

Files: `apps/router/src/health.ts` (new), `apps/router/src/handler.ts`, `apps/router/src/serve.ts` (outcome only), tests, `tests/spin-smoke/router.test.ts`.

- [ ] **Step 1:** Tests with an injected clock and store: 3 counted failures open a tier's breaker; an open tier is removed; after 5 s one request is let through as the probe, the next waits 2 s; the probe's success closes it; its failure re-opens it. Counted: gateway unreachable, `UPSTREAM_ERROR` or `GATEWAY_ERROR` before the first byte, no headers within `headersMs`. Not counted: 4xx from the gateway, a client that went away, a failure after the first byte. One request counts at most once. All tiers open → 503 `NO_HEALTHY_TIER`.
- [ ] **Step 2:** Implement: one `createBreaker` per tier (name `tier:<tier>`), read in `decide`, written after `serve` ends. Spin smoke: a router whose `small` gateway origin cannot be reached opens the breaker and then routes to the next ranked tier. Commit `feat(router): tier health breakers`.

### Task 3: Tier capacity

Files: `packages/quota/src/{script,admit}.ts`, `apps/router/src/{handler,stages/decide}.ts`, tests (Redis tests in `packages/quota`).

- [ ] **Step 1:** Tests against Redis (the M3 harness): per-tier counts taken in the admission script with the site count; `tier_max_in_flight` and `tier_held_share` parsed and validated (unknown tier, share outside 0 to 0.5 → `CONFIG_INVALID`); Standard, Flex and Batch see a tier full at the held-back limit, Reserved and Priority at the full limit; Reserved spills to the next ranked tier, Priority does not; every end releases the tier slot exactly once (refusal after admission, gateway failure, client gone, `stream_hold_ms`).
- [ ] **Step 2:** Implement. Because the tier is chosen in `decide`, after `gate` admitted the request, the tier slot is taken by a second script call in `decide` that tries the ranked candidates in order and takes the first with room (one round trip). Commit `feat(router): tier capacity by lane`.

### Task 4: Policy, pins and explanation

Files: `apps/router/src/{policy,pins}.ts` (new), `apps/router/src/stages/decide.ts`, tests.

- [ ] **Step 1:** Tests: D5's ranking (low → cheapest by worst-case price, high → most capable, ties to cheaper; `prefer` variants); D6's pin rules row by row (set, used, renewed, broken by class, health and capacity with the new tier pinned, kept across a budget downgrade, wins over `prefer`, lookup failure → no pin and logged, malformed header ignored); `route_decided` lists every configured tier with one outcome; marker strings for prompt and session value never appear in replies or logs.
- [ ] **Step 2:** Implement. The pin read and write share the tier-capacity script's round trip where possible. Commit `feat(router): tier policy, session pins and decision log`.

### Task 5: Downgrade floor

Files: `apps/router/src/{downgrade,stages/budget}.ts`, tests.

- [ ] **Step 1:** Tests: with `min_tier`, a downgrade never picks a tier below it (free tiers included); none fits → 402; without it, M4 behaviour unchanged; removal by health or capacity below the floor → `NO_TIER_AT_MIN`.
- [ ] **Step 2:** Implement. Commit `feat(router): downgrade floor per tenant`.

### Task 6: Metrics and end-to-end exit proof

Files: `tests/integration/decide.test.ts` (new), `deploy/local/otel-collector.yaml`, `tests/integration/metrics.test.ts`, `packages/mock-provider` (a fault armed per model), `docs/runbooks/local.md`.

- [ ] **Step 1: Exit proof.** The mock fails every request for one model: after 3 failures that tier receives nothing (per-model counts) while open, the next ranked tier serves, and after the fault is cleared a probe restores it within the probe interval. Every `route_decided` line names every configured tier. Pins hold across requests and break as D6 says. Capacity: with `tier_max_in_flight` small, Standard is refused or moved at the held-back limit while Priority is served.
- [ ] **Step 2: Metrics.** Counts by tier outcome and pin outcome; breaker open time per tier.
- [ ] **Step 3:** Runbook: reading a decision, a tier down, setting capacity and the held share, pins.

### Task 7: SLO, gates and release

- [ ] **Step 1:** Load runs on the test machine: decide's added time (target: within the router's existing budget, 35 ms priced and 25 ms free at p95, M5 settings included), with one tier open and with tiers near capacity.
- [ ] **Step 2:** Gate table; changelog; `v0.6.0` (after `v0.5.0`).

## Changes

- Revision 1: first draft. D3 settled (option b; per-site share, default 0.2). D5 settled (option a). D6 settled (recommended rules).
- Revision 2: D8 settled (option a); detailed tasks; breaker timings aligned with M3 (open 5 s, probe every 2 s).
