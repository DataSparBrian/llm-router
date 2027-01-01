# ADR 0005: Signed short-lived tokens, verified locally

Status: Accepted; where the private key is held until a key management service signs: ADR 0032; one issuer per region: ADR 0031
Date: 2026-12-15

## Context

Every request must be authenticated at the edge without a call to a central service on the request path.

## Decision

A token issuer signs short-lived tokens with Ed25519, private keys held only in a key management service. Routers verify locally against cached public keys (JWKS) with key-ID rotation. Claims are minimal: tenant, scopes, region, expiry. Tokens are signed, not encrypted, so they carry nothing sensitive. A router rejects tokens issued for another region. Default lifetime 15 minutes, confirmed in M2.

## Consequences

An issuer outage does not stop verification of valid tokens. Revocation is bounded by token lifetime unless a revocation list is added.
