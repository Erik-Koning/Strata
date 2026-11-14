// The jobs runner: the pipeline's stages in the brief's order (extract > dedupe > embed > summarize > score > policy),
// once, under the lock. Each run is recorded in job_runs (when, and what each stage read and changed), and what it
// changed goes in the audit log. A stage that fails is recorded and the next one still runs: each reads its own cursor.
// Driven by POST /api/jobs/run (production's cron) and, in development, by an interval (schedule.ts).
import { JOB_STAGES, type JobStage, type StageReport } from "@strata/contracts";
import { ObjectId } from "mongodb";
import { audit } from "../audit.ts";
import { type JobRunDoc, jobRuns } from "../collections.ts";
import { indexesReady } from "../indexes.ts";
import { dedupeStage } from "./dedupe.ts";
import { embedStage } from "./embed.ts";
import { extractStage } from "./extract.ts";
import { acquire, release } from "./lock.ts";
import { policyStage } from "./policy.ts";
import { scoreStage } from "./score.ts";
import { RUNNER, type Stage } from "./stage.ts";
import { summarizeStage } from "./summarize.ts";

export const STAGES: Record<JobStage, Stage> = {
  extract: extractStage,
  dedupe: dedupeStage,
  embed: embedStage,
  summarize: summarizeStage,
  score: scoreStage,
  policy: policyStage,
};

// The most documents each stage reads in one run, and how long a run may hold the lock before it lapses.
const LIMIT = 500;
const LEASE_MS = 10 * 60_000;

// The run, or null when another run holds the lock.
export async function runPipeline({
  trigger,
  stages = STAGES,
  limit = LIMIT,
}: {
  trigger: JobRunDoc["trigger"];
  stages?: Record<JobStage, Stage>;
  limit?: number;
}): Promise<JobRunDoc | null> {
  await indexesReady();
  const runId = new ObjectId();
  if (!(await acquire(runId, LEASE_MS))) return null;
  try {
    const run: JobRunDoc = {
      _id: runId,
      trigger,
      startedAt: new Date(),
      finishedAt: null,
      status: "running",
      stages: {},
      errors: [],
    };
    // A run still marked running holds no lock now: it died (a crash, a restart). Its record says so.
    await jobRuns().updateMany(
      { status: "running", _id: { $ne: runId } },
      { $set: { status: "failed", finishedAt: run.startedAt, abandoned: true } },
    );
    await jobRuns().insertOne(run);
    const changedIds: string[] = [];
    for (const name of JOB_STAGES) {
      const started = Date.now();
      let report: StageReport;
      try {
        const result = await stages[name].run({ runId, limit });
        report = { processed: result.processed, changed: result.changed, ms: Date.now() - started };
        changedIds.push(...result.changedIds);
      } catch (error) {
        // A fixed message in the run record and the response; what went wrong, which may name hosts or data, only in
        // the server log.
        const message = stageFailed(name);
        report = { processed: 0, changed: 0, ms: Date.now() - started, error: message };
        run.errors.push({ stage: name, message });
        console.error(`jobs: run ${runId.toHexString()}: ${name} failed:`, error);
      }
      run.stages[name] = report;
    }
    run.finishedAt = new Date();
    run.status = run.errors.length ? "failed" : "ok";
    await jobRuns().updateOne(
      { _id: runId },
      { $set: { stages: run.stages, errors: run.errors, finishedAt: run.finishedAt, status: run.status } },
    );
    const changed = Object.values(run.stages).reduce((sum, s) => sum + s.changed, 0);
    if (changed)
      await audit({
        actor: RUNNER,
        action: "job.run",
        // Once each, though several stages changed it.
        targetIds: [...new Set(changedIds)],
        scope: null,
        detail: { runId: runId.toHexString(), trigger, changed: Object.fromEntries(counts(run)) },
      });
    return run;
  } finally {
    await release(runId);
  }
}

export const stageFailed = (stage: JobStage): string => `The ${stage} stage failed; the server log has the detail.`;

const counts = (run: JobRunDoc): [string, number][] =>
  Object.entries(run.stages)
    .filter(([, s]) => s.changed)
    .map(([name, s]) => [name, s.changed]);
