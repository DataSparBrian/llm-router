# M6: decide and health — implementation plan

Revision 4, 2026-12-25, draft for approval. Owner decisions D3, D5, D6 and D8 are settled; on 2026-12-25 the owner also accepted every recommendation of an independent review of the owner decisions of M3 to M6, which this revision applies (see "Changes"). D3's rule for a full tier was settled on 2026-12-26: no lane moves. Not approved: no code before approval.

For implementers: work task by task, in order; each step is a checkbox. Do not start a task until the previous one is merged. Every task's requirements include the Global constraints below and the M1 to M5 plans' global constraints, which still apply.

**Goal:** `decide` chooses the tier. Starting from the tiers the request's classes allow (M5), it removes tiers below the tenant's floor and tiers that are down, ranks what is left by the tenant's policy and the request's complexity, then takes the first tier in that order (or a session's pinned tier) and admits the request only if that tier has room for its lane; it never moves a request to another tier because one is full. It records why every tier was kept or removed. A tier that fails is taken out of rotation within seconds and put back automatically when it recovers.

**Architecture:** a funnel inside the router's `decide` stage. The steps that need no network run first; one Redis script call then does everything that needs shared state, so `decide` adds exactly one round trip to the regional quota store (ADR 0018). Health is a per-tier circuit breaker in each router node. `budget` (M4) stays after `decide`; a downgrade stays inside decide's surviving list and moves the capacity slot with it.

```mermaid
flowchart LR
  A[allowed by class<br/>M5] --> F[remove below<br/>tenant min_tier]
  F --> H[remove unhealthy<br/>node-local breakers]
  H --> R[rank by policy<br/>and complexity]
  R --> S[one Redis script:<br/>read pin, admit on pinned<br/>or first tier if it has room<br/>for the lane, write pin]
  S --> B[budget: reserve, or<br/>downgrade within the<br/>surviving list, moving<br/>the slot]
  B --> G[serve]
```

**Tech stack:** as M5. No new packages.

**Spec:** `docs/roadmap.md` (M6 row and the seven gates); ADRs 0006, 0007, 0011 (and its M3 addendum), 0012, 0017, 0018, 0019, 0020, 0021, 0022; the decisions below. Task 1 records them in ADRs 0023 (funnel, health, capacity and lanes per tier, explanation) and 0024 (policy, complexity, pins, floor, downgrade order). Where these change an earlier decision, the new ADR supersedes that part and the old ADR's status line points to it.

## Decisions

| # | Decision | Rule | Owner |
|---|---|---|---|
| D1 | Funnel order | Class (M5) → floor (D8) → health (D2) → rank (D5) → capacity, lanes and pin, one script (D3, D4, D6) → budget (M4, may downgrade within the surviving list). No step adds a tier. The logical order and the order in code are the same. | implementer |
| D2 | Tier health | One breaker per tier per router node (`breaker` store, node-local). Counted toward a tier, at most once per request, only when the gateway reports the provider unwell for that tier: the provider answered 5xx or 429, could not be connected to, or sent no headers within the gateway's timeout. The gateway adds a header naming that class (`x-llm-router-upstream: server \| rate \| connect \| timeout \| client`), so a provider 4xx caused by the request (`client`) never counts. The router's own failure to reach the gateway counts on a separate `gateway` breaker, not on any tier, and removes no tier (the request fails `GATEWAY_UNAVAILABLE` as today). Success is recorded when response headers arrive, not at stream end. Open after 3 counted failures; half-open after 5 s; one probe at a time, its claim lasting the gateway headers timeout. Because the store has no compare-and-swap and calls last seconds, `health.ts` does not reuse M3's read-then-write breaker as is: it re-reads state just before each write, a write never lowers the failure count of an open breaker, and only the probe's own outcome closes an open breaker. `decide` reads breakers without claiming; it claims the probe only for the tier it routes to. A half-open tier that ranks below a healthy one stays half-open until chosen (accepted). All tiers at or above the floor open → 503 `NO_HEALTHY_TIER`, `Retry-After: 5`. | implementer |
| D3 | Lanes on a tier | **Chosen (b), owner 2026-12-25; amended after review (Reserved gets its own share, ADR 0011 "never pre-empted").** Each tier's capacity is divided by lane. With capacity C: Reserved may use all of C; Priority up to `C × (1 − tier_reserved_share)`; Standard up to `C × (1 − tier_held_share)`; Flex and Batch up to `C × tier_flex_share`. Defaults 0.1, 0.2 and 0.7, so Flex and Batch stop at 70%, Standard at 80%, Priority at 90%: M3's band thresholds, now per tier. Each limit is rounded down, but is at least 1 when C is at least 1. Per-site Spin variables; config refuses `reserved_share > held_share`, `held_share > 0.5`, or `flex_share > 1 − held_share`. These per-tier limits replace M3's site bands for tiers with a stated capacity; the site band at the gate stays for the site total (ADR 0023 supersedes that part of the ADR 0011 addendum). **When the chosen tier is full (owner, 2026-12-26):** no lane moves to another tier. Load is assumed to be heavy all the time, so moving requests whenever a tier is full would make the tiers meaningless. A request whose chosen tier (first ranked, or pinned) has no room for its lane gets 503 `LOAD_SHED`, whatever its lane, Reserved included, with `Retry-After` a random whole number of seconds from 3 to 8 so refused clients do not retry together. **Tenant opt-in (owner, 2026-12-28):** a tenant may set `when_full: refuse | cheaper` (default `refuse`), like the budget's downgrade opt-in. Under `cheaper`, a request whose chosen tier is full may move down the ranked list (already filtered by class, floor and health) to the first tier whose worst-case price for the request is no higher than the chosen tier's, and is admitted there only under that tier's Flex limit, so a moved request never crowds the tier's own traffic. It is never moved to a costlier tier, a moved request does not re-pin, and the move uses the same slot-move script as a budget downgrade. Reserved's own share means it is refused only when the tier is completely full; that share is small (2 slots on a 20-slot tier at the default) and shared by every Reserved tenant, which the router README states. Tiers are still skipped when class, floor or health removed them; that is not load. | owner |
| D4 | Tier capacity | Each site states per-tier capacity in a Spin variable `tier_max_in_flight` (`small:40,large:20`; a tier not listed is unbounded; an unknown tier or bad number is `CONFIG_INVALID`). Counts are sorted sets in the regional quota store, `site:<site>:tier:<tier>:inflight`, like M3's site count, with the same slot id. One script, called once by `decide`, takes the pinned tier if it is still in the ranked list (D6), otherwise the first ranked tier, and admits the request only if that tier has room for the lane (D3). No room: D3's `when_full` rule, otherwise 503 `LOAD_SHED`, `Retry-After: 5` (M3's reason). A budget downgrade moves the slot in one script call (release the old tier's slot, take the new one, 503 `LOAD_SHED` if no room). Every end releases the slot of the tier recorded in the context (`ctx.tierSlot`), exactly once, through `finish()`, before the model check (M5) runs. **Quota store unavailable** (gate's breaker open, store down, or the script fails): no counts can be kept, so `decide` skips the script, logs `capacity_skipped`, and on tiers with a stated capacity serves Reserved, Priority and Standard but refuses Flex and Batch with 503 `LOAD_SHED`; tiers with no stated capacity serve every lane. Recorded in ADR 0023 as the owner-accepted answer to the review's question on fail-open capacity (ADR 0006). | implementer |
| D5 | Tier policy and complexity | **Chosen (a), owner 2026-12-25; amended after review.** Each tier gets a `capability` rank in config (positive integer, unique, higher is more capable). Low complexity ranks the remaining tiers cheapest first (worst-case price for the request, M4; ties to higher capability, then name); high complexity most capable first (ties to cheaper). **Change to M5 D5:** a score of 1 ("near the threshold") now ranks as low, still logged `near: true`, until the outcome check in Task 7 has run on real traffic and the owner decides otherwise; ADR 0024 supersedes that part of ADR 0020. A tenant may set `prefer: cheapest`, `prefer: capable` or `prefer: [ordered tiers]`, which replaces the complexity rule for that tenant; tiers not in its list rank after those in it, by the default rule. Reasons: `POLICY_CHEAPEST`, `POLICY_CAPABLE`, `POLICY_TENANT_ORDER`, `SESSION_PIN`, `BUDGET_DOWNGRADED` (M4). | owner |
| D6 | Session pin rules | **Chosen: recommended rules, owner 2026-12-25; amended after review.** A client sends `x-llm-router-session` (1 to 64 characters of `[A-Za-z0-9._-]`; anything else is ignored and logged `session_ignored`). The stored key is `pin:` + base64url(SHA-256(tenant + `\n` + session)); the newline is outside both character sets, so two tenants never share a key. The raw value is never stored or logged. Value: the tier; TTL 30 minutes, renewed by each request that uses it. Pins belong to the tenant. The pinned tier is tried first when it is still in the ranked list and has room, **except** when the request's complexity is high and a more capable tier ranks first: then the pin is broken upward and the session re-pinned to the tier chosen (`pin_broken: upgraded`). The pin is also broken and re-set when class, floor or health removed its tier (`class`, `below_min`, `unhealthy`). When the pinned tier is only **full**, the request is refused 503 `LOAD_SHED` like any other (D3) and the pin stays (`pin: kept`); likewise a budget downgrade moves only that request. The pin wins over `prefer` until it expires. If the script fails, the request is served as if it had no pin (`pin: error`), never refused for it. Consequence, accepted: a pin broken by one node's local breaker re-pins the session for the whole region. | owner |
| D7 | Explanation | Every request that reaches `decide`, routed or refused there or in `budget`, logs one `route_decided` line with `tiers`: every configured tier with exactly one outcome from `chosen`, `class`, `below_min`, `unhealthy`, `ranked_lower`, `full`, `downgraded_from`, `downgraded_to`; plus `complexity` (score), `when_full` (`refused`, `moved`, absent when the tier had room), `cheaper_had_room` (true when a refusal was made while a tier no costlier than the chosen one had room, so real traffic tests the no-move premise), `pin` (`used`, `set`, `kept`, `broken`, `none`, `error`, `ignored`) and the reason. Config allows at most 32 tiers, so the line is bounded; the logger checks the map's shape and writes `invalid` otherwise. No text, no session value. | implementer |
| D8 | Downgrade floor and order | **Chosen (a), owner 2026-12-25.** A tenant may set `min_tier`; every tier whose `capability` is below it is removed at the floor step (outcome `below_min`), so no later step can pick one, free tiers included. If class and floor leave no tier: 503 `NO_TIER_AT_MIN`. A budget downgrade with nothing that fits above the floor: 402 `BUDGET_EXHAUSTED` as today. Not set: no floor. Config refuses a `min_tier` that is not a configured tier, or one below which the fallback class would leave nothing. **Amended after review:** a downgrade picks the most capable surviving tier that fits the budget (M4 picked the costliest, using price as a stand-in for capability); ADR 0024 supersedes that part of ADR 0019. | owner |
| D9 | Fair share within a lane (ADR 0011) | Deferred. M3's per-tenant in-flight caps stop one tenant filling a lane site-wide, though a tenant capped at 25 of a site of 100 can still fill a 20-slot tier. Recorded in ADR 0023 with the measurement that would bring it back: one tenant's share of a full tier above its cap's share of the site in a load run. | implementer |

## Global constraints

- `decide` makes at most one call to the quota store and no other network call. The Spin Redis call does not overlap a fetch (ADR 0022 still holds).
- A tier removed for any reason is never called for that request, including after a budget downgrade; the exit proof checks the mock's per-model counts (M5 Task 6).
- The capacity slot is held on exactly the tier that is called, and released exactly once.
- The explanation names tiers, scores and reason codes only: no text, no session value, no token claims beyond the tenant.
- The Redis ACL for the router grows only by what M6 needs (`~pin:*`; tier keys are under `~site:*`), with the ACL test updated.
- `capability` becomes required in config: a breaking change, listed in the changelog with the one-line fix.
- **Latency budget, stated per request size** (review of M5 D6). The router's p95 targets (35 ms priced, 25 ms free) apply at 1 KiB. Above that, screening may add up to 0.5 ms per KiB of text (measured 0.33 to 0.45 ms under Spin). Each stage gets a share of the 1 KiB target, set from M5 Task 7's results in `docs/results/m5-baseline.md` and restated in the router README; M6's share is what is left for one Redis round trip. M6 Task 4 does not start until M5 Task 7 has run.

## Review focus

1. Can any path call a tier that class, floor, health or capacity removed? (pin, budget downgrade, probe)
2. Can a tier slot leak, or be held on a tier other than the one called, on any end: refusal after `decide`, downgrade, gateway failure, client gone, timeout, `stream_hold_ms`?
3. Can a failure be counted twice, a client error be counted at all, or a late write close an open breaker?
4. Does every request that reaches `decide` produce one complete `route_decided` line, refusals included?
5. Can Priority traffic take Reserved's share on any tier?

## Tasks

### Task 0: Carry-overs from earlier milestones (one small PR each; may run before M5 Task 7)

These apply review findings to code that already shipped. Each is test first.

- [ ] **0a, slot before model check** (`apps/router/src/handler.ts`): `finish()` releases the quota slot before the model check runs, so the check no longer inflates in-flight counts. Test: the slot count drops before the mock's decision endpoint is called.
- [ ] **0b, ledger "nothing left" memory** (`apps/ledger/src/regional.ts`): when the global ledger has nothing left for a tenant this month, the regional ledger remembers that for 5 s (and never past the month's end) and refuses a reserve without calling the global ledger. Test: during the 5 s one global call, not one per request; after it, the global ledger is asked again. Bench note for M4's 61.65 ms downgrade p95, rerun in M6 Task 7.
- [ ] **0c, router size ceiling** (`scripts/gen-config.ts`): the build refuses a config whose detector tables would take the router's Wasm file past a ceiling (`max_router_wasm_mb`, default 150, placeholder until M5 Task 7 measures start-up time against tenant count). The runbook names the trigger for moving detectors out of the router (a new ADR superseding ADR 0021's decision 2): the ceiling is reached, or start-up p95 passes the target M5 Task 7 sets.
- [ ] **0d, 64 KiB screening limit** (docs and log level): the router README's API section states it as a product limit (larger requests are routed on the fallback class, or refused 413 for `block` tenants); the log line drops from error to warning. Raising it waits for M5 Task 7's 256 KiB measurement.
- [ ] **0e, documented defaults** (router README API section): a request without an output limit is capped at 1,024 tokens; the M5 baseline guard (one token detector) and that ADR 0007's fail-closed default is a tenant opt-out are stated where tenants read them.
- [ ] **0f, CI load check** (`scripts/ci-load.sh`): three runs, the check uses their median p95. Stays blocking.

### Task 1: Contracts, ADRs 0023 and 0024, config

Files: `docs/adr/0023-funnel-health-and-capacity.md`, `docs/adr/0024-policy-pins-and-floor.md`, status lines of ADRs 0011, 0019, 0020; `packages/contracts/src/{config,codes,log,index}.ts`; `packages/contracts/openapi/{router,gateway}.yaml`; `config/example.yaml`; `scripts/gen-keys.ts` (stack config, Redis ACL); `apps/router/spin.toml`; existing fixtures and tests that build configs.

- [ ] **Step 1:** Tests first. Config: `capability` required, positive, unique; at most 32 tiers; tenant `prefer` and `min_tier` per D5 and D8, `when_full` per D3; the three lane shares and their checks (D3). Reasons `NO_HEALTHY_TIER` (503), `NO_TIER_AT_MIN` (503), success reasons of D5. Log: D7's fields and shape check; events `route_decided` (extended), `tier_breaker_open`, `tier_breaker_closed`, `gateway_breaker_open`, `gateway_breaker_closed`, `pin_broken`, `session_ignored`, `capacity_skipped`. OpenAPI: the session header (opaque, never echoed); the gateway's `x-llm-router-upstream` header. ACL test: the router user can reach `pin:*` and nothing new besides.
- [ ] **Step 2:** Implement; write both ADRs, including the superseded parts of ADRs 0011, 0019 and 0020. Commit `feat(contracts): decide and health contracts; ADRs 0023 and 0024`.

### Task 2: Tier health

Files: `apps/gateway/src/forward.ts` (the upstream class header), `apps/router/src/health.ts` (new), `apps/router/src/{serve,handler}.ts` (a failure class on `RequestEnd`), `apps/router/src/stages/decide.ts`, tests, `tests/spin-smoke/router.test.ts`, mock provider (a fault armed for one model).

- [ ] **Step 1:** Tests, with an injected clock and store. The outcome-to-count table, row by row: provider 5xx, 429, connect, timeout count on the tier; provider 4xx, gateway 4xx, client gone, failure after headers do not; router cannot reach the gateway counts on the `gateway` breaker only. Three counted failures open the tier; an open tier is removed; after 5 s one chosen request is the probe; a second request during the probe's claim is not a probe; the probe's success closes it, its failure re-opens it. Concurrency: ten concurrent failures open the breaker; a straggler's failure after opening keeps it open; a long request that started before opening and succeeds does not close it. All tiers at or above the floor open → `NO_HEALTHY_TIER`.
- [ ] **Step 2:** Implement. Spin smoke: with the mock failing every request for one model, three requests open its tier and the next goes to the next tier. Commit `feat(router): tier health breakers`.

### Task 3: Policy, complexity and floor

Files: `apps/router/src/policy.ts` (new), `packages/detect/src/complexity.ts`, `apps/router/src/{stages/decide,downgrade}.ts`, tests.

- [ ] **Step 1:** Tests: D5's ranking for each complexity band and `prefer` form, ties as stated; a score of 1 ranks as low and logs `near: true`; D8's floor removes tiers below `min_tier` before health; `NO_TIER_AT_MIN` when class and floor leave nothing; a downgrade picks the most capable tier that fits.
- [ ] **Step 2:** Implement. Commit `feat(router): tier policy, complexity bands and floor`.

### Task 4: Capacity, lanes and pins (after M5 Task 7)

Files: `packages/quota/src/{script,admit}.ts` (the decide script and the move script), `apps/router/src/{pins,handler}.ts`, `apps/router/src/stages/{decide,budget}.ts`, tests (Redis tests in `packages/quota`, handler tests for release).

- [ ] **Step 1:** Tests against Redis (M3 harness): the script admits on the pinned or first ranked tier only; when that tier has no room for the lane the request is refused `LOAD_SHED`, for every lane, even when a lower-ranked tier has room, unless the tenant set `when_full: cheaper`, when it moves only to a tier no costlier than the chosen one, only under that tier's Flex limit, without re-pinning, and is still refused when only costlier tiers have room; `Retry-After` stays within 3 to 8 s; D3's limits and rounding for each lane, including Priority unable to use Reserved's share; no room anywhere → `LOAD_SHED`; it reads, renews and writes the pin in the same call; D6's pin rules row by row (used, upgraded, kept when full, broken by class, floor or health). Handler tests: the slot is released exactly once on every end; a budget downgrade picks only from decide's surviving list, moves the slot, and the gateway is called with the new tier; script fails → no pin, served; quota store unavailable → D4's lane rule, `capacity_skipped`. Marker strings for prompt and session value never appear in replies or logs.
- [ ] **Step 2:** Implement. Commit `feat(router): tier capacity by lane and session pins`.

### Task 5: Explanation

Files: `apps/router/src/{explain,handler}.ts`, `apps/router/src/stages/*.ts`, tests.

- [ ] **Step 1:** Tests: every request that reaches `decide` logs one `route_decided` line naming every configured tier with one outcome, refusals included (`NO_HEALTHY_TIER`, `NO_TIER_AT_MIN`, `LOAD_SHED`, `BUDGET_EXHAUSTED`, `BUDGET_UNAVAILABLE`); downgrades show `downgraded_from` and `downgraded_to`.
- [ ] **Step 2:** Implement. Commit `feat(router): decision log for every tier`.

### Task 6: Metrics and end-to-end exit proof

Files: `tests/integration/decide.test.ts` (new), `deploy/local/otel-collector.yaml`, `tests/integration/metrics.test.ts`, `docs/runbooks/local.md`.

- [ ] **Step 1: Exit proof.** The mock fails every request for one model: after 3 failures that tier receives nothing while open, the next ranked tier serves, and after the fault is cleared one probe restores it within about 7 s. A provider 4xx storm opens nothing. Every `route_decided` line names every configured tier. Pins hold, upgrade and break as D6 says. Capacity: with a small `tier_max_in_flight`, Flex stops at 70%, Standard at 80%, Priority at 90%, and Reserved is served to 100% while Priority is refused; slots return to zero after the run.
- [ ] **Step 2: Failure modes.** Quota store down during `decide` (D4's lane rule, no pin, `capacity_skipped`); breaker store unavailable (tiers treated as healthy, logged); gateway unreachable (no tier opens).
- [ ] **Step 3: Metrics and runbook.** Counts by tier outcome, pin outcome, `when_full` outcome, refusals with `cheaper_had_room`, complexity score and breaker events; runbook sections for reading a decision, a tier down, lanes and shares, pins, `min_tier`.

### Task 7: SLO, outcome check, gates and release

Files: `tests/load/router.k6.js` (tier mix), `scripts/bench-m6.sh` (new), `scripts/complexity-report.ts` (new), `docs/results/m6-baseline.md`, `apps/router/README.md`, `CHANGELOG.md`.

- [ ] **Step 1: SLO.** Decide's added time under load on the test machine, healthy, with one tier open, and with tiers near capacity, against M6's share of the latency budget. Rerun M4's downgrade bench after Task 0b. If decide's Redis round trip does not fit its share, stop for the owner.
- [ ] **Step 2: Complexity outcome check** (M5 D5's promise). `complexity-report.ts` reads `route_decided` and request-end lines and reports, per complexity score, the share of requests, the tier used and output tokens. On the dev stack this proves the report works; whether a score of 1 should rank as high is decided by the owner from a run on real traffic, recorded in a new ADR.
- [ ] **Step 3:** Gate table; changelog with the breaking `capability` change and the changed defaults (near ranks low, downgrade by capability, Reserved share); `v0.6.0`.

## Changes

- Revision 1: first draft. D3 settled (option b; per-site share, default 0.2). D5 settled (option a). D6 settled (recommended rules).
- Revision 2: D8 settled (option a); detailed tasks; breaker timings aligned with M3.
- Revision 3, after an independent review of revision 2: downgrade stays in decide's surviving list and moves the slot; capacity and pins in one script after ranking; tier health re-reads before write, closes only on the probe, counts success at headers, reads without claiming; failures classified by a gateway header, with the gateway's own outage on a separate breaker; D3 rounding; D8's floor as a funnel step; pin key with a separator; `route_decided` on refusals; ACL, migration note and SLO baseline.
- Revision 4, after an independent review of the owner decisions of M3 to M6, all recommendations accepted by the owner: a score of 1 ranks as low until an outcome check on real traffic (D5, Task 7); a pin breaks upward on high complexity and is kept when its tier is only full (D6); Reserved gets its own share and M3's bands become per-tier lane limits (D3); Flex and Batch are refused on capacity-limited tiers while the quota store is down (D4); downgrade picks by capability (D8); a per-size latency budget, with M6 Task 4 after M5 Task 7; Task 0 carry-overs: slot released before the model check, ledger remembers "nothing left", router size ceiling, 64 KiB limit and 1,024-token default documented, CI load check on a median of three.
- D3 settled (owner, 2026-12-26): when the chosen tier is full, no lane moves to another tier; every lane, Reserved included, gets 503 `LOAD_SHED`. Status code kept at 503 (capacity), not 429 (the tenant's own limits).
- After a second review of the no-move rule (owner, 2026-12-28): tenant opt-in `when_full: cheaper` (move only to a tier no costlier than the chosen one, under its Flex limit); `Retry-After` on a full tier jittered from 3 to 8 s; refusals made while a cheaper tier had room are counted; Reserved's share stated in the README.
