"use client";
import { Activity, Brain, Cable, ScrollText } from "lucide-react";
import Link from "next/link";
import { usePathname } from "next/navigation";

const LINKS = [
  { href: "/", label: "Overview", icon: Activity },
  { href: "/memories", label: "Memories", icon: Brain },
  { href: "/connect", label: "Connect", icon: Cable },
  { href: "/audit", label: "Audit log", icon: ScrollText },
];

export function Nav() {
  const path = usePathname();
  return (
    <nav aria-label="Main" className="flex gap-1 max-md:gap-[4px] md:flex-col">
      {LINKS.map(({ href, label, icon: Icon }) => {
        const current = href === "/" ? path === "/" : path.startsWith(href);
        return (
          <Link
            key={href}
            href={href}
            aria-current={current ? "page" : undefined}
            className={`flex min-h-11 items-center gap-3 rounded-[10px] px-3 font-medium text-[14px] transition-colors max-md:min-h-[44px] max-md:min-w-[44px] max-md:justify-center max-md:gap-[12px] max-md:px-[12px] ${
              current ? "bg-surface text-ink shadow-[var(--shadow)]" : "text-ink-2 hover:bg-surface/60 hover:text-ink"
            }`}
          >
            <Icon size={17} aria-hidden className={current ? "text-accent" : "text-ink-3"} />
            {/* The top bar shows only the current page's label, on one line. Below 390px the bar has no room for it
                beside the other icons, so it's read out but not shown: the pill and the accent icon mark the page.
                On the phone the links' sizes are in px, like the label's text, so the row keeps one width whatever the
                browser's font size: in rem it was 482px at a 24px font and 592px at 32px, and the page scrolled
                sideways (WCAG 1.4.10). The bar itself still grows in height with the font (--topbar-h). */}
            <span className={current ? "whitespace-nowrap max-[389px]:sr-only" : "max-md:sr-only"}>{label}</span>
          </Link>
        );
      })}
    </nav>
  );
}
