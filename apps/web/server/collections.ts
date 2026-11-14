// The documents the app keeps, and a typed handle on each collection. Only the API touches these.
import type { EventKind, JobStage, MemoryKind, MemoryStatus, Scope, StageReport, TrustLevel } from "@strata/contracts";
import type { Collection, ObjectId } from "mongodb";
import { db } from "./db.ts";

// Raw capture, as the clients sent it (redacted again on the way in). Deduped on id; expires after 30 days.
export interface EventDoc {
  _id?: ObjectId;
  id: string;
  sessionID: string;
  scope: Scope;
  kind: EventKind;
  payload: Record<string, unknown>;
  ts: Date;
  receivedAt: Date;
  client: string | null;
  // Set once a job has read it (extract), so it's read once.
  processedAt?: Date | null;
  // Set while extract is reading it, so the inline extract and the runner never read the same event at once; a claim
  // older than a few minutes (a crash mid-read) lapses and the event is read again.
  claimedAt?: Date | null;
  // Times extract failed on it; after a few it's marked read with `extractFailedAt` and left (jobs/extract.ts).
  extractAttempts?: number;
  extractFailedAt?: Date | null;
  // Set once a summary covers it (the summarize stage, or a compaction), so a session is rolled up once.
  summarizedAt?: Date | null;
}

export interface MemoryDoc {
  _id: ObjectId;
  scope: Scope;
  kind: MemoryKind;
  text: string;
  // The text, lower-cased with its spacing and end stops dropped, hashed: the same memory said twice is kept once.
  textKey: string;
  embedding: number[];
  // The model the embedding came from (`stub/256`); missing or another one, the embed stage embeds it again.
  embeddingModel?: string | null;
  // The model whose embedding the dedupe stage last compared, so it compares each memory once per model.
  dedupedModel?: string | null;
  provenance: {
    sessionID: string | null;
    messageID: string | null;
    eventId: string | null;
    source: "prompt" | "assistant" | "tool" | "compaction" | "manual" | "seed";
  };
  trust: TrustLevel;
  confidence: number;
  status: MemoryStatus;
  // On a superseded memory, the one kept in its place (the dedupe stage); null otherwise.
  supersedes: ObjectId | null;
  // Other sessions that said it again in the same words (addMemory), newest last, at most 20: evidence for score.
  alsoSeenIn?: string[];
  // When it was last made, said again, kept or changed: what score's recency and policy's expiry count from.
  createdAt: Date;
  updatedAt: Date;
  // When policy archives it, from its kind and trust (jobs/policy.ts); null until policy has seen it.
  expiresAt: Date | null;
  // When score and policy last looked at it: each looks again once it changes (updatedAt, or trust for policy).
  scoredAt?: Date | null;
  policyAt?: Date | null;
}

export interface SummaryDoc {
  _id: ObjectId;
  sessionID: string;
  scope: Scope;
  summary: string;
  // The events, and the memories, a summary was made from: forgetting any of them removes the summary too.
  sourceIds: string[];
  // How it was made: at a compaction, or by the summarize stage from a session's new events.
  source?: "compaction" | "job";
  // The summarize stage's: a hash of the events it covers, so a run that crashed before marking them makes it once.
  sourceKey?: string;
  createdAt: Date;
}

export interface AuditDoc {
  _id?: ObjectId;
  actor: { kind: "user" | "service" | "key"; id: string; label: string };
  action:
    | "memory.save"
    | "memory.forget"
    | "memory.compress"
    | "memory.promote"
    | "memory.supersede"
    | "memory.summarize"
    | "memory.archive"
    | "key.create"
    | "key.revoke"
    | "job.run";
  targetIds: string[];
  scope: Partial<Scope> | null;
  detail: Record<string, unknown>;
  ts: Date;
}

export interface ApiKeyDoc {
  _id: ObjectId;
  userId: string;
  name: string;
  // The first characters, to tell keys apart on the page; the key itself is never kept, only its SHA-256.
  prefix: string;
  hash: string;
  createdAt: Date;
  lastUsedAt: Date | null;
  lastClient: string | null;
  revokedAt: Date | null;
}

// One pass of the jobs runner (POST /api/jobs/run, or the development interval): when, and what each stage did.
export interface JobRunDoc {
  _id: ObjectId;
  trigger: "route" | "interval" | "test";
  startedAt: Date;
  finishedAt: Date | null;
  status: "running" | "ok" | "failed";
  stages: Partial<Record<JobStage, StageReport>>;
  errors: { stage: JobStage; message: string }[];
  // Set on a run that died while running: the next run found it still marked running and closed it.
  abandoned?: boolean;
}

// The runner's lock: one document, held until `until` (a lease, so a run that died doesn't hold it forever).
export interface JobLockDoc {
  _id: string;
  runId: ObjectId;
  until: Date;
}

// A forget's dry run, waiting for the person to confirm it: the ids it listed, for that person only, until it lapses
// (a TTL index on expiresAt clears what nobody confirmed). Only the token's SHA-256 is kept; the real forget deletes it.
export interface ForgetConfirmDoc {
  _id: string;
  org: string;
  user: string;
  ids: string[];
  by: "ids" | "query";
  createdAt: Date;
  expiresAt: Date;
}

export const events = (): Collection<EventDoc> => db().collection<EventDoc>("memory_events");
export const memories = (): Collection<MemoryDoc> => db().collection<MemoryDoc>("memories");
export const summaries = (): Collection<SummaryDoc> => db().collection<SummaryDoc>("memory_summaries");
export const audits = (): Collection<AuditDoc> => db().collection<AuditDoc>("memory_audit");
export const jobRuns = (): Collection<JobRunDoc> => db().collection<JobRunDoc>("job_runs");
export const jobLocks = (): Collection<JobLockDoc> => db().collection<JobLockDoc>("job_locks");
export const apiKeys = (): Collection<ApiKeyDoc> => db().collection<ApiKeyDoc>("api_keys");

export const forgetConfirms = (): Collection<ForgetConfirmDoc> => db().collection<ForgetConfirmDoc>("forget_confirms");

export const VECTOR_INDEX = "memories_embedding";
