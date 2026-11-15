// Journey 4 on a phone with a large browser font: the top bar stays within the screen (#301, #318). Its widths were
// in rem, so at a 24 or 32px browser font the nav row ran to 482/592px at 390 wide and every page scrolled sideways
// (WCAG 1.4.10); the page checks run at the default 16px only, so nothing else would see it come back.
//
// The font is set the way a person's browser setting sets it (CDP Page.setFontSizes), not by styling <html>: the root
// font-size, every rem (the 48rem breakpoint included) and the bar's --topbar-h token all move with it, as they do for
// that person. Nothing here is written: the pages are only looked at.
import type { Page } from "@playwright/test";
import { signIn } from "../fixtures/app.ts";
import { expect, test } from "../fixtures/test.ts";
import { seedUser } from "../fixtures/users.ts";

const user = seedUser("tester");
const WIDTH = 390;
// The signed-in pages a person reaches from the bar; the overview is where sign-in lands and signIn already reads it.
const PAGES = ["/memories", "/audit", "/connect"] as const;
// Browser font sizes a person picks under "Very large" and beyond (Chrome's largest preset is 24px).
const FONTS = [24, 32] as const;
// The smallest touch target (WCAG 2.5.8 / the team's rubric), which #301 fixed in px.
const TARGET = 44;

test.use({ viewport: { width: WIDTH, height: 844 } });

// What the browser laid out, read where a person sees it: the page's width, the bar's height and the room the page
// keeps under it for a focused element or an #anchor.
async function layout(page: Page) {
  return page.evaluate(() => {
    const root = document.documentElement;
    const bar = document.querySelector("aside");
    return {
      rootFont: Number.parseFloat(getComputedStyle(root).fontSize),
      scrollWidth: root.scrollWidth,
      clientWidth: root.clientWidth,
      barHeight: bar ? bar.getBoundingClientRect().height : null,
      scrollPaddingTop: Number.parseFloat(getComputedStyle(root).scrollPaddingTop),
    };
  });
}

for (const font of FONTS) {
  test(`at a ${font}px browser font the top bar fits ${WIDTH}px, its links are ${TARGET}×${TARGET}, and the page keeps the bar's height clear`, {
    tag: "@journey-4",
  }, async ({ page }) => {
    // The browser's own font-size setting: what Settings → Appearance → Font size changes in Chrome.
    const cdp = await page.context().newCDPSession(page);
    await cdp.send("Page.setFontSizes", { fontSizes: { standard: font } });

    await signIn(page, user);
    for (const path of PAGES) {
      await test.step(path, async () => {
        await page.goto(path);
        const nav = page.getByRole("navigation", { name: "Main" });
        const links = nav.getByRole("link");
        await expect(links).toHaveCount(4);

        const seen = await layout(page);
        // The setting took: the root font is the one asked for, so every rem below is measured at it.
        expect(seen.rootFont, "the browser font-size setting is in effect").toBe(font);
        // 1.4.10: nothing is wider than the screen, so the page never scrolls sideways.
        expect(seen.scrollWidth, `${path} scrolls sideways at a ${font}px font`).toBeLessThanOrEqual(WIDTH);
        expect(seen.scrollWidth).toBeLessThanOrEqual(seen.clientWidth);

        // Every link in the bar is a full target, and sits within the screen.
        for (const link of await links.all()) {
          const name = await link.getAttribute("href");
          const box = await link.boundingBox();
          expect(box, `the ${name} link is laid out`).not.toBeNull();
          expect(box!.width, `${name} link width at ${font}px`).toBeGreaterThanOrEqual(TARGET);
          expect(box!.height, `${name} link height at ${font}px`).toBeGreaterThanOrEqual(TARGET);
          expect(box!.x + box!.width, `${name} link within the screen`).toBeLessThanOrEqual(WIDTH);
        }

        // The bar's height is still the rem token (--topbar-h: 4rem + 1px), so it grows with the font to hold the
        // row, and the page keeps that height plus 8px clear under it (scroll-padding-top) so a focused control or an
        // #anchor stops below the bar, not under it (WCAG 2.4.11).
        const token = 4 * font + 1;
        expect(seen.barHeight, "the top bar is on the page").not.toBeNull();
        expect(
          Math.abs(seen.barHeight! - token),
          `bar height ${seen.barHeight} vs --topbar-h ${token}`,
        ).toBeLessThanOrEqual(0.5);
        expect(
          Math.abs(seen.scrollPaddingTop - (seen.barHeight! + 8)),
          `scroll-padding-top ${seen.scrollPaddingTop} vs bar ${seen.barHeight} + 8`,
        ).toBeLessThanOrEqual(0.5);
      });
    }
  });
}
