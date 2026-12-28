import { randomUUID } from "node:crypto";
import { describe, expect, test } from "vitest";
import {
  BudgetRequestSchema,
  GrantRequestSchema,
  GrantResponseSchema,
  ReserveRequestSchema,
  ReserveResponseSchema,
  SettleRequestSchema,
  SpendResponseSchema,
  isFreeTier,
  worstCaseMicro,
} from "../src/ledger.ts";

const KEY = randomUUID(); // generated, so no secret-shaped literal is committed
const reserve = { reservationKey: KEY, tenant: "tenant-a", amountMicro: 1500, holdMs: 120_000 };

describe("ledger wire schemas", () => {
  test("a valid reserve request parses", () => {
    expect(ReserveRequestSchema.parse(reserve)).toEqual(reserve);
  });

  test("unsafe integers, negative or fractional amounts and zero are refused", () => {
    for (const amountMicro of [2 ** 53, -1, 1.5, 0, "1500"]) {
      expect(
        ReserveRequestSchema.safeParse({ ...reserve, amountMicro }).success,
        String(amountMicro),
      ).toBe(false);
    }
    expect(SettleRequestSchema.safeParse({ tenant: "t", actualMicro: 2 ** 53 }).success).toBe(
      false,
    );
    expect(SettleRequestSchema.safeParse({ tenant: "t", actualMicro: 0 }).success).toBe(true);
    expect(SettleRequestSchema.safeParse({ tenant: "t", actualMicro: 2 ** 53 - 1 }).success).toBe(
      true,
    );
  });

  test("a reservation key must be a lower-case UUID, never a client's request id", () => {
    for (const reservationKey of [KEY.toUpperCase(), "req-12345678", `${KEY}x`, ""]) {
      expect(ReserveRequestSchema.safeParse({ ...reserve, reservationKey }).success).toBe(false);
    }
  });

  test("unknown fields are refused", () => {
    expect(ReserveRequestSchema.safeParse({ ...reserve, prompt: "hello" }).success).toBe(false);
    expect(SettleRequestSchema.safeParse({ tenant: "t", actualMicro: 1, extra: 1 }).success).toBe(
      false,
    );
    expect(
      GrantRequestSchema.safeParse({
        region: "region-a",
        tenant: "t",
        month: "2026-12",
        shortfallMicro: 1,
        extra: true,
      }).success,
    ).toBe(false);
  });

  test("hold time and month are bounded", () => {
    expect(ReserveRequestSchema.safeParse({ ...reserve, holdMs: 86_400_001 }).success).toBe(false);
    const grant = { region: "region-a", tenant: "t", shortfallMicro: 1 };
    expect(GrantRequestSchema.safeParse({ ...grant, month: "2026-12" }).success).toBe(true);
    for (const month of ["2026-13", "2026-1", "26-12", "2026-00"]) {
      expect(GrantRequestSchema.safeParse({ ...grant, month }).success, month).toBe(false);
    }
  });

  test("an overage budget needs a cap, and only an overage budget may have one", () => {
    expect(BudgetRequestSchema.safeParse({ allowanceMicro: 10, policy: "overage" }).success).toBe(
      false,
    );
    expect(
      BudgetRequestSchema.safeParse({ allowanceMicro: 10, policy: "overage", overageCapMicro: 5 })
        .success,
    ).toBe(true);
    expect(
      BudgetRequestSchema.safeParse({ allowanceMicro: 10, policy: "stop", overageCapMicro: 5 })
        .success,
    ).toBe(false);
    expect(BudgetRequestSchema.safeParse({ allowanceMicro: 10, policy: "stop" }).success).toBe(
      true,
    );
    expect(BudgetRequestSchema.safeParse({ allowanceMicro: 10, policy: "spend" }).success).toBe(
      false,
    );
  });

  test("response unions accept each outcome's own fields only", () => {
    expect(ReserveResponseSchema.safeParse({ outcome: "reserved", month: "2026-12" }).success).toBe(
      true,
    );
    expect(
      ReserveResponseSchema.safeParse({
        outcome: "exhausted",
        policy: "downgrade",
        availableMicro: 3,
      }).success,
    ).toBe(true);
    expect(
      ReserveResponseSchema.safeParse({
        outcome: "exhausted",
        policy: "overage",
        availableMicro: 3,
      }).success,
    ).toBe(false);
    expect(ReserveResponseSchema.safeParse({ outcome: "missing", month: "2026-12" }).success).toBe(
      false,
    );
    expect(
      GrantResponseSchema.safeParse({
        outcome: "granted",
        regionTotalMicro: 9,
        policy: "stop",
        overage: false,
        globalLeftMicro: 0,
      }).success,
    ).toBe(true);
    expect(
      GrantResponseSchema.safeParse({
        outcome: "granted",
        regionTotalMicro: 9,
        policy: "stop",
        overage: false,
      }).success,
    ).toBe(false);
    expect(GrantResponseSchema.safeParse({ outcome: "missing" }).success).toBe(true);
    expect(
      SpendResponseSchema.safeParse({
        month: "2026-12",
        grantedMicro: 1,
        heldMicro: 0,
        spentMicro: 1,
      }).success,
    ).toBe(true);
  });
});

describe("worst-case cost", () => {
  test("rounds up to a whole micro-unit and is exact for large values", () => {
    expect(worstCaseMicro({ price_in: 1, price_out: 0 }, 1, 0)).toBe(1);
    expect(worstCaseMicro({ price_in: 3_000_000, price_out: 15_000_000 }, 1_000, 1_024)).toBe(
      18_360,
    );
    expect(worstCaseMicro({ price_in: 0, price_out: 0 }, 1_000_000, 1_000_000)).toBe(0);
  });

  test("a result past 2^53 is reported, not rounded", () => {
    expect(worstCaseMicro({ price_in: 1_000_000_000, price_out: 0 }, 2 ** 53, 0)).toBeUndefined();
  });

  test("a tier is free only when both prices are 0", () => {
    expect(isFreeTier({ price_in: 0, price_out: 0 })).toBe(true);
    expect(isFreeTier({ price_in: 0, price_out: 1 })).toBe(false);
  });
});
