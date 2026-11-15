import { describe, expect, it } from "vitest";
import { plural } from "../components/plural.ts";

describe("plural", () => {
  it("uses the plural for zero", () => {
    expect(plural(0, "prompt")).toBe("0 prompts");
  });

  it("uses the singular for one", () => {
    expect(plural(1, "memory", "memories")).toBe("1 memory");
  });

  it("uses the given plural for two", () => {
    expect(plural(2, "memory", "memories")).toBe("2 memories");
  });

  it("groups thousands", () => {
    // Seven digits: every common locale groups these (es-ES and pl-PL leave four-digit numbers ungrouped).
    expect(plural(1234567, "entry", "entries")).toBe(`${(1234567).toLocaleString()} entries`);
    expect(plural(1234567, "entry", "entries")).not.toBe("1234567 entries");
  });
});
