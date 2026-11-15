"use client";
// A session id cut to the part that tells sessions apart, with the whole id on hover or focus, as Ago does for times.
// OpenCode's ids all begin "ses_", so the first characters alone read the same for every session: a long id shows its
// start and its end ("ses_…9f2a1c"). On focus (Tab, or a tap on a phone) the whole id is drawn over the short one on
// one line, sliding left to stay inside the card, and Escape hides it again (WCAG 1.4.13); a screen reader hears the
// whole id, and the <data> element carries it as its value. An id short enough to show whole is plain text.
import { dismiss, fit, OWN, RELATIVE, RING, undismiss } from "./time.tsx";

const HEAD = 4;
const TAIL = 6;

/** The start and the end of a long id, with an ellipsis between; a short id whole. */
export function shortSession(id: string): string {
  return id.length <= HEAD + TAIL + 3 ? id : `${id.slice(0, HEAD)}…${id.slice(-TAIL)}`;
}

export function SessionId({ id, className }: { id: string; className?: string }) {
  const short = shortSession(id);
  if (short === id) {
    return (
      <span title={`Session ${id}`} className={className}>
        {id}
      </span>
    );
  }
  return (
    // biome-ignore lint/a11y/noStaticElementInteractions: the handlers only place and dismiss the whole id shown on focus.
    <data
      value={id}
      title={`Session ${id}`}
      // biome-ignore lint/a11y/noNoninteractiveTabindex: focus is how a keyboard user reveals the whole id (rubric 7).
      tabIndex={0}
      onFocus={fit}
      onKeyDown={dismiss}
      onBlur={undismiss}
      className={className ? `${OWN} ${className}` : OWN}
    >
      <span className="relative">
        <span aria-hidden className={RELATIVE}>
          {short}
        </span>
        <span aria-hidden data-exact className={RING}>
          {id}
        </span>
      </span>
      <span className="sr-only">Session {id}</span>
    </data>
  );
}
