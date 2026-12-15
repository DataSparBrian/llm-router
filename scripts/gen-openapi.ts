// Generates the parts of both OpenAPI files that must match the code:
//   - components.schemas.ChatRequest, from the zod schema
//   - components.schemas.Error code enum, from the reason table
//   - the x-request-id and x-llm-router-reason headers on every response
//     (plus x-llm-router-tier on the router's chat 200)
// Run: npm run gen:openapi   (a test fails if running it would change either file)
import { readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { isMap, parseDocument, type Document } from "yaml";
import { z } from "zod";
import { ChatRequestSchema } from "../packages/contracts/src/chat.ts";
import { REASONS } from "../packages/contracts/src/codes.ts";

export const OPENAPI_FILES = [
  new URL("../packages/contracts/openapi/router.yaml", import.meta.url),
  new URL("../packages/contracts/openapi/gateway.yaml", import.meta.url),
];

const ref = (name: string) => ({ $ref: `#/components/headers/${name}` });

export function chatRequestJsonSchema(): Record<string, unknown> {
  // OpenAPI 3.1 embeds JSON Schema without the top-level $schema key.
  const schema = z.toJSONSchema(ChatRequestSchema) as Record<string, unknown>;
  delete schema.$schema;
  return schema;
}

function errorCodes(): string[] {
  return Object.entries(REASONS)
    .filter(([, row]) => row.status >= 400)
    .map(([code]) => code);
}

function setResponseHeaders(document: Document, responsesPath: string[], tierOn200: boolean) {
  const responses = document.getIn(responsesPath);
  if (!isMap(responses)) return;
  for (const pair of responses.items) {
    const status = String(pair.key);
    const headers: Record<string, unknown> = {
      "x-request-id": ref("RequestId"),
      "x-llm-router-reason": ref("Reason"),
    };
    if (tierOn200 && status === "200") headers["x-llm-router-tier"] = ref("Tier");
    document.setIn([...responsesPath, status, "headers"], headers);
  }
}

export function updateOpenApi(text: string): string {
  const document = parseDocument(text);
  document.setIn(["components", "schemas", "ChatRequest"], chatRequestJsonSchema());
  document.setIn(["components", "schemas", "Error", "properties", "error", "properties", "code"], {
    type: "string",
    enum: errorCodes(),
  });
  document.setIn(["components", "headers"], {
    RequestId: {
      description: "Request identifier. An inbound value matching ^[A-Za-z0-9-]{8,64}$ is reused.",
      schema: { type: "string", pattern: "^[A-Za-z0-9-]{8,64}$" },
    },
    Reason: { description: "Reason code for the outcome.", schema: { type: "string" } },
    Tier: { description: "Tier chosen for the request.", schema: { type: "string" } },
  });
  const paths = document.get("paths");
  if (isMap(paths)) {
    for (const pathPair of paths.items) {
      const path = String(pathPair.key);
      if (path === "/healthz") continue;
      const operations = pathPair.value;
      if (!isMap(operations)) continue;
      for (const operationPair of operations.items) {
        setResponseHeaders(
          document,
          ["paths", path, String(operationPair.key), "responses"],
          path === "/v1/chat/completions",
        );
      }
    }
  }
  setResponseHeaders(document, ["x-unrouted-responses"], false);
  return document.toString({ lineWidth: 0 });
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  for (const file of OPENAPI_FILES) {
    writeFileSync(file, updateOpenApi(readFileSync(file, "utf8")));
  }
}
