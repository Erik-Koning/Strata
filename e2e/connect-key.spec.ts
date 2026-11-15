// A key is shown only once, so its arrival must be noticed: after Make a key, focus moves from the name field to the
// reveal's first line (which a screen reader then reads), and the field is empty, so a second Enter can't quietly make
// another key (#259). Signed in as the tester, not the member, whose /connect the page checks photograph.
import { revokeKeys } from "./fixtures/app.ts";
import { expect, test } from "./fixtures/test.ts";
import { stateFile } from "./fixtures/users.ts";

test("making a key moves focus to the once-shown key and clears the name field", async ({ browser }) => {
  const context = await browser.newContext({ storageState: stateFile("tester") });
  const page = await context.newPage();
  const NAME = "Focus test key";
  try {
    await page.goto("/connect");
    const field = page.getByLabel("Name it after the machine or the client");
    await field.fill(NAME);
    await field.press("Enter");

    const reveal = page.getByText(`“${NAME}” is shown only this once`);
    await expect(reveal).toBeVisible();
    await expect(reveal).toBeFocused();
    await expect(field).toHaveValue("");
    await expect(page.locator("code", { hasText: /^am_/ })).toHaveCount(1);
  } finally {
    await revokeKeys(page, NAME);
    await context.close();
  }
});
