# ADR 0015: Token profile and lifetime

Status: Accepted; the key management service is not M9 work but a later plan (ADR 0032)
Date: 2026-12-15

## Context

ADR 0005 chose short-lived Ed25519 tokens verified locally and left the lifetime to M2. The M2 spike (`docs/results/m2-spike.md`) confirmed that Ed25519 runs natively in the Spin JavaScript runtime from `componentize-js` 0.25.0, and measured the auth path at 3.13 ms added p95 at 50 req/s.

## Decision

- Format: JWS compact serialization (RFC 7515). Algorithm `EdDSA` with Ed25519 keys (RFC 8037), pinned in code. A header whose `alg` is anything else is rejected. `kid` is required. `jwk`, `jku`, `x5u`, `x5c` and `crit` headers are rejected.
- Claims: `iss`, `aud` (one string), `sub`, `tenant`, `scope`, `region`, `iat`, `exp`, `jti`, with the limits in the M2 plan. `jti` is for audit only. There is no replay check, because these are bearer tokens over TLS for their lifetime.
- Lifetime: 15 minutes by default. The issuer refuses more than 60 minutes. The router rejects a token whose `exp − iat` is over 60 minutes. 60 s clock skew allowance; `exp` is exclusive.
- Issuer key storage: in M2 the private key is a Spin secret variable behind a `Signer` interface. A signer backed by a key management service, which ADR 0005 calls for, is M9 work.
- Runtime: `componentize-js` is pinned to 0.25.0 or later for all Spin apps.

## Consequences

Revocation is bounded by 15 minutes by default. A deployment that needs faster revocation shortens the lifetime; issuer load grows in inverse proportion. Until M9 the issuer's private key sits in the runtime's secret store, not a key management service, so issuer hosts must be treated as holding a signing key.
