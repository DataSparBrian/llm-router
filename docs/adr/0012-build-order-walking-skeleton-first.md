# ADR 0012: Build order: walking skeleton first

Status: Accepted
Date: 2026-12-15

## Context

Each component must be proven on its own, but integration problems (streaming, tracing, calls from the Wasm runtime to services) are cheapest to find early.

## Decision

Milestone M1 builds a thin end-to-end path with stub stages. Each later milestone replaces one stub with the real component and must pass all seven production-readiness gates.

## Consequences

The system runs after every milestone. Stubs are throwaway code. Order and gates are in `docs/roadmap.md`.
