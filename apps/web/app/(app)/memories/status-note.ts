// What the list's status line says after Archive, Restore or Keep (rubric 3: a success state says what happened and
// where to go next), in the same place and form as the "Forgot…" line. `link` names the word that leads on, and where.
export type StatusChange = "archived" | "restored" | "kept";

export interface StatusNote {
  before: string;
  link: { label: string; href: string } | null;
  after: string;
}

export function statusNote(change: StatusChange, ok: boolean): StatusNote {
  if (!ok)
    return {
      before: "Nothing changed: that memory was already gone or changed. The list shows it as it is now.",
      link: null,
      after: "",
    };
  if (change === "archived")
    return {
      before: "Archived 1 memory. It's under ",
      link: { label: "Archived", href: "/memories?status=archived" },
      after: ", where you can restore it.",
    };
  if (change === "restored")
    return { before: "Restored 1 memory; it's given to new sessions again.", link: null, after: "" };
  return {
    before: "Kept 1 memory. It's ",
    link: { label: "Active", href: "/memories?status=active" },
    after: " now, and given to new sessions.",
  };
}
