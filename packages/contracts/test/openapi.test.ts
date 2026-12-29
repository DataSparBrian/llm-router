import { readFileSync } from "node:fs";
import { describe, expect, test } from "vitest";
import { parse } from "yaml";
import { REASONS } from "../src/codes.ts";
import { LANES } from "../src/quota.ts";
import { OPENAPI_FILES as files, errorCodes, updateOpenApi } from "../../../scripts/gen-openapi.ts";

type ResponseObject = { "x-reasons"?: string[]; headers?: Record<string, unknown> };
type Parameter = { name: string; in: string; schema?: { enum?: string[] } };
type OpenApiDocument = {
  paths: Record<
    string,
    Record<string, { responses: Record<string, ResponseObject>; parameters?: Parameter[] }>
  >;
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

function expectedReasons(app: keyof typeof files): string[] {
  return Object.entries(REASONS)
    .filter(([, row]) => ([...row.emittedBy, ...row.passedThroughBy] as string[]).includes(app))
    .map(([code, row]) => `${String(row.status)} ${code}`)
    .sort();
}

describe("OpenAPI contracts", () => {
  for (const app of ["router", "gateway", "ledger", "classifier"] as const) {
    test(`${app}.yaml documents exactly the reasons the ${app} emits or passes through`, () => {
      const documented = [
        ...new Set(
          responses(load(app)).flatMap(([status, response]) =>
            (response["x-reasons"] ?? []).map((r) => `${status} ${r}`),
          ),
        ),
      ].sort();
      expect(documented).toEqual(expectedReasons(app));
    });

    test(`every ${app} response declares x-request-id and x-llm-router-reason`, () => {
      for (const [status, response] of responses(load(app))) {
        expect(Object.keys(response.headers ?? {}), `${app} ${status}`).toEqual(
          expect.arrayContaining(["x-request-id", "x-llm-router-reason"]),
        );
      }
    });

    test(`${app}.yaml error codes are exactly the error reasons the ${app} can answer with`, () => {
      const codes = load(app).components.schemas.Error.properties.error.properties.code.enum;
      const errorReasons = expectedReasons(app)
        .map((entry) => entry.split(" "))
        .filter(([status]) => Number(status) >= 400)
        .map(([, code]) => code);
      expect([...(codes ?? [])].sort()).toEqual(errorReasons.sort());
      expect(codes).toEqual(errorCodes(app));
    });

    test(`${app}.yaml is up to date with the generator (regenerating changes nothing)`, () => {
      const text = readFileSync(files[app], "utf8");
      expect(updateOpenApi(text, app)).toBe(text);
    });
  }

  test("router success responses also declare x-llm-router-tier", () => {
    const ok = load("router").paths["/v1/chat/completions"]?.post?.responses["200"];
    expect(Object.keys(ok?.headers ?? {})).toContain("x-llm-router-tier");
  });

  test("router 429 and 503 responses declare Retry-After", () => {
    const chat = load("router").paths["/v1/chat/completions"]?.post?.responses ?? {};
    for (const status of ["429", "503"]) {
      expect(Object.keys(chat[status]?.headers ?? {}), status).toContain("retry-after");
    }
    expect(chat["429"]?.["x-reasons"]).toEqual(["RATE_LIMITED"]);
  });

  test("chat responses from the gate onward declare the lane used", () => {
    const chat = load("router").paths["/v1/chat/completions"]?.post?.responses ?? {};
    for (const status of ["200", "402", "403", "413", "429", "500", "502", "503"]) {
      expect(Object.keys(chat[status]?.headers ?? {}), status).toContain("x-llm-router-lane");
    }
    expect(Object.keys(chat["401"]?.headers ?? {})).not.toContain("x-llm-router-lane");
  });

  test("the client may send Idempotency-Key, and learns which fields were dropped", () => {
    const chat = load("router").paths["/v1/chat/completions"]?.post;
    expect(chat?.parameters?.map((p) => p.name)).toContain("idempotency-key");
    expect(Object.keys(chat?.responses["200"]?.headers ?? {})).toContain("x-llm-router-dropped");
  });

  test("the lane request header lists exactly the five lanes", () => {
    const parameters = load("router").paths["/v1/chat/completions"]?.post?.parameters ?? [];
    const lane = parameters.find((p) => p.name === "x-llm-router-lane");
    expect(lane?.in).toBe("header");
    expect(lane?.schema?.enum).toEqual([...LANES]);
  });
});

describe("classifier OpenAPI (ADR 0021)", () => {
  test("the classifier's schemas are generated from the zod contracts", () => {
    const doc = parse(readFileSync(files.classifier, "utf8")) as {
      components: { schemas: Record<string, { additionalProperties?: boolean }> };
    };
    expect(Object.keys(doc.components.schemas).sort()).toEqual([
      "ClassifyRequest",
      "ClassifyResponse",
      "Error",
    ]);
    expect(doc.components.schemas.ClassifyResponse?.additionalProperties).toBe(false);
  });

  test("the router never passes MODEL_UNAVAILABLE to a client", () => {
    expect(errorCodes("router")).not.toContain("MODEL_UNAVAILABLE");
    expect(errorCodes("classifier")).toContain("MODEL_UNAVAILABLE");
  });
});
