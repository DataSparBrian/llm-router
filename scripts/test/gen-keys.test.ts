import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { expect, test } from "vitest";
import { parseIssuerConfig } from "../../packages/contracts/src/config.ts";
import { JwkSchema } from "../../packages/contracts/src/auth.ts";
import { CLIENTS, signingKey, stackConfig } from "../gen-keys.ts";

const example = readFileSync(new URL("../../config/example.yaml", import.meta.url), "utf8");

test("the stack config replaces the clients with one per region, storing only secret hashes", () => {
  const secrets = { "dev-client-a": "secret-a", "dev-client-b": "secret-b" };
  const text = stackConfig(example, secrets);
  expect(text).not.toContain("secret-a");
  const issuer = parseIssuerConfig(text);
  expect(Object.keys(issuer.clients)).toEqual(Object.keys(CLIENTS));
  expect(issuer.clients["dev-client-b"]).toMatchObject({
    region: "region-b",
    secret_sha256: createHash("sha256").update("secret-b").digest("hex"),
  });
});

test("a generated signing key has a valid public JWK and a private member only in the private JWK", () => {
  const key = signingKey("kid-1");
  expect(JwkSchema.parse(key.publicJwk).kid).toBe("kid-1");
  expect(key.privateJwk).toHaveProperty("d");
  expect(key.publicJwk).not.toHaveProperty("d");
});

test("the stack config lists the current key as previous, so it outlives a rotation drill", () => {
  const key = signingKey("kid-1");
  const issuer = parseIssuerConfig(stackConfig(example, {}, [key.publicJwk]));
  expect(issuer.previous_public_keys.map((jwk) => jwk.kid)).toEqual(["kid-1"]);
});
