# ADR 0007: Fail closed for restricted data

Status: Accepted; what "cannot be determined" means, and the consequence for restricted data, superseded by ADR 0020
Date: 2026-12-15

## Context

A classifier or policy lookup can fail or time out. Guessing wrong sends restricted data to a forbidden destination.

## Decision

If the data class of a request cannot be determined, treat it as the most restricted class. Data class limits which tiers are allowed before any tier is ranked.

## Consequences

Some requests are served by a smaller tier than necessary during a classifier outage. Restricted data never reaches a forbidden tier.
