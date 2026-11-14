"use client";
import { Check, Copy } from "lucide-react";
import { useState } from "react";
import { ScrollRegion } from "./scroll-region.tsx";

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
// in it, and its padding keeps the inset focus ring off the glyphs.
export const CODE_REGION =
  "flex min-h-11 min-w-0 flex-1 items-center self-stretch overflow-x-auto rounded-[7px] px-2 font-mono text-[13px]";

// The name a screen reader gives the line defaults to the code itself, so each line on a page has its own.
export function CodeLine({ code, label = `Code: ${code}` }: { code: string; label?: string }) {
  return (
    <div className="flex items-center gap-2 rounded-[10px] border border-line bg-sunk p-1 pr-1.5">
      <ScrollRegion as="code" label={label} className={`${CODE_REGION} whitespace-pre text-ink`}>
        {code}
      </ScrollRegion>
      <CopyButton text={code} />
    </div>
  );
}
