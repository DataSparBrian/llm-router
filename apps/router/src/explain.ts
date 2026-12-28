// What happened to every configured tier in one decision (M6 plan D7): the tiers field of the
// route_decided line. decide sets it, on a refusal too; a budget downgrade updates it.
import type { PinBreak, TierOutcome } from "@llm-router/contracts";

export type TierOutcomes = Readonly<Record<string, TierOutcome>>;

type Removed = { tier: string; why: Exclude<PinBreak, "upgraded"> };

// removed: the tiers a step before capacity took out, each with that step. candidates: the rest.
// full: the candidates found without room. chosen: absent when the request was refused.
export function explainTiers(parts: {
  removed: readonly Removed[];
  candidates: readonly string[];
  full?: readonly string[];
  chosen?: string;
}): TierOutcomes {
  const outcomes: Record<string, TierOutcome> = {};
  for (const { tier, why } of parts.removed) outcomes[tier] = why;
  for (const tier of parts.candidates) outcomes[tier] = "ranked_lower";
  for (const tier of parts.full ?? []) outcomes[tier] = "full";
  if (parts.chosen !== undefined) outcomes[parts.chosen] = "chosen";
  return outcomes;
}

// A budget downgrade: to is "full" when the new tier had no room, so the request was refused.
export function explainDowngrade(
  outcomes: TierOutcomes | undefined,
  from: string,
  to: string,
  outcome: "downgraded_to" | "full",
): TierOutcomes {
  return { ...outcomes, [from]: "downgraded_from", [to]: outcome };
}
