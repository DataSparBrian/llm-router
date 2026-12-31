# Latency before M8

Status: approved by the owner on 2026-12-29 (D1 to D3 as recommended).
Settles: decision 3 of ADR 0029.

**Goal:** a priced request with an idempotency key adds under 35 ms at p95 again (now up to 36.67 ms), so M8 starts with at least 5 ms of room to the 40 ms target. No change to what the router promises.

## Where the time goes

Measured on 2026-12-29 at `v0.7.0` on a small cloud machine (4 cores), 1 KiB prompts, priced tier, 8 requests a second, with timing marks in temporary builds. It is slower than the test machine (median 57 ms against 30.6 ms), so read shares, not milliseconds. Timed with setting D1 on, whose median is about 50 ms.

| Step, in order | Median, ms | Notes |
|---|---|---|
| Read settings | 3.7 | 34 separate calls to the host, about 0.08 ms each |
| Check the token | 4.2 | 2.8 of it getting the public key ready |
| Read the body | 0.6 | |
| Quota | 3.2 | |
| Detectors | 1.8 | |
| Choose the tier | 2.6 | with its store call and the breaker reads |
| **Reserve the budget** | **21.9** | inside the ledger 11.0: database 4.1, settings 2.2, the rest checks. About 8 is the hop and starting the ledger's instance |
| Call the gateway, to first content | 10.0 | |
| Everything else | 0.6 | |
| **Total** | **48.4** | |

Two things stand out:

1. **Every call starts a fresh instance in each app.** Spin then gives back the memory the last request used, and the next one has to fetch it again page by page. Spin keeps only 2 MB per instance by default.
2. **Settings are read one by one**, in every app, on every request.

## Decisions

| # | Question | Recommendation | Who |
|---|---|---|---|
| D1 | Let Spin keep more memory between requests? | **Yes, 16 MB per instance slot**, through `SPIN_WASMTIME_LINEAR_MEMORY_KEEP_RESIDENT`. Two pairs of runs: median 56.9 to 51.1 ms and 57.0 to 51.2 ms, p95 67.3 to 55.5 ms and 67.3 to 63.6 ms. More than 16 MB gained nothing; 4 MB did nothing. Cost: memory, up to 16 MB for each request ever in flight at once, in each app. The variable is in Spin 4.3.1's source but not in its help text, so an upgrade could drop it | **owner** |
| D2 | Which code changes? | **Only those that change no behaviour** (Tasks 2 and 3). Moving the reserve into the router would save the most, but gives the router a database login and reverses ADR 0003 | **owner** |
| D3 | When to stop? | **When the goal is met on the test machine, or after Task 3.** The 40 ms target stays either way; lowering it would be a separate decision | **owner** |

## Tasks

### Task 1: Keep memory between requests

- [x] Set the variable for every Spin app in `scripts/stack-up.sh`. A test checks that each app's process has it.
- [x] Measure the memory of the router, gateway and ledger with 500 streams open at once, with and without it. Stop and ask the owner if any app needs over 8 GB.
- [x] Runbook and changelog: what it does, what it costs, how to size it.

**As built:** 10 MB, not D1's 16 MB.

- Spin fills the whole kept amount for each slot. At 16 MB, 200 open streams took 3.5 GB in the router, about 17 MB each, so 500 would need about 8.6 GB (estimated), over the 8 GB limit above. A run at 16 MB with about 560 streams ran the 16 GB cloud machine out of memory.
- At 10 MB, 561 open streams took 6.0 GB in the router, 5.9 GB in the gateway and 0.2 GB in the ledger, against 5.5, 3.9 and 0.2 GB without the setting. Memory stays near that peak until a restart; without the setting it falls to about 1.5 GB.
- The gain is smaller than D1 says: 57.2 to 52.8 ms median and 67.4 to 57.8 ms p95 (medians of five runs each, in turn). D1's runs also set `SPIN_WASMTIME_TABLE_KEEP_RESIDENT`; five runs with both gave 51.4 and 58.5 ms, no clear further gain, so it is left out.
- The cloud machine could not tell 8, 10 and 16 MB apart. Task 4 measures the gain on the test machine.

### Task 2: Read settings in one call

- [x] Failing test: a chat request makes one settings call to the host, not 34.
- [x] Each app's `spin.toml` builds one component variable from the existing application variables, so operators change nothing. Values are separated by a character that settings may not contain; a value that contains it is refused as `CONFIG_INVALID`.
- [x] Router, gateway and ledger. Expected saving on the cloud machine: about 2.5 ms in the router and 1 ms in the ledger (estimated from the calls' own time, not yet tried).

**As built:** the variable is `settings`, `name=value` records separated by U+001F. A value that contains the separator leaves a piece that is no record, or names a setting twice, and the app then trusts no setting. The one case this misses is a value holding the separator followed by an unknown `name=`, which is cut short there. The classifier and the issuer keep one call per setting: the issuer is not on the request's path, and the classifier has five. Seven runs each, in turn, with Task 1's setting on: median 46.1 to 44.5 ms, p95 55.2 to 50.4 ms, less than the estimate above.

### Task 3: Token key and breaker reads

- [x] Find what takes the 2.8 ms in getting the token key ready. The key store read itself is 0.2 ms.
- [x] Open each key-value store once per request (now 4 opens) and see whether the 6 breaker reads can be fewer; together these take 1.3 ms.
- [x] Change only what a side-by-side run shows to be faster.

**As built:** two causes, both in every app that checks a signature, so the router, gateway and ledger all gain.

- **Setting up the crypto library** took about 1.2 ms on the first key import, whatever its format; a second import takes 0.02 ms. `warmCrypto` now does this when the component is built. It uses only published test values and a zero key, and no random numbers, because a saved random state would be the same in every instance.
- **Our own base64url decoder** took 0.5 to 0.9 ms for a 360-character token part; the engine's built-in one takes 0.02 ms and is as strict when asked. Node.js 22 lacks it, so tests and scripts keep ours.
- Six runs each, in turn, against Task 2's build: median 49.7 to 43.2 ms, p95 57.5 to 48.3 ms. Memory with 200 open streams did not change. The router's Wasm file grew from 66.5 to 73.2 MB with the development config.
- **Key-value stores and breaker reads stay as they are.** Opening each store once would save about 0.3 ms, which runs here cannot show. Fewer breaker reads would mean one shared entry, and the store has no compare-and-swap, so two breakers could overwrite each other.

### Task 4: Measure and record

- [x] Run `scripts/bench-m7.sh` on the test machine (needs the owner's go-ahead), this build against `v0.7.0`; results in `docs/results/`.

**As measured** (2026-12-31, with M8's runs, `docs/results/m8-baseline.md`): this build and v0.7.0 were each compared with M8, not with each other. Priced p95 is about 24.4 ms here against 31.6 ms for v0.7.0, about 7 ms less. A request with an idempotency key was measured only with M8's check on top: 29.0 to 29.5 ms, under the goal of 35 ms, except one disturbed round at 36.53 ms.

## Not in this plan

- **Reusing one instance for many requests.** Spin does it for components built on WASI Preview 3. The JavaScript tools this project uses build Preview 2 components, which get a new instance per request. Check again when they support it: it would remove most of the cost above.
- **Running the quota call and the reserve side by side.** Only one outbound call may be open at a time (ADR 0022).

## Review focus

- Many streams open at once: memory with D1 on.
- A setting that is empty, has a line break or non-ASCII text, once all of them travel in one string.
- A breaker that changes state between the one read and the end of the request.
