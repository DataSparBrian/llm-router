import type { ChatRequest, DroppedField, GatewayConfig } from "@llm-router/contracts";

export type GatewayTier = GatewayConfig["tiers"][string];

export type AdapterRequest = {
  path: string; // the tier's base path and the protocol's own path
  headers: Record<string, string>;
  body: string;
  dropped: DroppedField[]; // fields left out because the provider refuses them (ADR 0027)
};

// One provider protocol (ADR 0027). An adapter only translates: forward.ts keeps the deadlines,
// the failure classes, the logging and the rule for where a key may be sent.
export type Adapter = {
  request(
    body: ChatRequest,
    tier: GatewayTier,
    key?: string,
  ): AdapterRequest | "UNSUPPORTED_REQUEST";
  // A complete answer in the common format; undefined when it is not a valid answer.
  complete(text: string): string | undefined;
};

// The base path and a protocol path with exactly one slash between them.
export function joinPath(basePath: string, path: string): string {
  return `${basePath.replace(/\/+$/, "")}/${path}`;
}
