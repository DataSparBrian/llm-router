// Generates development and CI key material. Nothing it writes is committed (.stack is ignored).
//   .stack/keys/signing.json    current signing key: { kid, privateJwk, publicJwk }
//   .stack/keys/next.json       next signing key, same shape (for rotation tests)
//   .stack/keys/assertion.json  two router-to-gateway HMAC keys: { kid: base64url }
//   .stack/keys/clients.json    two clients and their secrets, one per region
//   .stack/config.yaml          config/example.yaml with those clients' secret hashes, and the
//                               current key's public JWK under previous_public_keys, so it stays
//                               published after a rotation drill switches signing to next.json
//                               (the issuer publishes each kid once)
// Usage: node scripts/gen-keys.ts && node scripts/gen-config.ts .stack/config.yaml
import { createHash, generateKeyPairSync, randomBytes } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { parseDocument } from "yaml";

const root = new URL("../", import.meta.url);
const path = (relative: string) => fileURLToPath(new URL(relative, root));

export function signingKey(kid: string) {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const privateJwk = privateKey.export({ format: "jwk" });
  const publicJwk = { ...publicKey.export({ format: "jwk" }), kid, use: "sig", alg: "EdDSA" };
  return { kid, privateJwk, publicJwk };
}

export const CLIENTS = {
  "dev-client-a": { tenant: "dev-tenant-a", region: "region-a" },
  "dev-client-b": { tenant: "dev-tenant-b", region: "region-b" },
} as const;

export function stackConfig(
  exampleText: string,
  secrets: Record<string, string>,
  previousPublicKeys: object[] = [],
): string {
  const document = parseDocument(exampleText);
  const clients: Record<string, unknown> = {};
  for (const [id, client] of Object.entries(CLIENTS)) {
    const secret = secrets[id] ?? "";
    clients[id] = {
      secret_sha256: createHash("sha256").update(secret).digest("hex"),
      tenant: client.tenant,
      scopes: ["chat"],
      region: client.region,
    };
  }
  document.setIn(["issuer", "clients"], clients);
  document.setIn(["issuer", "previous_public_keys"], previousPublicKeys);
  return document.toString();
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  mkdirSync(path(".stack/keys"), { recursive: true, mode: 0o700 });
  const write = (file: string, value: unknown) => {
    writeFileSync(path(file), `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
  };
  const stamp = Date.now().toString(36);
  const signing = signingKey(`dev-${stamp}-1`);
  write(".stack/keys/signing.json", signing);
  write(".stack/keys/next.json", signingKey(`dev-${stamp}-2`));
  write(".stack/keys/assertion.json", {
    [`hmac-${stamp}-1`]: randomBytes(32).toString("base64url"),
    [`hmac-${stamp}-2`]: randomBytes(32).toString("base64url"),
  });
  const secrets = Object.fromEntries(
    Object.keys(CLIENTS).map((id) => [id, randomBytes(32).toString("base64url")]),
  );
  write(".stack/keys/clients.json", secrets);
  writeFileSync(
    path(".stack/config.yaml"),
    stackConfig(readFileSync(path("config/example.yaml"), "utf8"), secrets, [signing.publicJwk]),
  );
  console.log("wrote .stack/keys/* and .stack/config.yaml");
}
