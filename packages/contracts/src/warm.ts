import { TokenClaimsSchema, TokenHeaderSchema } from "./auth.ts";
import { ChatRequestSchema } from "./chat.ts";
import {
  ClassifyRequestSchema,
  ClassifyResponseSchema,
  ModelRequestSchema,
  ModelResponseSchema,
} from "./classifier.ts";

// One valid value per request-path schema, covering every field, so each check inside the schema
// runs at least once.
const SAMPLES: [
  name: string,
  schema: { safeParse(value: unknown): { success: boolean } },
  value: unknown,
][] = [
  [
    "ChatRequestSchema",
    ChatRequestSchema,
    {
      model: "m",
      messages: [
        { role: "system", content: "s" },
        { role: "user", content: "u" },
        { role: "assistant", content: "a" },
      ],
      stream: true,
      stream_options: { include_usage: true },
      max_tokens: 1,
      max_completion_tokens: 1,
      n: 1,
      user: "u",
      temperature: 1,
      top_p: 1,
      stop: ["x"],
    },
  ],
  [
    "ChatRequestSchema",
    ChatRequestSchema,
    { messages: [{ role: "user", content: "x" }], stop: "x" },
  ],
  ["TokenHeaderSchema", TokenHeaderSchema, { alg: "EdDSA", kid: "k", typ: "JWT" }],
  [
    "TokenClaimsSchema",
    TokenClaimsSchema,
    {
      iss: "i",
      aud: "a",
      sub: "s",
      tenant: "t",
      scope: "chat",
      region: "r",
      iat: 0,
      exp: 900,
      jti: "j",
    },
  ],
  // The classifier path (M5): the router builds requests and reads responses; the classifier
  // service reads requests, builds model requests and reads model responses.
  [
    "ClassifyRequestSchema",
    ClassifyRequestSchema,
    { tenant: "t", requestId: "req-12345678", texts: ["t"] },
  ],
  [
    "ClassifyResponseSchema",
    ClassifyResponseSchema,
    { complete: true, flags: { dataClasses: ["a"], safetyCategories: ["b"] } },
  ],
  [
    "ModelRequestSchema",
    ModelRequestSchema,
    { state: "s", questions: { q: { type: "noul", instructions: "i" } } },
  ],
  ["ModelResponseSchema", ModelResponseSchema, { answers: { q: { noul: 0.5 } } }],
];

// Each app calls this in top-level code, next to its config parse (ADR 0014). zod builds a
// schema's internal checks the first time the schema is used, and Spin starts every request from
// the build snapshot, so without this every request paid that cost again: about 5 ms for the
// token schemas and 2 to 4 ms for the chat request in each app on the test machine
// (docs/results/m2-baseline.md). A sample that no longer parses fails the build.
export function warmValidators(): void {
  for (const [name, schema, value] of SAMPLES) {
    if (!schema.safeParse(value).success) {
      throw new Error(`warmValidators: the ${name} sample no longer parses; update it`);
    }
  }
}
