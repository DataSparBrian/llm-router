import { readFileSync } from "node:fs";
import { expect, test } from "vitest";
import { parse } from "yaml";
import { OAUTH_ERRORS } from "../src/auth.ts";

type Doc = {
  paths: Record<string, Record<string, { responses: Record<string, unknown> }>>;
  components: { schemas: { OAuthError: { properties: { error: { enum: string[] } } } } };
};

const doc = parse(readFileSync(new URL("../openapi/issuer.yaml", import.meta.url), "utf8")) as Doc;

test("issuer.yaml declares the token, JWKS and health endpoints", () => {
  expect(Object.keys(doc.paths["/oauth/token"] ?? {})).toEqual(["post"]);
  expect(Object.keys(doc.paths["/.well-known/jwks.json"] ?? {})).toEqual(["get"]);
  expect(Object.keys(doc.paths["/healthz"] ?? {})).toEqual(["get"]);
});

test("issuer.yaml lists exactly the OAuth errors the issuer returns, at their statuses", () => {
  expect(doc.components.schemas.OAuthError.properties.error.enum.sort()).toEqual(
    Object.keys(OAUTH_ERRORS).sort(),
  );
  const statuses = new Set(Object.values(OAUTH_ERRORS).map(String));
  expect(
    Object.keys(doc.paths["/oauth/token"]?.post?.responses ?? {})
      .filter((s) => s !== "200")
      .sort(),
  ).toEqual([...statuses].sort());
});
