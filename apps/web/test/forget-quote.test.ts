import { describe, expect, it } from "vitest";
import { keepLabel, quotedTexts } from "../app/(app)/memories/forget-quote.ts";

// The Forget dialog quotes what it removes, and its way out reads by count (rubric 5).
describe("quotedTexts", () => {
  const rows = [
    { id: "a", text: "Use pnpm", kind: "preference" },
    { id: "b", text: "Tabs, not spaces", kind: "convention" },
    { id: "c", text: "Deploys go through CI", kind: "fact" },
  ];

  it("quotes the memories asked about, in the list's order, text only", () => {
    expect(quotedTexts(rows, ["c", "a"])).toEqual([
      { id: "a", text: "Use pnpm" },
      { id: "c", text: "Deploys go through CI" },
    ]);
  });

  it("leaves out an id the list no longer holds", () => {
    expect(quotedTexts(rows, ["b", "z"])).toEqual([{ id: "b", text: "Tabs, not spaces" }]);
    expect(quotedTexts([], ["a"])).toEqual([]);
  });
});

describe("keepLabel", () => {
  it("says it for one memory and them for several", () => {
    expect(keepLabel(1)).toBe("Keep it");
    expect(keepLabel(2)).toBe("Keep them");
    expect(keepLabel(7)).toBe("Keep them");
  });
});
