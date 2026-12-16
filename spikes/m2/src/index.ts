// Spike: one request runs the whole M2 auth path (router side and gateway side) so its cost can be measured.
import { onFetch } from "@llm-router/spin-support/fetch-event";
import * as Kv from "@spinframework/spin-kv";

const enc = new TextEncoder();
const dec = new TextDecoder();
const HMAC_KEY = new Uint8Array(32).fill(7);

function b64url(s: string): Uint8Array<ArrayBuffer> {
  const b = atob(s.replace(/-/g, "+").replace(/_/g, "/") + "==".slice(0, (4 - (s.length % 4)) % 4));
  return Uint8Array.from(b, (c) => c.charCodeAt(0));
}
function toB64url(buf: ArrayBuffer): string {
  return btoa(String.fromCharCode(...new Uint8Array(buf)))
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
}
type Jwk = { kid: string; kty: string; crv: string; x: string };

onFetch(async (req: Request) => {
  const path = new URL(req.url).pathname;
  if (path === "/seed") {
    Kv.open("auth-keys").set("jwks", await req.text());
    return new Response("ok");
  }
  const body = new Uint8Array(await req.arrayBuffer());
  if (path === "/noop") return new Response("ok");
  if (path !== "/auth") return new Response("not found", { status: 404 });

  const t0 = performance.now();
  // Router: token from the header, keys from the store.
  const token = (req.headers.get("authorization") ?? "").slice("Bearer ".length);
  const [h, p, s] = token.split(".");
  const header = JSON.parse(dec.decode(b64url(h!))) as { alg: string; kid: string };
  if (header.alg !== "EdDSA") return new Response("alg", { status: 401 });
  const cached = Kv.open("auth-keys").get("jwks");
  if (!cached) return new Response("no keys", { status: 503 });
  const jwks = JSON.parse(dec.decode(cached)) as { keys: Jwk[] };
  const jwk = jwks.keys.find((k) => k.kid === header.kid);
  if (!jwk) return new Response("kid", { status: 401 });
  const key = await crypto.subtle.importKey("jwk", jwk, { name: "Ed25519" }, false, ["verify"]);
  const ok = await crypto.subtle.verify(
    { name: "Ed25519" },
    key,
    b64url(s!),
    enc.encode(`${h}.${p}`),
  );
  if (!ok) return new Response("sig", { status: 401 });
  const claims = JSON.parse(dec.decode(b64url(p!))) as { exp: number };
  if (claims.exp * 1000 < Date.now()) return new Response("exp", { status: 401 });
  // Router: assertion over the body hash.
  const bodyHash = toB64url(await crypto.subtle.digest("SHA-256", body));
  const signKey = await crypto.subtle.importKey(
    "raw",
    HMAC_KEY,
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const input = enc.encode(
    `v1\nPOST\n/v1/tiers/small/chat/completions\nreq-12345678\n${Math.floor(Date.now() / 1000)}\ngateway\nregion-a\n${bodyHash}`,
  );
  const sig = await crypto.subtle.sign("HMAC", signKey, input);
  const tRouter = performance.now() - t0;
  // Gateway: hash the body again and verify the assertion.
  const t1 = performance.now();
  const bodyHash2 = toB64url(await crypto.subtle.digest("SHA-256", body));
  const verifyKey = await crypto.subtle.importKey(
    "raw",
    HMAC_KEY,
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["verify"],
  );
  const good =
    bodyHash2 === bodyHash && (await crypto.subtle.verify("HMAC", verifyKey, sig, input));
  const tGateway = performance.now() - t1;
  return new Response(JSON.stringify({ good, routerMs: tRouter, gatewayMs: tGateway }), {
    headers: { "content-type": "application/json" },
  });
});
