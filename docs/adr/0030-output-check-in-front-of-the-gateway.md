# ADR 0030: Answers are checked for credentials by a component in front of the gateway

Status: Accepted
Date: 2026-12-31

## Context

A model can repeat a credential it has seen in a prompt or in its training data. Such a value must not reach the client, also when it is split over many chunks, and a fault in the router must not be able to switch the check off. ADR 0003 names output DLP (data loss prevention) as a separate service. The options and the measurements are in the M8 plan (`docs/plans/2026-12-30-m8-output-dlp.md`, D1 to D8).

## Decision

1. **Place.** The check is its own Wasm component in the gateway's Spin app and that app's only public entrance. The gateway component has a private route, which only the check can call, in memory. The check has no variables, no keys and one allowed host: the gateway component. It passes the request on unchanged, signature included (ADR 0016).
2. **Action.** A credential is replaced with `[credential removed]` and the answer goes on.
3. **Scope.** A fixed list of formats that have a recognisable prefix or header (`packages/output-check/src/formats.ts`). Personal data and payment cards are not covered.
4. **No switch.** The check is the same for every tenant and nobody can turn it off per request, because a switch sent by the router would let a router fault turn it off.
5. **Streams.** Text that could still become a credential is held, at most 256 characters, and everything before it is sent at once.
6. **Failure.** If the check fails, nothing unchecked is sent. The router treats that as a gateway fault: no retry, and nothing counted against the tier.

## Rejected

- **A separate app:** about the same cost in the plan's rough measurement, plus one more deployment and one more signing key. Worth it if another team runs the check.
- **A library inside the gateway:** almost free, and a router fault still could not avoid it, but a gateway fault could, and provider text would be scanned next to the provider keys. The detection is a library, so this stays a small change if the cost proves too high.
- **Ending the stream on a match:** one example key would lose an answer the client pays for.

## Consequences

- About 10 MB more memory for each open request, and a few milliseconds more to the first byte, which must fit in ADR 0029's targets.
- It stops accidents, not a determined user: passwords, secrets without a known shape and credentials the model was asked to disguise get through.
- A coding assistant cannot repeat a user's own key back.
- A new credential format needs a code change and a deploy.
