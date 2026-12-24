import { generateKeyPairSync } from "node:crypto";
import { afterAll, describe, expect, it } from "vitest";
import {
  GATEWAY,
  ISSUER,
  KEY_CACHE_FRESH_S,
  PROMPT_MARKER,
  ROUTER,
  ROUTER_NO_ISSUER,
  chat,
  eventually,
  issuer,
  kidOf,
  logLines,
  requestToken,
  signedToken,
  signingKeyFile,
} from "./stack.ts";

// M2 exit proof (docs/plans/2026-12-15-m2-auth.md, Task 8), against the stack from
// scripts/stack-up.sh. The outage and rotation tests stop and restart the issuer; afterAll puts
// it back to signing with the current key. The trace that spans router and gateway is proved in
// e2e.test.ts, now with a token on every request.
const bearer = (token: string) => ({ authorization: `Bearer ${token}` });
const sleep = (ms: number) => new Promise((done) => setTimeout(done, ms));

async function expectRefused(response: Response, status: number, reason: string) {
  expect(response.status).toBe(status);
  expect(response.headers.get("x-llm-router-reason")).toBe(reason);
  await response.body?.cancel();
}

afterAll(() => {
  issuer("start", "current");
});

describe("tokens at the router", () => {
  it("answers a request with a token from the issuer", async () => {
    const response = await chat(ROUTER, { stream: false }, bearer(await requestToken()));
    expect(response.status).toBe(200);
    await response.body?.cancel();
  });

  it("refuses a token of the right shape signed by an unpublished key, under a published kid", async () => {
    const { privateKey } = generateKeyPairSync("ed25519");
    const forged = await signedToken({
      kid: signingKeyFile("signing.json").kid,
      privateJwk: privateKey.export({ format: "jwk" }),
    });
    const response = await chat(ROUTER, { stream: true }, bearer(forged));
    expect(response.headers.get("www-authenticate")).toContain('error="invalid_token"');
    await expectRefused(response, 401, "TOKEN_INVALID");
  });

  it("refuses a token that expired 120 s ago, signed with the stack's own key", async () => {
    const nowS = Math.floor(Date.now() / 1000);
    const expired = await signedToken(signingKeyFile("signing.json"), {
      iat: nowS - 720,
      exp: nowS - 120,
    });
    await expectRefused(await chat(ROUTER, {}, bearer(expired)), 401, "TOKEN_INVALID");
  });

  it("refuses a token issued to a region-b client at the region-a router", async () => {
    const other = await requestToken("dev-client-b");
    await expectRefused(await chat(ROUTER, {}, bearer(other)), 401, "TOKEN_INVALID");
  });

  it("refuses a direct call to the gateway that the router did not sign", async () => {
    const response = await fetch(`${GATEWAY}/v1/tiers/small/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ messages: [{ role: "user", content: PROMPT_MARKER }] }),
    });
    await expectRefused(response, 401, "ASSERTION_INVALID");
  });

  it("negative control: with an empty key cache and no issuer, chat is 503 with Retry-After", async () => {
    const response = await chat(ROUTER_NO_ISSUER, { stream: true });
    expect(response.headers.get("retry-after")).toBe("2");
    await expectRefused(response, 503, "AUTH_UNAVAILABLE");
  });
});

describe("issuer outage and key rotation", () => {
  it("keeps verifying from the cached keys while the issuer is down, and logs key_cache_stale", async () => {
    const cached = await requestToken();
    // The router refreshes its key copy at most every 30 s, and the stack serves a stale copy for
    // 30 s, so how old the copy is depends on what ran before. Wait for a refresh first, so the
    // copy is new when the issuer stops.
    const since = logLines("router").length;
    const refreshed = await eventually(async () => {
      expect((await chat(ROUTER, {}, bearer(cached))).status).toBe(200);
      return logLines("router")
        .slice(since)
        .some((line) => line.event === "key_cache_refreshed");
    }, 40_000);
    expect(refreshed).toBe(true);
    issuer("stop");
    try {
      const before = logLines("router").length;
      await sleep(KEY_CACHE_FRESH_S * 1000 + 1000);

      const response = await chat(ROUTER, { stream: false }, bearer(cached));
      expect(response.status).toBe(200);
      await response.body?.cancel();
      const events = logLines("router")
        .slice(before)
        .map((line) => line.event);
      expect(events).toContain("key_cache_stale");
    } finally {
      // Restarted even when the test fails, so the files after it are not refused.
      issuer("start", "current");
    }
  }, 75_000);

  it("rotates: publish the next key, wait for the routers to cache it, then sign with it", async () => {
    const current = signingKeyFile("signing.json");
    const next = signingKeyFile("next.json");
    const oldToken = await requestToken();
    expect(kidOf(oldToken)).toBe(current.kid);

    // Step 1: publish. The router learns the key on its next refresh (at most every 30 s, and
    // only once its copy is older than key_cache_fresh_s); a token signed with the next key
    // proves it has.
    issuer("start", "current", "publish-next");
    const early = await signedToken(next);
    const learned = await eventually(async () => {
      const response = await chat(ROUTER, { stream: false }, bearer(early));
      await response.body?.cancel();
      return response.status === 200;
    }, 45_000);
    expect(learned, "router cached the next key").toBe(true);

    // Step 2: sign with it. New tokens carry the next kid; tokens from the old key still verify
    // until they expire, because the old key stays published.
    issuer("start", "next");
    const newToken = await requestToken();
    expect(kidOf(newToken)).toBe(next.kid);
    for (const token of [newToken, oldToken]) {
      const response = await chat(ROUTER, { stream: false }, bearer(token));
      expect(response.status).toBe(200);
      await response.body?.cancel();
    }
    const jwks = (await (await fetch(`${ISSUER}/.well-known/jwks.json`)).json()) as {
      keys: { kid: string }[];
    };
    expect(jwks.keys.map((key) => key.kid).sort()).toEqual([current.kid, next.kid].sort());
  }, 90_000);
});
