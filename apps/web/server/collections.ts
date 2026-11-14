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
  createdAt: Date;
  updatedAt: Date;
  expiresAt: Date | null;
}

export interface SummaryDoc {
  _id: ObjectId;
  sessionID: string;
  scope: Scope;
  summary: string;
  // The events, and the memories, a summary was made from: forgetting any of them removes the summary too.
  sourceIds: string[];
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
}

// The runner's lock: one document, held until `until` (a lease, so a run that died doesn't hold it forever).
export interface JobLockDoc {
  _id: string;
  runId: ObjectId;
  until: Date;
}

export const events = (): Collection<EventDoc> => db().collection<EventDoc>("memory_events");
export const memories = (): Collection<MemoryDoc> => db().collection<MemoryDoc>("memories");
export const summaries = (): Collection<SummaryDoc> => db().collection<SummaryDoc>("memory_summaries");
export const audits = (): Collection<AuditDoc> => db().collection<AuditDoc>("memory_audit");
export const jobRuns = (): Collection<JobRunDoc> => db().collection<JobRunDoc>("job_runs");
export const jobLocks = (): Collection<JobLockDoc> => db().collection<JobLockDoc>("job_locks");
export const apiKeys = (): Collection<ApiKeyDoc> => db().collection<ApiKeyDoc>("api_keys");

export const VECTOR_INDEX = "memories_embedding";
