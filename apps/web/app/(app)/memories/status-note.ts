// What the list's status line says after Archive, Restore or Keep (rubric 3: a success state says what happened and
// where to go next), in the same place and form as the "Forgot…" line. `link` names the word that leads on, and where.
// `showing` is the status the list is filtered to: when the memory went to that status, the line says it's here rather
// than pointing at the page the person is already on. `ok: false` is neutral, not a success: nothing changed.
import type { MemoryStatus } from "@strata/contracts";

export type StatusChange = "archived" | "restored" | "kept";

export interface StatusNote {
  before: string;
  link: { label: string; href: string } | null;
  after: string;
}

export function statusNote(change: StatusChange, ok: boolean, showing: MemoryStatus | "all" = "all"): StatusNote {
  if (!ok)
    return {
      before: "Nothing changed: that memory was already gone or changed. The list shows it as it is now.",
      link: null,
      after: "",
    };
  if (change === "archived" && showing === "archived")
    return { before: "Archived 1 memory. It's listed here, where you can restore it.", link: null, after: "" };
  if (change === "archived")
    return {
      before: "Archived 1 memory. It's under ",
      link: { label: "Archived", href: "/memories?status=archived" },
      after: ", where you can restore it.",
    };
  if (change === "restored")
    return { before: "Restored 1 memory; it's given to new sessions again.", link: null, after: "" };
  if (showing === "active")
    return { before: "Kept 1 memory. It's listed here now, and given to new sessions.", link: null, after: "" };
  return {
    before: "Kept 1 memory. It's ",
    link: { label: "Active", href: "/memories?status=active" },
    after: " now, and given to new sessions.",
  };
}
