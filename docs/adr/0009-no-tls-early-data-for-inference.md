# ADR 0009: No TLS early data for inference

Status: Accepted
Date: 2026-12-15

## Context

TLS 1.3 early data (0-RTT) saves a round trip but can be replayed by an attacker. Inference requests are not idempotent: a replay costs money and may repeat a tool action.

## Decision

Disable early data for inference endpoints. Allow it only for safe, idempotent GET endpoints. Requests that arrive as early data on other endpoints are rejected with 425 Too Early (RFC 8470).

## Consequences

New connections pay the full handshake. Connection reuse is the main latency lever.
