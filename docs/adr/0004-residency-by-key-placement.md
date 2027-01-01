# ADR 0004: Residency by key placement

Status: Accepted; hostnames and the return path set by ADR 0031, which also leaves Encrypted Client Hello out
Date: 2026-12-15

## Context

Some tenants require that prompts never leave a region. Routing rules alone can be misconfigured; traffic arriving at the wrong edge must still be safe.

## Decision

Each tenant gets its own hostname. TLS certificates and Encrypted Client Hello keys for a region exist only in that region. An edge outside the region cannot decrypt the request; it forwards the still-encrypted connection to the region or rejects it. Unknown hostnames are rejected.

## Consequences

Residency becomes a physical property of where keys live, not a rule that must be enforced correctly everywhere. The return path for forwarded connections is still open and is settled in M9.
