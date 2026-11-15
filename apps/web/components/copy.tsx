"use client";
import { Check, Copy } from "lucide-react";
import { useEffect, useRef, useState } from "react";

export function CopyButton({ text, label = "Copy" }: { text: string; label?: string }) {
  const [done, setDone] = useState(false);
  return (
    <button
      type="button"
      className="btn btn-sm"
      onClick={async () => {
        try {
          await navigator.clipboard.writeText(text);
          setDone(true);
          setTimeout(() => setDone(false), 1600);
        } catch {
          setDone(false);
        }
      }}
    >
      {done ? <Check size={14} aria-hidden /> : <Copy size={14} aria-hidden />}
      <span aria-live="polite">{done ? "Copied" : label}</span>
    </button>
  );
}

// The line itself is what takes focus, so it fills the row's height (at least 44px, rubric 4) with the code centred
// in it, and its padding keeps the inset focus ring off the glyphs. It asks for 11rem at least: where that doesn't fit
// beside Copy (a phone's step column), Copy drops below and the line takes the whole row, as the key reveal does.
export const CODE_REGION =
  "flex min-h-11 min-w-0 flex-[1_1_11rem] items-center self-stretch overflow-x-auto rounded-[7px] px-2 font-mono text-[13px]";

// Whether a line is wider than its box, so there is something to scroll. A pixel of slack keeps rounding from making
// a line that fits into one that scrolls.
export function overflows(el: { scrollWidth: number; clientWidth: number }) {
  return el.scrollWidth > el.clientWidth + 1;
}

// A line that fits is plain code beside its Copy button; only one wider than its box is a region a keyboard user can
// reach and scroll (rubric 1: no tab stops with nothing to do). It's measured once mounted, again when its box
// resizes and once the fonts have loaded, so the server renders the plain line. The name a screen reader gives the
// region defaults to the code itself, so each line on a page has its own.
export function CodeLine({ code, label = `Code: ${code}` }: { code: string; label?: string }) {
  const ref = useRef<HTMLElement>(null);
  const [scrolls, setScrolls] = useState(false);
  // biome-ignore lint/correctness/useExhaustiveDependencies: new code can outgrow a box whose size stays the same.
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    let live = true;
    const measure = () => {
      if (live) setScrolls(overflows(el));
    };
    measure();
    const seen = new ResizeObserver(measure);
    seen.observe(el);
    document.fonts?.ready.then(measure, () => {});
    return () => {
      live = false;
      seen.disconnect();
    };
  }, [code]);
  // One element throughout, so the observer keeps watching it; only its role, name and tab stop come and go. Its
  // attributes are ScrollRegion's (components/scroll-region.tsx) when it scrolls.
  return (
    <div className="flex flex-wrap items-center gap-2 rounded-[10px] border border-line bg-sunk p-1 pr-1.5">
      <code
        ref={ref}
        {...(scrolls ? { role: "region", "aria-label": label, tabIndex: 0 } : {})}
        className={`scroll-region ${CODE_REGION} whitespace-pre text-ink`}
      >
        {code}
      </code>
      <div className="ml-auto shrink-0">
        <CopyButton text={code} />
      </div>
    </div>
  );
}
