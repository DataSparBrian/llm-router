import { readFileSync } from "node:fs";
import { describe, expect, test } from "vitest";
import { parse } from "yaml";
import { REASONS } from "../src/codes.ts";
import { updateOpenApi } from "../../../scripts/gen-openapi.ts";

const files = {
  router: new URL("../openapi/router.yaml", import.meta.url),
  gateway: new URL("../openapi/gateway.yaml", import.meta.url),
} as const;

type ResponseObject = { "x-reasons"?: string[]; headers?: Record<string, unknown> };
type OpenApiDocument = {
  paths: Record<string, Record<string, { responses: Record<string, ResponseObject> }>>;
  "x-unrouted-responses"?: Record<string, ResponseObject>;
  components: {
    schemas: { Error: { properties: { error: { properties: { code: { enum?: string[] } } } } } };
  };
};

function load(app: keyof typeof files): OpenApiDocument {
  return parse(readFileSync(files[app], "utf8")) as OpenApiDocument;
}

// Every response object in a document, labelled by status, including x-unrouted-responses.
function responses(doc: OpenApiDocument): [string, ResponseObject][] {
  const all: [string, ResponseObject][] = [];
  for (const [path, operations] of Object.entries(doc.paths)) {
    if (path === "/healthz") continue;
    for (const operation of Object.values(operations))
      all.push(...Object.entries(operation.responses));
  }
  all.push(...Object.entries(doc["x-unrouted-responses"] ?? {}));
  return all;
}

function expectedReasons(app: "router" | "gateway"): string[] {
  return Object.entries(REASONS)
    .filter(([, row]) => ([...row.emittedBy, ...row.passedThroughBy] as string[]).includes(app))
    .map(([code, row]) => `${String(row.status)} ${code}`)
    .sort();
}

describe("OpenAPI contracts", () => {
  for (const app of ["router", "gateway"] as const) {
    test(`${app}.yaml documents exactly the reasons the ${app} emits or passes through`, () => {
      const documented = responses(load(app))
        .flatMap(([status, response]) => (response["x-reasons"] ?? []).map((r) => `${status} ${r}`))
        .sort();
      expect(documented).toEqual(expectedReasons(app));
    });

    test(`every ${app} response declares x-request-id and x-llm-router-reason`, () => {
      for (const [status, response] of responses(load(app))) {
        expect(Object.keys(response.headers ?? {}), `${app} ${status}`).toEqual(
          expect.arrayContaining(["x-request-id", "x-llm-router-reason"]),
        );
      }
    });

    test(`${app}.yaml error codes are generated from the reason table`, () => {
      const codes = load(app).components.schemas.Error.properties.error.properties.code.enum;
      const errorReasons = Object.entries(REASONS)
        .filter(([, row]) => row.status >= 400)
        .map(([code]) => code);
      expect(codes).toEqual(errorReasons);
    });

    test(`${app}.yaml is up to date with the generator (regenerating changes nothing)`, () => {
      const text = readFileSync(files[app], "utf8");
      expect(updateOpenApi(text)).toBe(text);
    });
  }

  test("router success responses also declare x-llm-router-tier", () => {
    const ok = load("router").paths["/v1/chat/completions"]?.post?.responses["200"];
    expect(Object.keys(ok?.headers ?? {})).toContain("x-llm-router-tier");
  });
});
