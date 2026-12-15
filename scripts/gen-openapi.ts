// Writes the ChatRequest JSON Schema, generated from the zod schema, into both OpenAPI files.
// Run: node scripts/gen-openapi.ts   (CI checks that running it changes nothing)
import { readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { parseDocument } from "yaml";
import { z } from "zod";
import { ChatRequestSchema } from "../packages/contracts/src/chat.ts";

export const OPENAPI_FILES = [
  new URL("../packages/contracts/openapi/router.yaml", import.meta.url),
  new URL("../packages/contracts/openapi/gateway.yaml", import.meta.url),
];

export function chatRequestJsonSchema(): Record<string, unknown> {
  // OpenAPI 3.1 embeds JSON Schema without the top-level $schema key.
  const schema = z.toJSONSchema(ChatRequestSchema) as Record<string, unknown>;
  delete schema.$schema;
  return schema;
}

export function updateOpenApi(text: string): string {
  const document = parseDocument(text);
  document.setIn(["components", "schemas", "ChatRequest"], chatRequestJsonSchema());
  return document.toString({ lineWidth: 0 });
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  for (const file of OPENAPI_FILES) {
    writeFileSync(file, updateOpenApi(readFileSync(file, "utf8")));
  }
}
