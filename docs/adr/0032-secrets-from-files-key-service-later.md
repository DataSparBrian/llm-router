# ADR 0032: Secrets are read from files at start; the key service comes later

Status: Accepted
Date: 2027-01-01

## Context

Secrets reach the services as Spin variables set in the environment. ADR 0005 wants the issuer's private key held only in a key management service, and ADR 0015 planned that for M9. The measurements are in the M9 plan (`docs/plans/2027-01-01-m9-residency.md`, D4 and D6).

## Decision

1. Each region has a directory of secrets, one file each. The start script reads it once and hands the values to Spin. Any secret store or platform can fill the directory.
2. The issuer's signing key is one of these files for now. A service that signs without giving the key out gets a plan of its own after M9.

## Rejected

- Spin's own support for secret stores: it keeps nothing, so one request made 68 calls to the store and the median time to the first byte went from 23 to 198 ms.
- The key service in M9: a stolen signing key lets someone call as a tenant of that region, but opens no prompt or answer, so residency does not depend on it.

## Consequences

Whoever can read the issuer's files or memory has its region's signing key. A changed secret takes effect at the next start. Signing keys have a two-key window for that; database passwords, the quota store's password and provider keys do not, so changing those refuses some requests for a moment.
