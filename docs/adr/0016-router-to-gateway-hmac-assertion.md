# ADR 0016: The router signs each request to the gateway with an HMAC assertion

Status: Accepted
Date: 2026-12-15

## Context

The gateway holds the provider keys (ADR 0003). Until M2 it accepted any request that reached it, so network placement was its only protection. It needs to know that a request came from the router and was not changed on the way. Both ends are part of this project, and the M2 spike showed that HMAC-SHA256 and SHA-256 run natively and cheaply in the Spin runtime (`docs/results/m2-spike.md`).

## Decision

The router adds one header to every gateway request:

`x-llm-router-assertion: v1;kid=<id>;ts=<unix seconds>;sig=<base64url>`

`sig` is HMAC-SHA256 over these fields, joined by `\n`:

`v1`, method, path and query, `x-request-id`, `ts`, gateway audience, region, base64url(SHA-256(body))

- Keys are at least 32 random bytes, held as Spin secret variables. The gateway accepts a list of `kid:key` pairs, which allows rotation: add the new key to the gateway, switch the router to it, then remove the old key.
- The gateway accepts `ts` within 60 s of its own clock, in either direction.
- Gateway check order: path and method, then header shape and `ts`, then body read and hash, then HMAC verify with `crypto.subtle.verify` (constant time, never a string compare), then tier lookup. A failed check answers 401 `ASSERTION_INVALID` before the tier is looked up, so an unauthenticated caller learns no tier names.
- Audience and region are part of the signed input, so a key shared by mistake across regions or gateways does not replay between them.

## Alternatives

- Forwarding the client's token to the gateway: the gateway would trust the client's claims rather than the router's decision, and any token holder could call the gateway directly.
- An asymmetric signature or mutual TLS: both remove the shared secret but not the impact of a router compromise, since a compromised router can sign anything either way. Mutual TLS also depends on the platform, which the router does not control.

## Consequences

- An identical request can be replayed to the gateway within 60 s by anyone who captured it. Router-to-gateway traffic is expected to use TLS, and the replayed request costs the provider call it already authorised.
- Router and gateway clocks must agree within 60 s. A larger drift rejects every request; the gateway logs `assertionFailure: clock_skew` so the cause is visible.
- Hashing the body costs about 4 ms per MiB on each side; small for normal requests (spike results).
