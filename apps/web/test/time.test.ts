import { createElement } from "react";
import { renderToString } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Ago, utcText } from "../components/time";

// Ago's server output must not depend on the server's locale or zone, or hydration fails in the viewer's browser.
describe("Ago", () => {
  const zone = process.env.TZ;
  afterEach(() => {
    process.env.TZ = zone;
  });

  it("renders the time as fixed UTC text on the server, focusable for the keyboard", () => {
    const html = renderToString(createElement(Ago, { at: "2026-11-14T19:59:30.000Z", className: "text-ink-3" }));
    expect(html).toBe(
      '<time dateTime="2026-11-14T19:59:30.000Z" title="2026-11-14 19:59 UTC" tabindex="0" class="group focus-visible:outline-hidden! max-sm:-my-3.5 max-sm:inline-block ' +
        'max-sm:min-w-11 max-sm:py-3.5 text-ink-3">' +
        '<span aria-hidden="false">2026-11-14 19:59 UTC</span></time>',
    );
  });

  it("gives the same bytes whatever the server's zone", () => {
    const at = "2026-01-01T23:30:00.000Z";
    const outputs = ["UTC", "America/New_York", "Asia/Tokyo"].map((tz) => {
      process.env.TZ = tz;
      return renderToString(createElement(Ago, { at }));
    });
    expect(new Set(outputs).size).toBe(1);
    expect(outputs[0]).toContain("2026-01-01 23:30 UTC");
  });

  it("after mount, draws the exact time over the relative text on one line, leaving layout and alignment alone", async () => {
    // renderToString runs no effects: stand in for the mounted state by giving useState a clock reading.
    vi.resetModules();
    vi.doMock("react", async (original) => ({
      ...(await original<typeof import("react")>()),
      useState: () => [Date.parse("2026-11-14T22:59:30.000Z"), () => {}],
    }));
    try {
      const mounted = await import("../components/time");
      const at = "2026-11-14T19:59:30.000Z";
      const exact = new Date(at).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });
      const html = renderToString(createElement(mounted.Ago, { at, className: "text-ink-3" }));
      // The relative text keeps its space on focus (invisible, not removed), so the row around it doesn't move.
      expect(html).toContain(
        '<span class="relative"><span aria-hidden="true" class="group-focus:invisible">3 h ago</span>',
      );
      // The exact time is one unbreakable, absolutely placed span over it: no <br>, no separate date and time parts.
      expect(html).toMatch(
        new RegExp(
          `<span aria-hidden="true" data-exact="true" class="absolute [^"]*whitespace-nowrap[^"]*">${exact}</span>`,
        ),
      );
      expect(html).not.toContain("<br");
      expect(html.split(exact).length - 1).toBe(3); // the title, the focus text and the sr-only text
      expect(html).toContain(`<span class="sr-only">${exact}</span>`);
      expect(html).not.toContain("self-start");
    } finally {
      vi.doUnmock("react");
      vi.resetModules();
    }
  });

  it("falls back to the raw value for a time it can't read", () => {
    expect(utcText("not a date")).toBe("not a date");
  });
});
