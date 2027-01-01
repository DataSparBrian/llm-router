// Generates the parts of the router, gateway and ledger OpenAPI files that must match the code:
//   - components.schemas.ChatRequest (router, gateway) and the ledger's wire schemas, from zod
//   - components.schemas.Error code enum: the reasons that app emits or passes through
//   - the x-request-id and x-llm-router-reason headers on every response (plus
//     x-llm-router-tier on the router's chat 200, x-llm-router-dropped on the router's and the
//     gateway's chat 200, x-llm-router-lane on the router's chat responses once the lane is known,
//     Retry-After on every 429 and 503 and on the router's 409, and x-llm-router-upstream on the
//     gateway's 502)
// Run: npm run gen:openapi   (a test fails if running it would change any of them)
import { readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { isMap, parseDocument, type Document } from "yaml";
import { z } from "zod";
import { ChatRequestSchema } from "../packages/contracts/src/chat.ts";
import {
  ClassifyRequestSchema,
  ClassifyResponseSchema,
} from "../packages/contracts/src/classifier.ts";
import { REASONS, type App, type ReasonCode } from "../packages/contracts/src/codes.ts";
import {
  BudgetRequestSchema,
  ExpireRequestSchema,
  ExpireResponseSchema,
  GrantRequestSchema,
  GrantResponseSchema,
  ReserveRequestSchema,
  ReserveResponseSchema,
  SettleRequestSchema,
  SettleResponseSchema,
  SpendResponseSchema,
} from "../packages/contracts/src/ledger.ts";
import { LANES } from "../packages/contracts/src/quota.ts";
import { UPSTREAM_CLASSES } from "../packages/contracts/src/decide.ts";

export type OpenApiApp = "router" | "gateway" | "ledger" | "classifier";

export const OPENAPI_FILES = {
  router: new URL("../packages/contracts/openapi/router.yaml", import.meta.url),
  gateway: new URL("../packages/contracts/openapi/gateway.yaml", import.meta.url),
  ledger: new URL("../packages/contracts/openapi/ledger.yaml", import.meta.url),
  classifier: new URL("../packages/contracts/openapi/classifier.yaml", import.meta.url),
} as const satisfies Record<OpenApiApp, URL>;

const ref = (name: string) => ({ $ref: `#/components/headers/${name}` });

function jsonSchema(schema: z.ZodType): Record<string, unknown> {
  // OpenAPI 3.1 embeds JSON Schema without the top-level $schema key.
  const json = z.toJSONSchema(schema) as Record<string, unknown>;
  delete json.$schema;
  return json;
}

export function chatRequestJsonSchema(): Record<string, unknown> {
  return jsonSchema(ChatRequestSchema);
}

const LEDGER_SCHEMAS = {
  ReserveRequest: ReserveRequestSchema,
  ReserveResponse: ReserveResponseSchema,
  SettleRequest: SettleRequestSchema,
  SettleResponse: SettleResponseSchema,
  GrantRequest: GrantRequestSchema,
  GrantResponse: GrantResponseSchema,
  BudgetRequest: BudgetRequestSchema,
  SpendResponse: SpendResponseSchema,
  ExpireRequest: ExpireRequestSchema,
  ExpireResponse: ExpireResponseSchema,
} as const;

const CLASSIFIER_SCHEMAS = {
  ClassifyRequest: ClassifyRequestSchema,
  ClassifyResponse: ClassifyResponseSchema,
} as const;

// Wire schemas generated from zod for each app.
const APP_SCHEMAS: Record<OpenApiApp, Record<string, z.ZodType>> = {
  router: { ChatRequest: ChatRequestSchema },
  gateway: { ChatRequest: ChatRequestSchema },
  ledger: LEDGER_SCHEMAS,
  classifier: CLASSIFIER_SCHEMAS,
};

// The reasons an app's file documents, in table order: those the app emits or passes through. The
// edge answers in the router's place, so its reasons are in the router's file.
export function documentedReasons(app: OpenApiApp): [ReasonCode, number][] {
  const answering: App[] = app === "router" ? ["router", "edge"] : [app];
  return (Object.keys(REASONS) as ReasonCode[])
    .filter((code) => {
      const apps: readonly App[] = [...REASONS[code].emittedBy, ...REASONS[code].passedThroughBy];
      return apps.some((one) => answering.includes(one));
    })
    .map((code) => [code, REASONS[code].status]);
}

export function errorCodes(app: OpenApiApp): string[] {
  return documentedReasons(app)
    .filter(([, status]) => status >= 400)
    .map(([code]) => code);
}

// Statuses a chat request can end with once its lane is resolved (after authentication).
// 403 and 413 also carry it for the screening reasons, which come after the gate (ADR 0020); 400
// for a request the chosen provider cannot take (ADR 0027).
const LANE_STATUSES = new Set([
  "200",
  "400",
  "402",
  "403",
  "409",
  "413",
  "422",
  "429",
  "500",
  "502",
  "503",
]);

function setResponseHeaders(
  document: Document,
  responsesPath: string[],
  isChat: boolean,
  app: OpenApiApp,
) {
  const responses = document.getIn(responsesPath);
  if (!isMap(responses)) return;
  for (const pair of responses.items) {
    const status = String(pair.key);
    const headers: Record<string, unknown> = {
      "x-request-id": ref("RequestId"),
      "x-llm-router-reason": ref("Reason"),
    };
    if (isChat && status === "200") headers["x-llm-router-tier"] = ref("Tier");
    if (isChat && app === "router" && status === "200") {
      headers["x-llm-router-dropped"] = ref("Dropped");
    }
    if (app === "gateway" && status === "200") headers["x-llm-router-dropped"] = ref("Dropped");
    if (isChat && LANE_STATUSES.has(status)) headers["x-llm-router-lane"] = ref("Lane");
    // The router's 409 is IDEMPOTENCY_IN_PROGRESS (with a delay) or a key that is used up.
    const mayRetry = app === "router" && status === "409";
    if (status === "429" || status === "503" || mayRetry)
      headers["retry-after"] = ref("RetryAfter");
    if (app === "gateway" && status === "502") headers["x-llm-router-upstream"] = ref("Upstream");
    document.setIn([...responsesPath, status, "headers"], headers);
  }
}

export function updateOpenApi(text: string, app: OpenApiApp): string {
  const document = parseDocument(text);
  for (const [name, schema] of Object.entries(APP_SCHEMAS[app])) {
    document.setIn(["components", "schemas", name], jsonSchema(schema));
  }
  document.setIn(["components", "schemas", "Error", "properties", "error", "properties", "code"], {
    type: "string",
    enum: errorCodes(app),
  });
  document.setIn(["components", "headers"], {
    RequestId: {
      description: "Request identifier. An inbound value matching ^[A-Za-z0-9-]{8,64}$ is reused.",
      schema: { type: "string", pattern: "^[A-Za-z0-9-]{8,64}$" },
    },
    Reason: { description: "Reason code for the outcome.", schema: { type: "string" } },
    Tier: { description: "Tier chosen for the request.", schema: { type: "string" } },
    Lane: {
      description:
        "Lane the request ran in, after any downgrade to standard. Absent when the request was refused before its lane was resolved.",
      schema: { type: "string", enum: [...LANES] },
    },
    RetryAfter: {
      description:
        "Whole seconds to wait before retrying. Sent with RATE_LIMITED, LOAD_SHED, SITE_UNAVAILABLE, QUOTA_UNAVAILABLE, BUDGET_UNAVAILABLE, SCREENING_UNAVAILABLE, AUTH_UNAVAILABLE, NO_HEALTHY_TIER, IDEMPOTENCY_IN_PROGRESS, IDEMPOTENCY_UNAVAILABLE and MODEL_UNAVAILABLE.",
      schema: { type: "integer", minimum: 1 },
    },
    ...(app === "router" || app === "gateway"
      ? {
          Dropped: {
            description:
              "Request fields the serving tier's provider refuses, left out of the call (ADR 0027), separated by commas. Absent when none were.",
            schema: { type: "string", examples: ["temperature,top_p"] },
          },
        }
      : {}),
    ...(app === "gateway"
      ? {
          Upstream: {
            description:
              "Why the provider call failed (ADR 0023), for the router's tier health: server (5xx), rate (429), connect (no connection), timeout (no headers in time), account (401, 402, 403 or 404: our key, account or model name) or client (any other 4xx, caused by the request; it never counts against the tier). The router does not pass it on.",
            schema: { type: "string", enum: [...UPSTREAM_CLASSES] },
          },
        }
      : {}),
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
          app,
        );
      }
    }
  }
  setResponseHeaders(document, ["x-unrouted-responses"], false, app);
  return document.toString({ lineWidth: 0 });
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  for (const [app, file] of Object.entries(OPENAPI_FILES) as [OpenApiApp, URL][]) {
    writeFileSync(file, updateOpenApi(readFileSync(file, "utf8"), app));
  }
}
