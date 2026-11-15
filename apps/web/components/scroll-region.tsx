// Every block that can scroll (a code line wider than its box, the frozen block taller than its card) is one of
// these, so a keyboard user can reach it and scroll it with the arrow keys: it takes focus, shows the focus ring
// inside its own edge (cards clip what's outside) and has a name a screen reader reads (rubric 1, axe
// scrollable-region-focusable).
import type { ReactNode } from "react";

type Tag = "div" | "pre" | "code";

export function ScrollRegion({
  as: Element = "div",
  label,
  className,
  children,
}: {
  as?: Tag;
  label: string;
  className?: string;
  children?: ReactNode;
}) {
  return (
    <Element
      role="region"
      aria-label={label}
      tabIndex={0}
      className={className ? `scroll-region ${className}` : "scroll-region"}
    >
      {children}
    </Element>
  );
}
