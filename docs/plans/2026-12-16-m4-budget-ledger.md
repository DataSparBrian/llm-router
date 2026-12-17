# M4: budget ledger — implementation plan

Revision 1, 2026-12-16. Decisions D1–D4 approved by the owner the same day; the plan as a whole awaits approval.

For implementers: work task by task, in order; each step is a checkbox. Do not start a task until the previous one is merged. Every task's requirements include the Global constraints below and the M1, M2 and M3 plans' global constraints, which still apply.

**Goal:** No paid request reaches a provider unless its worst-case cost is reserved against its tenant's monthly budget, and settled at its actual cost afterwards: concurrent requests, in one region or two, never overspend, and a ledger outage refuses paid requests instead of serving them unmetered.

**Architecture:** A new Spin app, the ledger service (ADR 0003 lists it as a separate service), runs in two roles from one codebase. A **regional ledger** per region answers the router: it reserves and settles against the slice of each tenant's budget that the region holds (its lease). A **global ledger** holds each tenant's monthly allowance and policy and grants lease slices to regions; the slices never add up to more than the allowance (plus the overage cap, for tenants on that policy), so regions cannot overspend together even when they cannot reach each other. Each ledger has its own PostgreSQL database; every balance change is one call to a SQL function, so it is atomic and cannot overspend, as M3's Redis script could not overcount. The router reserves after `decide` has chosen a tier, only for tiers with a price, and settles when the answer ends, in the same place it releases its quota slot. A ledger it cannot reach makes paid requests 503 (fail closed, ADR 0006); free tiers carry on.

```mermaid
flowchart LR
  R[Router region-a] -- reserve / settle, signed --> LA[Regional ledger a]
  LA --> DA[(ledger_region_a)]
  LA -- grant / return lease, signed --> G[Global ledger]
  LB[Regional ledger b] -- grant / return lease, signed --> G
  LB --> DB[(ledger_region_b)]
  G --> DG[(ledger_global)]
  O[Operator script] -- set budget, signed --> G
  R -- after reserve --> GW[Provider gateway]
```

**Tech stack:** as M3, plus PostgreSQL 16 or later (official image, pinned by digest; vetted and approved in Task 1) and `@spinframework/spin-postgres` (same publisher as `spin-redis`; pinned; vetted in Task 1).

**Spec:** `docs/roadmap.md` (M4 row and the seven gates), ADR 0003 (ledger is a separate service), ADR 0006 (reserve then settle), ADR 0016 (HMAC assertions, reused for every ledger call), ADR 0014 (build-time config), ADR 0018 amendment 1 (end-of-request call), M3 plan D3 (token refund deferred to M4), and the owner decisions below.

## Decisions

| # | Decision | Plan | Status |
|---|---|---|---|
| D1 | Ledger store | PostgreSQL, one database per ledger (global, one per region). Balance changes are single calls to SQL functions (`SECURITY DEFINER`, one statement each), so each is one atomic transaction. ADR 0019 records it and fixes the store ADR 0006 left open. | Owner: approved 2026-12-16 |
| D2 | Exhaustion policy | Per tenant: `stop` (default), `downgrade` or `overage`. Stop: 402 `BUDGET_EXHAUSTED`. Downgrade: the router re-picks, among the tiers the data class allows, the one with the highest worst-case cost that fits what the region can still reserve (a free tier always fits); reason `BUDGET_DOWNGRADED`; nothing fits: as stop. Overage: grants continue past the allowance up to a required `overage_cap_micro`, then as stop. | Owner: approved 2026-12-16 |
| D3 | What a budget is | A monthly allowance per tenant, calendar month in UTC, no rollover. Budgets and policies live in the global ledger's database, set through a signed admin endpoint, not in build-time config. A reservation settles into the month it was made in. | Owner: approved 2026-12-16 |
| D4 | Regional leases | Built in M4 with two regions in the local stack (`region-a`, `region-b`), each with its own regional ledger and database, plus the global ledger. Residency (region-scoped keys, hosts) stays in M9. | Owner: approved 2026-12-16 |
| D5 | Cost and units | Amounts are integer micro-units (10⁻⁶ of the currency unit), PostgreSQL `bigint`, JSON numbers checked with `Number.isSafeInteger`. Prices per tier in router config: `router.tiers.<tier>.price_in` and `price_out`, micro-units per million tokens, default 0. Worst-case cost = ⌈(input × `price_in` + output × `price_out`) ÷ 10⁶⌉, where input is the UTF-8 byte count of all message content plus 8 per message (a byte-level tokenizer never produces more tokens than bytes; 8 covers role and framing tokens) and output is the cap M3 already sets (`max_completion_tokens`, default 1,024). So actual ≤ reserved whenever the provider honours the cap. | Implementer (technical) |
| D6 | Where the router reserves and settles | A new pipeline stage `budget` after `decide`: tier price 0 → no ledger call; otherwise one reserve call. Settle in the handler's end-of-request callback, after the last byte, beside the quota release. Actual cost from the provider's `usage`: for streams the router forwards `stream_options.include_usage: true` and removes the usage chunk from the client's stream unless the client asked for it; for `stream:false`, the body's `usage`. No usage → actual = reserved. Failure before the gateway answered → actual 0. Actual above reserved is charged as reserved and logged `settle_above_reservation` (a provider ignoring the cap). | Implementer (technical) |
| D7 | Unsettled reservations | Each reservation expires at the router's hold time (as M3's quota slot: total timeout, or `stream_hold_ms` for streams). An expired, unsettled reservation is charged in full and logged `reservation_expired`: a lost settle never gives free use. | Implementer (technical) |
| D8 | Lease refill | Synchronous, in the request that runs short: the regional ledger asks the global ledger for max(shortfall, `lease_chunk_share` × allowance), default share 0.05, so a steady tenant refills about 20 times a month per region; every other reservation is one regional call. Global ledger unreachable: the region keeps serving from the slice it holds and returns 503 `BUDGET_UNAVAILABLE` only when a reservation needs more. A signed `return` endpoint gives a region's unused slice back (draining a region). | Implementer (technical) |
| D9 | Fail closed, bounded | Router: `ledger_timeout_ms` (default 300) bounds the reserve call with the same deadline race as the gateway call; a timeout, connection error or 5xx is 503 `BUDGET_UNAVAILABLE`, `Retry-After: 2`, for paid tiers only. A circuit breaker (`createBreaker`, label `ledger`, same settings as `quota`) refuses at once while open, so an outage costs 300 ms on three requests, not on every one. Ledger to PostgreSQL: the database roles set `statement_timeout` 200 ms and `lock_timeout` 100 ms; Task 1 measures what bounds a stopped, paused or black-holed database from Spin. | Implementer (technical) |
| D10 | Ledger authentication | Every ledger request carries an ADR 0016 HMAC assertion; audiences `ledger` (router → regional), `ledger-global` (regional → global) and `ledger-admin` (operator → global), each with its own key and kid, two keys accepted at once for rotation. The admin key is used by `scripts/ledger-admin.ts`, never by an app. Tokens from the issuer stay for tenants' clients; the ledger holds no token-verification state. | Implementer (technical) |
| D11 | M3 follow-ups folded in | The end-of-request quota call refunds unused output tokens to the tenant's tokens-per-minute bucket (M3 D3), and reuses the admission connection instead of opening a new one, once Task 5 has measured how long Spin keeps a Redis connection open (owner, 2026-12-16). | Owner: approved 2026-12-16 |

## Global constraints

- Money: integer micro-units only, never floating point, in SQL, TypeScript and JSON. No amount is ever logged with a tenant's prompt; no prompt text reaches the ledger (the router sends numbers).
- Months: `YYYY-MM` from the database's `now() AT TIME ZONE 'UTC'` at reservation time, never from a router or ledger clock.
- Idempotency: a reservation's key is the router's request id. A repeated reserve with the same id returns the existing reservation; a repeated settle of a settled reservation returns its settled amount and changes nothing.
- The router calls only the regional ledger of its own region (`ledger_origin`, `ledger_audience`, `ledger_key`, `ledger_kid`; the origin is in `allowed_outbound_hosts`). Free tiers (both prices 0) never call the ledger.
- Database roles: one per ledger, owning nothing, allowed only `EXECUTE` on its ledger's functions; tables are owned by a migration role that apps never use. Passwords generated per checkout by `gen-keys`, never logged (tested), passed to Spin as secret variables.
- SQL lives in `apps/ledger/sql/` as numbered files applied in order by the local stack's PostgreSQL init and by the test harness; each function is a single statement or a `plpgsql` function whose body runs in the caller's one transaction.
- Error classes for ledger failures (`ledgerFailure`): `connect`, `timeout`, `unavailable` (5xx), `auth` (401 from the ledger: a defect), `contract` (unparseable reply: a defect). `connect`, `timeout` and `unavailable` count toward the breaker; defects fail closed too and log at error level.
- New reasons: 402 `BUDGET_EXHAUSTED` (no `Retry-After`), 503 `BUDGET_UNAVAILABLE` (`Retry-After: 2`), 200 `BUDGET_DOWNGRADED`. Bodies are the fixed error body; no balances are disclosed to clients.
- Log fields added (allow-list): `tier` already exists; `reservedMicro`, `costMicro`, `budgetOutcome` (`reserved`, `overage`, `downgraded`, `exhausted`, `free`), `ledgerFailure`, `ledgerMs`. Events: `reservation_created`, `reservation_settled`, `reservation_expired`, `settle_above_reservation`, `lease_granted`, `lease_returned`, `budget_exhausted`, `ledger_unavailable`, `ledger_breaker_open`, `ledger_breaker_closed`.

## Review focus

1. **Two regions spending one tenant's budget at once.** Expected: the sum of everything reserved and spent across both regions never exceeds the allowance (plus the overage cap); refusals start only when the global ledger has nothing left to grant. Tasks 3 and 6.
2. **A settle that never arrives** (router crash, client disconnect Spin does not report). Expected: the reservation expires at its hold time and is charged in full, not refunded. Task 3.
3. **The ledger or its database hangs.** Expected: the router answers 503 `BUDGET_UNAVAILABLE` within `ledger_timeout_ms` for paid tiers, the breaker then refuses at once, and free-tier requests are unaffected throughout. Tasks 1, 5 and 6.
4. **A retried or duplicated reserve** (same request id). Expected: exactly one reservation and one charge. Task 3.
5. **A request that straddles midnight UTC on the last day of a month.** Expected: it settles into the month it was reserved in; the new month's allowance is untouched by it. Task 3.

---

### Task 1: Spike — PostgreSQL from Spin, vetted

**Files:** `spikes/m4-postgres/` (throwaway, not merged), `docs/results/m4-spike.md`.

- [ ] **Step 1:** Vet the PostgreSQL image (publisher, maintenance, digest for the current 16.x or 17.x) and `@spinframework/spin-postgres` (publisher, version, dependencies, what it runs at install). Bring both to the owner before Step 2.
- [ ] **Step 2:** On the test machine, a minimal Spin component calls one `SECURITY DEFINER` function (a conditional `UPDATE ... RETURNING` on one row) at 50 req/s: p50/p95 of open + call, with a password. Budget: the reserve path (router → regional ledger → PostgreSQL) adds at most 6 ms at p95; the router's 25 ms target is unchanged.
- [ ] **Step 3:** Failure timing from the guest: PostgreSQL stopped, paused (`SIGSTOP`), black-holed, and a function that waits on a lock. Record how long each takes to return an error, with `statement_timeout` and `lock_timeout` set on the role. If any case blocks without bound, record it and stop for the owner (M3 needed a proxy for the same finding).
- [ ] **Step 4:** Record results in `docs/results/m4-spike.md`. Commit `spike(m4): PostgreSQL latency and failure timing from Spin`.

### Task 2: Contracts, ADR 0019, config and the PostgreSQL test harness

**Files:** create `docs/adr/0019-budget-ledger-in-postgres-with-regional-leases.md`, `packages/contracts/src/ledger.ts`, `packages/contracts/openapi/ledger.yaml`, `apps/ledger/sql/001_schema.sql` (tables only; functions in Task 3), `tests/postgres/{postgres.ts,setup.ts,harness.test.ts}`, `vitest.postgres.config.ts`; modify `docs/adr/README.md`, ADR 0006 (status: store chosen, ADR 0019), `packages/contracts/src/{codes,config,log}.ts`, `packages/contracts/openapi/router.yaml`, `config/example.yaml`, `scripts/{gen-keys,gen-config}.ts`, `deploy/local/compose.yaml` (service `postgres`, init from `apps/ledger/sql/` and `.stack/postgres/`), `.github/workflows/ci.yml` (job `ledger-db`: `gen:dev`, mirror, `docker compose up -d postgres`, `npm run test:postgres`); tests beside each.

**Interfaces — produces:** reasons above; `router.tiers.<tier>: { price_in: int ≥ 0, price_out: int ≥ 0 }` (default 0); ledger wire types `ReserveRequest { requestId, tenant, amountMicro, holdMs }`, `ReserveResponse = { outcome: "reserved" | "overage"; reservationId } | { outcome: "exhausted"; policy: "stop" | "downgrade"; availableMicro }`, `SettleRequest { actualMicro }`, `SettleResponse { settledMicro }`, `GrantRequest { region, tenant, month, amountMicro }`, `GrantResponse { grantedMicro, policy, overage: boolean }`, `BudgetRequest { allowanceMicro, policy, overageCapMicro? }` (required when policy is `overage`); log fields and events above; `gen-keys` writes the three ledger key pairs, PostgreSQL role passwords (`.stack/postgres/`, by rename) and `quota.json`-style `ledger.json`; the stack config adds a free tier `economy` (both prices 0, same mock origin) at the end of every data class, and prices for `small`, `large`, `frontier`, so `decide`'s default pick is paid and downgrade has somewhere to go.

- [ ] **Step 1:** Tests first: status rows; config accepts the example, refuses negative or fractional prices; wire schemas refuse unsafe integers, negative amounts, an `overage` budget without a cap, unknown fields; log allow-list accepts the new fields and drops anything else; the harness creates the three databases and the roles can `EXECUTE` and nothing else (a direct `SELECT` on a table is refused).
- [ ] **Step 2:** Implement; write ADR 0019 (D1, D3, D4, D5, D7, D8, D10; consequences: a second regional dependency on the paid path, fail closed, expiry charges in full). Commit `feat(contracts): ledger contracts; ADR 0019; PostgreSQL test harness`.

### Task 3: Ledger SQL functions

**Files:** `apps/ledger/sql/002_regional.sql`, `apps/ledger/sql/003_global.sql`; tests in `apps/ledger/test/sql/` (run by `vitest.postgres.config.ts` through `psql` in the container, no new dependency).

**Interfaces — produces:** regional `ledger_reserve(request_id text, tenant text, amount bigint, hold_ms int) returns (outcome text, reservation_id uuid, shortfall bigint, available bigint)`, `ledger_apply_grant(tenant text, month text, amount bigint, policy text, overage bool)`, `ledger_settle(reservation_id uuid, actual bigint) returns bigint`, `ledger_return(tenant text, month text) returns bigint`; global `ledger_grant(region text, tenant text, month text, amount bigint) returns (granted bigint, policy text, overage bool)`, `ledger_set_budget(tenant text, allowance bigint, policy text, overage_cap bigint)`, `ledger_accept_return(region text, tenant text, month text, amount bigint)`. `ledger_reserve` first charges expired reservations (D7), then reserves from the lease or returns `outcome = 'short'` with the shortfall; the service, not SQL, calls the global ledger (no database-to-database calls).

- [ ] **Step 1:** Tests: 200 concurrent reserves against one lease never exceed it (sum of reserved + spent ≤ granted); a duplicate request id returns the same reservation; settle below reserved returns the rest to the lease, settle above is clamped and flagged; an expired reservation is charged in full on the next reserve; a reservation made on the 31st at 23:59:59 UTC settles into that month after midnight (supplied clock, see below); grants: never above allowance for `stop`/`downgrade`, never above allowance + cap for `overage`, two regions granting concurrently never exceed the total; `ledger_return` moves the unused slice back and a later grant can reuse it.
- [ ] **Step 2:** Implement. Time is a function argument in a `_at` variant used by tests (as M3's `ADMIT_SCRIPT_AT`); production functions pass `now()`. Commit `feat(ledger): reserve, settle, grant and expiry as atomic SQL functions`.

### Task 4: Ledger service

**Files:** create `apps/ledger/` (Spin app: `src/{index,handler,regional,global,db}.ts`, `spin.toml`, `runtime-config.toml`, `README.md` with its SLO), `scripts/ledger-admin.ts` (set a budget; return a region's slice); modify `packages/auth` only if a function needs exporting; `tests/spin-smoke/` gains the ledger; `scripts/stack-up.sh` starts the global ledger and both regional ledgers (ports `LEDGER_GLOBAL_PORT` 3008, `LEDGER_A_PORT` 3006, `LEDGER_B_PORT` 3007 in `stack-env.sh`) and seeds `dev-tenant-*` budgets through `ledger-admin.ts`; `wait-ready.sh` checks them.

**Interfaces — produces:** regional `POST /v1/reservations` (`ReserveRequest` → 201 `ReserveResponse`; exhausted is a 200 with `outcome: "exhausted"`, not an HTTP error, so the router can apply the policy), `POST /v1/reservations/{id}/settle`; global `POST /v1/leases/grant`, `POST /v1/leases/return`, `PUT /v1/admin/budgets/{tenant}`; all `GET /healthz`. Variables: `ledger_role` (`regional` | `global`), `region` (regional), `db_address` and `db_password` (secret), the accepted assertion keys per D10, `global_origin` (regional), `lease_chunk_share` (global, default 0.05).

- [ ] **Step 1:** Tests (unit, with a fake database and fake global ledger): a reserve that is `short` asks the global ledger for max(shortfall, chunk), applies the grant, retries once, and returns `reserved`, `overage` or `exhausted` with the policy; global unreachable on a `short` reserve → 503; a request with a bad, expired or wrong-audience assertion → 401 before the body is read; the admin endpoint refuses the `ledger` and `ledger-global` keys; no log line contains a password or a key.
- [ ] **Step 2:** Implement. Spin smoke: each role starts, answers `/healthz`, refuses an unsigned request; a dead `db_address` gives 503, not a hang. Commit `feat(ledger): regional and global ledger service`.

### Task 5: Router — reserve, policies, settle

**Files:** create `apps/router/src/stages/budget.ts`; modify `apps/router/src/{pipeline,handler,serve,index}.ts`, `apps/router/spin.toml` (ledger variables, `ledger_origin` in `allowed_outbound_hosts`), `packages/quota/src/{admit,script}.ts` (refund and connection reuse, D11), `packages/mock-provider/src/server.ts` (with `stream_options.include_usage`, a final chunk with empty `choices` and `usage`; usage reflects the request's token counts deterministically), `scripts/stack-up.sh` (ledger variables for the four routers; the router on 3002 keeps a dead gateway, a new router on 3009 gets a dead `ledger_origin`); tests in `apps/router/test/`.

**Interfaces — consumes:** Tasks 2 and 4. **Changes:** `RequestContext` gains `reservation?: { id: string; reservedMicro: number }`, `costTokens?: { input: number; output: number }`, `usage?: { input: number; output: number }`; `PipelineDeps` gains `ledger: { reserve, settle, breaker, timeoutMs, log, monotonicMs }`.

- [ ] **Step 1:** Measure first (test machine, 60 s streams from a slowed mock): Envoy's active downstream connections against requests in flight, to confirm whether Spin holds the admission connection until the request ends. Record it in the plan's Task 5 notes; implement connection reuse only if it holds (otherwise keep a new connection for release and note why).
- [ ] **Step 2:** Tests: a free tier makes no ledger call; a paid tier reserves its D5 worst case and logs `budgetOutcome`; `exhausted` + `stop` → 402; `exhausted` + `downgrade` → the highest-cost allowed tier that fits `availableMicro` (or `economy`), reason `BUDGET_DOWNGRADED`, the response's tier header shows it, and the new tier's reservation is made (or none, if free); timeout, connection error and 5xx → 503 `BUDGET_UNAVAILABLE` with `Retry-After: 2` and the gateway not called; three failures open the breaker and the fourth paid request makes no call while a free-tier request is served; settle runs once on every path after a reservation (stream end, stream error, idle timeout, a later refusal, a thrown error) with D6's actual; the usage chunk is removed unless the client asked for it; the quota release refunds estimated − actual output tokens; no log line carries a ledger key.
- [ ] **Step 3:** Implement. Commit `feat(router): reserve before the call, settle after, per-tenant exhaustion policy`.

### Task 6: Metrics and end-to-end exit proof

**Files:** `tests/integration/ledger.test.ts`, `scripts/ledger.sh` (stop/start, pause/resume for PostgreSQL and each ledger), `deploy/local/otel-collector.yaml` (count by `budgetOutcome` and `ledgerFailure`; histogram from `ledgerMs`), runbook sections.

- [ ] **Step 1:** Exit proof: `dev-client-a` on a paid tier is served and its tenant's spend rises by the settled cost; a tenant set to `stop` with a small allowance gets 402 once spent, a `downgrade` tenant is moved to `economy` with `BUDGET_DOWNGRADED`, an `overage` tenant is served until its cap; **two regions at once**: 200 signed reserves split across both regional ledgers for one tenant never reserve more than its allowance (summed from both regional databases and the global grants).
- [ ] **Step 2:** Failure modes: PostgreSQL stopped and paused, a regional ledger stopped, the global ledger stopped. Paid requests 503 `BUDGET_UNAVAILABLE` within `ledger_timeout_ms`, then at once once the breaker opens; free-tier (`economy`) requests are served throughout; with the global ledger down a region keeps serving from its slice until a refill is needed; after repair the breaker closes. A request whose settle is dropped (router on 3009 path, or a killed stream) is charged in full at expiry.
- [ ] **Step 3:** Runbook: set or raise a budget, read spend, ledger down, PostgreSQL down, global ledger down, drain a region, rotate a ledger key. Commit `test: M4 exit proof end to end`.

### Task 7: SLO, gates and release

**Files:** `tests/load/ledger.k6.js` (reserve + settle against a regional ledger), `scripts/bench.sh` (router runs now pay: `dev-tenant-load` gets an allowance that is never reached), `docs/results/m4-baseline.md`, READMEs, `CHANGELOG.md`, gate table.

- [ ] **Step 1:** On the test machine with production settings: router-added p95 with quotas and the ledger on, against 25 ms (if missed, record it and stop for the owner); regional reserve p95 against the ledger README's target (set from Task 1); the refill path measured separately. Headroom as in M3, proxy and ledgers on loopback.
- [ ] **Step 2:** CI load run unchanged in shape; fill the gate table; changelog; tag `v0.4.0`. Commit `docs: M4 baseline and v0.4.0`.

---

## Gate check for M4

| Gate | Status | Evidence |
|---|---|---|
| Contract | | |
| SLO | | |
| Failure mode | | |
| Observability | | |
| Tests in CI | | |
| Least privilege, no secrets | | |
| Versioned deploys | | |
