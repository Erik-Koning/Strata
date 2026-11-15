// Journey 4, end to end, as a person lives it (task #19): sign up, make an API key on /connect, have a session remembered,
// add a memory by hand, read each memory's scope, status, trust and provenance in the list, keep a candidate and see it
// become active, then forget two memories at once: the dialog quotes them and counts the memories, the summaries and the captured events
// that go before anything does; afterwards they're gone and the audit log shows the forget with the same counts (rubric 5
// and 6). Once at desktop width and once at phone width, each run on an account of its own.
//
// The account is the run's: signed up here under the namespace, in the form the cleanup project removes with the rest of
// the run (<namespace>-<letters and digits>@strata.test, e2e/cleanup.teardown.ts), so the member's and the tester's
// pictures stay untouched and two variants never share a record.
import { forgetExactly, MemoryApi, memoryRow, revokeKeys } from "../fixtures/app.ts";
import { NAMESPACE, PROJECT } from "../fixtures/namespace.ts";
import { expect, test } from "../fixtures/test.ts";

// The API key made on /connect is shown once and must reach no screenshot, trace or test output (rubric 9, the approver's
// note on #19). A trace records the page's DOM, the server action's response that carries the key and the bearer header
// of every API call made with it, and a failure screenshot taken while it's on screen would show it; so this file records
// neither. Nothing here is skipped, filtered or retried: the suite's checks are the same, only the recording differs.
test.use({ trace: "off", screenshot: "off" });

// The provenance chip shows a long session id as its start and its end (components/session.tsx shortSession: the first 4
// characters, an ellipsis, the last 6); the whole id follows it hidden, so the match stays a substring, never exact.
const shortSession = (id: string) => (id.length <= 13 ? id : `${id.slice(0, 4)}…${id.slice(-6)}`);

const VIEWPORTS = {
  desktop: { width: 1440, height: 900 },
  phone: { width: 390, height: 844 },
} as const;

// The row's "Select" checkbox is labelled with the first 60 characters of its text (memory-list.tsx).
const select = (text: string) => `Select: ${text.slice(0, 60)}`;

for (const [device, viewport] of Object.entries(VIEWPORTS)) {
  test.describe(device, () => {
    test.use({ viewport });

    test(`a person signs up, connects a client, sees what's remembered with its provenance, keeps a candidate and forgets two memories deliberately (${device})`, {
      tag: "@journey-4",
    }, async ({ page, request }) => {
      // The variant's own account and session: letters and digits after the namespace, as the cleanup matches them.
      const run = `j4${device}${Date.now().toString(36)}`;
      const user = {
        name: "Harness Governor",
        email: `${NAMESPACE}-${run}@strata.test`,
        // A made-up account in the team's own database, derived from the run's name: no real credential.
        password: `${NAMESPACE}-${run}-harness-pw`,
      };
      const KEY = "Governance test";
      const said = `We decided that the ${run} release train leaves on Thursdays.`;
      const suggested = `Always run the ${run} smoke suite before a release.`;
      const added = `The ${run} changelog lives in docs/CHANGELOG.md.`;
      let api: MemoryApi | null = null;

      try {
        // Sign up. The form is ready when its heading and fields are there and the button can be pressed; a sign-up that
        // worked lands on Connect (a wait for a state, never for a time: #59).
        await page.goto("/sign-up");
        await expect(page.getByRole("heading", { name: "Create your account" })).toBeVisible();
        await expect(page.getByRole("button", { name: "Create account" })).toBeEnabled();
        await page.getByLabel("Your name").fill(user.name);
        await page.getByLabel("Email").fill(user.email);
        await page.getByLabel("Password", { exact: true }).fill(user.password);
        await page.getByRole("button", { name: "Create account" }).click();
        await expect(page).toHaveURL(/\/connect$/);
        await expect(page.getByRole("heading", { name: "Connect Claude Code" })).toBeVisible();
        await expect(page.getByText("No keys yet")).toBeVisible();

        // Make a key, shown this once: read it for the API calls below and never write it anywhere. The list then shows
        // the key by its name, and its audit entry says it was made.
        await page.getByLabel("Name it after the machine or the client").fill(KEY);
        await page.getByRole("button", { name: "Make a key" }).click();
        await expect(page.getByText(`“${KEY}” is shown only this once`)).toBeVisible();
        const shown = page.locator("code", { hasText: /^am_/ });
        await expect(shown).toBeVisible();
        api = new MemoryApi(request, ((await shown.textContent()) ?? "").trim());
        await expect(
          page.getByRole("listitem").filter({ hasText: KEY }).getByRole("button", { name: "Revoke", exact: true }),
        ).toBeVisible();

        // A client sends a session with that key: what the person said to remember, and what the assistant suggested.
        const sent = await api.post("events", {
          batch: [
            {
              id: `${run}-prompt`,
              sessionID: run,
              scope: { project: PROJECT },
              kind: "prompt",
              payload: { role: "user", text: said },
              ts: "2026-11-14T10:00:00Z",
            },
            {
              id: `${run}-assistant`,
              sessionID: run,
              scope: { project: PROJECT },
              kind: "assistant",
              payload: { role: "assistant", text: suggested },
              ts: "2026-11-14T10:00:05Z",
            },
          ],
        });
        expect(sent.status(), await sent.text()).toBe(202);

        // Add a memory by hand on /memories: active at once.
        await page.getByRole("link", { name: "Memories", exact: true }).click();
        await expect(page.getByRole("heading", { name: "What's remembered" })).toBeVisible();
        await page.getByText("Add a memory", { exact: true }).click();
        const form = page.locator("details form");
        await form.getByLabel("What should your agents remember?").fill(added);
        await form.getByLabel("Kind").selectOption("convention");
        await form.getByLabel("Project").fill(PROJECT);
        await form.getByRole("button", { name: "Save memory" }).click();

        // Rubric 6: each memory shows its status, kind, trust and confidence, scope and source without leaving the list.
        const manual = memoryRow(page, added);
        await expect(manual).toBeVisible();
        await expect(manual.getByText("Active", { exact: true })).toBeVisible();
        await expect(manual.getByText("convention", { exact: true })).toBeVisible();
        await expect(manual.getByText(/^explicit · \d+%$/)).toBeVisible();
        await expect(manual.getByText(PROJECT, { exact: true })).toBeVisible();
        await expect(manual.getByText("manual", { exact: true })).toBeVisible();

        // What the person said in their own turn is active, with the session it came from.
        const spoken = memoryRow(page, said);
        await expect(spoken).toBeVisible();
        await expect(spoken.getByText("Active", { exact: true })).toBeVisible();
        await expect(spoken.getByText("decision", { exact: true })).toBeVisible();
        await expect(spoken.getByText(PROJECT, { exact: true })).toBeVisible();
        await expect(spoken.getByText(`prompt · ${shortSession(run)}`)).toBeVisible();

        // The assistant's suggestion is a candidate, and looks it: waiting for a yes.
        const candidate = memoryRow(page, suggested);
        await expect(candidate).toBeVisible();
        await expect(candidate.getByText("Candidate", { exact: true })).toBeVisible();
        await expect(candidate.getByText(`assistant · ${shortSession(run)}`)).toBeVisible();

        // Keep it: it becomes active, offers no Keep any more, and the audit log says it was kept.
        await candidate.getByRole("button", { name: "Keep" }).click();
        await expect(candidate.getByText("Active", { exact: true })).toBeVisible();
        await expect(candidate.getByRole("button", { name: "Keep" })).toHaveCount(0);
        await expect(candidate.getByRole("button", { name: "Archive" })).toBeVisible();

        // Forget two at once, the manual one and the spoken one: the dialog counts what goes before anything does. The
        // spoken memory's own event goes with it; the manual one came from no event; no summary was made from either.
        await page.getByRole("checkbox", { name: select(added) }).check();
        await page.getByRole("checkbox", { name: select(said) }).check();
        await expect(page.getByText("2 selected")).toBeVisible();
        await page.getByRole("button", { name: "Forget 2…" }).click();
        const dialog = page.getByRole("dialog");
        await expect(dialog).toBeVisible();
        await expect(dialog.getByRole("heading", { name: "Forget 2 memories?" })).toBeVisible();
        // Rubric 5: it lists the two memories it would remove, in their own words, and only those.
        const quoted = dialog.getByRole("region", { name: "Memories to forget" });
        await expect(quoted.getByRole("listitem")).toHaveCount(2);
        await expect(quoted.getByText(added, { exact: true })).toBeVisible();
        await expect(quoted.getByText(said, { exact: true })).toBeVisible();
        await expect(dialog.getByText("This can't be undone:")).toBeVisible();
        const count = (label: string) =>
          dialog.getByRole("listitem").filter({ hasText: label }).locator(".tabular-nums");
        await expect(count("Memories removed")).toHaveText("2");
        await expect(count("Summaries made from them, removed")).toHaveText("0");
        await expect(count("Captured events their words are taken from")).toHaveText("1");
        await expect(dialog.getByText("The audit log records this.")).toBeVisible();
        // It asks once, plainly: Keep them, or Forget.
        await expect(dialog.getByRole("button", { name: "Keep them" })).toBeVisible();
        await dialog.getByRole("button", { name: "Forget", exact: true }).click();
        await expect(dialog).toBeHidden();

        // They're gone, the kept one stays, and the page says what happened.
        await expect(manual).toHaveCount(0);
        await expect(spoken).toHaveCount(0);
        await expect(candidate).toBeVisible();
        await expect(page.getByRole("status")).toContainText(
          "Forgot 2 memories, 0 summaries and 1 captured event. It's in the audit log.",
        );
        // The frozen block a new session would get no longer carries them, and does carry the kept one.
        const frozen = await api.get("frozen", { sessionID: `${run}-next`, project: PROJECT });
        expect(frozen.ok(), await frozen.text()).toBe(true);
        const recalled = ((await frozen.json()) as { memories: { text: string }[] }).memories.map((m) => m.text);
        expect(recalled).toContain(suggested);
        expect(recalled).not.toContain(said);
        expect(recalled).not.toContain(added);

        // The result offers the forgets in the audit log (#260), and the sidebar the whole log: two links, one page.
        await expect(page.getByRole("status").getByRole("link", { name: "audit log" })).toHaveAttribute(
          "href",
          "/audit?show=forgets",
        );
        // The audit log, newest first: the forget with its counts, the keep, the save, the key. The sidebar's link
        // opens the whole log (the result's shows only forgets), so it's the one a person takes to see all four.
        await page.getByRole("navigation", { name: "Main" }).getByRole("link", { name: "Audit log" }).click();
        await expect(page.getByRole("heading", { name: "What changed, and who did it" })).toBeVisible();
        const entries = page.getByRole("listitem");
        await expect(entries.first()).toContainText("Forgot 2 memories, with 0 summaries and 1 event");
        await expect(entries.first()).toContainText("by you");
        await expect(entries.filter({ hasText: /Kept a candidate \w+, so it's recalled now/ })).toHaveCount(1);
        await expect(entries.filter({ hasText: "Saved a convention (added here)" })).toHaveCount(1);
        await expect(entries.filter({ hasText: `Made the API key “${KEY}”` })).toHaveCount(1);
        // The forgotten memories' words are nowhere in the log (rubric 9): the forget names what is safe about what went
        // and says the text isn't kept, and the save entry of the forgotten manual memory says so too; neither quotes
        // them. The kept candidate is still the person's, so its entry quotes it and opens it (#147). (The sidebar shows
        // the person's own address, which carries the run's name; that's theirs to see.)
        const main = page.getByRole("main");
        await expect(entries.first()).toContainText("The forgotten text isn’t kept.");
        await expect(entries.filter({ hasText: "Saved a convention (added here)" })).toContainText(
          "Since forgotten, so its text isn’t kept.",
        );
        // Neither forgotten memory, whole or in part (an excerpt can be cut), is anywhere in main.
        await expect(main.getByText(said)).toHaveCount(0);
        await expect(main.getByText(added)).toHaveCount(0);
        await expect(main.getByText("release train leaves on Thursdays")).toHaveCount(0);
        await expect(main.getByText("changelog lives in docs/CHANGELOG.md")).toHaveCount(0);
        await expect(main.getByText(/release train|changelog lives/)).toHaveCount(0);
        // The forget entry carries nothing of them, not even the run's name that every memory's text held.
        await expect(entries.first()).not.toContainText(run);
        // The run's name shows exactly once in main: in the kept candidate's own excerpt, and nowhere else.
        await expect(main.getByText(run)).toHaveCount(1);
        const kept = entries.filter({ hasText: /Kept a candidate \w+, so it's recalled now/ });
        await expect(kept.getByText(run)).toHaveCount(1);
        await expect(main.getByRole("link", { name: `Open the memory: “${suggested}”` })).toBeVisible();
      } finally {
        // Whatever happened, what this test made goes: the memories by their exact text (the kept one, and the two if
        // the forget never happened), then the key. The account itself goes with the run's namespace at cleanup.
        if (api) {
          const gone = await forgetExactly(api, { project: PROJECT }, [said, suggested, added]);
          if (gone) expect(gone.status(), await gone.text()).toBe(200);
          await revokeKeys(page, KEY);
        }
      }
    });
  });
}
