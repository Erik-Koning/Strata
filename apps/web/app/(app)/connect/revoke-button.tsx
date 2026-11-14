"use client";
// Revoke asks before it acts, in place: the Revoke button turns into "Revoke now" and Cancel. Focus follows the
// keyboard through it (WCAG 2.4.3): asking moves focus to Cancel, the safe default; Cancel or Escape puts the Revoke
// button back and focuses it; once the key is revoked the button is gone, so focus goes to the key's row, which now
// reads "Revoked". "Revoke now" stays focusable while it works (aria-disabled, not disabled, which would drop focus).
import { type KeyboardEvent, useRef, useState, useTransition } from "react";
import { revoke } from "./actions.ts";

export function RevokeButton({ id, name }: { id: string; name: string }) {
  const [asking, setAsking] = useState(false);
  const [pending, start] = useTransition();
  const rootRef = useRef<HTMLSpanElement>(null);
  // Where focus goes after the next render: set by the person's own move, so a re-render alone never takes focus.
  const focusNext = useRef<"cancel" | "revoke" | null>(null);

  // A button that just mounted takes focus when the move that mounted it asked for it there.
  const takeFocus = (which: "cancel" | "revoke") => (el: HTMLButtonElement | null) => {
    if (!el || focusNext.current !== which) return;
    focusNext.current = null;
    el.focus();
  };

  function ask() {
    focusNext.current = "cancel";
    setAsking(true);
  }

  function cancel() {
    if (pending) return;
    focusNext.current = "revoke";
    setAsking(false);
  }

  function onKeyDown(event: KeyboardEvent<HTMLSpanElement>) {
    if (event.key !== "Escape" || pending) return;
    event.stopPropagation();
    cancel();
  }

  function confirm() {
    if (pending) return;
    // The row outlives this button; it takes focus once the key is revoked. Its ring sits inside its edge so the
    // card around it can't clip it.
    const row = rootRef.current?.closest("li");
    start(async () => {
      await revoke(id);
      // Only where focus was on the ask (now gone, so on the body) or still is: never pull it from elsewhere.
      const active = document.activeElement;
      if (!row?.isConnected || (active && active !== document.body && !row.contains(active))) return;
      row.tabIndex = -1;
      row.style.outlineOffset = "-2px";
      row.focus();
    });
  }

  if (!asking)
    return (
      <button ref={takeFocus("revoke")} type="button" className="btn btn-quiet btn-sm text-danger" onClick={ask}>
        Revoke
      </button>
    );
  return (
    // biome-ignore lint/a11y/noStaticElementInteractions: Escape here only cancels the ask its two buttons make.
    <span ref={rootRef} className="flex items-center gap-1.5" onKeyDown={onKeyDown}>
      <button
        type="button"
        className="btn btn-danger btn-sm"
        aria-disabled={pending || undefined}
        onClick={confirm}
        aria-label={`Revoke ${name} now`}
      >
        {pending ? "Revoking…" : "Revoke now"}
      </button>
      <button
        ref={takeFocus("cancel")}
        type="button"
        className="btn btn-quiet btn-sm"
        aria-disabled={pending || undefined}
        onClick={cancel}
      >
        Cancel
      </button>
    </span>
  );
}
