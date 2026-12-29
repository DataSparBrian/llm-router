# ADR 0027: One common chat schema, one gateway adapter per provider protocol

Status: Accepted
Date: 2026-12-29
Settles: D2, D6, D7, D10 and D11 of the M7 plan, `docs/plans/2026-12-29-m7-provider-gateway.md`, which holds the field-by-field mapping.

## Context

Every tier so far speaks the OpenAI chat protocol. Hosted providers differ in request fields, stream events, usage and errors. Some refuse fields that others accept: the Claude Messages API, from version `2026-10-21`, answers 400 to `temperature` and `top_p` on every model ([versions](https://platform.claude.com/docs/en/api/versioning)). The router picks the tier, so a client cannot know which fields are safe to send.

## Decision

1. **Common format.** `ChatRequest` and OpenAI-shaped answers and chunks are the only format between client, router and gateway. Only an adapter in the gateway knows another protocol.
2. **Adapters.** Each gateway tier names one: `openai` (the default; provider bytes are relayed unchanged) or `anthropic` (the Claude Messages API, the first hosted provider). An `anthropic` tier may set `effort`.
3. **Fields a provider refuses** are left out and named in the response header `x-llm-router-dropped` and in the log. Only names from a fixed list are ever written. A tenant can set `unsupported_fields: refuse` to get 400 `UNSUPPORTED_REQUEST` before the provider is called instead.
4. **Requests a provider cannot take at all** are refused 400 `UNSUPPORTED_REQUEST` before the call, at no cost.
5. **Hidden work.** Thinking text is never relayed. The adapter sends the comments `: started` and `: ping`, so that a model that is still thinking is not taken for one that hangs (ADR 0026).
6. **Origins** stay one Spin variable per tier, because outbound hosts must be in the manifest. `gen:config` refuses a tier whose variables the manifest does not declare.
7. **Proof.** CI uses only the mock provider. The `anthropic` adapter is also run once by hand against the real API before it merges, with a key that has a spend limit and is revoked afterwards.

## Consequences

- Adding a provider means one adapter and its tests; the router does not change.
- A dropped `temperature: 0` can change an answer. The header says so, and a tenant that cannot accept it can choose `refuse`.
- The common format covers text chat only. Tool calls and images need a later decision.
