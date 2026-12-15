import type { Stage } from "../pipeline.ts";
import { decide } from "./decide.ts";
import { gate } from "./gate.ts";
import { judge } from "./judge.ts";
import { lookups } from "./lookups.ts";

// Phases 1-4 in order. Phase 5, serve, calls the gateway with the decision (Task 7).
export const STAGES: readonly Stage[] = [gate, lookups, judge, decide];
