import { createElement } from "react";
import { renderToString } from "react-dom/server";
import { afterEach, describe, expect, it } from "vitest";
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
      '<time dateTime="2026-11-14T19:59:30.000Z" title="2026-11-14 19:59 UTC" tabindex="0" class="group self-start focus-visible:outline-hidden! max-sm:-my-3.5 max-sm:inline-block ' +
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

  it("falls back to the raw value for a time it can't read", () => {
    expect(utcText("not a date")).toBe("not a date");
  });
});
