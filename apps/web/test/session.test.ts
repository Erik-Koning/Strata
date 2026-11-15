import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { SessionId, shortSession } from "../components/session.tsx";

// Rubric 6: where a memory came from is one glance away, so the session shown must tell sessions apart, and the
// whole id must be reachable by hover, focus and a screen reader (#149).
describe("SessionId", () => {
  it("shows a long id's start and end, so ids that share a prefix read differently", () => {
    const a = shortSession("ses_6b0f2c3a1ffeAbCdEf9f2a1c");
    const b = shortSession("ses_6b0f2c3a1ffeAbCdEf77e0d4");
    expect(a).toBe("ses_…9f2a1c");
    expect(b).toBe("ses_…77e0d4");
    expect(a).not.toBe(b);
  });

  it("shows a short id whole, as plain text with its title", () => {
    expect(shortSession("ux-session-1")).toBe("ux-session-1");
    expect(renderToStaticMarkup(createElement(SessionId, { id: "ux-session-1" }))).toBe(
      '<span title="Session ux-session-1">ux-session-1</span>',
    );
  });

  it("gives the whole id on hover, on focus and to a screen reader", () => {
    const id = "ses_6b0f2c3a1ffeAbCdEf9f2a1c";
    const html = renderToStaticMarkup(createElement(SessionId, { id, className: "x" }));
    expect(html).toMatch(new RegExp(`^<data value="${id}" title="Session ${id}" tabindex="0" class="group [^"]* x">`));
    // The short id keeps its place, unseen, while the whole id is drawn over it on focus.
    expect(html).toMatch(/<span aria-hidden="true" class="[^"]*group-focus:invisible[^"]*">ses_…9f2a1c<\/span>/);
    expect(html).toMatch(new RegExp(`<span aria-hidden="true" data-exact="true" class="absolute [^"]*">${id}</span>`));
    expect(html).toContain(`<span class="sr-only">Session ${id}</span>`);
  });
});
