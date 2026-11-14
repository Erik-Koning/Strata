// The end-to-end suite, and the sign-ins the page checks use (.a6g/harness.json). The app is the team's, already
// running (a6g env): PLAYWRIGHT_BASE_URL says where, and nothing is started here. Nothing here retries, filters or
// ignores a test either: after merges the factory retries once itself and records a test that passes only then as flaky.
import { defineConfig } from "@playwright/test";

// Every record a run makes is named after its namespace (e2e/fixtures/namespace.ts). The factory sets one per run; a
// local run gets one here, once, so every worker process sees the same.
process.env.A6G_NAMESPACE ||= `local-${Date.now().toString(36)}`;

export default defineConfig({
  testDir: "e2e",
  outputDir: "test-results",
  fullyParallel: true,
  forbidOnly: Boolean(process.env.CI),
  retries: 0,
  workers: process.env.CI ? 2 : 4,
  timeout: 60_000,
  expect: { timeout: 10_000 },
  reporter: process.env.CI ? [["list"], ["html", { open: "never" }]] : [["list"]],
  use: {
    baseURL: process.env.PLAYWRIGHT_BASE_URL ?? "http://localhost:9316",
    locale: "en-GB",
    timezoneId: "UTC",
    colorScheme: "light",
    // The app honours prefers-reduced-motion (globals.css), so with this nothing moves between two looks at a page.
    reducedMotion: "reduce",
    viewport: { width: 1440, height: 900 },
    trace: "retain-on-failure",
    screenshot: "only-on-failure",
  },
  projects: [
    // Signs in once as each seed user and saves its state to e2e/.auth/<state>.json (the manifest's auth project).
    { name: "auth", testMatch: /auth\.setup\.ts$/ },
    { name: "chromium", dependencies: ["auth"] },
  ],
});
