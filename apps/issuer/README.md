# Token issuer

Spin app (TypeScript) that gives each client a short-lived signed token for the routers ([ADR 0015](../../docs/adr/0015-token-profile-and-lifetime.md)) and publishes the public keys the routers verify it with. It is the only component that holds the token signing key. It never sees chat traffic.

```mermaid
sequenceDiagram
  participant C as Client
  participant I as Issuer
  participant R as Router
  C->>I: POST /oauth/token (client id and secret)
  I-->>C: access_token (EdDSA, 15 min)
  C->>R: POST /v1/chat/completions, Authorization: Bearer
  R->>I: GET /.well-known/jwks.json (only when its cached copy is old or lacks the kid)
  I-->>R: public keys
  R-->>C: answer, or 401 / 403
```

## Routes

| Route | Meaning |
|---|---|
| `POST /oauth/token` | OAuth 2.0 client credentials (RFC 6749 §4.4). Client id and secret in HTTP Basic; form body `grant_type=client_credentials`, optional `scope` (a subset of the client's scopes). Answer: `access_token`, `token_type: Bearer`, `expires_in`, `scope`, with `Cache-Control: no-store`. Errors use the OAuth error codes (`invalid_client` 401; `invalid_request`, `unsupported_grant_type`, `invalid_scope` 400). |
| `GET /.well-known/jwks.json` | Public keys: the current signing key, `next_public_key` if set, and `previous_public_keys` of its region from the config, each kid once. `Cache-Control: max-age=300`. |
| `GET /healthz` | `{"status":"ok"}` |

The full contract is `packages/contracts/openapi/issuer.yaml`.

## Tokens

Each token carries `iss`, `aud`, `sub` (the client id), `tenant`, `scope`, `region`, `iat`, `exp` and `jti`. The lifetime is `default_lifetime_s` (15 minutes); the issuer cannot be configured above `max_lifetime_s`, and routers refuse any token that lives longer than 60 minutes or whose `region` is not their own. Client secrets are stored only as SHA-256 hashes, and an unknown client costs the same work as a wrong secret.

## Settings

| Spin variable | Default | Meaning |
|---|---|---|
| `signing_key` | required, secret | Private JWK of the current Ed25519 signing key |
| `signing_kid` | required | Its key id, sent in each token's header |
| `next_public_key` | empty | Public JWK of the next signing key, published before it signs anything |

Clients, scopes, tenants, lifetimes and retired public keys are in the `issuer` section of the config, generated into `config/issuer.yaml` by `npm run gen:config` and validated and embedded at build time (ADR 0014). `npm run gen:dev` makes development keys and clients in `.stack/keys`.

## Key rotation

Publish the next key (`next_public_key`), wait until every router has refreshed its cache (`key_cache_fresh_s` plus 30 s), switch `signing_key` to it, and move the old public key to `previous_public_keys` until the longest token lifetime has passed. The runbook has the commands for the local stack ("Rotate the signing key"); the end-to-end tests run the drill on every CI run.

## Latency target

p95 under **50 ms** for `POST /oauth/token` at 20 requests per second, checked by `tests/load/issuer.k6.js` through `scripts/bench.sh`; final since M3 (plan D7). Results: `docs/results/m2-baseline.md` and `docs/results/m3-baseline.md`.
