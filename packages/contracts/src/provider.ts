// The provider gateway's contracts (M7, ADRs 0026 to 0028): which protocol a tier's provider
// speaks, which request fields an adapter may drop, and the client's idempotency key.

// How the gateway talks to a tier's provider. openai: the common format, relayed as it is.
// anthropic: the Claude Messages API, translated both ways.
export const ADAPTERS = ["openai", "anthropic"] as const;
export type AdapterName = (typeof ADAPTERS)[number];

// How much work a Claude model puts into an answer. Only for the anthropic adapter.
export const EFFORTS = ["low", "medium", "high", "xhigh", "max"] as const;
export type Effort = (typeof EFFORTS)[number];

// The only request fields an adapter may leave out when its provider refuses them. The names go
// into a response header and the log, so nothing outside this list is ever written.
export const DROPPABLE_FIELDS = ["temperature", "top_p", "user"] as const;
export type DroppedField = (typeof DROPPABLE_FIELDS)[number];

// What a tenant wants when a provider refuses a field: leave it out and say so, or refuse.
export const UNSUPPORTED_FIELD_RULES = ["drop", "refuse"] as const;
export type UnsupportedFieldRule = (typeof UNSUPPORTED_FIELD_RULES)[number];

function isDroppable(value: string): value is DroppedField {
  return (DROPPABLE_FIELDS as readonly string[]).includes(value);
}

export function droppedFieldsHeader(fields: readonly DroppedField[]): string {
  return fields.join(",");
}

// Reads the gateway's header. Unknown names are left out, so the router never relays free text.
export function parseDroppedFields(value: string | null): DroppedField[] {
  if (value === null) return [];
  return [...new Set(value.split(",").filter(isDroppable))];
}

const IDEMPOTENCY_KEY = /^[A-Za-z0-9._-]{1,64}$/;

export function isIdempotencyKey(value: unknown): value is string {
  return typeof value === "string" && IDEMPOTENCY_KEY.test(value);
}
