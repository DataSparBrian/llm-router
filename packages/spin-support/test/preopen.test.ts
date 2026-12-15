import { describe, expect, it } from "vitest";
import { findPreopen } from "../src/preopen.ts";

describe("findPreopen", () => {
  it("returns the path relative to the matching mount", () => {
    expect(findPreopen("/config/gateway.yaml", ["/config"])).toEqual({
      index: 0,
      relative: "gateway.yaml",
    });
  });

  it("accepts a mount written with a trailing slash", () => {
    expect(findPreopen("/config/gateway.yaml", ["/config/"])).toEqual({
      index: 0,
      relative: "gateway.yaml",
    });
  });

  it("prefers the longest matching mount", () => {
    expect(findPreopen("/config/app/x.yaml", ["/", "/config", "/config/app"])).toEqual({
      index: 2,
      relative: "x.yaml",
    });
  });

  it("uses the root mount when nothing longer matches", () => {
    expect(findPreopen("/config/x.yaml", ["/", "/data"])).toEqual({
      index: 0,
      relative: "config/x.yaml",
    });
  });

  it("does not treat a name prefix as a directory", () => {
    expect(findPreopen("/configs/x.yaml", ["/config"])).toBeUndefined();
  });

  it("refuses relative paths and dot segments", () => {
    expect(findPreopen("config/x.yaml", ["/"])).toBeUndefined();
    expect(findPreopen("/config/../etc/x", ["/config"])).toBeUndefined();
    expect(findPreopen("/config/./x.yaml", ["/config"])).toBeUndefined();
  });

  it("refuses the mount directory itself and unmounted paths", () => {
    expect(findPreopen("/config", ["/config"])).toBeUndefined();
    expect(findPreopen("/other/x.yaml", ["/config"])).toBeUndefined();
    expect(findPreopen("/x.yaml", [])).toBeUndefined();
  });
});
