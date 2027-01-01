// Budget ledger wire contracts (M4, ADR 0019). Amounts are integer micro-units (10^-6 of the
// currency unit), always safe integers; the ledgers store them as PostgreSQL bigint.
import { z } from "zod";

// The three assertion audiences (ADR 0016 reused, M4 plan D10). Each has its own keys.
export const LEDGER_AUDIENCES = ["ledger", "ledger-global", "ledger-admin"] as const;
export type LedgerAudience = (typeof LEDGER_AUDIENCES)[number];

export const EXHAUSTION_POLICIES = ["stop", "downgrade", "overage"] as const;
export type ExhaustionPolicy = (typeof EXHAUSTION_POLICIES)[number];

// What happened to a reservation, as logged in budgetOutcome.
export const BUDGET_OUTCOMES = ["reserved", "overage", "downgraded", "exhausted", "free"] as const;
export type BudgetOutcome = (typeof BUDGET_OUTCOMES)[number];

// Why a ledger call failed (logged as ledgerFailure). connect, timeout and unavailable are outages
// and count toward the router's breaker; conflict, auth and contract are defects. grant: the regional
// ledger answered, but could not get more from the global ledger, so only this request is refused
// (ADR 0033).
export const LEDGER_FAILURES = [
  "connect",
  "timeout",
  "unavailable",
  "grant",
  "conflict",
  "auth",
  "contract",
] as const;
export type LedgerFailure = (typeof LEDGER_FAILURES)[number];

// Prices are micro-units per million tokens (plan D5).
export const MAX_PRICE_MICRO = 1_000_000_000;
export const DEFAULT_RESERVE_OVERHEAD_TOKENS = 256;
export const MAX_RESERVE_OVERHEAD_TOKENS = 1_000_000;
// Input estimate per message for role and framing tokens.
export const TOKENS_PER_MESSAGE = 8;
// Longest a reservation may be held before the expiry sweep charges it (plan D7).
export const MAX_HOLD_MS = 86_400_000;
// Grace after the hold before the sweep charges a reservation in full.
export const EXPIRY_GRACE_MS = 60_000;

const micro = z.int().min(0).max(Number.MAX_SAFE_INTEGER);
const identifier = z.string().regex(/^[A-Za-z0-9._-]{1,64}$/);
// A router-generated UUID (crypto.randomUUID), lower case. Stored as text (docs/results/m4-spike.md).
export const RESERVATION_KEY = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const reservationKey = z.string().regex(RESERVATION_KEY);
// A calendar month in UTC.
const month = z.string().regex(/^[0-9]{4}-(0[1-9]|1[0-2])$/);

export const ReserveRequestSchema = z.strictObject({
  reservationKey,
  tenant: identifier,
  amountMicro: micro.min(1),
  holdMs: z.int().min(1).max(MAX_HOLD_MS),
});

export const ReserveResponseSchema = z.discriminatedUnion("outcome", [
  z.strictObject({ outcome: z.enum(["reserved", "overage"]), month }),
  z.strictObject({
    outcome: z.literal("exhausted"),
    policy: z.enum(["stop", "downgrade"]),
    availableMicro: micro,
  }),
  z.strictObject({ outcome: z.literal("missing") }),
]);

// Cancel is a settle with actualMicro 0.
export const SettleRequestSchema = z.strictObject({ tenant: identifier, actualMicro: micro });
export const SettleResponseSchema = z.strictObject({ settledMicro: micro });

export const GrantRequestSchema = z.strictObject({
  region: identifier,
  tenant: identifier,
  month,
  shortfallMicro: micro.min(1),
});

// regionTotalMicro is everything granted to that region for the tenant and month so far; the
// region sets its lease to it, never lower, so a lost or repeated reply is harmless (plan D8).
// globalLeftMicro is what remains for every region after this grant; 0 means the month is used
// up, and the region stops asking for 5 seconds (M6 plan Task 0b).
export const GrantResponseSchema = z.discriminatedUnion("outcome", [
  z.strictObject({
    outcome: z.literal("granted"),
    regionTotalMicro: micro,
    policy: z.enum(EXHAUSTION_POLICIES),
    overage: z.boolean(),
    globalLeftMicro: micro,
  }),
  z.strictObject({ outcome: z.literal("missing") }),
]);

export const BudgetRequestSchema = z
  .strictObject({
    allowanceMicro: micro,
    policy: z.enum(EXHAUSTION_POLICIES),
    overageCapMicro: micro.optional(),
  })
  .superRefine((budget, ctx) => {
    if (budget.policy === "overage" && budget.overageCapMicro === undefined) {
      ctx.addIssue({
        code: "custom",
        message: "required when policy is overage",
        path: ["overageCapMicro"],
      });
    }
    if (budget.policy !== "overage" && budget.overageCapMicro !== undefined) {
      ctx.addIssue({
        code: "custom",
        message: "allowed only when policy is overage",
        path: ["overageCapMicro"],
      });
    }
  });

// A regional ledger reports its lease, spend and holds; the global ledger reports the allowance
// and what it has granted to all regions. Fields a ledger does not hold are left out.
export const SpendResponseSchema = z.strictObject({
  month,
  allowanceMicro: micro.optional(),
  grantedMicro: micro,
  spentMicro: micro.optional(),
  heldMicro: micro.optional(),
});

// The expiry sweep, run by the operator's scheduler (plan D7): bounded batches.
export const MAX_EXPIRE_ROWS = 500;
export const ExpireRequestSchema = z.strictObject({
  maxRows: z.int().min(1).max(MAX_EXPIRE_ROWS).default(MAX_EXPIRE_ROWS),
});
export const ExpireResponseSchema = z.strictObject({ expired: z.int().min(0) });

export type ReserveRequest = z.infer<typeof ReserveRequestSchema>;
export type ReserveResponse = z.infer<typeof ReserveResponseSchema>;
export type SettleRequest = z.infer<typeof SettleRequestSchema>;
export type SettleResponse = z.infer<typeof SettleResponseSchema>;
export type GrantRequest = z.infer<typeof GrantRequestSchema>;
export type GrantResponse = z.infer<typeof GrantResponseSchema>;
export type BudgetRequest = z.infer<typeof BudgetRequestSchema>;
export type SpendResponse = z.infer<typeof SpendResponseSchema>;
export type ExpireRequest = z.infer<typeof ExpireRequestSchema>;
export type ExpireResponse = z.infer<typeof ExpireResponseSchema>;

export type TierPrice = { price_in: number; price_out: number };

// Worst-case cost in micro-units: ceil((input * price_in + output * price_out) / 10^6), computed in
// BigInt so no step rounds. Returns undefined if the result is not a safe integer.
export function worstCaseMicro(
  price: TierPrice,
  inputTokens: number,
  outputTokens: number,
): number | undefined {
  const product =
    BigInt(inputTokens) * BigInt(price.price_in) + BigInt(outputTokens) * BigInt(price.price_out);
  const cost = (product + 999_999n) / 1_000_000n;
  return cost <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(cost) : undefined;
}

export function isFreeTier(price: TierPrice): boolean {
  return price.price_in === 0 && price.price_out === 0;
}
