import type { Stage } from "../pipeline.ts";
import { budget } from "./budget.ts";
import { decide } from "./decide.ts";
import { gate } from "./gate.ts";
import { judge } from "./judge.ts";
import { lookups } from "./lookups.ts";

// Phases 1-4 in order, then the budget reservation for the chosen tier (M4). Phase 5, serve,
// calls the gateway with the decision.
export const STAGES: readonly Stage[] = [gate, lookups, judge, decide, budget];
