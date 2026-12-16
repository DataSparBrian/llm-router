// Router-to-gateway request assertion (ADR 0016):
//   x-llm-router-assertion: v1;kid=<id>;ts=<unix s>;sig=<base64url HMAC-SHA256>
import {
  ASSERTION_WINDOW_S,
  MIN_HMAC_KEY_BYTES,
  type AssertionFailure,
} from "@llm-router/contracts";
import { decodeBase64url, encodeBase64url } from "./base64url.ts";

const HMAC = { name: "HMAC", hash: "SHA-256" } as const;
const FORMAT = /^v1;kid=([A-Za-z0-9._-]{1,64});ts=([0-9]{1,12});sig=([A-Za-z0-9_-]{43})$/;
const encoder = new TextEncoder();

export type AssertionInput = {
  method: string;
  pathAndQuery: string;
  requestId: string;
  audience: string;
  region: string;
  bodySha256: string; // base64url SHA-256 of the exact body bytes
};

export type HmacKeyLookup = (kid: string) => Promise<CryptoKey | undefined>;

export async function sha256Base64url(body: Uint8Array<ArrayBuffer>): Promise<string> {
  return encodeBase64url(new Uint8Array(await crypto.subtle.digest("SHA-256", body)));
}

// Keys shorter than 32 bytes are refused (ADR 0016).
export function importHmacKey(
  raw: Uint8Array<ArrayBuffer>,
  usage: "sign" | "verify",
): Promise<CryptoKey> {
  if (raw.length < MIN_HMAC_KEY_BYTES) {
    return Promise.reject(
      new RangeError(`HMAC key must be at least ${String(MIN_HMAC_KEY_BYTES)} bytes`),
    );
  }
  return crypto.subtle.importKey("raw", raw, HMAC, false, [usage]);
}

function signingInput(input: AssertionInput, ts: number): Uint8Array<ArrayBuffer> {
  return encoder.encode(
    [
      "v1",
      input.method,
      input.pathAndQuery,
      input.requestId,
      String(ts),
      input.audience,
      input.region,
      input.bodySha256,
    ].join("\n"),
  );
}

export async function signAssertion(
  input: AssertionInput,
  kid: string,
  key: CryptoKey,
  nowS: number,
): Promise<string> {
  const mac = await crypto.subtle.sign(HMAC, key, signingInput(input, nowS));
  return `v1;kid=${kid};ts=${String(nowS)};sig=${encodeBase64url(new Uint8Array(mac))}`;
}

// Shape and timestamp can be checked before the body is read (checkAssertionHeader), then the
// signature once its hash is known (checkAssertion).
export type ParsedAssertion = { kid: string; ts: number; sig: Uint8Array<ArrayBuffer> };

export function checkAssertionHeader(
  header: string | null,
  nowS: number,
): { ok: true; parsed: ParsedAssertion } | { ok: false; failure: AssertionFailure } {
  if (header === null) return { ok: false, failure: "missing" };
  const match = FORMAT.exec(header);
  const sig = match?.[3] === undefined ? undefined : decodeBase64url(match[3]);
  if (match === null || sig === undefined) return { ok: false, failure: "malformed" };
  const ts = Number(match[2]);
  if (Math.abs(nowS - ts) > ASSERTION_WINDOW_S) return { ok: false, failure: "clock_skew" };
  return { ok: true, parsed: { kid: match[1] ?? "", ts, sig } };
}

const KID = /^[A-Za-z0-9._-]{1,64}$/;

// Parses a key list `kid:base64url,kid:base64url` (the gateway's assertion_keys, ADR 0016).
// Returns undefined for an empty list, a bad kid, a repeated kid, bad base64url or a key under
// MIN_HMAC_KEY_BYTES.
export function parseAssertionKeys(
  value: string | null,
): Map<string, Uint8Array<ArrayBuffer>> | undefined {
  if (value === null || value === "") return undefined;
  const keys = new Map<string, Uint8Array<ArrayBuffer>>();
  for (const entry of value.split(",")) {
    const colon = entry.indexOf(":");
    if (colon < 0) return undefined;
    const parsed = parseAssertionKey(entry.slice(0, colon), entry.slice(colon + 1));
    if (parsed === undefined || keys.has(parsed.kid)) return undefined;
    keys.set(parsed.kid, parsed.raw);
  }
  return keys;
}

// One kid and its base64url key (the router's assertion_kid and assertion_key).
export function parseAssertionKey(
  kid: string | null,
  key: string | null,
): { kid: string; raw: Uint8Array<ArrayBuffer> } | undefined {
  if (kid === null || key === null || !KID.test(kid)) return undefined;
  const raw = decodeBase64url(key);
  if (raw === undefined || raw.length < MIN_HMAC_KEY_BYTES) return undefined;
  return { kid, raw };
}

export async function checkAssertion(
  parsed: ParsedAssertion,
  input: AssertionInput,
  keys: HmacKeyLookup,
): Promise<{ ok: true } | { ok: false; failure: AssertionFailure }> {
  const key = await keys(parsed.kid);
  if (key === undefined) return { ok: false, failure: "unknown_kid" };
  // crypto.subtle.verify compares in constant time.
  const valid = await crypto.subtle.verify(HMAC, key, parsed.sig, signingInput(input, parsed.ts));
  return valid ? { ok: true } : { ok: false, failure: "bad_signature" };
}
