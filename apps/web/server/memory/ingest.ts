// POST /api/memory/events: what the clients captured, stored once each (the event's id is the idempotency key, so a
// retried batch is harmless), redacted again here whatever the client did, then read by the extract stage
// (server/jobs/extract.ts) at once.
import { type MemoryEvent, redactDeep } from "@strata/contracts";
import { MongoBulkWriteError } from "mongodb";
import { type Principal, scopeFor } from "../api-auth.ts";
import { type EventDoc, events } from "../collections.ts";
import { extractEvents } from "../jobs/extract.ts";

export async function ingest(
  principal: Principal,
  batch: MemoryEvent[],
): Promise<{ accepted: number; duplicates: number }> {
  const now = new Date();
  const unique = [...new Map(batch.map((e) => [e.id, e])).values()];
  const docs: EventDoc[] = unique.map((e) => ({
    id: e.id,
    sessionID: e.sessionID,
    scope: scopeFor(principal, e.scope),
    kind: e.kind,
    payload: redactDeep(e.payload),
    ts: new Date(e.ts),
    receivedAt: now,
    client: principal.client,
    processedAt: null,
  }));
  let insertedIds: string[] = [];
  try {
    await events().insertMany(docs, { ordered: false });
    insertedIds = docs.map((d) => d.id);
  } catch (error) {
    if (!(error instanceof MongoBulkWriteError)) throw error;
    const errors = Array.isArray(error.writeErrors) ? error.writeErrors : [error.writeErrors];
    if (errors.some((w) => w.code !== 11000)) throw error;
    const failed = new Set(errors.map((w) => w.index));
    insertedIds = docs.filter((_, i) => !failed.has(i)).map((d) => d.id);
  }
  // Extract inline, so a prompt's memories are there by the next turn: the jobs runner's first stage, on just these.
  if (insertedIds.length) await extractEvents({ id: { $in: insertedIds } }, insertedIds.length);
  return { accepted: insertedIds.length, duplicates: batch.length - insertedIds.length };
}
