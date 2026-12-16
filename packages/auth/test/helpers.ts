import type { TokenClaimsInput } from "@llm-router/contracts";
import { encodeBase64url } from "../src/base64url.ts";

export const NOW = 1_800_000_000;
export const EXPECT = {
  issuer: "example-issuer",
  audience: "llm-router",
  region: "region-a",
  nowS: NOW,
};

export const CLAIMS: TokenClaimsInput = {
  iss: "example-issuer",
  aud: "llm-router",
  sub: "client-a",
  tenant: "tenant-a",
  scope: "chat",
  region: "region-a",
  iat: NOW,
  exp: NOW + 900,
  jti: "token-0001",
};

export async function keyPair(): Promise<CryptoKeyPair> {
  return await crypto.subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"]);
}

const encoder = new TextEncoder();
export const b64 = (value: unknown) => encodeBase64url(encoder.encode(JSON.stringify(value)));

// Signs arbitrary header and payload objects, bypassing signToken's own checks.
export async function rawToken(header: unknown, payload: unknown, key: CryptoKey): Promise<string> {
  const input = `${b64(header)}.${b64(payload)}`;
  const sig = await crypto.subtle.sign({ name: "Ed25519" }, key, encoder.encode(input));
  return `${input}.${encodeBase64url(new Uint8Array(sig))}`;
}
