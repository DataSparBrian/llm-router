# M2 spike (throwaway, deleted before merge)

Measures the per-request cost of the M2 auth path in Spin: key-value read, Ed25519 token verify, router HMAC sign, gateway HMAC verify and two SHA-256 body hashes. Results in `docs/results/m2-spike.md`.

```sh
(cd spikes/m2 && node build.js)
node spikes/m2/make-token.ts > .stack/spike-token.json   # key pair, token, JWKS
spin up -f spikes/m2 --runtime-config-file spikes/m2/runtime-config.toml --listen 127.0.0.1:3600
node spikes/m2/measure.ts http://127.0.0.1:3600 .stack/spike-token.json
```
