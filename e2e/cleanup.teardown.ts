// The cleanup project: runs once the suite is through (the teardown of the chromium project, however its tests went)
// and removes everything the run made under its namespace: the accounts the auth project signed up, with their
// memories, events, summaries, audit entries, keys and sessions (apps/web/scripts/db-teardown.ts, the project's own
// helper), then the sign-in states those accounts gave, which are dead once the accounts are gone. Nothing of another
// namespace is touched: another run, or the seed, may be using it.
//
// The page checks (a6g pages) run the auth project alone and never this, and they reuse any state file younger than
// the factory's limit (12 hours) instead of signing in again. Against the team's dev server a state outlives the
// sign-in it holds: without BETTER_AUTH_SECRET the server signs its session cookies with a secret drawn at random for
// each process (apps/web/server/config.ts sessionSecret), so a state saved before the app was restarted (after every
// merge) is refused after it ("ended at /sign-in … the app didn't take the sign-in", #295). Removing every state here,
// the run's own and those an earlier page run left, is what makes the next page check sign in fresh: keep it unconditional.
import { spawnSync } from "node:child_process";
import { rmSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { expect, test } from "@playwright/test";
import { isTeamApp, TEAM_MONGODB_URI } from "./fixtures/env.ts";
import { NAMESPACE } from "./fixtures/namespace.ts";
import { STATES, stateFile } from "./fixtures/users.ts";

const WEB = fileURLToPath(new URL("../apps/web/", import.meta.url));

test(`remove what the run made (${NAMESPACE})`, async ({ baseURL }) => {
  // Only the API touches MongoDB, so the run has to be told which database the app it drove uses: MONGODB_URI, or
  // the team's when the app was the team's.
  const mongoUri = process.env.MONGODB_URI ?? (isTeamApp(baseURL) ? TEAM_MONGODB_URI : null);
  expect(
    mongoUri,
    `MONGODB_URI names the database the app at ${baseURL} uses; without it the run's accounts and records stay behind`,
  ).toBeTruthy();
  const ran = spawnSync(process.execPath, ["scripts/db-teardown.ts"], {
    cwd: WEB,
    env: { ...process.env, MONGODB_URI: mongoUri ?? "", A6G_NAMESPACE: NAMESPACE },
    encoding: "utf8",
    timeout: 120_000,
  });
  console.log(ran.stdout.trim());
  expect(ran.status, `db:teardown exited ${ran.status}: ${ran.stderr}`).toBe(0);
  for (const state of STATES) rmSync(stateFile(state), { force: true });
});
