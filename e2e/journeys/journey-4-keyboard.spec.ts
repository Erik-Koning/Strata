// Journey 4, by keyboard: where focus goes and what the status line says around Add a memory, Dismiss and a new key.
// Three reviews (#171, #227, #283) asked for these, since every fix of this class has regressed once (#258) and only
// hand audits had proved them. Nothing here is product code's to know: what a person sees and where their focus lands.
import { forgetMemoryIfShown, memoryRow, revokeKeys, signIn } from "../fixtures/app.ts";
import { NAMESPACE, PROJECT } from "../fixtures/namespace.ts";
import { expect, test } from "../fixtures/test.ts";
import { seedUser } from "../fixtures/users.ts";

// The tester's account: the one seed account specs may write to (users.ts WRITABLE).
const user = seedUser("tester");

// Opens Add a memory and fills the draft; saves by pressing Enter in the Project field, as a keyboard user does.
async function draft(page: import("@playwright/test").Page, text: string, kind: string) {
  await page.getByText("Add a memory", { exact: true }).click();
  const form = page.locator("details form");
  await form.getByLabel("What should your agents remember?").fill(text);
  await form.getByLabel("Kind").selectOption(kind);
  await form.getByLabel("Project").fill(PROJECT);
  await form.getByLabel("Project").press("Enter");
  return form;
}

test("Save memory closes the form with focus back on Add a memory and the status line saying so; Dismiss moves focus to Select all", {
  tag: "@journey-4",
}, async ({ page }) => {
  await signIn(page, user);
  await page.goto("/memories");
  const status = page.getByRole("status");
  await expect(status).toBeEmpty();

  const text = `${NAMESPACE} keyboard save: the release notes live in CHANGELOG.md.`;
  try {
    const form = await draft(page, text, "convention");
    // #283: the form closes and focus goes back to its summary, never to the page's body; the list's live region says
    // what happened and where the memory is now.
    await expect(memoryRow(page, text)).toBeVisible();
    await expect(form).toBeHidden();
    await expect(page.locator("details > summary", { hasText: "Add a memory" })).toBeFocused();
    await expect(status).toContainText("Saved 1 memory. It's active and given to new sessions.");

    // #171: Dismiss takes the line out of the page, and focus goes on to the list's first control, not to the body.
    const dismiss = status.getByRole("button", { name: "Dismiss" });
    await dismiss.focus();
    await expect(dismiss).toBeFocused();
    await page.keyboard.press("Enter");
    await expect(status).toBeEmpty();
    await expect(page.getByRole("checkbox", { name: "Select all on this page" })).toBeFocused();
  } finally {
    await forgetMemoryIfShown(page, text);
  }
});

test("a refused save keeps the draft (text, Kind, Project), shows why, and leaves focus on the text, not the page", {
  tag: "@journey-4",
}, async ({ page }) => {
  await signIn(page, user);
  await page.goto("/memories");
  const form = await draft(page, "ab", "fact");

  // #283: the refusal is said beside the form, which stays open with everything typed still in it.
  const alert = form.getByRole("alert");
  await expect(alert).toHaveText("Write the memory first: a sentence your agents should keep.");
  const text = form.getByLabel("What should your agents remember?");
  await expect(text).toHaveValue("ab");
  await expect(form.getByLabel("Kind")).toHaveValue("fact");
  await expect(form.getByLabel("Project")).toHaveValue(PROJECT);
  // Focus is on the field the refusal is about, which the alert describes; nothing was saved or announced as saved.
  await expect(text).toBeFocused();
  await expect(text).toHaveAttribute("aria-describedby", "add-error");
  await expect(alert).toHaveAttribute("id", "add-error");
  await expect(page.getByRole("status")).toBeEmpty();
  await expect(memoryRow(page, "ab")).toHaveCount(0);
});

test.describe("at 320px", () => {
  test.use({ viewport: { width: 320, height: 640 } });

  test("a new key on /connect reads whole on its own lines, Copy key below it, with no sideways scroll", {
    tag: "@journey-4",
  }, async ({ page }) => {
    await signIn(page, user);
    const name = `${NAMESPACE}-keyline`;
    try {
      await page.goto("/connect");
      await page.getByLabel("Name it after the machine or the client").fill(name);
      await page.getByLabel("Name it after the machine or the client").press("Enter");
      const code = page.locator("code", { hasText: /^am_/ });
      const copy = page.getByRole("button", { name: "Copy key" });
      await expect(code).toBeVisible();
      await expect(copy).toBeVisible();
      // The key is shown once: focus moves to the line that says so, off the name field.
      await expect(page.getByText(/Copy it now: “.+” is shown only this once\./)).toBeFocused();

      // #227: the key wraps inside the viewport and Copy key sits below it, not beside it off the edge.
      const codeBox = (await code.boundingBox())!;
      const copyBox = (await copy.boundingBox())!;
      expect(codeBox.x).toBeGreaterThanOrEqual(0);
      expect(codeBox.x + codeBox.width).toBeLessThanOrEqual(320);
      expect(copyBox.x + copyBox.width).toBeLessThanOrEqual(320);
      expect(copyBox.y, "Copy key sits below the key").toBeGreaterThanOrEqual(codeBox.y + codeBox.height - 1);
      // The whole key is in the page's text, over as many lines as it takes, and the page never scrolls sideways.
      expect(((await code.textContent()) ?? "").trim()).toMatch(/^am_\S+$/);
      const widths = await page.evaluate(() => ({
        scroll: document.documentElement.scrollWidth,
        client: document.documentElement.clientWidth,
      }));
      expect(widths.scroll, "no sideways scroll at 320").toBeLessThanOrEqual(widths.client);
    } finally {
      await revokeKeys(page, name);
    }
  });
});
