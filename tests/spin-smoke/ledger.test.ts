// The ledger (ADR 0019) under Spin, with no database: each role starts and answers /healthz,
// refuses an unsigned request, and answers 503 quickly when its database cannot be reached.
import { randomBytes, randomUUID } from "node:crypto";
import { importHmacKey } from "@llm-router/auth/assertion";
import { signedJson } from "@llm-router/auth/signed-request";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { startSpinApp, type SpinApp } from "./spin.ts";

// Generated per run, so no key or password is in the repository. The password is also a marker
// for the log check.
const raw = () => new Uint8Array(randomBytes(32));
const KEYS = { ledger: raw(), global: raw(), admin: raw() };
const b64 = (bytes: Uint8Array) => Buffer.from(bytes).toString("base64url");
const DB_PASSWORD = `SECRET-db-${randomUUID()}`;

// Nothing listens on port 1: every database call fails to connect.
const shared = {
  admin_keys: `ak1:${b64(KEYS.admin)}`,
  db_host: "127.0.0.1:1",
  db_user: "ledger_app",
  db_password: DB_PASSWORD,
};
let regionalLedger: SpinApp;
let globalLedger: SpinApp;

beforeAll(async () => {
  globalLedger = await startSpinApp(
    "ledger",
    {
      ...shared,
      ledger_role: "global",
      region: "global",
      caller_keys: `region-a/gk1:${b64(KEYS.global)}`,
      db_name: "ledger_global",
    },
    "ledger-global",
  );
  regionalLedger = await startSpinApp(
    "ledger",
    {
      ...shared,
      ledger_role: "regional",
      region: "region-a",
      caller_keys: `lk1:${b64(KEYS.ledger)}`,
      db_name: "ledger_region_a",
      global_origin: globalLedger.url,
      global_kid: "gk1",
      global_key: b64(KEYS.global),
    },
    "ledger-regional",
  );
}, 90_000);

afterAll(async () => {
  await regionalLedger.stop();
  await globalLedger.stop();
});

async function signed(
  url: string,
  method: "POST" | "PUT",
  path: string,
  body: unknown,
  signer: { kid: string; key: Uint8Array<ArrayBuffer>; audience: string; region: string },
) {
  const key = await importHmacKey(signer.key, "sign");
  const init = await signedJson(
    method,
    path,
    body,
    { ...signer, key },
    "smoke-ledger-0001",
    Date.now(),
  );
  return fetch(`${url}${path}`, init);
}

const reserve = {
  reservationKey: randomUUID(),
  tenant: "smoke-tenant",
  amountMicro: 10,
  holdMs: 60_000,
};

describe("ledger under Spin", () => {
  it("both roles answer /healthz", async () => {
    for (const app of [regionalLedger, globalLedger]) {
      expect((await fetch(`${app.url}/healthz`)).status).toBe(200);
    }
  });

  it("an unsigned request is 401", async () => {
    const response = await fetch(`${regionalLedger.url}/v1/reservations`, {
      method: "POST",
      body: JSON.stringify(reserve),
    });
    expect(response.status).toBe(401);
    const grant = await fetch(`${globalLedger.url}/v1/leases/grant`, {
      method: "POST",
      body: "{}",
    });
    expect(grant.status).toBe(401);
  });

  it("a database that cannot be reached is 503 within the connect bound, not a hang", async () => {
    const started = Date.now();
    const response = await signed(regionalLedger.url, "POST", "/v1/reservations", reserve, {
      kid: "lk1",
      key: KEYS.ledger,
      audience: "ledger",
      region: "region-a",
    });
    expect(response.status).toBe(503);
    expect(response.headers.get("x-llm-router-reason")).toBe("LEDGER_UNAVAILABLE");
    expect(Date.now() - started).toBeLessThan(2000);

    const budget = await signed(
      globalLedger.url,
      "PUT",
      "/v1/admin/budgets/smoke-tenant",
      { allowanceMicro: 10, policy: "stop" },
      { kid: "ak1", key: KEYS.admin, audience: "ledger-admin", region: "global" },
    );
    expect(budget.status).toBe(503);
  });

  it("no log line carries the database password", async () => {
    const { readFileSync } = await import("node:fs");
    for (const app of [regionalLedger, globalLedger]) {
      expect(readFileSync(app.logFile, "utf8")).not.toContain(DB_PASSWORD);
    }
  });
});

// All settings reach the app in one variable, split at U+001F: a value that contains it must be
// refused, not cut short.
it("refuses every request while a setting contains the settings separator", async () => {
  const ledger = await startSpinApp(
    "ledger",
    {
      ...shared,
      db_password: `${DB_PASSWORD}\u001frest`,
      ledger_role: "global",
      region: "global",
      caller_keys: `gk1:${b64(KEYS.global)}`,
      db_name: "ledger_global",
    },
    "ledger-separator",
  );
  try {
    const response = await fetch(`${ledger.url}/v1/grant`, { method: "POST", body: "{}" });
    expect(response.status).toBe(500);
    expect(await response.json()).toMatchObject({ error: { code: "CONFIG_INVALID" } });
  } finally {
    await ledger.stop();
  }
}, 30_000);
