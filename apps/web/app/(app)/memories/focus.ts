// Where focus goes once an action takes rows out of the list (rubric 1: a keyboard user keeps their place). The rows
// after the last one acted on come first, nearest first, then the rows before it, nearest first: the next row, or the
// previous one when it was the last.
export function landingOrder(ids: readonly string[], removed: readonly string[]): string[] {
  const gone = new Set(removed);
  let last = -1;
  ids.forEach((id, i) => {
    if (gone.has(id)) last = i;
  });
  if (last < 0) return [];
  const after = ids.slice(last + 1).filter((id) => !gone.has(id));
  const before = ids
    .slice(0, last)
    .filter((id) => !gone.has(id))
    .reverse();
  return [...after, ...before];
}
