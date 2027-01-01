// The router's ledger client: how an answer of the regional ledger becomes a failure class.
import { describe, expect, it } from "vitest";
import { errorResponse, type ErrorReason } from "@llm-router/contracts";
import { importHmacKey } from "@llm-router/auth/assertion";
import { countsTowardLedgerBreaker, ledgerClient } from "../src/ledger.ts";

async function reserveAnswered(response: Response) {
  const key = await importHmacKey(new Uint8Array(32), "sign");
  const client = ledgerClient({
    origin: "http://ledger.test",
    signer: { kid: "k1", key, audience: "ledger", region: "region-a" },
    fetch: () => Promise.resolve(response),
    requestId: "r1",
    nowMs: () => 0,
  });
  const reservationKey = "00000000-0000-4000-8000-000000000000";
  return client.reserve({ reservationKey, tenant: "t", amountMicro: 1, holdMs: 1000 }, 1000);
}
const refusal = (reason: ErrorReason) => errorResponse(reason, "r1");

describe("a 503 from the regional ledger", () => {
  it("is class grant when only the global ledger failed", async () => {
    const result = await reserveAnswered(refusal("GRANT_UNAVAILABLE"));
    expect(result).toEqual({ ok: false, failure: "grant" });
    expect(countsTowardLedgerBreaker("grant")).toBe(false);
  });

  it("is class unavailable for its own outage, or without a reason", async () => {
    for (const response of [
      refusal("LEDGER_UNAVAILABLE"),
      new Response("upstream connect error", { status: 503 }),
    ]) {
      expect(await reserveAnswered(response)).toEqual({ ok: false, failure: "unavailable" });
    }
    expect(countsTowardLedgerBreaker("unavailable")).toBe(true);
  });
});
