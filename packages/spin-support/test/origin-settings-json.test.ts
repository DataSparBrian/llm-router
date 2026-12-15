import { describe, expect, it } from "vitest";
import { isJsonObject } from "../src/json.ts";
import { parseOrigin } from "../src/origin.ts";
import { InvalidSetting, readMilliseconds } from "../src/settings.ts";

describe("parseOrigin", () => {
  it("accepts http and https origins, with or without a trailing slash", () => {
    expect(parseOrigin("http://mock.test:8090")).toBe("http://mock.test:8090");
    expect(parseOrigin("https://provider.test/")).toBe("https://provider.test");
  });

  it("rejects anything that is not an origin", () => {
    const bad = [
      null,
      "",
      "mock.test:8090",
      "http://h/v1",
      "ftp://h",
      "http://h?x=1",
      "http://h#x",
      "http://u@h",
      "http://:pw@h",
    ];
    for (const value of bad) expect(parseOrigin(value)).toBeUndefined();
  });
});

describe("readMilliseconds", () => {
  const read = (value: string | null) => readMilliseconds(() => value, "x_timeout_ms", 1234);

  it("uses the fallback for an undeclared variable and parses whole milliseconds", () => {
    expect(read(null)).toBe(1234);
    expect(read("1")).toBe(1);
    expect(read("9999999")).toBe(9_999_999);
  });

  it("throws InvalidSetting naming the variable for anything else", () => {
    for (const value of ["", "0", "-1", "1.5", "abc", "1e3", "10000000", " 5"]) {
      expect(() => read(value)).toThrow(InvalidSetting);
    }
    expect(() => read("soon")).toThrow("x_timeout_ms");
  });
});

describe("isJsonObject", () => {
  it("accepts objects and arrays only", () => {
    expect(isJsonObject('{"a":1}')).toBe(true);
    expect(isJsonObject("[]")).toBe(true);
    for (const text of ["42", "null", '"s"', "", '{"a":']) expect(isJsonObject(text)).toBe(false);
  });
});
