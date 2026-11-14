// POST /api/jobs/run: one pass of the pipeline, for production's cron (and anyone holding the service token). A
// person's API key can't run it (403); a missing or wrong token is 401 before anything else. A run already in progress
// answers 409 and this one does nothing.
import { JOB_STAGES, type JobRunResponse } from "@strata/contracts";
import { authenticate } from "../api-auth.ts";
import type { JobRunDoc } from "../collections.ts";
import { ApiError, json, route } from "../http.ts";
import { runPipeline } from "./runner.ts";

export const postRun = route(async (request) => {
  const principal = await authenticate(request);
  if (principal.kind !== "service")
    throw new ApiError(403, "forbidden", "Only the service token runs the jobs; an API key can't.");
  const run = await runPipeline({ trigger: "route" });
  if (!run) throw new ApiError(409, "already_running", "A run is already in progress; this one did nothing.");
  return json(response(run));
});

export function response(run: JobRunDoc): JobRunResponse {
  return {
    runId: run._id.toHexString(),
    startedAt: run.startedAt.toISOString(),
    finishedAt: (run.finishedAt ?? new Date()).toISOString(),
    status: run.status === "ok" ? "ok" : "failed",
    stages: Object.fromEntries(
      JOB_STAGES.map((name) => [name, run.stages[name] ?? { processed: 0, changed: 0, ms: 0 }]),
    ) as JobRunResponse["stages"],
  };
}
