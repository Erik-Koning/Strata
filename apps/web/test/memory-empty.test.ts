import { describe, expect, it } from "vitest";
import { emptyCopy } from "../app/(app)/memories/empty.ts";

const none = { q: "", kind: "all", project: "", status: "all" } as const;

// Rubric 3: an empty list says why, and only blames a search when there is one (#151).
describe("emptyCopy", () => {
  it("says nothing is remembered yet with no filter at all", () => {
    expect(emptyCopy(none)).toMatchObject({ title: "Nothing remembered yet", clear: false });
  });

  it("gives Candidates and Archived their own reason when there is no search", () => {
    expect(emptyCopy({ ...none, status: "candidate" })).toEqual({
      title: "Nothing waiting for a yes",
      body: "What the assistant says, rather than you, lands here until you keep it.",
      clear: false,
    });
    expect(emptyCopy({ ...none, status: "archived" })).toEqual({
      title: "Nothing archived",
      body: "Memories you archive, and ones that reach their expiry, wait here and can be restored.",
      clear: false,
    });
    expect(emptyCopy({ ...none, status: "active" })).toMatchObject({ title: "Nothing active yet", clear: false });
  });

  it("keeps the filter copy and Clear filters for a search, kind or project, on any status", () => {
    for (const f of [
      { ...none, q: "pnpm" },
      { ...none, kind: "fact" as const, status: "candidate" as const },
      { ...none, project: "strata", status: "archived" as const },
    ]) {
      expect(emptyCopy(f)).toEqual({
        title: "Nothing matches these filters",
        body: "Try another search, or clear the filters to see everything.",
        clear: true,
      });
    }
  });
});
