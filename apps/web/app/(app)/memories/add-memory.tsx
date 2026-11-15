"use client";
import { Plus } from "lucide-react";
import { Fragment, useActionState, useEffect, useRef } from "react";
import { addMemory } from "./actions.ts";
import type { AddState } from "./add-draft.ts";
import { useStatusLine } from "./status-line.tsx";

export function AddMemory({ projects }: { projects: string[] }) {
  const [state, action, pending] = useActionState<AddState, FormData>(addMemory, { error: null, saved: 0 });
  const form = useRef<HTMLFormElement>(null);
  const details = useRef<HTMLDetailsElement>(null);
  const summary = useRef<HTMLElement>(null);
  const text = useRef<HTMLTextAreaElement>(null);
  const [, setDone] = useStatusLine();
  // The line is cleared as a save starts, so a second "Saved 1 memory" is announced again rather than left as
  // unchanged text.
  useEffect(() => {
    if (pending) setDone(null);
  }, [pending, setDone]);
  // Once saved, the form closes with focus inside it, which would leave focus on the page's body (rubric 1): it goes
  // back to "Add a memory", and the list's status line says what happened (rubric 3). A failed save keeps the form
  // open, with the text, and its alert.
  useEffect(() => {
    if (!state.saved) return;
    form.current?.reset();
    if (details.current) details.current.open = false;
    summary.current?.focus();
    setDone({ kind: "saved", ok: true });
  }, [state.saved, setDone]);
  // A refused save remounts the fields (below), so focus would fall to the page's body from the Project field, where
  // Enter submits too: it goes to the text, which the refusal is about and whose description is the alert.
  useEffect(() => {
    if (state.refused) text.current?.focus();
  }, [state.refused]);
  return (
    <details ref={details} className="group mb-6">
      <summary ref={summary} className="btn btn-primary w-fit cursor-pointer list-none">
        <Plus size={16} aria-hidden /> Add a memory
      </summary>
      <form
        ref={form}
        action={action}
        // A second submit while saving is ignored here rather than by disabling the button, which would drop focus to
        // the page's body while it runs (as Forget does in memory-list.tsx).
        onSubmit={(e) => {
          if (pending) e.preventDefault();
        }}
        className="card mt-3 grid gap-4 p-5 sm:grid-cols-[minmax(0,1fr)_200px_200px]"
      >
        {/* Remounted on each refusal so every field shows the draft again: React doesn't re-apply a select's
            defaultValue after mount, so Kind would otherwise go back to its first value and a retry save the wrong kind. */}
        <Fragment key={state.refused ?? 0}>
          <div className="sm:col-span-3">
            <label className="label" htmlFor="text">
              What should your agents remember?
            </label>
            <textarea
              ref={text}
              id="text"
              name="text"
              className="input"
              placeholder="We deploy from the release branch, never from main."
              defaultValue={state.draft?.text ?? ""}
              aria-describedby={state.error ? "add-error" : undefined}
              required
            />
          </div>
          <div>
            <label className="label" htmlFor="kind">
              Kind
            </label>
            <select id="kind" name="kind" className="input" defaultValue={state.draft?.kind ?? "convention"}>
              <option value="preference">Preference</option>
              <option value="convention">Convention</option>
              <option value="decision">Decision</option>
              <option value="fact">Fact</option>
            </select>
          </div>
          <div>
            <label className="label" htmlFor="project">
              Project
            </label>
            <input
              id="project"
              name="project"
              className="input"
              list="project-list"
              placeholder="All projects"
              defaultValue={state.draft?.project ?? ""}
            />
            <datalist id="project-list">
              {projects.map((p) => (
                <option key={p} value={p} />
              ))}
            </datalist>
          </div>
        </Fragment>
        <div className="flex items-end">
          <button type="submit" className="btn btn-primary btn-field w-full" aria-disabled={pending || undefined}>
            {pending ? "Saving…" : "Save memory"}
          </button>
        </div>
        {state.error ? (
          <p id="add-error" role="alert" className="text-[14px] text-danger sm:col-span-3">
            {state.error}
          </p>
        ) : null}
      </form>
    </details>
  );
}
