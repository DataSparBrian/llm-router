# ADR 0021: Detectors run in the router; an optional model runs beside the provider call

Status: Accepted; decision 3 (when the model check runs) superseded by ADR 0022. Decision 2's timing check also runs on 64 KiB runs of each pattern's own characters, and is a guard, not a proof (plan D8 as-built note, 2026-12-24)
Date: 2026-12-23
Supersedes: ADR 0003 for rule detectors (the classifier service remains, for models only).

## Context

ADR 0003 made the classifier a separate service. The M5 spike (`docs/results/m5-spike.md`) measured the same detector work at 7.8 to 9.3 ms less p95 inside the router than behind a service call, at every text size, and found no tested model fast enough for the request path (the best handled about 20 three-question checks a second on one GPU). Decisions D6 to D11 of `docs/plans/2026-12-17-m5-classifier.md` set the rules below.

## Decision

1. **Detectors in the router.** Tenant detectors (`keywords`, `pattern`, `builtin`) are a library called by the router's `judge` stage, compiled when the router is built (ADR 0014). A detector change is a router rebuild and redeploy. (D6, D8)
2. **Bounded patterns.** A pattern follows a strict rule checked at build: flag `u`, optional `i`; quantifiers only `?` and `{m,n}` with n at most 64; no `*`, `+`, `{n,}`, backreferences, lookaround, `^`, `$` or `\p{}`. Two limits go beyond the plan's wording, to stop the same backtracking: no quantifier on a group holding a quantifier **or an alternation**, and the product of (largest repeat + 1) over a pattern's quantifiers at most 10,000. `gen-config` then times each pattern on fixed 64 KiB texts and refuses any over 2 ms. That timing runs in Node, not the router's runtime; it catches backtracking, and Task 7 measures the router. (D8)
3. **Model beside the call, off by default.** The classifier service holds one model adapter behind a vendor-neutral contract (`ModelRequest`: a `state` and named yes/no questions) and calls the model server at the Spin variable `model_origin`. The router samples requests (`router.classifier.sample_rate`); only sampled requests send text to the classifier, which sends at most `model.max_text_bytes` to the model. The call starts with the provider call and never delays the first byte; the end of the answer waits at most what remains of `classifier_timeout_ms`. A breaker stops calls during an outage. Findings are logged flags and never change routing (ADR 0020). (D7, D10, D11)
4. **Trust.** The router signs each classifier request with an ADR 0016 assertion for audience `classifier`, which has its own keys. The classifier's reply is not signed; the router logs only flag names it has configured. The model server must be self-hosted, on an internal network, with request logging off (runbook).

## Consequences

The request path has no network call for classification and no breaker. Keyword lists and patterns are embedded in the router's Wasm file, so anyone who can read that file can read them. Adding a model is config plus an adapter; no model or vendor is named in code, config or contracts. The model's accuracy and speed limits are recorded in the spike results, and its findings are for review only.
