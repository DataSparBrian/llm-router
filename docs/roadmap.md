# llm-router roadmap

Status: accepted 2026-12-15 (build order: ADR 0012). Design decisions are recorded in `docs/adr/`; open decisions are listed below against the milestone that settles them.

## How this plan works

- Two levels. This file orders the milestones. Each milestone gets its own implementation plan in `docs/plans/` (test-first, task-by-task), written when the milestone starts, not before.
- One component per milestone. A milestone is done only when it passes every production-readiness gate below.
- The system stays runnable end to end from M1 onward: each milestone replaces a stub with the real component.
- Open design decisions are settled just in time, in the milestone that needs them, and recorded as an ADR before code.

## Production-readiness gates (definition of done, every milestone)

| Gate | Evidence in the repo |
|---|---|
| Contract | OpenAPI or JSON Schema for every interface the component exposes; contract tests in CI |
| SLO | Target written in the component README; measured under load (k6 script committed, results in `docs/results/`) |
| Failure mode | Each dependency broken on purpose (test or chaos script); observed behaviour matches the design |
| Observability | OpenTelemetry traces and metrics; reason codes; no prompt or response text in logs (tested) |
| Tests in CI | Unit, contract and integration tests run on every PR; main branch protected |
| Least privilege, no secrets | Secrets only from the runtime's secret store; gitleaks and GitHub push protection; minimal outbound hosts |
| Versioned deploys | Tagged releases, changelog, runbook in `docs/runbooks/` |

## Environments

| Environment | Purpose | Models |
|---|---|---|
| Local | Development (`spin up`, Docker Compose for services) | Mock provider |
| CI | Every PR | Mock provider (deterministic, OpenAI-compatible) |
| Test machine | Real-world proof and load tests on a dedicated machine | Self-hosted OpenAI-compatible server and one hosted provider, set in untracked config |

No hostnames, addresses or keys are committed. `config/example.yaml` shows the shape.

## Milestones

```mermaid
flowchart LR
  M0[M0 Foundation] --> M1[M1 Walking skeleton]
  M1 --> M2[M2 Auth]
  M2 --> M3[M3 Quotas and lanes]
  M3 --> M4[M4 Budget ledger]
  M1 --> M5[M5 Classifier]
  M4 --> M6[M6 Decide and health]
  M5 --> M6
  M6 --> M7[M7 Provider gateway]
  M7 --> M8[M8 Output DLP]
  M8 --> M9[M9 Residency]
  M9 --> M10[M10 Hardening and showcase]
```

| # | Milestone | Builds | Exit proof | Open decision settled here |
|---|---|---|---|---|
| M0 | Foundation | Public repo, Apache-2.0, CLAUDE.md, ADRs for decisions made so far, CI (typecheck, lint, tests, gitleaks), mock provider | CI green; push protection on | none |
| M1 | Walking skeleton | Edge router (Spin, TypeScript) with stub stages; minimal provider gateway; streaming end to end; trace across both | One streamed request traced end to end with a reason code | none |
| M2 | Auth | Token issuer service; verify library (Ed25519, cached JWKS, key-ID rotation, region claim, 15-minute default) | Forged, expired and wrong-region tokens rejected; issuer outage does not stop verification | token lifetime |
| M3 | Quotas and lanes | Token buckets (requests and tokens per minute) in a regional Redis behind a local proxy (ADR 0018); lane entitlement from token scopes; admission bands | 429 with Retry-After under burst; untagged traffic lands in Standard | quota defaults |
| M4 | Budget ledger | Reserve-then-settle service, integer micro-units, regional leases, exhaustion policy | Concurrent reservations never overspend; ledger outage fails closed | none |
| M5 | Classifier | Data class, safety and complexity before routing, with an optional model check after the answer; tenant-defined detectors | Text a detector matches never reaches a tier its class forbids; P95 latency within SLO | complexity near-threshold; safety method and action (ADRs 0020 to 0022) |
| M6 | Decide and health | Constraint funnel, tier policy, session pins, circuit breakers with half-open probes | Downed tier removed and restored automatically; every decision explained | session pin rules; downgrade cap; Priority when Small is full |
| M7 | Provider gateway | Canonical schema, adapters (OpenAI-compatible, one hosted provider), retry only before first token, idempotency keys | Provider killed mid-request: retry before first token, clean error after | none |
| M8 | Output DLP | Separate service checking each streamed chunk | Credential-shaped output caught; router bug cannot bypass it | redact or end the stream |
| M9 | Residency | Per-tenant hostnames, region-scoped keys and deployment, two simulated regions | Wrong-region request forwarded still encrypted or rejected; no cross-region logs | location return path |
| M10 | Hardening and showcase | Full-system load and chaos runs, runbooks, architecture presentation in `docs/`, README walkthrough | Results published in the repo | none |

Before M8, one task won back latency on the priced path (ADR 0029): about 7 ms at p95 (`docs/results/m8-baseline.md`).
