# M6: decide and health — implementation plan

Revision 3, 2026-12-25, draft for approval. All owner decisions (D3, D5, D6, D8) are settled; D3 has one wording question open (see D3). D1, D2, D4, D7 and D9 are the implementer's (the owner asked for technical sub-decisions to be made, not asked). Revision 3 folds in an independent review of revision 2; see "Changes". Not approved: no code before approval.

For implementers: work task by task, in order; each step is a checkbox. Do not start a task until the previous one is merged. Every task's requirements include the Global constraints below and the M1 to M5 plans' global constraints, which still apply.

**Goal:** `decide` chooses the tier. Starting from the tiers the request's classes allow (M5), it removes tiers below the tenant's floor and tiers that are down, ranks what is left by the tenant's policy and the request's complexity, then takes the first tier in that order that has room, with a session's pinned tier tried first. It records why every tier was kept or removed. A tier that fails is taken out of rotation within seconds and put back automatically when it recovers.

**Architecture:** a funnel inside the router's `decide` stage. The steps that need no network run first; one Redis script call then does everything that needs shared state, so `decide` adds exactly one round trip to the regional quota store (ADR 0018). Health is a per-tier circuit breaker in each router node. `budget` (M4) stays after `decide`; a downgrade stays inside decide's surviving list and moves the capacity slot with it.

```mermaid
flowchart LR
  A[allowed by class<br/>M5] --> F[remove below<br/>tenant min_tier]
  F --> H[remove unhealthy<br/>node-local breakers]
  H --> R[rank by policy<br/>and complexity]
  R --> S[one Redis script:<br/>read pin, take first tier<br/>with room, pin first,<br/>write pin]
  S --> B[budget: reserve, or<br/>downgrade within the<br/>surviving list, moving<br/>the slot]
  B --> G[serve]
```

**Tech stack:** as M5. No new packages.

**Spec:** `docs/roadmap.md` (M6 row and the seven gates); ADRs 0006, 0011 (and its M3 addendum: capacity set aside for Reserved and fair share within a lane come with M6), 0012, 0017, 0018, 0019, 0020, 0022; the decisions below. Task 1 records them in ADRs 0023 (funnel, health, capacity, explanation) and 0024 (policy, pins, floor).

## Decisions

| # | Decision | Rule | Owner |
|---|---|---|---|
| D1 | Funnel order | Class (M5) → floor (D8) → health (D2) → rank (D5) → capacity and pin, one script (D4, D6) → budget (M4, may downgrade within the surviving list). No step adds a tier. The logical order and the order in code are the same. | implementer |
| D2 | Tier health | One breaker per tier per router node (`breaker` store, node-local). Counted toward a tier, at most once per request, only when the gateway reports the provider unwell for that tier: the provider answered 5xx or 429, could not be connected to, or sent no headers within the gateway's timeout. The gateway adds a header naming that class (`x-llm-router-upstream: server \| rate \| connect \| timeout \| client`), so a provider 4xx caused by the request (`client`) never counts. The router's own failure to reach the gateway counts on a separate `gateway` breaker, not on any tier, and opens nothing in the funnel (the request fails `GATEWAY_UNAVAILABLE` as today). Success is recorded when response headers arrive, not at stream end. Thresholds: open after 3 counted failures; half-open after 5 s; one probe at a time, its claim lasting the gateway headers timeout. Because the store has no compare-and-swap and calls last seconds, `health.ts` does not reuse M3's read-then-write breaker as is: it re-reads state just before each write, a write never lowers the failure count of an open breaker, and only the probe's own outcome closes an open breaker. `decide` reads breakers without claiming; it claims the probe only for the tier it routes to, so a half-open tier is probed only when it is chosen. A half-open tier that ranks below a healthy one stays half-open until it is chosen (stated, accepted). All tiers at or above the floor open → 503 `NO_HEALTHY_TIER`, `Retry-After: 5`. | implementer |
| D3 | Priority when Small is full | **Chosen (b), owner 2026-12-25.** Each tier holds back a share of its capacity that only Reserved and Priority may use. Standard, Flex and Batch see a tier full at `floor(tier_max_in_flight × (1 − tier_held_share))`, but at least 1 when the capacity is at least 1; Reserved and Priority at the full capacity. `tier_held_share` is a per-site Spin variable, default 0.2, 0 to 0.5. **Open wording question:** what "only Reserved spills" means for the other lanes; see the question to the owner. | owner |
| D4 | Tier capacity | Each site states per-tier capacity in a Spin variable `tier_max_in_flight` (`small:40,large:20`; a tier not listed is unbounded; an unknown tier or bad number is `CONFIG_INVALID`). Counts are sorted sets in the regional quota store, `site:<site>:tier:<tier>:inflight`, like M3's site count, with the same slot id. One script, called once by `decide`, takes the first ranked tier with room for the lane. When every candidate is full, 503 `LOAD_SHED`, `Retry-After: 5` (M3's reason). A budget downgrade moves the slot in one script call (release the old tier's slot, take the new one, 503 `LOAD_SHED` if full). Every end releases the slot of the tier recorded in the context (`ctx.tierSlot`), exactly once, through `finish()`. If the quota store could not be used at admission (gate's breaker open or store down, M3 fails open), `decide` skips capacity and pins, makes no call, and logs `capacity_skipped`. | implementer |
| D5 | Tier policy | **Chosen (a), owner 2026-12-25.** Each tier gets a `capability` rank in config (positive integer, unique, higher is more capable). Low complexity ranks the remaining tiers cheapest first (worst-case price for the request, M4; ties to higher capability, then name); high complexity most capable first (ties to cheaper). A tenant may set `prefer: cheapest`, `prefer: capable` or `prefer: [ordered tiers]`, which replaces the complexity rule for that tenant; tiers not in its list rank after those in it, by the default rule. M5's "near the threshold counts as high" stands. Reasons: `POLICY_CHEAPEST`, `POLICY_CAPABLE`, `POLICY_TENANT_ORDER`, `SESSION_PIN`, `BUDGET_DOWNGRADED` (M4). | owner |
| D6 | Session pin rules | **Chosen: recommended rules, owner 2026-12-25.** A client sends `x-llm-router-session` (1 to 64 characters of `[A-Za-z0-9._-]`; anything else is ignored and logged `session_ignored`). The stored key is `pin:` + base64url(SHA-256(tenant + `\n` + session)); the newline is outside both character sets, so two tenants never share a key. The raw value is never stored or logged. Value: the tier; TTL 30 minutes, renewed by each request. Pins belong to the tenant. In the capacity script the pinned tier is tried first if it is still in the ranked list and has room; otherwise the first ranked tier with room is taken and pinned (`pin_broken` with the reason: `class`, `below_min`, `unhealthy`, `full`). A budget downgrade moves only that request; the pin stays. The pin wins over `prefer` until it expires. If the script fails, the request is served as if it had no pin (logged `pin: error`), never refused for it. Consequence, accepted: a pin broken by one node's local breaker re-pins the session for the whole region. | owner |
| D7 | Explanation | Every request that reaches `decide`, routed or refused there or in `budget`, logs one `route_decided` line with `tiers`: every configured tier with exactly one outcome from `chosen`, `class`, `below_min`, `unhealthy`, `ranked_lower`, `full`, `downgraded_from`, `downgraded_to`; plus `pin` (`used`, `set`, `broken`, `none`, `error`, `ignored`) and the reason. Config allows at most 32 tiers, so the line is bounded; the logger checks the map's shape (configured tier names, known outcomes) and writes `invalid` otherwise. No text, no session value. | implementer |
| D8 | Downgrade floor | **Chosen (a), owner 2026-12-25.** A tenant may set `min_tier`; every tier whose `capability` is below it is removed for that tenant at the floor step (outcome `below_min`), so no step (policy, pin, capacity, budget downgrade) can pick one, free tiers included. If class and floor leave no tier: 503 `NO_TIER_AT_MIN`. A budget downgrade with nothing that fits above the floor: 402 `BUDGET_EXHAUSTED` as today. Not set: no floor (M4 behaviour). Config refuses a `min_tier` that is not a configured tier, or one below which the fallback class would leave nothing. | owner |
| D9 | Fair share within a lane (ADR 0011) | Deferred. M3's per-tenant in-flight caps already stop one tenant filling a lane; weighted fair queuing needs a queue the router does not have. Recorded in ADR 0023 with the measurement that would bring it back: one tenant's share of a full tier above its cap's share in a load run. | implementer |

## Global constraints

- `decide` makes at most one call to the quota store and no other network call. The Spin Redis call does not overlap a fetch (ADR 0022 still holds).
- A tier removed for any reason is never called for that request, including after a budget downgrade; the exit proof checks the mock's per-model counts (M5 Task 6).
- The capacity slot is held on exactly the tier that is called, and released exactly once.
- The explanation names tiers and reason codes only: no text, no session value, no token claims beyond the tenant.
- The Redis ACL for the router grows only by the keys and commands M6 needs (`~pin:*`; the site tier keys are under `~site:*`), with the ACL test updated.
- `capability` becomes required in config: a breaking change for every existing config, listed in the changelog with the one-line fix.

## Review focus

1. Can any path call a tier that class, floor, health or capacity removed? (pin, budget downgrade, probe)
2. Can a tier slot leak, or be held on a tier other than the one called, on any end: refusal after `decide`, downgrade, gateway failure, client gone, timeout, `stream_hold_ms`?
3. Can a failure be counted twice, a client error be counted at all, or a late write close an open breaker? (concurrency on one node)
4. Does every request that reaches `decide` produce one complete `route_decided` line, refusals included?

## Tasks

### Task 1: Contracts, ADRs 0023 and 0024, config

Files: `docs/adr/0023-funnel-health-and-capacity.md`, `docs/adr/0024-policy-pins-and-floor.md`; `packages/contracts/src/{config,codes,log,index}.ts`; `packages/contracts/openapi/{router,gateway}.yaml`; `config/example.yaml`; `scripts/gen-keys.ts` (stack config, Redis ACL); `apps/router/spin.toml`; existing fixtures and tests that build configs (`packages/contracts/test/config.test.ts`, router and detect tests).

- [ ] **Step 1:** Tests first. Config: `capability` required, positive, unique; at most 32 tiers; tenant `prefer` and `min_tier` per D5 and D8, refused otherwise. Reasons `NO_HEALTHY_TIER` (503), `NO_TIER_AT_MIN` (503), success reasons of D5. Log: D7's fields and shape check; events `route_decided` (extended), `tier_breaker_open`, `tier_breaker_closed`, `gateway_breaker_open`, `gateway_breaker_closed`, `pin_broken`, `session_ignored`, `capacity_skipped`. OpenAPI: the session header (opaque, never echoed); the gateway's `x-llm-router-upstream` header. ACL test: the router user can reach `pin:*` and nothing new besides.
- [ ] **Step 2:** Implement; write both ADRs; ADR 0011's status line notes D3 and D9. Commit `feat(contracts): decide and health contracts; ADRs 0023 and 0024`.

### Task 2: Tier health

Files: `apps/gateway/src/forward.ts` (the upstream class header), `apps/router/src/health.ts` (new), `apps/router/src/{serve,handler}.ts` (a failure class on `RequestEnd`), `apps/router/src/stages/decide.ts` (remove unhealthy; ranking stays M5's first-allowed until Task 4), tests, `tests/spin-smoke/router.test.ts`, mock provider (a fault armed for one model).

- [ ] **Step 1:** Tests, with an injected clock and store. The outcome-to-count table, row by row: provider 5xx, 429, connect, timeout count on the tier; provider 4xx, gateway 4xx, client gone, failure after headers do not; router cannot reach the gateway counts on the `gateway` breaker only. Three counted failures open the tier; an open tier is removed; after 5 s one chosen request is the probe; a second request on the same node during the probe's claim is not a probe; the probe's success closes it, its failure re-opens it. The review's concurrency cases: ten concurrent failures open the breaker; a straggler's failure after opening keeps it open; a long request that started before the breaker opened and succeeds does not close it. All tiers at or above the floor open → `NO_HEALTHY_TIER`.
- [ ] **Step 2:** Implement. Spin smoke: with the mock failing every request for `small-model`, three requests open `small` and the next goes to the next tier in the class list. Commit `feat(router): tier health breakers`.

### Task 3: Policy and floor

Files: `apps/router/src/policy.ts` (new), `apps/router/src/stages/decide.ts`, tests.

- [ ] **Step 1:** Tests: D5's ranking for each complexity band and `prefer` form, ties as stated; D8's floor removes tiers below `min_tier` before health; `NO_TIER_AT_MIN` when class and floor leave nothing.
- [ ] **Step 2:** Implement. Commit `feat(router): tier policy and floor`.

### Task 4: Capacity and pins

Files: `packages/quota/src/{script,admit}.ts` (the decide script and the move script), `apps/router/src/{pins,handler}.ts`, `apps/router/src/stages/{decide,budget}.ts`, `apps/router/src/downgrade.ts`, tests (Redis tests in `packages/quota`, handler tests for release).

- [ ] **Step 1:** Tests against Redis (M3 harness): the script takes the first ranked tier with room for the lane, the pinned tier first when present and with room; D3's limits and rounding; every candidate full → `LOAD_SHED`; it reads, renews and writes the pin in the same call; D6's pin rules row by row. Handler tests: the slot is released exactly once on every end (refusal in `budget`, gateway failure, client gone, `stream_hold_ms`); a budget downgrade picks only from decide's surviving list, moves the slot, and the gateway is called with the new tier; a failing script → no pin, served; quota store skipped at admission → `capacity_skipped`, no call. Marker strings for prompt and session value never appear in replies or logs.
- [ ] **Step 2:** Implement. Commit `feat(router): tier capacity by lane and session pins`.

### Task 5: Explanation

Files: `apps/router/src/{explain,handler}.ts`, `apps/router/src/stages/*.ts`, tests.

- [ ] **Step 1:** Tests: every request that reaches `decide` logs one `route_decided` line naming every configured tier with one outcome, refusals included (`NO_HEALTHY_TIER`, `NO_TIER_AT_MIN`, `LOAD_SHED`, `BUDGET_EXHAUSTED`, `BUDGET_UNAVAILABLE`); downgrades show `downgraded_from` and `downgraded_to`.
- [ ] **Step 2:** Implement. Commit `feat(router): decision log for every tier`.

### Task 6: Metrics and end-to-end exit proof

Files: `tests/integration/decide.test.ts` (new), `deploy/local/otel-collector.yaml`, `tests/integration/metrics.test.ts`, `docs/runbooks/local.md`.

- [ ] **Step 1: Exit proof.** The mock fails every request for one model: after 3 failures that tier receives nothing (per-model counts) while open, the next ranked tier serves, and after the fault is cleared one probe restores it within about 7 s. A provider 4xx storm opens nothing. Every `route_decided` line names every configured tier. Pins hold across requests and break as D6 says. Capacity: with a small `tier_max_in_flight`, Standard is moved or refused at the held-back limit while Priority is served; slots return to zero after the run.
- [ ] **Step 2: Failure modes.** Quota store down during `decide` (served, no pin, `capacity_skipped`); breaker store unavailable (tiers treated as healthy, logged); gateway unreachable (no tier opens).
- [ ] **Step 3: Metrics and runbook.** Counts by tier outcome, pin outcome and breaker events; runbook sections for reading a decision, a tier down, capacity and the held share, pins, `min_tier`.

### Task 7: SLO, gates and release

Files: `tests/load/router.k6.js` (tier mix), `scripts/bench-m6.sh` (new), `docs/results/m6-baseline.md`, `apps/router/README.md` (decide's target), `CHANGELOG.md`.

- [ ] **Step 1:** After M5's load runs exist (`v0.5.0`): decide's added time under load on the test machine, healthy, with one tier open, and with tiers near capacity. Target: the router's existing totals, 35 ms priced and 25 ms free at p95, M5 settings included. M5's 1 KiB numbers are the baseline; if decide's one Redis round trip does not fit, stop for the owner.
- [ ] **Step 2:** Gate table; changelog with the breaking `capability` change; `v0.6.0`.

## Changes

- Revision 1: first draft. D3 settled (option b; per-site share, default 0.2). D5 settled (option a). D6 settled (recommended rules).
- Revision 2: D8 settled (option a); detailed tasks; breaker timings aligned with M3 (open 5 s, probe every 2 s).
- Revision 3, after an independent review of revision 2: a budget downgrade now stays in decide's surviving list and moves the capacity slot (it could call a removed tier and leak the slot); capacity and pins are one script call after ranking, and the funnel's order is the code's order; tier health no longer reuses M3's breaker as is (concurrent calls lasting seconds could keep it from opening, or close it with no probe), with re-read before write, probe-only closing, success at headers, and a non-claiming read; failures are classified by a new gateway header so client errors never count, and the router's own gateway outage has its own breaker; D3's rounding stated; D8's floor is a funnel step with one status; pin key hashing with a separator; `route_decided` on refusals too, one outcome list, bounded tiers; Redis ACL, migration note and SLO baseline added; tasks reordered so ranking exists before capacity.
