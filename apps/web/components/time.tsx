"use client";
// A time as people read it ("3 h ago"), with the exact time, in the viewer's zone, on hover or focus.
// The server doesn't know the viewer's locale or zone, so the first render (on the server and in hydration) shows
// the same fixed UTC text on both sides; the viewer's own relative and exact times replace it after mount.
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

const utcFormat = new Intl.DateTimeFormat("en-GB", {
  dateStyle: "medium",
  timeStyle: "short",
  timeZone: "UTC",
});

/** The same text wherever it's rendered: fixed locale, UTC. */
export function utcText(at: string): string {
  const date = new Date(at);
  return Number.isNaN(date.getTime()) ? at : `${utcFormat.format(date)} UTC`;
}

export function Ago({ at, className }: { at: string; className?: string }) {
  const then = new Date(at).getTime();
  const [now, setNow] = useState<number | null>(null);
  useEffect(() => {
    setNow(Date.now());
    const timer = setInterval(() => setNow(Date.now()), 30_000);
    return () => clearInterval(timer);
  }, []);
  const exact =
    now === null ? utcText(at) : new Date(at).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });
  return (
    <time dateTime={at} title={exact} className={className}>
      <span aria-hidden={now !== null}>{now === null ? exact : relative(then, now)}</span>
      {now === null ? null : <span className="sr-only">{exact}</span>}
    </time>
  );
}
