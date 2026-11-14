// In development, the runner on an interval (JOBS_INTERVAL_MS, 30 s by default, 0 turns it off), started once from
// instrumentation.ts. Production runs no interval: its host's cron calls POST /api/jobs/run with the service token.
import { config } from "../config.ts";
import { runPipeline } from "./runner.ts";

const state = globalThis as typeof globalThis & { strataJobs?: ReturnType<typeof setInterval> };

export function startSchedule(): void {
  if (state.strataJobs) return;
  const every = config().jobsIntervalMs;
  if (every <= 0) return;
  let failing = false;
  let busy = false;
  state.strataJobs = setInterval(async () => {
    if (busy) return;
    busy = true;
    try {
      await runPipeline({ trigger: "interval" });
      failing = false;
    } catch (error) {
      // Once per outage (MongoDB down, say), not every tick.
      if (!failing) console.error("jobs: the scheduled run failed:", error);
      failing = true;
    } finally {
      busy = false;
    }
  }, every);
  state.strataJobs.unref?.();
}
