import { describe, expect, it } from "vitest";
import { statusNote } from "../app/(app)/memories/status-note.ts";

const say = (n: ReturnType<typeof statusNote>) => `${n.before}${n.link?.label ?? ""}${n.after}`;

// Archive, Restore and Keep say what happened and where the memory went (rubric 3), like the "Forgot…" line.
describe("statusNote", () => {
  it("says an archive went to Archived, and links there", () => {
    const n = statusNote("archived", true);
    expect(say(n)).toBe("Archived 1 memory. It's under Archived, where you can restore it.");
    expect(n.link?.href).toBe("/memories?status=archived");
  });

  it("says a restored memory is given to new sessions again", () => {
    const n = statusNote("restored", true);
    expect(say(n)).toBe("Restored 1 memory; it's given to new sessions again.");
    expect(n.link).toBeNull();
  });

  it("says a kept candidate is active now, and links to Active", () => {
    const n = statusNote("kept", true);
    expect(say(n)).toBe("Kept 1 memory. It's Active now, and given to new sessions.");
    expect(n.link?.href).toBe("/memories?status=active");
  });

  it("says an archive is listed here, without a link, when the list already shows Archived", () => {
    const n = statusNote("archived", true, "archived");
    expect(say(n)).toBe("Archived 1 memory. It's listed here, where you can restore it.");
    expect(n.link).toBeNull();
  });

  it("says a kept memory is listed here, without a link, when the list already shows Active", () => {
    const n = statusNote("kept", true, "active");
    expect(say(n)).toBe("Kept 1 memory. It's listed here now, and given to new sessions.");
    expect(n.link).toBeNull();
  });

  it("still links to Archived from another filter", () => {
    expect(statusNote("archived", true, "active").link?.href).toBe("/memories?status=archived");
  });

  it("says a saved memory is active and given to new sessions", () => {
    for (const showing of ["all", "active"] as const) {
      const n = statusNote("saved", true, showing);
      expect(say(n)).toBe("Saved 1 memory. It's active and given to new sessions.");
      expect(n.link).toBeNull();
    }
  });

  it("says a saved memory is under Active, and links there, when the list shows candidates or archived", () => {
    for (const showing of ["candidate", "archived"] as const) {
      const n = statusNote("saved", true, showing);
      expect(say(n)).toBe("Saved 1 memory. It's under Active, and given to new sessions.");
      expect(n.link?.href).toBe("/memories?status=active");
    }
  });

  it("says nothing changed when the server found nothing to change", () => {
    for (const change of ["archived", "restored", "kept"] as const) {
      const n = statusNote(change, false);
      expect(say(n)).toMatch(/^Nothing changed/);
      expect(n.link).toBeNull();
    }
  });
});
