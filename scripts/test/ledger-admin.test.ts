import { expect, test } from "vitest";
import { origin, parseCommand } from "../ledger-admin.ts";

test("budget, spend and expire become signed ledger requests", () => {
  expect(parseCommand(["budget", "tenant-a", "1000000", "stop"])).toEqual({
    ledger: "global",
    method: "PUT",
    path: "/v1/admin/budgets/tenant-a",
    body: { allowanceMicro: 1_000_000, policy: "stop" },
  });
  expect(parseCommand(["budget", "t", "10", "overage", "5"]).body).toEqual({
    allowanceMicro: 10,
    policy: "overage",
    overageCapMicro: 5,
  });
  expect(parseCommand(["spend", "t", "region-b", "2026-12"])).toEqual({
    ledger: "region-b",
    method: "GET",
    path: "/v1/admin/spend/t?month=2026-12",
  });
  expect(parseCommand(["expire", "region-a"])).toMatchObject({
    path: "/v1/admin/expire",
    body: {},
  });
});

test("bad arguments are refused before anything is sent", () => {
  for (const args of [
    ["budget", "t", "1.5", "stop"],
    ["budget", "t", "10", "overage"],
    ["budget", "t", "10", "spend"],
    ["budget", "bad tenant", "10", "stop"],
    ["spend", "t", "region-c"],
    ["spend", "t", "global", "2026-13"],
    ["expire", "global"],
    ["delete"],
  ]) {
    expect(() => parseCommand(args), args.join(" ")).toThrow();
  }
});

test("origins default to the local stack's ports and can be overridden", () => {
  expect(origin("global", {})).toBe("http://127.0.0.1:3008");
  expect(origin("region-b", { LEDGER_B_PORT: "13007" })).toBe("http://127.0.0.1:13007");
  expect(origin("region-a", { LEDGER_A_ORIGIN: "https://ledger.example.com" })).toBe(
    "https://ledger.example.com",
  );
});
