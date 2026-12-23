# ADR 0013: Config validation enforces the fallback rule

Status: Accepted; extended by ADR 0020 (the fallback class must allow at least one tier)
Date: 2026-12-15

## Context

ADR 0007 treats a request whose data class cannot be determined as the most restricted class. The configuration names that class in `fallback_data_class`. If an operator points it at a permissive class, or the router and gateway configurations disagree about which tiers exist, fail-closed quietly becomes fail-open, or a request is routed to a tier the gateway cannot reach.

## Decision

Configuration is rejected, with the path of the offending value, when:

- the fallback class allows any tier that some other data class does not (the fallback must be the most restrictive class);
- a data class names an undefined tier, or names a tier twice;
- no tiers are defined;
- a tier the router can choose is missing from the gateway configuration (checked by `scripts/gen-config.ts`, which produces both apps' files from one source).

Lookups use own properties only, so names such as `constructor` cannot satisfy a check.

## Consequences

The fail-closed guarantee of ADR 0007 is enforced by the build, not by operator discipline. The router–gateway cross-check runs when configuration is generated; an app started with a hand-edited file does not repeat it.
