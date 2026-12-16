// Writes an Ed25519 key pair's public JWK, a token signed with it, and the JWKS, as JSON on stdout.
import { generateKeyPairSync, sign } from "node:crypto";
const { publicKey, privateKey } = generateKeyPairSync("ed25519");
const jwk = { ...publicKey.export({ format: "jwk" }), kid: "spike-1", use: "sig", alg: "EdDSA" };
const enc = (o: unknown) => Buffer.from(JSON.stringify(o)).toString("base64url");
const now = Math.floor(Date.now() / 1000);
const claims = {
  iss: "issuer",
  aud: "llm-router",
  sub: "client-a",
  tenant: "tenant-a",
  scope: "chat",
  region: "region-a",
  iat: now,
  exp: now + 3600,
  jti: "spike-0001",
};
const input = `${enc({ alg: "EdDSA", kid: "spike-1" })}.${enc(claims)}`;
const token = `${input}.${sign(null, Buffer.from(input), privateKey).toString("base64url")}`;
process.stdout.write(JSON.stringify({ token, jwks: { keys: [jwk] } }));
