// Journey 3: the pipeline that turns events into trusted memory. The scheduled jobs aren't built yet; this file holds
// their specs as they're written. What's here is the first step as it works today: an event batch is stored once
// (a retried batch adds nothing), and only what the user said in their own turn becomes active.
import { forgetExactly, frozenOf, MemoryApi, makeKey, memoryRow, revokeKeys } from "../fixtures/app.ts";
import { named, PROJECT } from "../fixtures/namespace.ts";
import { NO_TOKEN, serviceToken } from "../fixtures/service.ts";
import { expect, test } from "../fixtures/test.ts";
import { stateFile } from "../fixtures/users.ts";

// The tester's account: a spec never writes to the member's, which the page checks photograph.
test.use({ storageState: stateFile("tester") });

// The provenance chip shows a long session id as its start and its end (components/session.tsx shortSession: the first 4
// characters, an ellipsis, the last 6); the whole id follows it hidden, so the match stays a substring, never exact.
const shortSession = (id: string) => (id.length <= 13 ? id : `${id.slice(0, 4)}…${id.slice(-6)}`);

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
    await expect(row.getByText(`prompt · ${shortSession(run)}`)).toBeVisible();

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

// The whole pipeline, in one run: a session's events go in (a convention the user said twice in two phrasings, a fact
// the assistant said, and enough talk for a summary), the jobs run once as production's cron runs them, and a person
// sees the result: one active convention (the rephrasing superseded, so it isn't shown twice), the assistant's fact a
// candidate, both scored, the convention recalled for a related question, and the summary and the superseding in the
// audit log. The route itself takes only the service token: a person's key is refused, and so is no token.
test("the jobs turn a session's events into one trusted convention, a candidate fact and a summary, and only the service token runs them", {
  tag: "@journey-3",
}, async ({ page, request, baseURL }) => {
  const token = serviceToken(baseURL);
  expect(token, NO_TOKEN).toBeTruthy();
  const KEY = "Pipeline run test";
  const key = await makeKey(page, KEY);
  const api = new MemoryApi(request, key);
  const run = named(`j3p-${Date.now().toString(36)}`);
  // The convention, said twice in other words: the same content words, ending on the same one (the stub's tokens keep
  // their punctuation, so "deploy." and "deploy" are two words to it), land near each other in the stub's embeddings.
  const convention = `Always run the ${run} schema check before a deploy.`;
  const rephrased = `Run the ${run} schema check, always, before a deploy.`;
  // The assistant's fact: "Remember that" is the cue, and the memory is what follows it.
  const fact = `The ${run} deploy window is Tuesday morning.`;
  const at = (i: number) => new Date(Date.UTC(2026, 10, 14, 10, 0, i * 5)).toISOString();
  // Twelve prompts and replies: what a session needs before it's summarized in one run. The rest carry no cue word
  // (no "always", "remember", "we decided", "I prefer"), so they make no memory.
  const said: [role: "user" | "assistant", text: string][] = [
    ["user", convention],
    ["assistant", `The ${run} schema check is wired into the deploy script.`],
    ["user", rephrased],
    ["assistant", `Remember that ${fact.charAt(0).toLowerCase()}${fact.slice(1)}`],
    ["user", `Good, open the ${run} build log next.`],
    ["assistant", `The ${run} build log shows a green run.`],
    ["user", `Then look at the migration list for ${run}.`],
    ["assistant", `The migration list for ${run} has three entries.`],
    ["user", `Close the ${run} ticket when that is done.`],
    ["assistant", `The ${run} ticket is closed.`],
    ["user", `Thanks, that is everything for ${run} today.`],
    ["assistant", `Done; the ${run} session is wrapped up.`],
  ];
  const batch = said.map(([role, text], i) => ({
    id: `${run}-${i + 1}`,
    sessionID: run,
    scope: { project: PROJECT },
    kind: role === "user" ? "prompt" : "assistant",
    payload: { role, text },
    ts: at(i),
  }));
  const headers = (bearer: string | null) => ({
    ...(bearer ? { authorization: `Bearer ${bearer}` } : {}),
    "x-memory-client": "strata-e2e",
  });
  try {
    const stored = await api.post("events", { batch });
    expect(stored.status(), await stored.text()).toBe(202);
    expect(await stored.json()).toEqual({ accepted: 12, duplicates: 0 });

    // One pass of the jobs, as production's cron asks for it. The development server runs them on an interval too, and
    // one run at a time: while its run holds the lock the route answers 409, so this asks again until it gets a run.
    let ran = await request.post("/api/jobs/run", { headers: headers(token) });
    await expect
      .poll(
        async () => {
          if (ran.status() === 409) ran = await request.post("/api/jobs/run", { headers: headers(token) });
          return ran.status();
        },
        { message: "a run of the jobs, once the interval's run let go of the lock", timeout: 30_000 },
      )
      .not.toBe(409);
    expect(ran.status(), await ran.text()).toBe(200);
    const report = (await ran.json()) as { status: string; stages: Record<string, { processed: number; ms: number }> };
    expect(report.status).toBe("ok");
    expect(Object.keys(report.stages).sort()).toEqual(["dedupe", "embed", "extract", "policy", "score", "summarize"]);

    // The convention once: one of the two phrasings is kept (the twelve events share one arrival time, so which was read
    // first is the server's to say), active, scored from its evidence (said by the user: explicit, 80%); the other is
    // superseded and not shown beside it. The fact a candidate, inferred, waiting for a yes.
    await page.goto("/memories");
    const phrasings = memoryRow(page, `${run} schema check`);
    await expect(phrasings).toHaveCount(1);
    const kept = phrasings.first();
    const keptText = (await kept.locator("p").first().textContent())?.trim() ?? "";
    expect([convention, rephrased]).toContain(keptText);
    await expect(kept.getByText("Active", { exact: true })).toBeVisible();
    await expect(kept.getByText("convention", { exact: true })).toBeVisible();
    await expect(kept.getByText("explicit · 80%")).toBeVisible();
    await expect(kept.getByText(`prompt · ${shortSession(run)}`)).toBeVisible();
    const candidate = memoryRow(page, fact);
    await expect(candidate).toBeVisible();
    await expect(candidate.getByText("Candidate", { exact: true })).toBeVisible();
    await expect(candidate.getByText("fact", { exact: true })).toBeVisible();
    await expect(candidate.getByText("inferred · 40%")).toBeVisible();
    await expect(candidate.getByRole("button", { name: "Keep" })).toBeVisible();
    // Exactly the two with the run's name: the convention and the fact, nothing from the rest of the talk.
    await expect(page.getByRole("listitem").filter({ hasText: run })).toHaveCount(2);

    // Recalled for a related question, through the API a client calls, by its embedding: the kept phrasing only, and
    // neither the superseded one nor the candidate. Recall searches the vector index, and atlas-local's search index
    // trails the collection by about a second (.a6g/notes.md): for that long after the dedupe it still serves the
    // superseded phrasing as active, though the page, which reads the collection, already shows one. So this asks until
    // the index has caught up with what the page showed, and then expects exactly the kept phrasing.
    const recallTexts = async (): Promise<string[]> => {
      const recalled = await api.post("recall", {
        sessionID: `${run}-next`,
        scope: { project: PROJECT },
        query: `What do we run before a ${run} deploy?`,
        k: 6,
      });
      expect(recalled.status(), await recalled.text()).toBe(200);
      return ((await recalled.json()) as { memories: { text: string }[] }).memories.map((m) => m.text);
    };
    await expect
      .poll(async () => (await recallTexts()).filter((t) => t.includes(`${run} schema check`)), {
        message: "recall of the schema check, once the vector index has caught up with the dedupe's supersede",
      })
      .toEqual([keptText]);
    expect(await recallTexts()).not.toContain(fact);

    // The audit log says what the jobs did to this person's memory: the session summarized, the rephrasing superseded.
    await page.goto("/audit");
    await expect(page.getByRole("heading", { name: "What changed, and who did it" })).toBeVisible();
    const summarized = page.getByRole("listitem").filter({ hasText: "Summarized a session (12 messages)" });
    await expect(summarized.first()).toBeVisible();
    await expect(summarized.first()).toContainText(`by jobs runner · ${PROJECT}`);
    const superseded = page
      .getByRole("listitem")
      .filter({ hasText: /Superseded a near-duplicate of another memory \(\d+% alike\)/ });
    await expect(superseded.first()).toBeVisible();
    await expect(superseded.first()).toContainText(`by jobs runner · ${PROJECT}`);

    // Only the service token runs the jobs: a person's key is refused (403), and no token at all (401).
    const asKey = await request.post("/api/jobs/run", { headers: headers(key) });
    expect(asKey.status(), await asKey.text()).toBe(403);
    expect(await asKey.json()).toMatchObject({ error: { code: "forbidden" } });
    const asNobody = await request.post("/api/jobs/run", { headers: headers(null) });
    expect(asNobody.status(), await asNobody.text()).toBe(401);
    expect(await asNobody.json()).toMatchObject({ error: { code: "unauthorized" } });
  } finally {
    // What this test made goes: the three memories by their exact words, the superseded one among them, and with them
    // their events and the summary; then the key.
    const gone = await forgetExactly(api, { project: PROJECT }, [convention, rephrased, fact]);
    if (gone) expect(gone.status(), await gone.text()).toBe(200);
    await revokeKeys(page, KEY);
  }
});
