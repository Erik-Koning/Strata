// What every stage of the pipeline is: a function over a cursor of documents it hasn't handled yet. A stage is
// idempotent (running it twice changes nothing the second time) and bounded (it reads at most `limit` documents a run,
// so one run never holds the lock for long; the next run takes the rest).
import type { JobStage } from "@strata/contracts";
import type { ObjectId } from "mongodb";

export interface StageContext {
  runId: ObjectId;
  // The most documents a stage reads in one run.
  limit: number;
}

export interface StageResult {
  // Documents read.
  processed: number;
  // Documents made or changed.
  changed: number;
  // The memories it made or changed, for the run's audit entry.
  changedIds: string[];
}

export interface Stage {
  name: JobStage;
  run(context: StageContext): Promise<StageResult>;
}

export const NOTHING: StageResult = { processed: 0, changed: 0, changedIds: [] };

// Who the audit log says made a job's changes.
export const RUNNER = { kind: "service" as const, id: "jobs", label: "jobs runner" };
