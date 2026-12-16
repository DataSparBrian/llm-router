// Which lane a request runs in (ADR 0011). The header must name a lane exactly, once; the token
// must hold that lane's scope. Anything else runs in Standard and is never refused for it.
import { DEFAULT_LANE, isLane, laneScope, type Lane } from "@llm-router/contracts";

export function resolveLane(
  header: string | null,
  scopes: readonly string[],
): { lane: Lane; requested: Lane | "invalid" | null } {
  if (header === null) return { lane: DEFAULT_LANE, requested: null };
  // A repeated header arrives joined with ", " and so names no lane.
  if (!isLane(header)) return { lane: DEFAULT_LANE, requested: "invalid" };
  const scope = laneScope(header);
  const entitled = scope === undefined || scopes.includes(scope);
  return { lane: entitled ? header : DEFAULT_LANE, requested: header };
}
