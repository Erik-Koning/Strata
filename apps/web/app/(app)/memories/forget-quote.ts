// What the Forget dialog quotes (rubric 5: a forget shows what it will remove before it does). The texts are taken
// from the rows when the person asks, in the order the list shows them, so the dialog keeps quoting them while the
// list changes under it; an id the list doesn't hold (gone already) is left out rather than quoted blank.
export function quotedTexts(rows: readonly { id: string; text: string }[], ids: readonly string[]) {
  const wanted = new Set(ids);
  return rows.filter((r) => wanted.has(r.id)).map((r) => ({ id: r.id, text: r.text }));
}

// The dialog's way out, by how many it would forget.
export const keepLabel = (count: number) => (count === 1 ? "Keep it" : "Keep them");
