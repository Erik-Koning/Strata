// What Add a memory's action returns, and why it refuses a save. Kept apart from actions.ts ("use server" modules
// export only actions) so the refusal can be tested without a session.
export interface AddState {
  error: string | null;
  saved: number;
  // How many saves were refused: the form remounts its fields on each refusal, so every field (the Kind select
  // included, whose defaultValue React doesn't re-apply after mount) shows the draft again.
  refused?: number;
  // What was typed, when the save was refused: React resets the form after its action, so the form shows this again.
  draft?: { text: string; kind: string; project: string };
}

// The refusal for a draft that can't be saved, or null when it can.
export function refuseDraft(prev: AddState, form: FormData): AddState | null {
  const raw = String(form.get("text") ?? "");
  const text = raw.trim();
  const error =
    text.length < 3
      ? "Write the memory first: a sentence your agents should keep."
      : text.length > 4000
        ? "Keep it under 4,000 characters."
        : null;
  if (!error) return null;
  const draft = { text: raw, kind: String(form.get("kind") ?? ""), project: String(form.get("project") ?? "") };
  return { error, saved: prev.saved, refused: (prev.refused ?? 0) + 1, draft };
}
