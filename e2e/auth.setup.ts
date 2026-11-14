// The auth project (.a6g/harness.json auth): one account per sign-in state, made under the run's namespace through
// the app's own sign-up, with what the pages need to show made through the app too (memories added on /memories, a
// key made on /connect, a session's events sent to the API with that key), then the signed-in state saved for the
// specs and the page checks. Idempotent: a second run with the same namespace signs in and adds nothing twice.
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { expect, test } from "@playwright/test";
import { addMemory, ensureAccount, hasKey, MemoryApi, makeKey } from "./fixtures/app.ts";
import { NAMESPACE, named, PROJECT } from "./fixtures/namespace.ts";
import { STATES, seedUser, stateFile } from "./fixtures/users.ts";

// What the member's pages show: one memory of each kind a person can add, in the run's project and across projects.
const MEMBER_MEMORIES = [
  { text: "Use pnpm, never npm or yarn.", kind: "preference", project: "*" },
  { text: "Tests sit next to the code they test, named *.test.ts.", kind: "convention", project: PROJECT },
  { text: "Auth is Better Auth on MongoDB; no third-party identity provider.", kind: "decision", project: PROJECT },
  { text: "Staging deploys from the release branch, not from main.", kind: "fact", project: PROJECT },
] as const;

// A session's events, sent as a client sends them: what the user said to remember becomes an active memory with its
// session as provenance; what the assistant said becomes a candidate, waiting for a yes.
const SESSION = "harness-session-0001";
const sessionEvents = () => [
  {
    id: named("evt-prompt-1"),
    sessionID: SESSION,
    scope: { project: PROJECT },
    kind: "prompt",
    payload: {
      role: "user",
      text: "Remember that the API answers every error in one envelope: error.code and error.message.",
    },
    ts: "2026-11-14T09:00:00Z",
  },
  {
    id: named("evt-assistant-1"),
    sessionID: SESSION,
    scope: { project: PROJECT },
    kind: "assistant",
    payload: { role: "assistant", text: "Always run biome check before committing in this repo." },
    ts: "2026-11-14T09:00:05Z",
  },
  {
    id: named("evt-tool-1"),
    sessionID: SESSION,
    scope: { project: PROJECT },
    kind: "tool",
    payload: { tool: "Bash", ok: true },
    ts: "2026-11-14T09:00:09Z",
  },
];

for (const state of STATES) {
  test(`sign in as ${state} (${NAMESPACE})`, async ({ page }) => {
    const user = seedUser(state);
    await ensureAccount(page, user);
    if (state === "member") {
      for (const memory of MEMBER_MEMORIES) await addMemory(page, memory);
      // The key is shown once: a later run with the same namespace finds it made, and the session already sent.
      if (!(await hasKey(page))) {
        const key = await makeKey(page, "Harness laptop");
        const sent = await new MemoryApi(page.request, key).post("events", { batch: sessionEvents() });
        expect(sent.status()).toBe(202);
      }
    } else {
      await addMemory(page, {
        text: "The neighbour's own memory: deploy on Tuesdays.",
        kind: "fact",
        project: PROJECT,
      });
    }
    mkdirSync(dirname(stateFile(state)), { recursive: true });
    await page.context().storageState({ path: stateFile(state) });
  });
}
