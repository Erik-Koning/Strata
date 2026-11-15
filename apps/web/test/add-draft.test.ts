import { describe, expect, it } from "vitest";
import { refuseDraft } from "../app/(app)/memories/add-draft.ts";

const form = (fields: Record<string, string>) => {
  const f = new FormData();
  for (const [k, v] of Object.entries(fields)) f.set(k, v);
  return f;
};

// Add a memory's refusal hands back everything typed, Kind included, so a retry saves what the person chose.
describe("refuseDraft", () => {
  it("refuses a too-short memory and keeps the draft as typed, kind and project included", () => {
    const state = refuseDraft({ error: null, saved: 2 }, form({ text: " ok ", kind: "decision", project: "web" }));
    expect(state).toEqual({
      error: "Write the memory first: a sentence your agents should keep.",
      saved: 2,
      refused: 1,
      draft: { text: " ok ", kind: "decision", project: "web" },
    });
  });

  it("refuses a memory over 4,000 characters", () => {
    const state = refuseDraft({ error: null, saved: 0 }, form({ text: "x".repeat(4001), kind: "fact" }));
    expect(state?.error).toBe("Keep it under 4,000 characters.");
    expect(state?.draft?.kind).toBe("fact");
  });

  it("counts each refusal, so the form remounts its fields every time", () => {
    const first = refuseDraft({ error: null, saved: 0 }, form({ text: "a", kind: "preference" }));
    const second = first && refuseDraft(first, form({ text: "b", kind: "preference" }));
    expect(second?.refused).toBe(2);
  });

  it("lets a memory that can be saved through", () => {
    expect(refuseDraft({ error: null, saved: 0 }, form({ text: "Use pnpm", kind: "preference" }))).toBeNull();
  });
});
