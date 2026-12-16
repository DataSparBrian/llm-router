// Classifying quota store failures (ADR 0018). The router logs only the class, never the text.
// Strings below are what Envoy's Redis proxy and Redis 7+ return (checked against both in the
// local stack); Spin hands them to JavaScript in error.payload, not in the message, and puts a
// colon after the first word ("upstream: failure", "no: upstream host").
import type { QuotaFailure } from "@llm-router/contracts";

// Outages count toward the circuit breaker; defects (auth, script, other) and failover
// read-only errors do not.
export function countsTowardBreaker(failure: QuotaFailure): boolean {
  return failure === "connect" || failure === "slow";
}

// The error's text, wherever the runtime put it: Spin's { tag, val } payload, then the message.
function errorText(error: unknown): { tag?: string; text: string } {
  if (typeof error !== "object" || error === null) return { text: String(error) };
  const payload: unknown = (error as { payload?: unknown }).payload;
  if (typeof payload === "object" && payload !== null) {
    const { tag, val } = payload as { tag?: unknown; val?: unknown };
    return {
      ...(typeof tag === "string" ? { tag } : {}),
      text: typeof val === "string" ? val : "",
    };
  }
  if (typeof payload === "string") return { text: payload };
  return { text: error instanceof Error ? error.message : "" };
}

const RULES: [RegExp, QuotaFailure][] = [
  // Credentials or permissions: the router's proxy password, or the proxy's Redis user and ACL.
  [/NOAUTH|WRONGPASS|NOPERM|invalid password|ACL failure|authentication/iu, "auth"],
  // A replica after a failover, before the endpoint moves.
  [/READONLY/u, "readonly"],
  // The proxy timed out or could not reach Redis within its connect timeout.
  [/upstream:? failure|timed? ?out/iu, "slow"],
  // The proxy has no Redis host (DNS lookup failed), or the connection to the proxy broke.
  [/no:? upstream host|connection (refused|reset|closed)|broken pipe|not connected/iu, "connect"],
  // The script itself: a Lua error, a bad command or argument inside it.
  [/script|wrong number of arguments|NOSCRIPT|unknown command/iu, "script"],
];

export function classifyQuotaError(error: unknown, phase: "open" | "call"): QuotaFailure {
  const { tag, text } = errorText(error);
  if (tag === "invalid-address") return "other"; // a configuration defect, not an outage
  if (tag === "too-many-connections") return "connect";
  for (const [pattern, failure] of RULES) if (pattern.test(text)) return failure;
  // Opening the connection reaches only the local proxy: any failure there is a connect failure.
  return phase === "open" ? "connect" : "other";
}
