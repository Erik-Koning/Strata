// Where the team's own app and database are (.a6g/notes.md): the suite's default base, and the database the cleanup
// project removes a run's records from when MONGODB_URI doesn't say otherwise. A run against any other app (a
// builder's preview, CI) sets both PLAYWRIGHT_BASE_URL and MONGODB_URI.
export const TEAM_APP_URL = "http://localhost:9316";
export const TEAM_MONGODB_URI = "mongodb://localhost:9317/agentic_memory?directConnection=true";

// Whether a base URL is the team's app: the same host and port, whatever the path or scheme casing.
export function isTeamApp(base: string | undefined): boolean {
  if (!base) return false;
  try {
    const asked = new URL(base);
    const team = new URL(TEAM_APP_URL);
    return asked.hostname === team.hostname && (asked.port || "80") === (team.port || "80");
  } catch {
    return false;
  }
}
