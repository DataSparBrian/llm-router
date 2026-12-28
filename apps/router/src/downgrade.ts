// The downgrade pick (M4 plan D2; order from ADR 0024, decision 5): when a tenant on the downgrade
// policy has too little budget left for the chosen tier, pick, among the tiers decide kept, the
// most capable one whose worst-case cost still fits what the region can reserve. A free tier
// always fits. A pure function of its inputs.

// costMicro: worst case, 0 for a free tier. capability: unique in config, higher is more capable.
export type TierCost = { tier: string; costMicro: number; capability: number };

export function pickDowngrade(
  candidates: readonly TierCost[],
  availableMicro: number,
  exclude: string, // the tier that did not fit
): TierCost | undefined {
  let best: TierCost | undefined;
  for (const candidate of candidates) {
    if (candidate.tier === exclude || candidate.costMicro > availableMicro) continue;
    if (best === undefined || candidate.capability > best.capability) best = candidate;
  }
  return best;
}
