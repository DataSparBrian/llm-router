# ADR 0003: Separate services only where scaling, failure, secrets, state or ownership differ

Status: Accepted; quota state superseded by ADR 0018 (quotas are still decided in the router, but their counters live in a regional Redis); rule detectors superseded by ADR 0021 (they run in the router; the classifier service runs models only)
Date: 2026-12-15

## Context

Splitting every pipeline step into its own service adds network hops to a latency-sensitive path. Keeping everything in one process couples components with different scaling, secrets and owners.

## Decision

Separate services: token issuer, classifier, budget ledger, provider gateway, output DLP, telemetry collector. In-process in the edge router: token verification, quotas, lane, session, health, decide.

## Consequences

Verifying a token is a library with cached public keys; issuing one is a service. Each separate service has its own contract, SLO and failure mode, proven in its milestone.
