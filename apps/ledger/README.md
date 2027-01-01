# Budget ledger

Spin app (TypeScript) that keeps tenants' monthly budgets (ADR 0019). One app, two roles: a **regional ledger** in each region, called by that region's routers, and one **global ledger**, called by the regional ledgers. Each keeps its state in its own PostgreSQL database, reached through a TCP proxy on the same machine; balance changes are single calls to the SQL functions in `sql/`.

```mermaid
flowchart LR
  R[Router, region-a] -- reserve / settle --> A[Regional ledger, region-a]
  A -- grant when short --> G[Global ledger]
  A --> PA[(ledger_region_a)]
  G --> PG[(ledger_global)]
  B[Regional ledger, region-b] -- grant when short --> G
  B --> PB[(ledger_region_b)]
```

## Routes

| Role | Route | Audience | What it does |
|---|---|---|---|
| regional | `POST /v1/reservations` | `ledger` | Reserve a request's worst-case cost; asks the global ledger once if the region's lease is short. 201 reserved or overage; 200 exhausted (with the tenant's policy) or missing; 409 key conflict |
| regional | `POST /v1/reservations/{key}/settle` | `ledger` | Settle at the actual cost (0 cancels) |
| regional | `POST /v1/admin/expire` | `ledger-admin` | Charge in full up to 500 reservations past their hold plus 60 s |
| global | `POST /v1/leases/grant` | `ledger-global` | Grant a region more of a tenant's month (M4 plan D8) |
| global | `PUT /v1/admin/budgets/{tenant}` | `ledger-admin` | Set a tenant's monthly allowance and policy |
| both | `GET /v1/admin/spend/{tenant}?month=YYYY-MM` | `ledger-admin` | A tenant's figures for a month |
| both | `GET /healthz` | none | The service runs (does not check the database) |

The contract is `packages/contracts/openapi/ledger.yaml`. Every route but `/healthz` needs an ADR 0016 assertion for its audience, signed with the ledger's region (`global` for the global ledger): the header is checked before the body is read. Operators use `scripts/ledger-admin.ts`.

## Settings

| Spin variable | Default | Meaning |
|---|---|---|
| `ledger_role` | required | `regional` or `global` |
| `region` | required | Signed into every accepted assertion; `global` for the global ledger |
| `caller_keys` | required, secret | Accepted keys (`kid:base64url,…`, at least 32 bytes each) for the role's callers: audience `ledger` (regional) or `ledger-global` (global). The global ledger's entries start with the region that holds the key, `region/kid:base64url`: it grants only to the region whose key signed the request |
| `admin_keys` | required, secret | Accepted keys for audience `ledger-admin` |
| `db_host` | required | `host:port` of the PostgreSQL proxy on this machine |
| `db_name`, `db_user` | required | The ledger's database and login role |
| `db_password` | required, secret | That role's password |
| `global_origin`, `global_kid`, `global_key` | regional only | The global ledger and the key that signs grant requests |
| `global_timeout_ms` | 400 | Bound on a grant, counted from the arrival of the reserve; the rule for the value is in ADR 0033 |
| `lease_chunk_share` | 0.05 | Global only: the share of the allowance a grant gives at least (plan D8), up to six decimals |

## SLO

Regional reserve: **15 ms at p95** at 50 requests a second on the local stack, measured with `tests/load/ledger.k6.js` (M4 plan D12; 13.37 ms in `docs/results/m4-baseline.md`; `docs/results/m4-spike.md` for where the time goes). A reserve that needs a grant adds the global ledger's call, bounded by `global_timeout_ms`.

Failures are bounded: login roles run with `statement_timeout` 200 ms and `lock_timeout` 100 ms, the proxy closes a call idle for 0.5 s, and a new connection gives up after 1 s. A database that cannot answer is 503 `LEDGER_UNAVAILABLE` with `Retry-After: 2`; a global ledger that cannot answer in time is 503 `GRANT_UNAVAILABLE` (ADR 0033) for reserves that need a grant, while reserves within the lease go on.
