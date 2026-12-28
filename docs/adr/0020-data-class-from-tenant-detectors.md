# ADR 0020: A request's data class comes from tenant detectors, before routing

Status: Accepted; decision 7's "near counts as high" superseded by ADR 0024
Date: 2026-12-23
Supersedes: two statements of ADR 0007 (below). Extends: ADR 0013.

## Context

ADR 0007 treats a request whose data class cannot be determined as the most restricted class, and states that restricted data never reaches a forbidden tier. The M5 spike (`docs/results/m5-spike.md`) showed what can be proved: rules find what they describe and nothing else (31% of a synthetic private-data set), and no tested model is fast enough to decide before routing. Decisions D1 to D5 of `docs/plans/2026-12-17-m5-classifier.md` set the rules below.

## Decision

1. **Classes combine.** A request has a set of classes: the tenant's baseline plus each class a detector matched. Allowed tiers are the baseline class's tiers, in its order, keeping only those every matched class also allows. A match can only remove tiers. (D1)
2. **Baseline.** Text no detector matches gets the tenant's `baseline_data_class`; not set, the fallback class. Config refuses a baseline other than the fallback for a tenant with no data-class detector. (D2)
3. **Cannot be determined** now means screening failed: text over `max_scan_bytes`, a scan past `scan_deadline_ms`, or an error. Those requests get the fallback class's tiers and are never refused for it. Text that simply matches nothing is not undetermined. (D10)
4. **The fallback class allows at least one tier.** Config validation refuses an empty one, extending ADR 0013, so every request has somewhere to go. `NO_ALLOWED_TIER` stays in `decide` as a defence.
5. **A model never changes routing.** Its findings arrive after routing and are flags for review (ADR 0021). (D3)
6. **Safety.** Tenant detectors with a category from `router.safety_categories` are the only thing that can block. Per tenant, `safety_action` is `off`, `flag` (default: serve and log) or `block` (403 `SAFETY_BLOCKED`). An undetermined result serves and logs a `flag` tenant, and refuses a `block` tenant: 413 `TEXT_TOO_LARGE_TO_SCREEN` when the text is over the limit, otherwise 503 `SCREENING_UNAVAILABLE`. Config refuses `block` without a safety detector. (D4)
7. **Complexity** is a fixed score in code, recorded as `low` or `high`; near the threshold counts as `high`. M6 uses it. (D5)

## Consequences

ADR 0007's consequence "restricted data never reaches a forbidden tier" is replaced by: **text a detector matches never reaches a tier its class forbids.** Data no detector describes, or that is encoded or paraphrased, is not recognised; documents state the measured rates. A `flag` tenant can be evaded with text over the scan limit; a tenant that needs a hard stop chooses `block`. Each tenant's detectors are its own to maintain.
