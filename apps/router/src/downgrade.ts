// The downgrade pick (M4 plan D2): when a tenant on the downgrade policy has too little budget
// left for the chosen tier, pick, among the tiers the request's data class allows, the one with the
// highest worst-case cost that still fits what the region can reserve. A free tier always fits.
// Ties go to the tier listed first. A pure function of its inputs, so a later milestone (M6) can
// replace it without touching the budget stage.

export type TierCost = { tier: string; costMicro: number }; // worst case; 0 for a free tier

export function pickDowngrade(
  candidates: readonly TierCost[],
  availableMicro: number,
  exclude: string, // the tier that did not fit
): TierCost | undefined {
  let best: TierCost | undefined;
  for (const candidate of candidates) {
    if (candidate.tier === exclude || candidate.costMicro > availableMicro) continue;
    if (best === undefined || candidate.costMicro > best.costMicro) best = candidate;
  }
  return best;
}
