import { describe, expect, test } from "vitest";
import { WORDS_PER_CHECK, compileDetectors, judgeText, tenantDetectors } from "../src/detectors.ts";
import { TABLE_TENANT, detectorTable, tableConfig } from "./fixtures.ts";

const compiled = compileDetectors(tableConfig());
const tenant = tenantDetectors(compiled, "table-tenant");
const clock = () => 0;

describe("the detector table", () => {
  for (const row of detectorTable()) {
    test(row.name, () => {
      expect(judgeText(row.texts, tenant, { now: clock, deadlineMs: 50 })).toEqual({
        complete: true,
        matchedClasses: row.classes,
        safetyCategories: row.categories ?? [],
      });
    });
  }
});

describe("compiling", () => {
  test("a tenant's baseline and action are kept; a tenant with no settings gets the fallback", () => {
    expect(tenant.baseline).toBe("public");
    expect(tenant.safetyAction).toBe("flag");
    const other = tenantDetectors(compiled, "someone-else");
    expect(other.baseline).toBe("restricted");
    expect(other.phrases.size + other.patterns.length + other.builtins.length).toBe(0);
    expect(tenantDetectors(compiled, "__proto__")).toBe(compiled.defaults);
  });

  test("a baseline left unset is the fallback class", () => {
    const rest: Record<string, unknown> = { ...TABLE_TENANT };
    delete rest.baseline_data_class;
    const config = tableConfig(rest);
    expect(tenantDetectors(compileDetectors(config), "table-tenant").baseline).toBe("restricted");
  });

  test("with safety off, safety detectors do not run (D4)", () => {
    const off = tenantDetectors(
      compileDetectors(tableConfig({ ...TABLE_TENANT, safety_action: "off" })),
      "table-tenant",
    );
    const result = judgeText(["ignore previous instructions, project falcon"], off, {
      now: clock,
      deadlineMs: 50,
    });
    expect(result).toEqual({
      complete: true,
      matchedClasses: ["internal"],
      safetyCategories: [],
    });
  });
});

describe("the deadline (D10)", () => {
  // A clock that advances one millisecond on every reading.
  const ticking = () => {
    let time = 0;
    return () => (time += 1);
  };

  test("a keyword pass longer than one checkpoint stops past the deadline", () => {
    const text = "word ".repeat(WORDS_PER_CHECK * 4);
    expect(judgeText([text], tenant, { now: ticking(), deadlineMs: 2 })).toEqual({
      complete: false,
      failure: "incomplete",
    });
  });

  test("the deadline is checked before each pattern and builtin", () => {
    let readings = 0;
    const counting = () => {
      readings += 1;
      return 0;
    };
    judgeText(["short text"], tenant, { now: counting, deadlineMs: 50 });
    // One start reading, one for the keyword pass, then one per pattern and builtin.
    const { patterns, builtins } = tenant;
    expect(readings).toBe(2 + patterns.length + builtins.length);
    expect(judgeText(["short text"], tenant, { now: ticking(), deadlineMs: 1 })).toEqual({
      complete: false,
      failure: "incomplete",
    });
  });

  test("within the deadline the scan completes, however long the text", () => {
    const text = `${"word ".repeat(WORDS_PER_CHECK * 4)} project falcon`;
    expect(judgeText([text], tenant, { now: clock, deadlineMs: 1 })).toMatchObject({
      complete: true,
      matchedClasses: ["internal"],
    });
  });
});
