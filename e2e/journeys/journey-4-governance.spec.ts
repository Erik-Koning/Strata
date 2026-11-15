// Journey 4: a person sees what's remembered, why, and forgets what shouldn't be. The specs of its tasks land here.
// This first one walks the front door: sign in, see the memories with their provenance and status, add one, and find
// it in the audit log.
import { forgetMemoryIfShown, memoryRow } from "../fixtures/app.ts";
import { PROJECT } from "../fixtures/namespace.ts";
import { expect, test } from "../fixtures/test.ts";
import { seedUser } from "../fixtures/users.ts";

test("a person signs in, sees what's remembered with its status and provenance, adds a memory and finds it in the audit log", {
  tag: "@journey-4",
}, async ({ page }) => {
  // The tester's account: furnished like the member's, whose pages the checks photograph and no spec writes to.
  const user = seedUser("tester");

  // Signed out, the pages send to sign-in and remember where the person was going.
  await page.goto("/memories");
  await expect(page).toHaveURL(/\/sign-in\?next=%2Fmemories$/);
  await expect(page.getByRole("heading", { name: "Sign in" })).toBeVisible();

  await page.getByLabel("Email").fill(user.email);
  await page.getByLabel("Password", { exact: true }).fill(user.password);
  await page.getByRole("button", { name: "Sign in" }).click();
  await expect(page).toHaveURL(/\/memories$/);
  await expect(page.getByRole("heading", { name: "What's remembered" })).toBeVisible();

  // Every memory shows its status, its kind, how far it's trusted, its project and where it came from, in the list.
  const row = memoryRow(page, "Staging deploys from the release branch, not from main.");
  await expect(row).toBeVisible();
  await expect(row.getByText("Active", { exact: true })).toBeVisible();
  await expect(row.getByText("fact", { exact: true })).toBeVisible();
  await expect(row.getByText(/explicit · \d+%/)).toBeVisible();
  await expect(row.getByText(PROJECT, { exact: true })).toBeVisible();
  await expect(row.getByText("manual", { exact: true })).toBeVisible();

  // The candidate from the assistant's words looks different: a candidate, waiting for a yes.
  const candidate = memoryRow(page, "Always run biome check before committing in this repo.");
  await expect(candidate).toBeVisible();
  await expect(candidate.getByText("Candidate", { exact: true })).toBeVisible();
  await expect(candidate.getByRole("button", { name: "Keep" })).toBeVisible();

  // A memory added here is active at once and listed; the audit log says so.
  const text = `Added by the harness at ${Date.now().toString(36)}: the release notes live in CHANGELOG.md.`;
  try {
    await page.getByText("Add a memory", { exact: true }).click();
    const form = page.locator("details form");
    await form.getByLabel("What should your agents remember?").fill(text);
    await form.getByLabel("Kind").selectOption("convention");
    await form.getByLabel("Project").fill(PROJECT);
    await form.getByRole("button", { name: "Save memory" }).click();
    await expect(memoryRow(page, text)).toBeVisible();
    await expect(memoryRow(page, text).getByText("Active", { exact: true })).toBeVisible();

    await page.getByRole("link", { name: "Audit log" }).click();
    await expect(page.getByRole("heading", { name: "What changed, and who did it" })).toBeVisible();
    await expect(page.getByText("Saved a convention (added here)").first()).toBeVisible();

    // And the overview counts it among what's given to new sessions.
    await page.getByRole("link", { name: "Overview" }).click();
    await expect(page.getByRole("heading", { level: 1 })).toHaveText("Harness's memory");
    await expect(page.getByText("Active memories")).toBeVisible();
    await expect(page.getByText("What Claude sees at the start of a session")).toBeVisible();

    // What this test made goes, the way a person removes it: Forget, with the preview of what would go, then once.
    await page.getByRole("link", { name: "Memories", exact: true }).click();
    await memoryRow(page, text).getByRole("button", { name: "Forget" }).click();
    const dialog = page.getByRole("dialog");
    await expect(dialog).toBeVisible();
    await expect(dialog.getByRole("heading", { name: "Forget this memory?" })).toBeVisible();
    // Rubric 5: it quotes the memory it would remove, in its own words, and the way out names one memory.
    await expect(dialog.locator("blockquote")).toHaveText(text);
    await expect(dialog.getByRole("button", { name: "Keep it" })).toBeVisible();
    await expect(dialog.getByText("This can't be undone:")).toBeVisible();
    await expect(
      dialog.getByRole("listitem").filter({ hasText: "Memories removed" }).getByText("1", { exact: true }),
    ).toBeVisible();
    await dialog.getByRole("button", { name: "Forget", exact: true }).click();
    await expect(memoryRow(page, text)).toHaveCount(0);
    await expect(page.getByRole("status")).toContainText("Forgot 1 memory");
  } finally {
    // Whatever happened above, the memory this test added goes, so the tester's pages read the same next time.
    await forgetMemoryIfShown(page, text);
  }
});
