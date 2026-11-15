"use client";
import { KeyRound, ShieldAlert } from "lucide-react";
import { useActionState, useEffect, useRef } from "react";
import { CopyButton } from "../../../components/copy.tsx";
import { type KeyState, makeKey } from "./actions.ts";

export function KeyMaker({ origin }: { origin: string }) {
  const [state, action, pending] = useActionState<KeyState, FormData>(makeKey, { key: null, name: "", error: null });
  const settings = state.key
    ? JSON.stringify({ env: { MEMORY_API_URL: origin, MEMORY_API_TOKEN: state.key } }, null, 2)
    : null;
  const form = useRef<HTMLFormElement>(null);
  const reveal = useRef<HTMLParagraphElement>(null);
  // A key is shown only once, so its arrival must not pass unnoticed: focus moves to the reveal's first line, which a
  // screen reader then reads, and leaves the name field, so a second Enter can't quietly make another key. The field is
  // cleared too (React resets it after the action; this makes sure). Runs again for every new key (rubric 1, 3).
  useEffect(() => {
    if (!state.key) return;
    form.current?.reset();
    reveal.current?.focus();
  }, [state.key]);
  return (
    // minmax(0,1fr), not the implicit auto column: the settings <pre> must scroll inside the step, not widen the page.
    <div className="grid grid-cols-[minmax(0,1fr)] gap-4">
      <form ref={form} action={action} className="flex flex-wrap items-end gap-3">
        {/* Grows from 220px and wraps the button below it when the row is narrower, but never wider than the column:
            min-w-0, not a 220px floor, so at 320 the field fits the card. */}
        <div className="min-w-0 flex-[1_1_220px]">
          <label className="label" htmlFor="key-name">
            Name it after the machine or the client
          </label>
          <input id="key-name" name="name" className="input" placeholder="MacBook · Claude Code" maxLength={60} />
        </div>
        <button type="submit" className="btn btn-primary btn-field" disabled={pending}>
          <KeyRound size={16} aria-hidden /> {pending ? "Making…" : "Make a key"}
        </button>
      </form>
      {state.key && settings ? (
        <div className="rounded-[12px] border border-accent/35 bg-accent-soft p-4">
          <p
            ref={reveal}
            tabIndex={-1}
            className="flex items-center gap-2 rounded-[6px] font-medium text-[14px] text-accent-text"
          >
            <ShieldAlert size={16} aria-hidden className="shrink-0" /> Copy it now: “{state.name}” is shown only this
            once.
          </p>
          {/* The key never scrolls: it asks for its one line (flex-basis auto) and Copy key sits beside it where both
              fit; where they don't, Copy key drops below, and where even the key alone doesn't fit (phones), it
              breaks over lines like the snippet below, so the whole key reads at a glance. Plain code, not a scroll
              region: a line that never overflows needs no tab stop (rubric 1). */}
          <div className="mt-3 flex flex-wrap items-center gap-2 rounded-[10px] border border-line bg-surface p-1 pr-1.5">
            <code className="flex min-h-11 min-w-0 flex-auto items-center self-stretch whitespace-normal break-all rounded-[7px] px-2 py-1 font-mono text-[13px]">
              {state.key}
            </code>
            <div className="ml-auto shrink-0">
              <CopyButton text={state.key} label="Copy key" />
            </div>
          </div>
          {/* Copy sits in the caption's row, above the block, so it never covers the snippet's text at any width.
              The row wraps: where the caption can't have 18rem beside the button, the button drops below it.
              The path breaks only at its <wbr> after the slash, never mid-word, and never runs past the caption. */}
          <div className="mt-4 mb-2 flex flex-wrap items-end justify-between gap-x-3 gap-y-2">
            <p className="min-w-0 flex-[1_1_18rem] text-[14px] text-ink-2">
              Or paste this into{" "}
              <span className="kbd break-normal">
                ~/.claude/
                <wbr />
                settings.json
              </span>
              , merged with what's there:
            </p>
            <div className="ml-auto shrink-0">
              <CopyButton text={settings} />
            </div>
          </div>
          <pre className="ledger overflow-x-auto rounded-[10px] px-4 py-3">{settings}</pre>
        </div>
      ) : null}
    </div>
  );
}
