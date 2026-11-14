// The service token (MEMORY_API_TOKEN): what production's cron sends to POST /api/jobs/run, and the one bearer that
// covers every scope. A spec that runs the jobs needs the token of the app it drives: MEMORY_API_TOKEN in the run's own
// environment (CI, a builder's preview), or, when the app is the team's, the one its environment script generated into
// the team checkout's settings file (.a6g/run/env/app.env, A6G_HOME_DIR being the checkout; .a6g/notes.md). It's read
// into the request and nowhere else: never logged, never written.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { isTeamApp } from "./env.ts";

const NAME = "MEMORY_API_TOKEN";

export function serviceToken(baseURL: string | undefined): string | null {
  const own = process.env[NAME]?.trim();
  if (own) return own;
  const home = process.env.A6G_HOME_DIR;
  if (!home || !isTeamApp(baseURL)) return null;
  try {
    const line = readFileSync(join(home, ".a6g", "run", "env", "app.env"), "utf8")
      .split("\n")
      .find((l) => l.startsWith(`${NAME}=`));
    const value = line
      ?.slice(NAME.length + 1)
      .trim()
      .replace(/^(["'])(.*)\1$/, "$2");
    return value || null;
  } catch {
    return null;
  }
}

// Why a run has no token, for the failure that says so.
export const NO_TOKEN = `${NAME} isn't in the environment, and the app isn't the team's (whose token is read from its settings file): set ${NAME} to the token of the app at PLAYWRIGHT_BASE_URL`;
