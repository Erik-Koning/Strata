// Journey 3: the pipeline that turns events into trusted memory. The scheduled jobs aren't built yet; this file holds
// their specs as they're written. What's here is the first step as it works today: an event batch is stored once
// (a retried batch adds nothing), and only what the user said in their own turn becomes active.
import { forgetExactly, frozenOf, MemoryApi, makeKey, memoryRow, revokeKeys } from "../fixtures/app.ts";
import { named, PROJECT } from "../fixtures/namespace.ts";
import { expect, test } from "../fixtures/test.ts";
import { stateFile } from "../fixtures/users.ts";

// The tester's account: a spec never writes to the member's, which the page checks photograph.
test.use({ storageState: stateFile("tester") });

test("a session's events are stored once, and what the user said to remember is active with its session as provenance", {
  tag: "@journey-3",
}, async ({ page, request }) => {
  const KEY = "Pipeline test";
  const api = new MemoryApi(request, await makeKey(page, KEY));
  const run = named(`j3-${Date.now().toString(36)}`);
  const text = `We decided that the ${run} worker runs nightly.`;
  const said = `Always run the ${run} worker before a release.`;
  const batch = [
    {
      id: `${run}-prompt`,
      sessionID: run,
      scope: { project: PROJECT },
      kind: "prompt",
      payload: { role: "user", text },
      ts: "2026-11-14T10:00:00Z",
    },
    {
      id: `${run}-assistant`,
      sessionID: run,
      scope: { project: PROJECT },
      kind: "assistant",
      payload: { role: "assistant", text: said },
      ts: "2026-11-14T10:00:05Z",
    },
  ];
  try {
    const first = await api.post("events", { batch });
    expect(first.status()).toBe(202);
    expect(await first.json()).toEqual({ accepted: 2, duplicates: 0 });
    // The same batch again, as a client retries after a timeout: nothing is added.
    const again = await api.post("events", { batch });
    expect(again.status()).toBe(202);
    expect(await again.json()).toEqual({ accepted: 0, duplicates: 2 });

    // The user's own words are active: given to the next session, and shown with where they came from.
    const active = await frozenOf(api, PROJECT);
    expect(active.map((m) => m.text)).toContain(text);
    await page.goto("/memories");
    const row = memoryRow(page, text);
    await expect(row).toBeVisible();
    await expect(row.getByText("Active", { exact: true })).toBeVisible();
    await expect(row.getByText("decision", { exact: true })).toBeVisible();
    await expect(row.getByText(`prompt · ${run.slice(0, 8)}`)).toBeVisible();

    // The assistant's words are only a candidate: not in the frozen block, waiting for a yes.
    expect(active.map((m) => m.text)).not.toContain(said);
    const candidate = memoryRow(page, said);
    await expect(candidate).toBeVisible();
    await expect(candidate.getByText("Candidate", { exact: true })).toBeVisible();
    await expect(candidate.getByRole("button", { name: "Keep" })).toBeVisible();
    // Exactly the two, and nothing else with the run's name.
    await expect(page.getByRole("listitem").filter({ hasText: run })).toHaveCount(2);
  } finally {
    // What this test made goes: the two memories by their exact text (a text search on the run's name would split it at
    // its hyphens and match another run's memories too), and with them their events; then the key.
    const gone = await forgetExactly(api, { project: PROJECT }, [text, said]);
    // The batch stored both events or neither, so whatever the cleanup found, it found the two and only the two.
    if (gone) {
      expect(gone.status(), await gone.text()).toBe(200);
      expect(((await gone.json()) as { memories: number }).memories).toBe(2);
    }
    await revokeKeys(page, KEY);
  }
});
