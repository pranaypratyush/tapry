import { describe, expect, it } from "vitest";
import { parseExportSelection } from "@tapry/shared";

describe("versioned export selection", () => {
  it("defaults an absent legacy selection to the full output set", () => {
    expect(parseExportSelection(undefined)).toEqual({ version: 1, mode: "full" });
  });

  it("keeps explicit supported selections", () => {
    expect(parseExportSelection({ version: 1, mode: "full" })).toEqual({ version: 1, mode: "full" });
    expect(parseExportSelection({ version: 1, mode: "combined-first" })).toEqual({ version: 1, mode: "combined-first" });
  });

  it("rejects malformed or unsupported selections rather than silently changing a recipe", () => {
    for (const value of [null, {}, { version: 2, mode: "full" }, { version: 1, mode: "unexpected" }, { version: 1, mode: "full", extra: true }]) {
      expect(() => parseExportSelection(value)).toThrow();
    }
  });
});
