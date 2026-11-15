import type { MemoryKind, MemoryStatus } from "@strata/contracts";

// What an empty list says (rubric 3: a list with nothing in it says why). A search, or a kind or project filter, gets
// "nothing matches" and a way to clear it; a status tab with no search gets that status's own reason, since the person
// did nothing wrong by opening it.
export interface EmptyCopy {
  title: string;
  body: string;
  clear: boolean;
}

const FIRST =
  "Memories appear as your sessions tell Claude what to keep (“we always use pnpm here”), or when you add one above.";

export function emptyCopy(f: {
  q: string;
  kind: MemoryKind | "all";
  project: string;
  status: MemoryStatus | "all";
}): EmptyCopy {
  if (f.q || f.project || f.kind !== "all")
    return {
      title: "Nothing matches these filters",
      body: "Try another search, or clear the filters to see everything.",
      clear: true,
    };
  switch (f.status) {
    case "candidate":
      return {
        title: "Nothing waiting for a yes",
        body: "What the assistant says, rather than you, lands here until you keep it.",
        clear: false,
      };
    case "archived":
      return {
        title: "Nothing archived",
        body: "Memories you archive, and ones that reach their expiry, wait here and can be restored.",
        clear: false,
      };
    case "active":
      return { title: "Nothing active yet", body: FIRST, clear: false };
    default:
      return { title: "Nothing remembered yet", body: FIRST, clear: false };
  }
}
