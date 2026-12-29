import { randomBytes } from "node:crypto";
import { importHmacKey, sha256Base64url, signAssertion } from "@llm-router/auth/assertion";
import { createLogger, type GatewayConfig } from "@llm-router/contracts";
import { scripted, type Step } from "@llm-router/spin-support/testing";

export { BREAK, HANG, readText } from "@llm-router/spin-support/testing";

export const PROMPT_MARKER = "SECRET-PROMPT-7f3a";

export function captureLog() {
  const lines: string[] = [];
  const log = createLogger((line) => lines.push(line));
  const events = () => lines.map((line) => JSON.parse(line) as Record<string, unknown>);
  return { lines, log, events };
}

export const CONFIG: GatewayConfig = {
  tiers: {
    small: {
      origin_variable: "tier_small_origin",
      base_path: "/v1",
      model: "small-model",
      adapter: "openai",
    },
    frontier: {
      origin_variable: "tier_frontier_origin",
      base_path: "/v1/",
      model: "frontier-model",
      adapter: "openai",
      api_key_variable: "tier_frontier_key",
    },
  },
};

export const SSE_OK = [
  'data: {"choices":[{"delta":{"content":"mock-0 "}}]}\n\n',
  'data: {"choices":[{"delta":{"content":"mock-1 "}}]}\n\n',
  "data: [DONE]\n\n",
];

export function sseResponse(steps: Step[], status = 200) {
  const { stream, state } = scripted(steps);
  const response = new Response(stream, {
    status,
    headers: { "content-type": "text/event-stream; charset=utf-8" },
  });
  return { response, state };
}

// Router-to-gateway HMAC keys, generated per run so no key material is in the repo.
const newKey = () => new Uint8Array(randomBytes(32));
export const KEY_1 = newKey();
export const KEY_2 = newKey();
export const UNLISTED_KEY = newKey();
const b64 = (bytes: Uint8Array) => Buffer.from(bytes).toString("base64url");

export const ASSERTION_VARIABLES = {
  assertion_keys: `k1:${b64(KEY_1)},k2:${b64(KEY_2)}`,
  gateway_audience: "gateway-test",
  region: "region-a",
};

export type SignOptions = {
  body?: string | Uint8Array<ArrayBuffer>;
  headers?: Record<string, string>;
  kid?: string;
  key?: Uint8Array<ArrayBuffer>;
  nowS?: number;
  region?: string;
  audience?: string;
  // Applied after signing, to prove the signature covers each part.
  tamper?: { url?: string; body?: string; requestId?: string };
};

// A POST signed the way the router signs it (ADR 0016).
export async function signedRequest(url: string, options: SignOptions = {}): Promise<Request> {
  const body = options.body ?? "";
  const bytes = typeof body === "string" ? new TextEncoder().encode(body) : body;
  const headers: Record<string, string> = {
    "content-type": "application/json",
    ...options.headers,
  };
  const target = new URL(url);
  const assertion = await signAssertion(
    {
      method: "POST",
      pathAndQuery: target.pathname + target.search,
      requestId: headers["x-request-id"] ?? "",
      audience: options.audience ?? ASSERTION_VARIABLES.gateway_audience,
      region: options.region ?? ASSERTION_VARIABLES.region,
      bodySha256: await sha256Base64url(bytes),
    },
    options.kid ?? "k1",
    await importHmacKey(options.key ?? KEY_1, "sign"),
    options.nowS ?? 0,
  );
  const tamper = options.tamper ?? {};
  return new Request(tamper.url ?? url, {
    method: "POST",
    headers: {
      ...headers,
      ...(tamper.requestId === undefined ? {} : { "x-request-id": tamper.requestId }),
      "x-llm-router-assertion": assertion,
    },
    body: tamper.body ?? bytes,
  });
}
