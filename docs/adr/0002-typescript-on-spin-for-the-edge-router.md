# ADR 0002: TypeScript on Spin for the edge router

Status: Accepted
Date: 2026-12-15

## Context

The router runs at edge locations on a WebAssembly runtime (Spin). The owner reviews every line and reads TypeScript fluently. A measured port of an earlier prototype from Python to TypeScript produced a module about half the size (12.8 MB vs 24.9 MB) that started about twice as fast (about 170 ms vs 325-380 ms to listening) with the same routing behaviour.

## Decision

Write the edge router and the platform services in TypeScript. Revisit for the token-verification path with a measured Rust comparison after M2.

## Consequences

One language across the codebase. Wasm module size and cold start are acceptable but not minimal; a Rust comparison may justify a narrow exception later.
