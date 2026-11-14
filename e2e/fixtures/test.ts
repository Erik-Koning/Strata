// The suite's `test`: Playwright's, with a fixed clock on every page, so what shows a time ("3 h ago", a key's last
// use) reads the same on every run. Specs import test and expect from here, never from @playwright/test directly.
import { test as base } from "@playwright/test";

export const FIXED_TIME = new Date("2026-11-14T12:00:00Z");

export const test = base.extend({
  page: async ({ page }, use) => {
    await page.clock.setFixedTime(FIXED_TIME);
    await use(page);
  },
});

export { expect } from "@playwright/test";
