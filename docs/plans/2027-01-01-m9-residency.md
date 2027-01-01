# M9: residency — implementation plan

Approved by the owner 2027-01-01, with the recommended option (a) for each of the owner decisions D1 to D6, after an independent review.

For implementers: work task by task, in order; each step is a checkbox. Do not start a task until the previous one is merged. The Global constraints below and those of the M1 to M8 plans apply to every task.

**Goal:** a tenant's prompts and answers can be read only in the tenant's own region, because the keys that open them exist only there. A connection that arrives in the wrong region is refused, or passed on still encrypted. (Residency: the rule that data stays in a region.)

**Where the goal ends:** at the provider. The gateway has to send the prompt to a model in plain text. M9 makes sure a region only uses providers declared for that region; what the provider does with the text is its contract, not this router.

**Architecture:** each region gets an edge in front of its router: Envoy, which the local stack already runs for Redis and PostgreSQL. The edge reads the region from the unencrypted server name at the start of a TLS connection. For its own region it holds the certificate key and decrypts; for another region it has no key, and closes the connection or passes the bytes on. Behind the edge every region has its own router, gateway, ledger, quota store, issuer, secrets and logs. Only the global budget ledger is shared. It belongs to no region, and it sees tenant ids and amounts, not text.

```mermaid
flowchart LR
  C[client] -->|TLS, name in region A| EA[edge A<br/>key for A]
  C -.->|same name, sent to B by mistake| EB[edge B<br/>no key for A]
  EB -.->|closed, or the same bytes passed on| EA
  subgraph A [region A]
    EA --> RA[router A] --> GA[gateway A]
    IA[issuer A]
  end
  subgraph B [region B]
    EB --> RB[router B] --> GB[gateway B]
    IB[issuer B]
  end
  RA -.->|amounts| LA[ledger A] -.->|amounts| L[global ledger<br/>in no region]
  RB -.->|amounts| LB[ledger B] -.->|amounts| L
```

**Tech stack:** as M8. No new image or package, unless D6 is (b).

**Spec:** `docs/roadmap.md` (M9 row and the seven gates); ADRs 0004, 0005, 0009, 0014, 0015, 0017 and 0019. Task 1 records D1 to D6 in new ADRs.

## What is there today

Tokens carry a region and a router refuses those of another region. Calls between services are signed for one region. Each region has its own ledger. Missing: TLS and hostnames; the local stack's two regions share the quota store, the issuer, the signing-key cache, the PostgreSQL server, the collector, the trace store and the mock provider; **they also share every key that signs calls between services**, so a router taken over in region B could sign a call that region A's gateway accepts; the global ledger believes the region named in the request; every build of the router holds the settings of all tenants; and every secret is an environment variable, also the issuer's signing key, which ADR 0005 wants in a key management service.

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
| D1 | A connection arrives in the wrong region | **Recommended (a): close it, and let a region be set to pass connections on instead.** With D2 (a) a name leads only to its own region, so a wrong arrival is always a DNS mistake, and it should be seen, not hidden. Cost: such a mistake is an outage until it is corrected. (b) The other way round: pass it on by default. The client notices nothing, but the other region sees the server name, the client's address, sizes and times, and its edge relays traffic for anyone. In both, both ways are built and tested, and a passed-on answer returns the way it came, still encrypted: the return path ADR 0004 left open. | **owner** |
| D2 | Hostnames | **Recommended (a): `<label>.<region>.<domain>`, such as `t-7f3a09c2d41e.region-a.example.com`.** One wildcard certificate per region, and an edge needs no list of tenants. The label is random and must not reveal the tenant, because the network can read it. A tenant that may use two regions has a name in each. `auth` is reserved for the region's issuer. Cost: moving a tenant changes its address, and clients have that address in their settings, so this is the hardest choice to undo. (b) `<label>.<domain>`: addresses never change, but every edge needs the full list, and each tenant its own certificate. (c) `<region>.<domain>`, with the tenant known only from its token: the simplest, and nothing about the tenant is visible, but it gives up ADR 0004's hostname per tenant. | **owner** |
| D3 | Encrypted Client Hello, which hides the server name from the network | **Recommended (a): leave it out and say so in a new ADR**, because ADR 0004 names it. Residency does not depend on it: without it a listener on the network learns the label and the region, not the content. Look again when Envoy supports it. (b) Use NGINX as the edge: a second proxy product to run, for the hidden name. | **owner** |
| D4 | Where services get their secrets | **Recommended (a): read once, when a service starts, from a directory of files, one file per secret**, which the start script hands to Spin. Every secret store and platform can fill such a directory, so the choice of store stays with the operator. Changing a secret needs a restart. Signing keys have a two-key window for that; the database passwords, the quota store's password and the provider keys do not, so changing those refuses some requests for a moment. (b) Spin's own store support: ruled out by the measurement above. | **owner** |
| D5 | One issuer or one per region | **Recommended (a): one per region, each with its own signing key.** Routers trust only their own region's keys, so a stolen key of region B cannot make a token for region A. Cost: a client that uses two regions fetches a token in each. (b) One central issuer, as today: simpler, but one key opens every region. | **owner** |
| D6 | Where the issuer's signing key lives | ADR 0005 wants it in a key management service that signs without giving the key out. **Recommended (a): do that in a plan of its own after M9, and until then keep the key as a secret file from D4**, recorded in ADR 0032. A stolen signing key lets someone call as a tenant of that region; it opens no prompt or answer. So it matters, but residency does not depend on it. (b) Do it in M9, with OpenBao in the local stack and CI: a **new third-party image**, a service that must be up to issue tokens, and its own access token to protect. | **owner** |
| D7 | Requests are never tried again in another region | A tier's provider belongs to the region's own config. If a region is down, its tenants are down there; a tenant that may use two regions can call the other name itself. Anything else would break residency exactly when nobody is looking. | implementer |
| D8 | What may cross regions | Connections that are passed on (D1), and the ledger's grants: region, tenant id, month, amounts. Nothing else. An edge that closes or passes on a connection logs the target region, sizes and duration, not the server name or the client's address. Each region has its own collector and trace store. | implementer |
| D9 | Name checks in the router | First the region: a `Host` name outside this region is 421 `MISDIRECTED_REQUEST`. The label is compared only after the token is accepted, so nobody can find out labels by trying; a mismatch is also 421. Both come before the quota. `/healthz` is exempt. | implementer |
| D10 | Early data (ADR 0009) | The edge does not accept it. The router also refuses a request with an `Early-Data: 1` header with 425, in case another proxy stands in front. | implementer |
| D11 | Config per region | A build holds only the tenants and clients of its region. Today, every router holds all tenants' detector words, which can be confidential themselves. The domain is a Spin variable, as ADR 0014 wants for hostnames; only the random labels are in the config. | implementer |
| D12 | Providers belong to a region | Each gateway tier and the classifier's model server declare their region, and a build for another region is refused. This is a declaration by the operator; no test can show where a provider really runs. | implementer |
| D13 | Keys between services | Every key that signs a call between services exists per region. The global ledger takes the region from the key that signed the call, not from the request. | implementer |

## Global constraints

- Added p95 at 1 KiB stays within ADR 0029's 40 ms priced and 25 ms free, **measured through the edge** on open connections. The time to open a connection is measured and reported without a target.
- Certificates and keys for tests are made at run time; none is in the repository.
- No region's process has an address, key or password of another region, except the edge's address of the other edge and the regional ledgers' address and key for the global ledger.
- No new image or package, unless D6 is (b).
- An answer may stream for as long as the router allows (600 s). Envoy's own limit is [15 s for a whole response](https://www.envoyproxy.io/docs/envoy/latest/faq/configuration/timeouts), so the edge has to raise it.

## Review focus

1. A name that only looks right: upper case, a trailing dot, a port, two labels, a suffix such as `region-a.example.com.evil.example`.
2. A client that reuses one TLS connection for two hostnames (HTTP/2 does this under one wildcard certificate): D9 must hold per request, not per connection.
3. A very slow or broken start of a connection: the edge closes it, and it does not use up connections others need.
4. The other region down while connections are being passed on: they end, and this region's own traffic is not affected.
5. Two edges that each believe the other owns a name: no endless loop.

## Tasks

### Task 1: Contracts, config, ADRs

**Files:** `packages/contracts/src/{config,codes}.ts`, `packages/contracts/openapi/router.yaml`, `config/example.yaml`, `scripts/gen-config.ts`, `docs/adr/0031-*.md` (edge, hostnames, return path, where the goal ends), `0032-*.md` (secrets and signing keys).
**Produces:** `regions` in the config (name, `wrong_region: close | forward`); `host_label` and `regions` per tenant; `regions` per gateway tier and for the classifier's model (a list, because one source describes every region); codes `MISDIRECTED_REQUEST` (421) and `EARLY_DATA_REFUSED` (425); `npm run gen:config -- --region <name>`.

- [x] **Step 1:** Failing tests. Refused: a label used twice, a label that is not `t-` and 12 hex digits (so never `auth` or a tenant's name), a tenant in an unknown region, a client whose tenant has no label in the client's region, a tier or model of another region. A build for region A contains no tenant, client or detector that is only in B.
- [x] **Step 2:** Implement; write the ADRs; note in ADRs 0004, 0005, 0014 and 0015 what the new ones supersede.

### Task 2: Name and early-data checks in the router

**Files:** `apps/router/src/{host,handler}.ts`, `tests/integration/stack.ts`, the load scripts.
**Produces:** `regionLabel(url: string, regionDomain: string): string | undefined`, the label if the name belongs to this region.

- [x] **Step 1:** Find out how the router sees the name under Spin, and whether another header can change it. **Answer (Spin 4.3.1):** only in `request.url`, which holds the `Host` header (HTTP/1.1) or the `:authority` (HTTP/2); `headers.get("host")` is null. `X-Forwarded-Host`, `Forwarded` and a `spin-full-url` sent by the client do not change it, but a client can add to the `spin-full-url` header itself, so the router does not read that. With two `Host` headers, Spin uses the first. A trailing dot stays and is refused.
- [x] **Step 2:** Failing tests: Review focus 1 and 2; an unknown label without a token is 401, not 421; another tenant's label with a valid token is 421 and uses no quota; `Early-Data: 1` is 425; the log has the reason and not the name.
- [x] **Step 3:** Implement. Existing tests and load scripts call the router by address; they now send a valid name. The check has no off switch.

### Task 3: The edge

**Files:** `scripts/{gen-edge,gen-certs}.ts`, `deploy/local/compose.yaml`, `scripts/gen-keys.ts` (test authority and certificates), `tests/edge/`.

- [x] **Step 1:** Failing tests against two real edges: own region decrypted; other region closed; with `forward`, passed on, and the client sees the other region's certificate; an unknown region and plain HTTP closed; `auth` reaches the region's issuer; early data refused, tested on the wire because Envoy has no setting for it; the router logs the request id the client sent; Review focus 3 to 5; an answer that streams for more than 15 s arrives whole and piece by piece.
- [x] **Step 2:** Implement, with limits on connections and on the time a connection may take to start. Passed-on connections arrive at a separate port that only decrypts or closes, so nothing can circle.

**As built:** the edge's behaviour is tested against stand-in apps (`npm run test:edge`, its own CI job), and with the router and issuer in `tests/integration/edge.test.ts`. In the local stack region A closes and region B forwards, so both are always running. Both edges use the host's network there, because Spin listens on loopback. Each request gets a new connection to the router, for the reason in `apps/router/runtime-config.toml`. Early data is checked from the session tickets, which allow 0 bytes of it.

### Task 4: Secrets from files

**Files:** `scripts/with-secrets.sh`, `scripts/{stack-up,stack-env,ledger,issuer}.sh`, `docs/runbooks/local.md`.

- [x] **Step 1:** Failing tests: a missing, empty or world-readable secret file stops the start and names the file, never the value; no secret appears in a process's arguments or in the restart files under `.stack/run`, where they are today.
- [x] **Step 2:** Implement, with one directory per region; runbook: how to fill it from a secret store, and for each secret, whether changing it refuses requests and for how long.

**As built:** one directory per region and service (`.stack/secrets/<region>/<service>`), so each service can be given only its own; the file's name is the Spin variable's.

### Task 5: Keys and builds per region

**Files:** `scripts/gen-keys.ts`, `scripts/stack-up.sh`, `apps/*/build.js`, `apps/*/spin.toml`, `apps/ledger/src/{global,handler,settings}.ts`.

- [x] **Step 1:** Failing tests: gateway A refuses a call signed with region B's keys that names region A, and so do the classifier and the ledger; the global ledger refuses a grant for A signed with B's key; A's and B's secret directories have no value in common.
- [x] **Step 2:** Implement, with an issuer per region and a build per region.

**As built:** `scripts/build-regions.sh` builds each region in its own copy of the apps, so `apps/*/build.js` and `spin.toml` did not change. The ledger has no config file and keeps one build. The global ledger's `caller_keys` entries carry the region (`region/kid:key`). Retired signing keys in the config now name their region: without that, region B's issuer would have published region A's old key, and B's routers would have trusted it. The quota store's password is still shared until Task 6.

### Task 6: Stores and telemetry per region

**Files:** `deploy/local/`, `scripts/{stack-up,stack-env,ledger}.sh`.

- [x] **Step 1:** Failing test: region B's processes, by their settings and files, hold nothing of region A beyond the Global constraints.
- [x] **Step 2:** Give each region its own quota store, PostgreSQL server, key cache, collector, trace store and mock provider. The global ledger gets a place and a PostgreSQL server of its own, in no region. The load scripts keep using region A.

**As built:** the three places are three Docker networks in one `compose.yaml`. Each container has the plain name in its own network, so the Envoy and Collector configurations did not change. The global ledger also has a collector and a trace store of its own: its part of a request's trace is no longer shown with the region's, but under the same trace id in its own Jaeger. The key cache became per region in Task 5.

### Task 7: Exit proof, load, gates, release

- [x] **Step 1: Exit proof**, end to end:
  - (a) A request for region A sent to edge B is refused; with `forward`, A answers it.
  - (b) After (a) and after normal traffic in A, region B's logs, traces, metrics, stores and captured traffic hold neither the markers from the prompt and the answer, nor A's tenant id, client id, label or request id, except what D8 allows. With `forward`, the captured traffic may hold the server name. **The same search in region A finds them**, which shows the search works.
  - (c) A token of region B, and a token signed with B's key that claims region A, are refused in A.
  - (d) Region B stopped entirely: A serves on, also a priced request that needs a new grant. Separately, the global ledger stopped: both regions serve priced requests until their grants run out (ADR 0019).

  **As built:** `tests/integration/residency.test.ts` proves (b): `tests/support/capture.py` records all traffic between the stack's processes, and what is recorded is assigned to a region by port. What a region's Redis is sent is in that recording. Metrics hold no such names in either region, so for them the search has no counterpart in region A. The local stack's region A closes and B passes on, so (a)'s refusal is tested from A's edge. (c) is in `regions.test.ts`; (d) is in `ledger.test.ts`, with the new drill `scripts/region-b.sh`.

- [x] **Step 2:** Load on the test machine (needs the owner's go-ahead): with and without the edge, and passed on by the wrong edge. Results in `docs/results/m9-baseline.md`.
- [x] **Step 3:** Gate table; changelog; README; the owner releases `v0.9.0`.

If D6 is (b), a task for the key service comes before Task 7. The issuer's access must then allow signing and reading the public key only: OpenBao lets whoever may change a key's settings [make it exportable](https://openbao.org/docs/api/secret/transit/).

## Gate check for M9

| Gate | Status | Evidence |
|---|---|---|
| Contract | Met | ADRs 0031 and 0032. 421 `MISDIRECTED_REQUEST` and 425 `EARLY_DATA_REFUSED` are in the router's OpenAPI file, and contract tests check the codes |
| SLO | Met | Added p95 at 1 KiB with 64 detectors per tenant, four rounds, through the region's edge: priced 27.13 to 27.25 ms (target 40), free 16.52 to 16.58 (target 25); passed on by the other region's edge, at most 27.32 and 16.88 (`docs/results/m9-baseline.md`). Not measured: opening a connection, real distance between regions, and a key or a tier down through the edge |
| Failure mode | Met | End to end in CI: region B stopped, the global ledger stopped, a connection for the wrong region closed or passed on; on the edge alone, slow clients and connections that never start properly. Under load, passed-on connections |
| Observability | Met | A collector and a trace store per region. The edge logs `wrong_region` and `edge_failure` without the hostname; refusals by reason are in `llm_router_log_events_total`. The edge's own counters are on its admin port only, not in the collector |
| Tests in CI | Met | All eight CI jobs green on #114 and on main after it (`99ca409`): 1,139 unit tests, 45 Spin smoke tests, 41 SQL tests, 70 Redis tests, 18 edge tests and 116 end-to-end tests, including the exit proof. After #113 main was red once: a check in the test scripts asked region B's ledger about a region A tenant (fixed in #114) |
| Least privilege, no secrets | Met | No key shared between regions, each region's builds hold only its own tenants, and the containers of the three places share no network; end-to-end tests check all three. Secrets come from files, one per secret. No new dependency or image; gitleaks clean |
| Versioned deploys | Met once released | Changelog with the breaking config changes, runbook for the edges, certificates, secrets and a stopped region, READMEs and ADRs are up to date; the owner releases `v0.9.0` |

## Not in this milestone

The issuer's key in a key management service (D6 (a)); real DNS and public certificates; cloud deployments; a shared address for all regions; hiding which region a client talks to; legal questions about what counts as leaving a region.
