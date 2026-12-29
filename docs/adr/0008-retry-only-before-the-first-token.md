# ADR 0008: Retry only before the first token

Status: Accepted; the number of retries, the tiers they may use and who pays are set by ADR 0026, idempotency keys by ADR 0028
Date: 2026-12-15

## Context

Once a client has received part of a streamed answer, switching to another model would splice two answers into one.

## Decision

Before the first token: retry once, then return to Decide with the failed tier excluded. After the first token: end the stream with a clear error and let the client decide. Idempotency keys prevent double billing or double actions.

## Consequences

Clients must handle a mid-stream error. Answers are never silently stitched together.
