# Architecture

How llm-router is built and why, in about ten minutes of reading. Each choice links to the decision record (ADR) that explains it. To see it work, run [the demo](../README.md#see-it-work).

## The problem

A company that lets many teams use many language models has the same questions for every request. Who is asking? May this text go to that model, and in which country? Who pays, and is there money left? What if the provider is down? What did we send where?

Answered in every application, these rules drift apart. llm-router answers them once, in front of all models: clients call one endpoint in the OpenAI format, and the router decides, explains and accounts for each request.

Three promises come before everything else:

1. **Text stays in its region.** Only the tenant's own region can decrypt its requests.
2. **Restricted text never reaches a model it may not reach.** When in doubt, the router treats text as restricted.
3. **Nobody spends more than they have.** The money is reserved before the model is called.

## One request from start to end

```mermaid
sequenceDiagram
  participant C as Client
  participant E as Edge
  participant R as Router
  participant Q as Quota store
  participant L as Budget ledger
  participant G as Gateway and output check
  participant P as Provider
  C->>E: HTTPS to its own hostname, with a token
  E->>R: decrypted, same machine or region
  Note over R: check the token, without a call
  R->>Q: may this tenant send now?
  Note over R: screen the text, rank the allowed tiers
  R->>Q: is there room on the tier?
  R->>L: reserve the worst-case cost
  R->>G: the request, signed
  G->>P: in the provider's own format
  P-->>G: answer, piece by piece
  G-->>R: credentials removed
  R-->>C: answer, piece by piece
  R->>L: settle the actual cost
  R->>Q: free the place
```

A client first gets a token from its region's issuer and keeps it for 15 minutes. Routers check it with a cached public key, so the issuer is not part of each request ([ADR 0005](adr/0005-signed-short-lived-tokens-verified-locally.md), [0017](adr/0017-signing-keys-cached-in-key-value-store.md)).

## Five phases, one decision

```mermaid
flowchart LR
  G[Gate<br/>who, how much] --> L[Lookups<br/>tenant] --> J[Judge<br/>what is in the text] --> D[Decide<br/>which tier] --> S[Serve<br/>reserve, call, settle]
```

Before Decide, a phase can only take options away. Decide ranks what is left. That order is the reason a clever ranking can never break a rule: a forbidden tier is no longer on the list ([ADR 0023](adr/0023-funnel-health-and-capacity.md)).

- **Gate** checks the token and the tenant's limits. Five lanes, from Reserved to Batch, say who is refused first when the site is full ([ADR 0011](adr/0011-lanes-are-token-scoped-entitlements.md), [0018](adr/0018-quota-state-in-regional-redis.md)).
- **Judge** runs the tenant's own detectors, keyword lists and bounded patterns, inside the router. The data class they find decides which tiers are allowed ([ADR 0020](adr/0020-data-class-from-tenant-detectors.md), [0021](adr/0021-detectors-in-the-router-model-beside-the-call.md)).
- **Decide** sends simple requests to the cheapest allowed tier and complex ones to the most capable, or follows the tenant's own order. It skips tiers that are down or full and keeps a session on its tier ([ADR 0024](adr/0024-policy-pins-and-floor.md)).
- **Serve** reserves the cost, calls the provider and streams the answer. If a provider fails before the answer begins, another call is made, at most three in all ([ADR 0026](adr/0026-the-router-retries-and-who-pays.md)).

Every decision is one log line that names each tier and why it was or was not chosen. No log, metric or trace holds text of a request or an answer.

## Regions and who trusts whom

```mermaid
flowchart TB
  subgraph A[Region A]
    EA[Edge A<br/>key for A's names only] --> RA[Routers] --> GA[Gateway<br/>provider credentials]
    RA --> SA[(Quotas, ledger, logs)]
  end
  subgraph B[Region B]
    EB[Edge B<br/>key for B's names only] --> RB[Router] --> GB[Gateway<br/>provider credentials]
    RB --> SB[(Quotas, ledger, logs)]
  end
  SA -- tenant id, month, amounts --> GL[Global ledger]
  SB -- tenant id, month, amounts --> GL
```

Each tenant has a hostname per region. An edge holds the certificate key of its own region only, so a request that arrives in the wrong region cannot be read there: the connection is closed, or passed on still encrypted ([ADR 0031](adr/0031-each-region-decrypts-only-its-own-hostnames.md)).

Inside a region, each part can do only its own job. The router holds no provider credentials. The gateway accepts only requests the router signed ([ADR 0016](adr/0016-router-to-gateway-hmac-assertion.md)). A separate component checks each answer for credentials, so a mistake in the router cannot skip it ([ADR 0030](adr/0030-output-check-in-front-of-the-gateway.md)). Each service reads its secrets from a directory of its own ([ADR 0032](adr/0032-secrets-from-files-key-service-later.md)).

## Money

Before a call, the router reserves the most the request can cost. Afterwards it settles what the provider counted. Two requests can therefore never spend the same money ([ADR 0006](adr/0006-reserve-then-settle-budgets.md)).

A tenant's budget is global, but asking a global service for every request would be slow and would make one outage everybody's. So each region holds a slice of the budget and asks for another only when it runs short ([ADR 0019](adr/0019-budget-ledger-in-postgres-with-regional-leases.md)).

If a router dies between the two steps, the reservation is charged in full after a while. That errs against the tenant by one request, and never lets money vanish.

## When a part fails

| Part that fails | What clients notice | Why this way |
|---|---|---|
| Provider | Nothing, if another allowed tier exists; otherwise a refusal with a reason | Another call only before the first word, so nobody gets two halves of two answers ([ADR 0008](adr/0008-retry-only-before-the-first-token.md)) |
| Quota store | The two lowest lanes and requests with a repeat key are refused | Availability first; money is still guarded by the ledger |
| Regional ledger | Paid tiers are refused, free ones work | No reservation, no spending |
| Global ledger | Only tenants whose slice is used up are refused | The regions hold slices ([ADR 0033](adr/0033-a-failed-grant-is-not-the-regional-ledgers-failure.md)) |
| Issuer | Nothing, until tokens run out | Keys are cached |
| Classifier, telemetry | Nothing | Neither decides anything |
| One router of several | The answers it had open are cut off | Others take over at once ([ADR 0035](adr/0035-several-routers-behind-one-edge.md)) |
| Gateway | Every request in the region is refused until it is back | One per region here |
| A whole region | Its tenants are down; the other region notices nothing | Serving them elsewhere would break the first promise |

Each row is tested: `scripts/chaos.sh` breaks the part under load, compares what clients saw with what was promised, and then audits money, places, data classes, answers, regions and logs against independent records ([runbook](runbooks/local.md#faults-under-load)).

## Measured

On one dedicated test machine with a fake provider, 1 KiB prompts and 50 requests a second, the router adds at the 95th percentile, through the edge ([results](results/m9-baseline.md)):

| Tier | Added time to first byte | Target |
|---|---|---|
| Priced, with a budget reservation | 27.1 to 27.3 ms | 40 ms |
| Free | 16.5 to 16.6 ms | 25 ms |

The network between machines or regions is not in these figures.

## Known limits

- **Two regions were simulated on one machine.** Real networks, DNS, public certificates and cloud deployments were not tried.
- **The guarantee ends at the provider.** It gets the prompt in plain text. The operator declares in which region a provider runs; the router only enforces the declaration.
- **Detectors find what they are told to find.** Text that matches nothing gets the tenant's baseline class.
- **Complexity is a rough score** from the request's shape, such as its length and code blocks. It has not been checked against real traffic.
- **The output check knows credential formats with a fixed prefix.** It does not find passwords, personal data, or a key the model was asked to disguise.
- **Detectors are compiled into the router,** and a tenant with the largest set adds about 46 MB, so a router holds about two of those.
- **Spin 4.3.1 does not tell an app that a client has left,** so such a request runs to its end and is paid for.
- **Each region has one quota store and one ledger database here.** Switching to a second one was not rehearsed.

## Left out on purpose

| Left out | Why |
|---|---|
| A cache of similar answers | One tenant's answer could reach another, and "similar" is not "same" ([ADR 0010](adr/0010-no-semantic-response-cache.md)) |
| Serving a tenant from another region in an outage | It would break residency ([ADR 0031](adr/0031-each-region-decrypts-only-its-own-hostnames.md)) |
| A model that judges text before routing | It would add its time to every request. It can run after the answer and raise flags for review ([ADR 0022](adr/0022-model-check-after-the-answer.md)) |
| TLS early data | A recorded request could be sent again ([ADR 0009](adr/0009-no-tls-early-data-for-inference.md)) |
| A key management service | Secrets come from files for now; the service comes after M10 ([ADR 0032](adr/0032-secrets-from-files-key-service-later.md)) |
