# ADR 0022: The model check runs after the answer, one outbound call at a time

Status: Accepted
Date: 2026-12-24
Supersedes: ADR 0021, decision 3, on when the model check runs.

## Context

ADR 0021 started the classifier call with the provider call, so it ran while the router relayed the answer. M5 Task 5's first step tested that under Spin. With both calls healthy it works. When either call fails to connect while the other is in flight, the runtime ends the request without an answer ("JS event loop terminated without completing the request"): an unreachable gateway gave 500 instead of 502, and an unreachable classifier gave 500 on `stream: false`. A provider that fails after connecting did not trigger it. Making the calls one after another passed every case. The owner chose the plan's first fallback on 2026-12-24.

## Decision

1. For a sampled request whose text reached a provider, the router calls the classifier **after** the provider's answer and the ledger settle, before the stream closes or the `stream: false` answer is returned. The router never has two outbound calls in flight for one request.
2. The call is bounded by `classifier_timeout_ms` (default 500) from its start. The first byte is not delayed. The end of a sampled answer is delayed by the check's time, at most `classifier_timeout_ms`, and not at all while the classifier breaker is open.
3. Text that reached no provider (a refusal, or a gateway that could not be reached) is not checked.

Everything else in ADR 0021 stands.

## Consequences

The end of every sampled answer waits for the model: 45 to 120 ms p95 for the reference model in the spike (`docs/results/m5-spike.md`), up to the timeout when the model is slow. The sample rate bounds how many answers pay it. The Spin smoke tests keep the two failure cases that found this, so a runtime change that fixes it, or breaks the sequential path, shows up. Running the calls together again would be a new ADR, after the runtime handles a failed connection beside another call.
