"use client";
// A time as people read it ("3 h ago"), with the exact time, in the viewer's zone, on hover or focus.
// The server doesn't know the viewer's locale or zone, so the first render (on the server and in hydration) shows
// the same fixed UTC text on both sides; the viewer's own relative and exact times replace it after mount.
// The time takes focus so the exact time can be seen without a mouse: on focus (Tab, or a tap on a phone) the exact
// time is drawn over the relative text, on one line, while the relative text keeps its place unseen. Nothing around
// it moves or rewraps (a wider time would push a wrapping row's next item onto a new line); where the exact time would
// run past the card that clips it, it slides left to fit. Where it still covers its neighbours (a narrow row), Escape
// hides it and shows the relative text again while focus stays put, until focus leaves (WCAG 1.4.13); the focus ring
// then goes round the relative text.
// Its own classes, whatever the caller adds: on phones a 44 px tap area made of padding cancelled by negative margin,
// so the layout doesn't move; and the focus ring drawn round the exact time, not on that tap area or on a stretched
// flex item's full height (important, to beat the global :focus-visible ring). Alignment is the caller's.
import { type FocusEvent, type KeyboardEvent, useEffect, useState } from "react";

function relative(then: number, now: number): string {
  const s = Math.round((now - then) / 1000);
  if (s < 45) return "just now";
  const m = Math.round(s / 60);
  if (m < 60) return `${m} min ago`;
  const h = Math.round(m / 60);
  if (h < 24) return `${h} h ago`;
  const d = Math.round(h / 24);
  if (d < 30) return `${d} d ago`;
  return new Date(then).toLocaleDateString(undefined, { day: "numeric", month: "short", year: "numeric" });
}

/** The same text wherever it's rendered: built from the date's UTC parts, so no locale data is involved. */
export function utcText(at: string): string {
  const date = new Date(at);
  return Number.isNaN(date.getTime()) ? at : `${date.toISOString().slice(0, 16).replace("T", " ")} UTC`;
}

export const OWN =
  "group focus-visible:outline-hidden! max-sm:-my-3.5 max-sm:inline-block max-sm:min-w-11 max-sm:py-3.5";
export const RING =
  "absolute top-0 left-0 z-10 -mx-1 -my-0.5 hidden whitespace-nowrap rounded-[4px] bg-surface px-1 py-0.5 " +
  "outline-[var(--focus)] group-focus:block group-focus-visible:outline-2 group-data-dismissed:hidden!";
// The relative text: unseen while the exact time is drawn over it; seen again, with the focus ring, once dismissed.
export const RELATIVE =
  "rounded-[2px] outline-offset-2 outline-[var(--focus)] group-focus:invisible group-data-dismissed:visible! " +
  "group-data-dismissed:group-focus-visible:outline-2";

/** Escape hides the shown exact time without moving focus; leaving the time clears that, so the next focus shows it.
 * Set on the element itself (like fit's slide), so a re-render of the clock doesn't undo it. */
export function dismiss(event: KeyboardEvent<HTMLElement>) {
  if (event.key !== "Escape" || "dismissed" in event.currentTarget.dataset) return;
  event.currentTarget.dataset.dismissed = "";
  // Only this Escape is spent here: one that finds nothing to hide still reaches a dialog or menu around the time.
  event.stopPropagation();
}

export function undismiss(event: FocusEvent<HTMLElement>) {
  delete event.currentTarget.dataset.dismissed;
}

/** Slides the shown exact time left by as much as it would run past the box it sits in: the nearest one that clips or
 * has a background of its own (a card, a tinted row), else the window. */
export function fit(event: FocusEvent<HTMLElement>) {
  const ring = event.currentTarget.querySelector<HTMLElement>("[data-exact]");
  if (!ring) return;
  ring.style.translate = "";
  const box = ring.getBoundingClientRect();
  let left = 0;
  let right = document.documentElement.clientWidth;
  for (let el = event.currentTarget.parentElement; el; el = el.parentElement) {
    const style = getComputedStyle(el);
    if (style.overflowX !== "visible" || style.backgroundColor !== "rgba(0, 0, 0, 0)") {
      const clip = el.getBoundingClientRect();
      left = Math.max(left, clip.left);
      right = Math.min(right, clip.right);
      break;
    }
  }
  const over = box.right - (right - 4);
  if (over > 0) ring.style.translate = `${-Math.ceil(Math.min(over, Math.max(0, box.left - (left + 4))))}px`;
}

export function Ago({ at, className }: { at: string; className?: string }) {
  const then = new Date(at).getTime();
  const [now, setNow] = useState<number | null>(null);
  useEffect(() => {
    setNow(Date.now());
    const timer = setInterval(() => setNow(Date.now()), 30_000);
    return () => clearInterval(timer);
  }, []);
  const mounted = now !== null;
  const exact = mounted
    ? new Date(at).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" })
    : utcText(at);
  return (
    <time
      dateTime={at}
      title={exact}
      // biome-ignore lint/a11y/noNoninteractiveTabindex: focus is how a keyboard user reveals the exact time (rubric 7).
      tabIndex={0}
      onFocus={mounted ? fit : undefined}
      onKeyDown={mounted ? dismiss : undefined}
      onBlur={mounted ? undismiss : undefined}
      className={className ? `${OWN} ${className}` : OWN}
    >
      {mounted ? (
        <>
          <span className="relative">
            <span aria-hidden className={RELATIVE}>
              {relative(then, now)}
            </span>
            <span aria-hidden data-exact className={RING}>
              {exact}
            </span>
          </span>
          <span className="sr-only">{exact}</span>
        </>
      ) : (
        <span aria-hidden={false}>{exact}</span>
      )}
    </time>
  );
}
