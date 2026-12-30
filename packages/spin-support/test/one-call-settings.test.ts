import { describe, expect, it, vi } from "vitest";
import { settingsReader } from "../src/settings.ts";

const text = (...records: string[]) => records.join("\u001f");

describe("settingsReader", () => {
  it("asks the host once, however many settings are read", () => {
    const readAll = vi.fn(() => text("region=region-a", "ledger_kid=k1", "classifier_key="));
    const getVariable = settingsReader(readAll);
    expect(readAll).not.toHaveBeenCalled();
    expect(getVariable("region")).toBe("region-a");
    expect(getVariable("ledger_kid")).toBe("k1");
    expect(getVariable("classifier_key")).toBe("");
    expect(getVariable("not_declared")).toBeNull();
    expect(readAll).toHaveBeenCalledTimes(1);
  });

  it("keeps a value exactly as given, with '=', spaces and line ends", () => {
    const getVariable = settingsReader(() => text("password= a=b==\n", "region=r"));
    expect(getVariable("password")).toBe(" a=b==\n");
  });

  // A separator inside a value splits its record. No setting is then trusted, so the app's own
  // checks refuse the request as CONFIG_INVALID.
  it.each([
    ["leaves a piece that is no setting", text("region=r", "password=a", "b")],
    ["sets another setting again", text("region=r", "password=a", "region=other")],
    ["is empty", ""],
  ])("gives no setting at all when the text %s", (_name, value) => {
    const getVariable = settingsReader(() => value);
    expect(getVariable("region")).toBeNull();
    expect(getVariable("password")).toBeNull();
  });

  it("gives no setting when the variable is not declared", () => {
    expect(settingsReader(() => null)("region")).toBeNull();
  });
});
