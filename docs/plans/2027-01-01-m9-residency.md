# M9: residency — implementation plan

Status: draft, waiting for the owner's decisions D1 to D6.

For implementers: work task by task, in order; each step is a checkbox. Do not start a task until the previous one is merged. The Global constraints below and those of the M1 to M8 plans apply to every task.

**Goal:** a tenant's prompts and answers can be read only in the tenant's own region, because the keys that open them exist only there. A connection that arrives in the wrong region is passed on still encrypted, or refused. (Residency: the rule that data stays in a region.)

**Architecture:** each region gets an edge in front of its router: Envoy, which the local stack already runs for Redis and PostgreSQL. The edge reads the region from the unencrypted server name at the start of a TLS connection. For its own region it holds the certificate key and decrypts; for another region it has no key and passes the bytes on. Behind the edge every region has its own router, gateway, ledger, quota store, issuer, secrets and logs. Only the global budget ledger is shared, and it sees amounts, not text.

```mermaid
flowchart LR
  C[client] -->|TLS, name in region A| EB[edge B<br/>no key for A]
  EB -->|same bytes, still encrypted| EA[edge A<br/>key for A]
  C -->|TLS, name in region A| EA
  subgraph A [region A]
    EA --> RA[router A] --> GA[gateway A]
    IA[issuer A]
  end
  subgraph B [region B]
    EB --> RB[router B] --> GB[gateway B]
    IB[issuer B]
  end
  RA -.->|amounts only| L[global ledger]
  RB -.->|amounts only| L
```

**Tech stack:** as M8. One new container image if D6 is (a): OpenBao.

**Spec:** `docs/roadmap.md` (M9 row and the seven gates); ADRs 0004, 0005, 0009, 0014, 0015, 0017 and 0019. Task 1 records D1 to D6 in new ADRs.

## What is there today

Tokens carry a region and a router refuses those of another region. Calls between services are signed for one region. Each region has its own ledger. Missing: TLS and hostnames; the local stack's two regions share the quota store, the issuer, the signing-key cache, the PostgreSQL server and the telemetry collector; every build of the router holds the settings of all tenants; and every secret is an environment variable, also the issuer's signing key, which ADR 0005 wants in a key management service.

## What was checked first

A throwaway setup on a small cloud machine, with the Envoy image and Spin version the repository pins.

| Question | Finding | Used in |
|---|---|---|
| Can an edge pass on a connection it cannot read? | Yes. An edge holding only region B's certificate passed a request for a region A name to edge A, and the client saw A's certificate and answer. Edge B counted one passed-on connection and no HTTP request | D1 |
| What happens to an unknown region, or to plain HTTP? | The edge closes the connection | D1 |
| Does the edge compare the `Host` header with the TLS name? | **No.** A request over region A's TLS name with a region B `Host` header reached A's router. The router has to check it | D2, Task 2 |
| What does the edge cost? | On an open connection, about 1 ms: median 22.0 and 24.5 ms without it, 22.8 and 25.4 with it, and the same through the wrong edge (two runs of 100 free requests, one at a time). Opening a connection was not measured, and both edges ran on one machine, so there was no distance between regions | SLO |
| Can Envoy open Encrypted Client Hello? | No; it is an [open request](https://github.com/envoyproxy/envoy/issues/44165). [NGINX can since 1.29.4](https://blog.nginx.org/blog/encrypted-client-hello-comes-to-nginx) | D3 |
| Can Spin read secrets from a store itself? | Yes, [Vault, OpenBao and Azure Key Vault](https://spinframework.dev/v4/dynamic-configuration), but **not on the request path**: [it keeps nothing](https://github.com/spinframework/spin/blob/v4.3.1/crates/variables-vault/src/lib.rs). With the router's settings in a stand-in store that answers in 1 ms, one request made 68 store calls on 68 new connections, and the median went from 23 to 198 ms. An unreachable store would also fail every request | D4 |
| Can a key management service sign our tokens? | Yes: [AWS KMS](https://aws.amazon.com/about-aws/whats-new/2025/11/aws-kms-edwards-curve-digital-signature-algorithm), [Google Cloud KMS](https://docs.cloud.google.com/kms/docs/algorithms) and [OpenBao's transit engine](https://openbao.org/docs/api/secret/transit/) offer Ed25519. From their documentation; not tried | D6 |

## Decisions

| # | Decision | Rule | Owner |
|---|---|---|---|
| D1 | A connection arrives in the wrong region | **Recommended (a): pass it on still encrypted, and send the answer back the same way.** The client works wherever its DNS sends it, and the passing edge sees only the server name, sizes and times. This settles the return path that ADR 0004 left open: an edge that passes bytes on has no other way back. The encrypted bytes do travel through the other region. (b) Close the connection: nothing passes through, but a DNS mistake becomes an outage. Under (a), a region can still be set to close instead. | **owner** |
| D2 | Hostnames | **Recommended (a): `<label>.<region>.<domain>`, such as `t-7f3a.region-a.example.com`.** One wildcard certificate per region, and an edge needs no list of tenants to know where a name belongs. The label is set per tenant and need not reveal who it is. A tenant that may use two regions has a name in each. Cost: moving a tenant changes its address. (b) `<label>.<domain>` without the region: addresses never change, but every edge needs the full list, and each tenant its own certificate. | **owner** |
| D3 | Encrypted Client Hello, which hides the server name from the network | **Recommended (a): leave it out and say so in a new ADR**, because ADR 0004 names it. Residency does not depend on it: without it a listener on the network learns the label and the region, not the content. Look again when Envoy supports it. (b) Use NGINX as the edge: a second proxy product to run, for the hidden name. | **owner** |
| D4 | Where services get their secrets | **Recommended (a): read once, when a service starts, from a directory of files, one file per secret**, which the start script hands to Spin. Every secret store and platform can fill such a directory, so the choice of store stays with the operator. Changing a secret needs a restart; the two-key windows we already have cover that. (b) Spin's own store support: ruled out by the measurement above. | **owner** |
| D5 | One issuer or one per region | **Recommended (a): one per region, each with its own signing key.** Routers trust only their own region's keys, so a stolen key of region B cannot make a token for region A. Cost: a client that uses two regions fetches a token in each. (b) One central issuer, as today: simpler, but one key opens every region. | **owner** |
| D6 | Where the issuer's signing key lives | **Recommended (a): in a key management service that signs without giving the key out**, as ADR 0005 decided. The local stack and CI use OpenBao (a **new third-party image**, needs your approval; the current release is 2.7.4); adapters for cloud services can follow. Costs one call per new token, none per request, and no new tokens while the service is down. (b) Keep the key as a secret file from D4, and supersede that part of ADR 0005: nothing new to run, but whoever reads the issuer's memory or files has the key. | **owner** |
| D7 | Requests are never tried again in another region | A tier's provider belongs to the region's own config. If a region is down, its tenants are down there; a tenant that may use two regions can call the other name itself. Anything else would break residency exactly when nobody is looking. | implementer |
| D8 | What may cross regions | Encrypted connections (D1), and the ledger's grants: region, tenant id, month, amounts. Nothing else. The passing edge logs the target region, sizes and duration, not the server name. | implementer |
| D9 | Name checks in the router | The `Host` name must belong to this region and to the token's tenant; otherwise 421 `MISDIRECTED_REQUEST`, before the quota is touched. `/healthz` is exempt. | implementer |
| D10 | Early data (ADR 0009) | The edge does not accept it. The router also refuses a request with an `Early-Data: 1` header with 425, in case another proxy stands in front. | implementer |
| D11 | Config per region | A build holds only the tenants and clients of its region. Today, every router holds all tenants' detector words, which can be confidential themselves. | implementer |

## Global constraints

- Added p95 at 1 KiB stays within ADR 0029's 40 ms priced and 25 ms free, **measured through the edge** on open connections. The time to open a connection is measured and reported without a target.
- Certificates and keys for tests are made at run time; none is in the repository.
- No region's process has an address, key or password of another region, except the edge's address of the other edge and the regional ledgers' address and key for the global ledger.
- No new image or package besides the one in D6.

## Review focus

1. A name that only looks right: upper case, a trailing dot, a port, two labels, a suffix such as `region-a.example.com.evil.example`.
2. A client that reuses one TLS connection for two hostnames (HTTP/2 does this under one wildcard certificate): D9 must hold per request, not per connection.
3. A very slow or broken start of a connection: the edge closes it, and it does not use up connections others need.
4. The other region down while connections are being passed on: they end, and this region's own traffic is not affected.
5. Two edges that each believe the other owns a name: no endless loop.

## Tasks

### Task 1: Contracts, config, ADRs

**Files:** `packages/contracts/src/{config,codes}.ts`, `packages/contracts/openapi/router.yaml`, `config/example.yaml`, `scripts/gen-config.ts`, `docs/adr/0031-*.md` (edge, hostnames, return path), `0032-*.md` (secrets and signing keys).
**Produces:** `regions` in the config (name, domain, `wrong_region: forward | close`); `host_label` and `regions` per tenant; codes `MISDIRECTED_REQUEST` (421) and `EARLY_DATA_REFUSED` (425); `npm run gen:config -- --region <name>`.

- [ ] **Step 1:** Failing tests: a label used twice, a label that is not one DNS label, a tenant in an unknown region and a client in a region its tenant does not have are all refused. A build for region A contains no tenant, client or detector that is only in B.
- [ ] **Step 2:** Implement; write the ADRs; note in ADRs 0004, 0005 and 0015 what the new ones supersede.

### Task 2: Name and early-data checks in the router

**Files:** `apps/router/src/{host,handler}.ts`.
**Produces:** `checkHost(host: string | null, region: RegionNames): { tenant: string } | undefined`.

- [ ] **Step 1:** Failing tests: Review focus 1 and 2; another tenant's label with a valid token is 421 and uses no quota; `Early-Data: 1` is 425; the log has the reason and not the name.
- [ ] **Step 2:** Implement.

### Task 3: The edge

**Files:** `scripts/gen-edge.ts`, `deploy/local/compose.yaml`, `scripts/gen-keys.ts` (test authority and certificates), `tests/edge/`.

- [ ] **Step 1:** Failing tests against two real edges: own region decrypted; other region passed on, and the client sees the other region's certificate; `wrong_region: close`, an unknown region and plain HTTP closed; no early data offered; Review focus 3 to 5; a streamed answer arrives piece by piece.
- [ ] **Step 2:** Implement, with limits on connections and on the time a connection may take to start.

### Task 4: Two separate regions in the local stack

**Files:** `scripts/{stack-up,stack-env,ledger}.sh`, `deploy/local/`, `apps/issuer`.

- [ ] **Step 1:** Failing test: region B's processes, by their settings and files, hold nothing of region A beyond the Global constraints.
- [ ] **Step 2:** Give each region its own quota store, PostgreSQL server, issuer and keys, key cache and collector. The load scripts keep using region A.

### Task 5: Secrets from files

**Files:** `scripts/with-secrets.sh`, `scripts/stack-up.sh`, `docs/runbooks/local.md`.

- [ ] **Step 1:** Failing tests: a missing, empty or world-readable secret file stops the start and names the file, never the value; no secret appears in a process's arguments.
- [ ] **Step 2:** Implement; runbook: how to fill the directory from a secret store, and how to change each secret without refusing requests.

### Task 6: The issuer signs through a key service (only if D6 is (a))

**Files:** `apps/issuer/src/{signer,handler}.ts`, `apps/issuer/spin.toml`, `deploy/local/compose.yaml`.
**Produces:** `type TokenSigner = { kid: string; sign(bytes: Uint8Array): Promise<Uint8Array> }`, with a local-key and a transit version.

- [ ] **Step 1:** Failing tests: a token signed by the service verifies in the router; service down, slow or refusing gives 503 and no token; the issuer checks each signature against the public key before it sends the token; the key cannot be exported.
- [ ] **Step 2:** Implement; rotation in the runbook.

### Task 7: Exit proof, load, gates, release

- [ ] **Step 1: Exit proof**, end to end: (a) a request for region A sent to edge B is answered by A; a marker in the prompt and one in the answer appear in no log, trace, metric, store or captured traffic of region B; (b) with `close` the same request is refused; (c) a token of region B, and a token signed with B's key that claims region A, are refused in A; (d) region B stopped entirely: A serves on.
- [ ] **Step 2:** Load on the test machine (needs the owner's go-ahead): with and without the edge, and through the wrong edge. Results in `docs/results/m9-baseline.md`.
- [ ] **Step 3:** Gate table; changelog; README; the owner releases `v0.9.0`.

## Gate check for M9

| Gate | Evidence planned |
|---|---|
| Contract | The new codes in the OpenAPI file, with contract tests; ADRs 0031 and 0032 |
| SLO under load | Task 7, against ADR 0029's targets, through the edge |
| Failure mode proven | Tasks 3 and 7: other region down, key service down, slow clients |
| Observability | Metrics per edge: connections decrypted, passed on and closed; 421 and 425 by reason; one collector per region |
| Tests in CI | Tasks 1 to 7 |
| Least privilege | Task 4's test; secrets from files; the signing key never leaves its service (D6 (a)) |
| Versioned deploy, runbook | Runbooks for certificates, secrets and a region that is down; breaking config changes in the changelog |

## Not in this milestone

Real DNS and public certificates; cloud deployments; a shared address for all regions; adapters for cloud key services; hiding which region a client talks to; legal questions about what counts as leaving a region.
