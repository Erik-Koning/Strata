// Runs once when the server starts. In production it checks the settings first, so a server missing one (the session
// secret above all, server/config.ts) exits rather than running and failing every request. In development it
// starts the jobs runner's interval (server/jobs/schedule.ts); production's host calls POST /api/jobs/run from its cron
// instead.
export async function register(): Promise<void> {
  if (process.env.NEXT_RUNTIME !== "nodejs") return;
  if (process.env.NODE_ENV === "production") {
    const { configOrExit } = await import("./server/config.ts");
    configOrExit();
    return;
  }
  if (process.env.NODE_ENV !== "development") return;
  const { startSchedule } = await import("./server/jobs/schedule.ts");
  startSchedule();
}
