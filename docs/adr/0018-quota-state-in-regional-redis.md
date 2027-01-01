# ADR 0018: Quota state lives in one Redis per region, reached through a local proxy

Status: Accepted; the limit per node that amendment 1 left to M10 is in ADR 0034
Date: 2026-12-16
Supersedes in part: ADR 0003 (quotas were in-process in the edge router)

## Context

ADR 0003 put quotas in the edge router's process. On Spin that cannot work: every request runs in a new instance, so no counter survives between requests (`docs/results/m1-baseline.md`). The node-local key-value store persists but has no compare-and-swap (ADR 0017), so two instances can both spend the last token. A tenant's limit also has to hold across every router node in a region, not per node.

Spin 4.3.1 sets no timeout on its Redis calls, and the guest cannot set one, so a Redis that hangs would hang the request.

## Decision

1. **Where.** Quota state lives in one Redis per region: a single primary with replicas and automatic failover behind one endpoint (a managed service, or Sentinel with a proxy). Not Cluster mode: the admission script reads a tenant's keys and the site's key together, which Cluster allows only within one hash slot. Redis 7.0 or later.
2. **How it is reached.** Each router node runs a Redis proxy on loopback (Envoy's Redis proxy, `deploy/local/envoy.yaml`). The router connects only to it, with its own password (Spin variable `quota_store_password`). The proxy holds the Redis credentials, pools connections, uses TLS to Redis outside loopback, and ends every command within 250 ms as a reply or an error, so a hung Redis becomes an error the router can count (`docs/results/m3-spike.md`: 251–262 ms in every failure case tried).
3. **One call per request.** Admission is one `EVAL` of a Lua script that, using Redis's own clock (`TIME`), refills and charges the tenant's two token buckets (requests and tokens per minute; each holds 10 seconds' worth of its rate and at least 1) and checks the tenant's and the site's in-flight counts. A request that is admitted is released when it ends with one more call that removes it from both in-flight sets, best effort.
4. **Keys.** `q:<tenant>:rpm` and `q:<tenant>:tpm` (hashes: tokens, updated_at); `q:<tenant>:inflight` and `site:<site>:inflight` (sorted sets of a fresh random id per admission, scored by expiry). Every key has a TTL; expired in-flight entries are removed before counting, so a request that never releases its slot frees it at its hold time.
5. **Least privilege.** The proxy's Redis user may touch only `q:*` and `site:*` and run only `EVAL` and the commands the script and release use. The default user is disabled. No prompt text reaches Redis: the router sends numbers.
6. **Fail open, except configured lanes.** If Redis cannot be reached, `quota_store_unavailable` is logged with its class (`connect`, `slow`, `auth`, `readonly`, `script`, `other`) and the request is admitted without limits, unless its lane is listed in `router.quotas.refuse_on_store_failure` (default Flex and Batch): then it is refused 503 `QUOTA_UNAVAILABLE` with `Retry-After: 2`. Listing every lane makes the router fail closed. Quotas protect capacity; money is protected by the budget ledger (ADR 0006), which fails closed. (Amendment 1.)
7. **Circuit breaker.** Three `connect` or `slow` failures in a row open a breaker kept in a node-local key-value store labelled `breaker`; while it is open, requests skip Redis for 5 s, then one probe decides. An unreadable breaker store counts as closed, so a store fault cannot turn quotas off.

## Consequences

- A regional dependency joins the request path: about 3.4 ms at p95 per request (spike), within the 25 ms router budget. If it fails, each request waits at most the proxy timeout until the breaker opens (three failures in a row; with concurrent requests more than three may be waiting at once), then nothing while the breaker is open.
- During a Redis outage limits are not enforced for lanes that are admitted (Reserved, Priority and Standard by default). Tenants can exceed their rates until it ends; the ledger still caps spending. Outages and defects are logged and counted separately: `auth`, `script` and `other` are bugs, not outages, and do not open the breaker.
- After a failover, buckets may lose recent writes (replication is asynchronous). The error is small and in the tenant's favour; a new primary whose clock is behind is handled by treating elapsed time as zero.
- A second process runs on every router node (the proxy) and must be deployed, monitored and upgraded with it.
- Tenant limits are build-time config (`router.quotas`, `router.tenants`; ADR 0014). Site capacity (`site_max_in_flight`) is a deploy variable set by the operator from the backends' measured capacity.

## Amendment 1 (2026-12-16, owner-approved): refuse low lanes when the store fails

The M3 load test (`docs/results/m3-baseline.md`) showed that overload can itself make quota calls fail. Admitting everything then adds load to an overloaded node: fail open becomes a feedback loop. The load bands cannot prevent it, because they are evaluated inside the same Redis call that fails. Item 6 therefore lets the operator name lanes that must not run without limits; by default Flex and Batch, the lanes a client has agreed may wait. The lane is resolved before the call, so the rule works whatever made the store fail, and listing every lane gives full fail closed with no other change.

Not fixed by this: an abusive tenant in Standard is still admitted without limits during an outage. Spending is capped by the budget ledger (M4); a per-node ingress cap independent of Redis belongs to hardening (M10).
