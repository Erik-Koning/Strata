import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { CodeLine, overflows } from "../components/copy.tsx";
import { ScrollRegion } from "../components/scroll-region.tsx";

// axe scrollable-region-focusable: a block that scrolls takes focus and has a name (rubric 1).
describe("ScrollRegion", () => {
  it("is a focusable, named region with the shared class", () => {
    const html = renderToStaticMarkup(
      createElement(ScrollRegion, { as: "pre", label: "The frozen block", className: "ledger" }, "line"),
    );
    expect(html).toBe(
      '<pre role="region" aria-label="The frozen block" tabindex="0" class="scroll-region ledger">line</pre>',
    );
  });

  it("renders a code line as plain code until it's measured: no tab stop, role or name for a line that fits", () => {
    const html = renderToStaticMarkup(createElement(CodeLine, { code: "MEMORY_API_TOKEN=<your key>" }));
    const tag = html.match(/<code[^>]*>/)?.[0] ?? "";
    expect(tag).not.toContain("tabindex");
    expect(tag).not.toContain("role=");
    expect(tag).not.toContain("aria-label");
    expect(html).toContain(">MEMORY_API_TOKEN=&lt;your key&gt;</code>");
  });

  it("counts a line as scrolling only when it's wider than its box, past a pixel of rounding", () => {
    expect(overflows({ scrollWidth: 300, clientWidth: 300 })).toBe(false);
    expect(overflows({ scrollWidth: 301, clientWidth: 300 })).toBe(false);
    expect(overflows({ scrollWidth: 302, clientWidth: 300 })).toBe(true);
    expect(overflows({ scrollWidth: 900, clientWidth: 300 })).toBe(true);
  });

  it("makes each code line a 44px-tall target that fills its row, with padding between the ring and the code", () => {
    const html = renderToStaticMarkup(createElement(CodeLine, { code: "x" }));
    const cls = html.match(/<code[^>]*class="([^"]*)"/)?.[1]?.split(" ") ?? [];
    expect(cls).toEqual(expect.arrayContaining(["scroll-region", "min-h-11", "self-stretch", "items-center", "px-2"]));
  });
});
