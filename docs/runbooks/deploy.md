# Runbook: deploy

How to run a region somewhere else than in the [local stack](local.md). Everything here was tried on one machine with two simulated regions; real networks, DNS and public certificates were not part of it. `scripts/stack-up.sh` starts every process with the same settings as described here and is the example to read beside this page.

## What runs where

```mermaid
flowchart LR
  C[Clients] -- HTTPS --> E
  subgraph R[One region]
    E[Edge, Envoy] --> RT[Routers]
    E --> I[Issuer]
    RT --> Q[(Redis<br/>quotas)]
    RT --> L[Ledger] --> P[(PostgreSQL)]
    RT --> G[Gateway]
    RT -. after the answer .-> K[Classifier]
  end
  L -- only for a new slice --> GL[Global ledger] --> GP[(PostgreSQL)]
  G --> M[Model providers<br/>declared for this region]
```

| Part | How many | Keeps | If it stops |
|---|---|---|---|
| Edge | One per region here | Nothing | The region is down |
| Router | Two or more | Cached signing keys and breaker states, in a file of its own | [Its open answers are cut off](incidents.md#a-router-died) |
| Gateway | One or more | Nothing | [Nothing is served](incidents.md#the-gateway-is-down) |
| Issuer | One or more | Nothing | [No new tokens](incidents.md#issuer-down) |
| Regional ledger, with its PostgreSQL | One database | Spending and open reservations: back it up | [Paid tiers refuse](incidents.md#ledger-down) |
| Redis, for quotas | One store | Counts that rebuild themselves | [No limits for a while](incidents.md#redis-down) |
| Classifier, optional | One or more | Nothing | [No flags](incidents.md#classifier-down) |
| Global ledger, with its PostgreSQL | One, in no region | Budgets and what each region was granted: back it up | [No new slices](incidents.md#global-ledger-down) |

Nothing of one region talks to another region, except an edge that passes on a connection when `wrong_region` is `forward`. Each Redis and PostgreSQL is reached through an Envoy proxy on the caller's machine (`deploy/local/envoy.yaml`, `envoy-postgres.yaml`), which bounds how long a dead store can hold a request.

## Sizing

**Memory decides how many requests may be open.** Plan about 33 MB for each open request when routers and gateway share a machine, and leave room for everything else on it. Then choose two limits:

- `site_max_in_flight`, the router's own limit, for all routers of a region together. It knows tenants and lanes, so it must refuse first.
- `--max-requests`, the edge's limit, above it. It still holds when the quota store is down (ADR 0034).

With 16 GB free, 300 and 400 are a start. Compare the two before every start of an edge, because nothing else does:

```sh
grep -oE '"max_requests": ?[0-9]+' envoy.json | head -1    # the routers'; must be above their site_max_in_flight
```

### Memory kept between requests

Spin gives every request a fresh instance and, by default, hands all but 2 MB of its memory back to the system afterwards, so the next request pays to get it again. `SPIN_WASMTIME_LINEAR_MEMORY_KEEP_RESIDENT` (bytes) raises that amount. `scripts/stack-env.sh` sets 10 MB for every app; set the same in your own deployment, for the router, gateway and ledger.

On a shared 4-core cloud machine at 8 requests a second, 10 MB took the median time to first byte of a priced request from 57.2 to 52.8 ms and the p95 from 67.4 to 57.8 ms (medians of five runs each, in turn). Runs of the same build differed by up to 12 ms there, so it could not tell 8, 10 and 16 MB apart.

It costs memory. Spin fills the whole kept amount for each slot, and a slot stays full until the app restarts, which keeps memory near its peak after a busy spell. Plan for about 11 MB for each request open at the busiest moment, in the router and again in each of the gateway app's two components. With 561 streams open at once, measured before the gateway app had its output check:

| App | Peak, default | Peak, 10 MB | A few seconds after, default | A few seconds after, 10 MB |
| --- | --- | --- | --- | --- |
| Router | 5.5 GB | 6.0 GB | 1.5 GB | 6.0 GB |
| Gateway | 3.9 GB | 5.9 GB | 1.5 GB | 5.9 GB |
| Ledger | 0.2 GB | 0.2 GB | 0.1 GB | 0.2 GB |

With the output check, on the test machine with 400 streams open and 10 MB kept, the gateway app peaked at 8.4 GB instead of 4.3 GB, and the router at 4.6 GB (`docs/results/m8-baseline.md`).

At 16 MB, 200 streams already took 3.5 GB in the router, against 2.3 GB at 10 MB; 500 would need about 8.6 GB (estimated). On a small machine, lower the value or the router's `site_max_in_flight`.

The variable is in Spin 4.3.1's source but not in its help, and Spin ignores a name it does not know. After a Spin upgrade, check that it still works: the app's memory should stay up after a burst.

### Detectors and the router's size

The router build refuses a Wasm file larger than `router.max_wasm_mb` (default 150, a placeholder until start-up time is measured against tenant count, which M5 did not do) and names the size. Detectors move out of the router, in a new ADR superseding ADR 0021's decision 1, when either holds: the limit is reached with the detectors tenants need, or start-up p95 passes a target, still to be set from that measurement.

## First installation

1. **Write the config** from `config/example.yaml` into an untracked `config/local.yaml`. Each tenant needs a random `host_label` (`node scripts/gen-host-label.ts`) and its `regions`.
2. **Point DNS at the edges:** `*.<region>.<host_domain>` to that region's edge, and get a certificate for that name for that edge only. `auth.<region>.<host_domain>` is the region's issuer.
3. **Create the keys** and put each service's secrets into a directory of its own ([Secrets](#secrets)). `scripts/gen-keys.ts` shows which keys exist; its values are for development only.
4. **Prepare the databases:** load `apps/ledger/sql/001_schema.sql`, then `002_regional.sql` into each region's database and `003_global.sql` into the global one, as `deploy/local/postgres-reset.sh` does. That script empties the database first, so never run it on one that is in use.
5. **Build once per region:** `npm run build:stack -- config/local.yaml`. Each region's build holds only its own tenants.
6. **Start from the back:** stores and their proxies, global ledger, regional ledger, issuer, gateway, classifier, routers, then the edge.
7. **Give every paying tenant a budget** and schedule the sweep ([operations](operations.md#budgets)). A tenant without a budget is refused.
8. **Check** every router's `/readyz`, then send a request through the edge.

### The edge

- Put the routers on the edge's list with `node scripts/edge-routers.ts <file> <host:port>...`. Write the file with that script also later: the edge notices only a file that is moved into place. Mark a router `<host:port>=draining` before you stop it.
- Give each router its own key-value store file.
- `node scripts/gen-edge.ts` (see its header) writes one region's Envoy configuration. Give the edge its own region's certificate and key only.
- Choose `--max-requests` as under [Sizing](#sizing).
- Only other regions' edges should reach the `--peer-listen` port.
- Envoy reads the certificate at start, so a renewed one needs a new edge: start it beside the old one, move traffic, and let the old one finish its streams (at most 630 s).

### Turn the model check on

1. Run a model server that answers the decision request (`ModelRequest` in `packages/contracts/src/classifier.ts`) on your own network, with request logging off: it receives request text.
2. Deploy a classifier per region with `model_origin`, `model_path`, `assertion_keys` and `region`. Set `classifier.model.checks` (name, the class or category it flags, question, threshold) from labelled data for that model; the example's thresholds are placeholders, and a model's score is not a calibrated probability.
3. Give each router `classifier_origin`, `classifier_kid` and `classifier_key`. Set `router.classifier: { enabled: true, sample_rate: <0 to 1> }` and rebuild the router. With the check on and no key, the router answers `CONFIG_INVALID`.

Each sampled answer ends later by the check's time, at most `classifier_timeout_ms` (500 ms); the first byte is not delayed. Start with a low sample rate and watch `llm_router_model_call_duration_milliseconds`.

## Upgrade

Read the changelog's "Needed when you upgrade" lines first. Then, for each region:

1. Build the new version beside the old one.
2. Start the ledgers, the issuer, the gateway and the classifier with it. Only one process can listen on a port, so each is away for its restart, in the local stack 0.4 to 2.3 s. During the gateway's restart requests are refused 502 and open answers end with an error event; during the ledger's, paid ones 503.
3. Replace one router after another: drain it, start the new one, wait for `/readyz`, put it on the list (ADR 0035). Clients notice nothing. In the local stack:

```sh
scripts/router-node.sh drain 1 && scripts/router-node.sh start 1
scripts/router-node.sh drain 2 && scripts/router-node.sh start 2
```

4. Look at `llm_router_log_events_total` by `reason` before the next region.

If a release changes the time limits between router and ledger, its changelog says which of them goes first, as M10 does: the router before the ledger.

**From v0.9.0:** it has one router, and an edge without a list of routers. This one upgrade therefore restarts the edge, which cuts off the answers open at that moment. Write the list with `scripts/edge-routers.ts`, create the new edge's configuration with `--routers-file` and `--max-requests`, start the new router beside the old one, on a port of its own, then replace the edge. Only now stop the old router and replace the other services.

### Warm the cache after a deploy

A router with an empty cache fetches the keys on its first chat request, so that request waits for the issuer (at most 2 s). Send one request with a valid token ([get a token](local.md#get-a-token), which also sets `$ROUTER_HOST`) through each new router before moving traffic to it, then check its log for `key_cache_refreshed`:

```sh
curl -s -o /dev/null -w '%{http_code}\n' localhost:3000/v1/chat/completions \
  -H "Host: $ROUTER_HOST" -H "authorization: Bearer $TOKEN" \
  -d '{"messages":[{"role":"user","content":"warm-up"}]}'
grep -c key_cache_refreshed .stack/logs/router.log
```

## Go back

Keep the previous build until the new one has run for a day. To go back, do the same with the old build: router by router, then the other services. Where the changelog has the router go first, the ledger goes first on the way back. Going back to v0.9.0 replaces the edge again, with the old build's `gen-edge`. Nothing has to be undone in the stores when the changelog names no change to the databases.

## Secrets

Each service reads its secrets once, when it starts, from a directory of its own (ADR 0032): `scripts/with-secrets.sh <directory> <name>... -- <command>`. No secret is shared by two regions, except the quota store's password while the local stack has one quota store for both. Every file is named after the Spin variable it fills, which is marked `secret = true` in the service's `spin.toml`. In the local stack the directories are `.stack/secrets/<region>/<service>`, written by `npm run gen:dev`.

A service does not start when a file is missing, empty, or readable by everyone on the machine; the message names the file. To fill a directory from a secret store, use what your platform has for that, such as a store's agent that writes templates, a CSI volume or systemd credentials. Three things to get right:

- Give each service only its own directory, and no region the directory of another.
- Files must not be readable by everyone. Kubernetes mounts secrets with mode 0644 unless you set `defaultMode: 0400`.
- Keep the directory in memory (tmpfs) where the platform allows it.

Spin gets the values in its environment, so the user the service runs as, and the machine's administrator, can read them from the running process.

**To change a secret,** replace the file and restart the service. What that does to requests:

| Secret | Read by | Two at a time? | While it changes |
|---|---|---|---|
| `signing_key` | issuer | Yes | Nothing refused, if you follow [these steps](operations.md#rotate-the-signing-key) |
| `assertion_key` and `assertion_keys` | router; gateway | Yes | Nothing refused: new key to the gateway, then to the routers, then remove the old one |
| `classifier_key` and `assertion_keys` | router; classifier | Yes | The same order. A mistake costs flags, never requests |
| `ledger_key`, `global_key`, `caller_keys`, `admin_keys` | router, ledgers, operator | Yes | The same order ([rotate a ledger key](operations.md#rotate-a-ledger-key)) |
| `db_password` | each ledger | No | Paid requests are 503 `BUDGET_UNAVAILABLE` in that region from the change in PostgreSQL until its ledger has restarted; free tiers go on. For the global ledger: nothing, unless a region's slice of a budget runs out in that time |
| `quota_store_password` | router | The proxy can accept two (`downstream_auth_passwords`) | Nothing refused if the proxy accepts both for a while. Otherwise limits are not enforced and Flex and Batch are 503 `QUOTA_UNAVAILABLE` until the routers have restarted |
| `tier_frontier_key` and other provider keys | gateway | If the provider lets two keys be valid | Nothing refused if the old key stays valid until every gateway has restarted. If not, see [a revoked provider key](incidents.md#a-revoked-provider-key) |
