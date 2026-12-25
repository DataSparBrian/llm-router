# M6: decide and health — implementation plan

Revision 1, 2026-12-25, draft. Owner decision D8 is open; D3, D5 and D6 are settled; the others are proposed by the implementer (the owner asked for technical sub-decisions to be made, not asked). Not approved: no code before approval.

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
| D2 | Tier health | One breaker per tier per router node, in the node-local `breaker` store, using `createBreaker` (M3). Counts only failures that say the tier is unwell, before the first byte: gateway cannot be reached, `UPSTREAM_ERROR`, `GATEWAY_ERROR`, no first byte within the tier's timeout. Never counts 4xx, a client that went away, or a stream that broke after its first byte (M7 handles those). Open after 3 failures; half-open after 10 s; then one real request at a time is the probe, every 2 s, and its success closes the breaker. No synthetic probes: a probe request costs money and needs a prompt. If every allowed tier is open, the request is refused 503 `NO_HEALTHY_TIER` with `Retry-After`. | proposed |
| D3 | Priority when Small is full (roadmap open decision) | **Chosen (b), owner 2026-12-25.** Each tier holds back a share of its capacity that only Reserved and Priority may use: Standard, Flex and Batch fill a tier only up to `tier_max_in_flight × (1 − held_share)`. Reserved and Priority may use all of it. When a tier is full even for them, Reserved spills to the next tier the policy ranks, at that tier's price (logged `spilled`); Priority is removed from that tier like any lane. The share is a per-site Spin variable `tier_held_share` (default 0.2, 0 to 0.5), since capacity is a site fact (ADR 0011 addendum). | owner |
| D4 | Tier capacity | Each site states per-tier capacity in a Spin variable `tier_max_in_flight` (`small:40,large:20`; a tier not listed is unbounded). The in-flight count per tier lives with the site's count in the regional quota store, taken in the same admission script so the two can never disagree. A tier is removed for a lane that its count has reached: the held-back limit for Standard, Flex and Batch, the full limit for Reserved and Priority (D3). | proposed |
| D5 | Tier policy | **Chosen (a), owner 2026-12-25.** Each tier gets a `capability` rank in config (integer, higher is more capable; required once M6 ships). Low complexity picks the cheapest remaining tier (worst-case price for the request, M4), high complexity the most capable, ties to the cheaper; a tenant may set `prefer: cheapest`, `prefer: capable` or `prefer: [ordered tiers]`, which replaces the complexity rule for that tenant (tiers not in its list rank after those in it, by the default rule). M5's "near the threshold counts as high" stands. Reasons: `POLICY_CHEAPEST`, `POLICY_CAPABLE`, `POLICY_TENANT_ORDER`. | owner |
| D6 | Session pin rules (roadmap open decision) | **Chosen: recommended rules, owner 2026-12-25.** A client sends `x-llm-router-session` (opaque, 1 to 64 characters of `[A-Za-z0-9._-]`; anything else is ignored and logged `session_ignored`). The key is SHA-256 of tenant and session, stored in the regional quota store with the tier, a 30-minute TTL renewed by each request; the raw value is never stored or logged. Pins belong to the tenant: any of its tokens with the same session share one. A pin is used only while its tier is still a candidate after class, health and capacity; otherwise the request is ranked anew and the new tier pinned (`pin_broken` with the reason). A budget downgrade moves only that request; the pin stays. The pin wins over the tenant's `prefer` until it expires. Reason `SESSION_PIN`. A pin lookup that fails is treated as no pin (logged), never as a refusal. | owner |
| D7 | Explanation | Every routed request logs one `route_decided` line listing each configured tier with its outcome: `chosen`, `class`, `unhealthy`, `full`, `ranked_lower`, `pin`, `budget`; the response carries the existing `x-llm-router-reason` with a new value per outcome (`POLICY_CHEAPEST`, `POLICY_CAPABLE`, `SESSION_PIN`, `BUDGET_DOWNGRADED`). No text, only tier names and reason codes. | proposed |
| D8 | **Downgrade cap** (roadmap open decision) | How far below the policy's choice a budget downgrade may move. Options: no cap (M4 today); at most N capability steps; never below a tier the tenant names. Recommendation: a per-tenant `min_tier` (default none), refused 402 below it. | **open** |
| D9 | Fair share within a lane (ADR 0011) | Proposed: defer. In-flight caps per tenant (M3) already stop one tenant filling a lane; weighted fair queuing needs a queue the router does not have. Recorded in ADR 0023 as deferred, with the measurement that would bring it back. | proposed |

## Global constraints

- `decide` makes no network call except the admission script it already shares with `gate`; health is read from the node-local store (under 1 ms, ADR 0017).
- A tier removed for any reason is never called for that request; the exit proof checks the mock's per-model counts (M5 Task 6).
- The explanation names tiers and reason codes only: no text, no session identifier, no token claims beyond the tenant.
- No reply ever names a tier the request was not routed to.
- A probe is a real request; at most one at a time per tier per node.

## Tasks (outline; detailed steps after the owner decisions)

1. **Contracts, ADRs 0023 and 0024, config:** tier `capability`, tenant `prefer` and `min_tier` (D5, D8), `tier_max_in_flight`, reasons `NO_HEALTHY_TIER` and the policy reasons, log fields for the explanation, session header in the OpenAPI.
2. **Tier health:** breaker per tier fed from `serve`'s outcome; half-open probe; unit tests with an injected clock; Spin smoke with a tier whose gateway is down.
3. **Tier capacity:** admission script counts per tier; lane rules from D3; release on every end.
4. **Policy, pins, explanation:** ranking, session pins in the quota store, `route_decided`.
5. **Downgrade cap:** `budget` honours D8.
6. **Metrics and end-to-end exit proof:** a tier killed (mock fault armed for one model) is removed after 3 failures and restored after recovery, with no request sent to it while open; every decision's `route_decided` line accounts for every tier; pins survive and break as D6 says.
7. **SLO, gates and release:** decide's added time under load on the test machine; `v0.6.0`.

## Changes

- Revision 1: first draft. D3 settled (option b; per-site share, default 0.2). D5 settled (option a). D6 settled (recommended rules).
