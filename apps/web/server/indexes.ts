// Every index the app relies on, created idempotently: `pnpm db:indexes` runs this at environment start and on release,
// and the database tests run it on their own database. The vector index is an Atlas Search index (the atlas-local image
// runs it), which becomes queryable a little after it's created: `wait` polls until it is.

import { provider } from "./ai/provider.ts";
import { apiKeys, audits, events, forgetConfirms, jobRuns, memories, summaries, VECTOR_INDEX } from "./collections.ts";
import { db } from "./db.ts";

const EVENT_TTL_SECONDS = 30 * 24 * 60 * 60;
// The development interval records a run every 30 s; two weeks of them is plenty to look back on.
const RUN_TTL_SECONDS = 14 * 24 * 60 * 60;

export async function ensureIndexes({
  wait = false,
  timeoutMs = 120_000,
} = {}): Promise<{ vector: "ready" | "pending" | "unavailable" }> {
  const existing = new Set((await db().listCollections({}, { nameOnly: true }).toArray()).map((c) => c.name));
  for (const name of [
    "memory_events",
    "memories",
    "memory_summaries",
    "memory_audit",
    "api_keys",
    "job_runs",
    "job_locks",
    "forget_confirms",
  ])
    if (!existing.has(name))
      await db()
        .createCollection(name)
        .catch(() => undefined);

  await Promise.all([
    events().createIndex({ id: 1 }, { unique: true, name: "id_unique" }),
    events().createIndex({ receivedAt: 1 }, { expireAfterSeconds: EVENT_TTL_SECONDS, name: "received_ttl" }),
    events().createIndex({ "scope.user": 1, sessionID: 1, ts: 1 }, { name: "by_session" }),
    events().createIndex({ "scope.user": 1, receivedAt: -1 }, { name: "by_user_recent" }),
    // The extract stage's cursor: events not read yet, oldest first.
    events().createIndex({ processedAt: 1, receivedAt: 1 }, { name: "unprocessed" }),
    // The summarize stage's: events no summary covers yet.
    events().createIndex({ summarizedAt: 1, kind: 1, receivedAt: 1 }, { name: "unsummarized" }),
    memories().createIndex(
      { "scope.org": 1, "scope.user": 1, "scope.project": 1, status: 1, _id: 1 },
      { name: "by_scope" },
    ),
    memories().createIndex({ text: "text" }, { name: "text" }),
    memories().createIndex(
      { "scope.org": 1, "scope.user": 1, "scope.project": 1, textKey: 1 },
      { name: "by_text_key" },
    ),
    memories().createIndex({ "provenance.eventId": 1 }, { name: "by_event", sparse: true }),
    // Score's evidence: the memories dedupe superseded with each one. Policy's: what's past its expiry.
    memories().createIndex({ supersedes: 1 }, { name: "by_supersedes", sparse: true }),
    memories().createIndex({ status: 1, expiresAt: 1 }, { name: "by_expiry" }),
    summaries().createIndex({ sessionID: 1 }, { name: "by_session" }),
    summaries().createIndex({ sourceIds: 1 }, { name: "by_source" }),
    audits().createIndex({ ts: -1 }, { name: "recent" }),
    audits().createIndex({ "actor.id": 1, ts: -1 }, { name: "by_actor" }),
    jobRuns().createIndex({ startedAt: 1 }, { expireAfterSeconds: RUN_TTL_SECONDS, name: "started_ttl" }),
    apiKeys().createIndex({ hash: 1 }, { unique: true, name: "hash_unique" }),
    apiKeys().createIndex({ userId: 1, createdAt: -1 }, { name: "by_user" }),
    // A dry run nobody confirmed goes once it lapses (the forget checks expiresAt itself; this only clears them).
    forgetConfirms().createIndex({ expiresAt: 1 }, { expireAfterSeconds: 0, name: "expires_ttl" }),
  ]);
  return { vector: await ensureVectorIndex(wait, timeoutMs) };
}

async function ensureVectorIndex(wait: boolean, timeoutMs: number): Promise<"ready" | "pending" | "unavailable"> {
  const definition = {
    fields: [
      { type: "vector", path: "embedding", numDimensions: provider().dimensions, similarity: "cosine" },
      { type: "filter", path: "scope.org" },
      { type: "filter", path: "scope.project" },
      { type: "filter", path: "scope.user" },
      { type: "filter", path: "status" },
    ],
  };
  let found: { queryable?: boolean } | undefined;
  try {
    found = (await memories().listSearchIndexes(VECTOR_INDEX).toArray())[0] as { queryable?: boolean } | undefined;
    if (!found) await memories().createSearchIndex({ name: VECTOR_INDEX, type: "vectorSearch", definition });
  } catch {
    // A MongoDB without Atlas Search (a plain mongod): recall falls back to the text index.
    return "unavailable";
  }
  if (found?.queryable) return "ready";
  if (!wait) return "pending";
  const until = Date.now() + timeoutMs;
  while (Date.now() < until) {
    const [index] = (await memories().listSearchIndexes(VECTOR_INDEX).toArray()) as { queryable?: boolean }[];
    if (index?.queryable) return "ready";
    await new Promise((r) => setTimeout(r, 1000));
  }
  return "pending";
}

export async function vectorIndexState(): Promise<"ready" | "pending" | "unavailable"> {
  try {
    const [index] = (await memories().listSearchIndexes(VECTOR_INDEX).toArray()) as { queryable?: boolean }[];
    return index?.queryable ? "ready" : "pending";
  } catch {
    return "unavailable";
  }
}

// Once per process: the indexes every route relies on (the unique event id above all), for a database that was never
// set up with db:indexes (a builder's own, a test's).
let once: Promise<unknown> | null = null;
export function indexesReady(): Promise<unknown> {
  once ??= ensureIndexes().catch((error) => {
    once = null;
    throw error;
  });
  return once;
}
