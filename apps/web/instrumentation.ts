// Runs once when the server starts. In development it starts the jobs runner's interval (server/jobs/schedule.ts);
// production's host calls POST /api/jobs/run from its cron instead.
export async function register(): Promise<void> {
  if (process.env.NEXT_RUNTIME !== "nodejs" || process.env.NODE_ENV !== "development") return;
  const { startSchedule } = await import("./server/jobs/schedule.ts");
  startSchedule();
}
