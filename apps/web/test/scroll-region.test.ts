import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { CodeLine } from "../components/copy.tsx";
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

  it("gives each code line its own name, the code itself, unless told otherwise", () => {
    const a = renderToStaticMarkup(createElement(CodeLine, { code: "MEMORY_API_TOKEN=<your key>" }));
    expect(a).toContain('<code role="region" aria-label="Code: MEMORY_API_TOKEN=&lt;your key&gt;" tabindex="0"');
    const b = renderToStaticMarkup(createElement(CodeLine, { code: "x", label: "Install command" }));
    expect(b).toContain('aria-label="Install command"');
  });

  it("makes each code line a 44px-tall target that fills its row, with padding between the ring and the code", () => {
    const html = renderToStaticMarkup(createElement(CodeLine, { code: "x" }));
    const cls = html.match(/<code[^>]*class="([^"]*)"/)?.[1]?.split(" ") ?? [];
    expect(cls).toEqual(expect.arrayContaining(["scroll-region", "min-h-11", "self-stretch", "items-center", "px-2"]));
  });
});
