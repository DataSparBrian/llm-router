# ADR 0014: Config is validated at build time and embedded in each app

Status: Accepted; "never hostnames" superseded by ADR 0031 for the random host labels
Date: 2026-12-15

## Context

Spin 4 starts a new instance for every request to a WASI 0.2 HTTP component and does not reuse instances (Spin v4 HTTP trigger documentation). Until now each app read its YAML config from a mounted file and parsed and validated it on every request. On the dedicated test machine this cost about 9.3 ms per app, about 18.6 ms of the 31.75 ms the router added at p95, which put the router over its provisional 25 ms target (`docs/results/m1-baseline.md`, issue #13).

ComponentizeJS evaluates a component's top-level module code once, at build time, and snapshots the resulting memory into the Wasm file. Every request then starts from that snapshot.

Options considered:

1. Parse and validate at build time, in top-level code, and embed the result.
2. Keep reading the mounted file but replace the YAML and zod work with something cheaper.
3. Accept the miss and revisit in M3.

## Decision

Option 1. Each app bundles its generated YAML file as text (esbuild `text` loader) and calls `parseRouterConfig` or `parseGatewayConfig` at module top level, so parsing and validation run during the build. An invalid config throws `ConfigError` and fails the build with the path of the offending value. Requests use the already-validated object. The `files` mounts and the mounted-file reader in `packages/spin-support` are removed.

Spin variables (origins, timeouts, keys) are still read per request: they are deploy-time values that must not be baked into the artifact, and reading them is cheap.

## Consequences

- A config change needs a rebuild and redeploy of the app, not just a new file. That matches the existing flow (`npm run gen:config` then `npm run build`) and makes the Wasm file the single versioned unit: what was tested is what runs.
- A bad config can no longer reach a running app, so `CONFIG_INVALID` now means only a missing or invalid Spin variable.
- The config content is visible to anyone who can read the Wasm file. Config holds tier names, model names and data-class rules, never keys or hostnames (keys and origins are Spin variables), so this exposes nothing new.
- Per-tenant or hot-reloaded config, if needed later, must come from a key-value store or a variable, not the build. That is an M3+ decision.

## Addendum (M2): request-path schemas are warmed at build time too

The same snapshot rule applies to the schemas that check each request. zod builds a schema's internal checks the first time the schema is used; since every request starts from the build snapshot, each request paid that cost again. On the test machine this was about 5 ms for the token header and claims schemas in the router and 2 to 4 ms for the chat request schema in each app, which pushed the router to 26.3 ms added p95 against the 25 ms target once M2's token check was in place. Each app now calls `warmValidators()` (`packages/contracts/src/warm.ts`) in top-level code next to its config parse: it parses one valid sample per request-path schema, and a sample that no longer parses fails the build. Measured result: 14.6 ms added p95 (`docs/results/m2-baseline.md`). A new schema used on the request path needs a sample there.
