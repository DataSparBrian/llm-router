# ADR 0010: No semantic response cache

Status: Accepted
Date: 2026-12-15

## Context

A cache keyed on prompt similarity can return one user's answer to another user, a cross-tenant leak.

## Decision

Do not build a semantic response cache. Rely on model servers' prefix caching for reuse.

## Consequences

Repeated questions cost a model call. No cross-user leakage through the router.
