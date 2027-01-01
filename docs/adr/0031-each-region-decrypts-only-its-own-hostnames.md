# ADR 0031: Each region decrypts only its own hostnames

Status: Accepted
Date: 2027-01-01

## Context

ADR 0004 makes residency a matter of where keys are, and left open how hostnames look, what an edge does with another region's connection, and how an answer gets back. The options and measurements are in the M9 plan (`docs/plans/2027-01-01-m9-residency.md`, D1 to D3, D5, D8 to D13).

## Decision

1. **Hostnames.** A tenant's name is `<host_label>.<region>.<domain>`, one per region that serves it. The label is random (`t-` and 12 hex digits), because the network can read it. `auth.<region>.<domain>` is the region's issuer. Labels are in the config; the domain is a deploy variable.
2. **Edge.** Envoy in front of each region's router holds the certificate key of its own region only. It closes a connection for another region. A region can be set to `forward` instead: the edge then passes the bytes on, still encrypted, and the answer returns the same way.
3. **Router.** It answers 421 `MISDIRECTED_REQUEST` when the name is not of its region, or, once the token is accepted, not the tenant's.
4. **Nothing shared.** Each region has its own issuer, signing keys, keys between services, stores, logs and traces. Its builds hold only its own tenants and clients. Only the global budget ledger is shared; it sees region, tenant id, month and amounts.
5. **Providers.** Each tier and the classifier's model server declare the regions they run in, and a build for any other region is refused. The gateway sends a provider the prompt in plain text, so this is where the router's guarantee ends. The declaration is the operator's: no test can show where a provider runs.
6. **No retry in another region.** When a region is down, its tenants are down there.

## Rejected

- Forwarding by default. With these hostnames a wrong arrival is a DNS mistake, and forwarding hides it while the other region sees the server name, the client's address, sizes and times.
- Hostnames without the region: every edge would need the full list of tenants, and every tenant a certificate.
- Encrypted Client Hello (ADR 0004): Envoy cannot accept it yet. Without it the network can read the label and the region, not the content. Look again when Envoy supports it.
- One issuer for all regions: one stolen key would open every region.

## Consequences

Moving a tenant to another region changes its address. Until a DNS mistake is corrected, the requests it misdirects fail. An operator who declares a provider's region wrongly breaks residency, and nothing here notices.
