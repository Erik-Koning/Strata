"use client";
// A time as people read it ("3 h ago"), with the exact time, in the viewer's zone, on hover or focus.
// The server doesn't know the viewer's locale or zone, so the first render (on the server and in hydration) shows
// the same fixed UTC text on both sides; the viewer's own relative and exact times replace it after mount.
// The time takes focus so the exact time can be seen without a mouse: on focus (Tab, or a tap on a phone) the relative
// text gives way to it in place (a floating tooltip would be clipped by the cards it sits in).
// Its own classes, whatever the caller adds: self-start, so as a stretched flex item it keeps its own height;
// on phones a 44 px tap area made of padding cancelled by negative margin, so the layout doesn't move; and the focus
// ring drawn on the visible text, not on that tap area (important, to beat the global :focus-visible ring).
import { useEffect, useState } from "react";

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

const OWN =
  "group self-start focus-visible:outline-hidden! max-sm:-my-3.5 max-sm:inline-block max-sm:min-w-11 max-sm:py-3.5";
const RING =
  "hidden rounded-[4px] outline-[var(--focus)] outline-offset-2 group-focus:inline-block group-focus-visible:outline-2";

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
  // Shown on focus: on a phone the date and the time sit on two lines, so the time column stays narrow and the row
  // beside it doesn't rewrap.
  const shown = mounted ? (
    <>
      {new Date(at).toLocaleDateString(undefined, { dateStyle: "medium" })}
      <span className="max-sm:hidden">, </span>
      <br className="sm:hidden" />
      {new Date(at).toLocaleTimeString(undefined, { timeStyle: "short" })}
    </>
  ) : null;
  return (
    // biome-ignore lint/a11y/noNoninteractiveTabindex: focus is how a keyboard user reveals the exact time (rubric 7).
    <time dateTime={at} title={exact} tabIndex={0} className={className ? `${OWN} ${className}` : OWN}>
      <span aria-hidden={mounted} className={mounted ? "group-focus:hidden" : undefined}>
        {mounted ? relative(then, now) : exact}
      </span>
      {mounted ? (
        <>
          <span aria-hidden className={RING}>
            {shown}
          </span>
          <span className="sr-only">{exact}</span>
        </>
      ) : null}
    </time>
  );
}
