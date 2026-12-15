import { readFileSync } from "node:fs";
import { describe, expect, test } from "vitest";
import { parse } from "yaml";
import { REASONS } from "../src/codes.ts";
import { updateOpenApi } from "../../../scripts/gen-openapi.ts";

const files = {
  router: new URL("../openapi/router.yaml", import.meta.url),
  gateway: new URL("../openapi/gateway.yaml", import.meta.url),
} as const;

type ResponseObject = { "x-reasons"?: string[] };

// Collects (status, reason) pairs from every response object in an OpenAPI document,
// including the top-level x-unrouted-responses used for unknown paths and wrong methods.
function documentedReasons(text: string): Set<string> {
  const doc = parse(text) as {
    paths: Record<string, Record<string, { responses: Record<string, ResponseObject> }>>;
    "x-unrouted-responses"?: Record<string, ResponseObject>;
  };
  const found = new Set<string>();
  const add = (responses: Record<string, ResponseObject>) => {
    for (const [status, response] of Object.entries(responses)) {
      for (const reason of response["x-reasons"] ?? []) found.add(`${status} ${reason}`);
    }
  };
  for (const operations of Object.values(doc.paths)) {
    for (const operation of Object.values(operations)) add(operation.responses);
  }
  add(doc["x-unrouted-responses"] ?? {});
  return found;
}

describe("OpenAPI contracts", () => {
  for (const app of ["router", "gateway"] as const) {
    test(`${app}.yaml documents every reason the ${app} emits or passes through`, () => {
      const documented = documentedReasons(readFileSync(files[app], "utf8"));
      for (const [code, row] of Object.entries(REASONS)) {
        const apps: readonly string[] = [...row.emittedBy, ...row.passedThroughBy];
        if (apps.includes(app)) expect(documented, code).toContain(`${String(row.status)} ${code}`);
      }
    });

    test(`${app}.yaml carries the generated ChatRequest schema (regenerating changes nothing)`, () => {
      const text = readFileSync(files[app], "utf8");
      expect(updateOpenApi(text)).toBe(text);
    });
  }
});
