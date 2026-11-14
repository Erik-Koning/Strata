// Stage one, extract: events not read yet become memories (server/memory/extract.ts decides which sentences, and
// whether they're active or candidates). The same function runs inline on ingest, so a prompt's memories are there by
// the next turn; the stage then finds nothing left, and picks up only what the inline pass missed (a crash between
// storing an event and reading it).
import type { Filter } from "mongodb";
import { type EventDoc, events } from "../collections.ts";
import { extract, statusFor } from "../memory/extract.ts";
import { addMemory } from "../memory/store.ts";
import type { Stage, StageResult } from "./stage.ts";

// The kinds extract reads; every other kind is only marked read.
const READ = new Set<EventDoc["kind"]>(["prompt", "assistant"]);
// A claim older than this (the reader crashed) lapses, and the event is read again.
const CLAIM_LAPSES_MS = 5 * 60_000;
// Tries at an event that fails before it's left.
export const EXTRACT_ATTEMPTS = 3;

const unclaimed = (): Filter<EventDoc> => ({
  processedAt: null,
  $or: [{ claimedAt: null }, { claimedAt: { $lt: new Date(Date.now() - CLAIM_LAPSES_MS) } }],
});

// Reads the events matching `filter` that no one has read yet, oldest first, at most `limit` of them. Each event is
// claimed before it's read, so the inline pass and the runner never make the same memory twice at once.
export async function extractEvents(filter: Filter<EventDoc>, limit: number): Promise<StageResult> {
  const pending = await events()
    .find({ $and: [filter, unclaimed()] })
    .sort({ receivedAt: 1 })
    .limit(limit)
    .toArray();
  const result: StageResult = { processed: 0, changed: 0, changedIds: [] };
  const other = pending.filter((e) => !READ.has(e.kind)).map((e) => e._id);
  if (other.length) {
    const marked = await events().updateMany(
      { $and: [{ _id: { $in: other } }, unclaimed()] },
      { $set: { processedAt: new Date() } },
    );
    result.processed += marked.modifiedCount;
  }
  for (const event of pending.filter((e) => READ.has(e.kind))) {
    const claim = await events().updateOne(
      { $and: [{ _id: event._id }, unclaimed()] },
      { $set: { claimedAt: new Date() } },
    );
    if (claim.modifiedCount !== 1) continue;
    result.processed++;
    let made: string[];
    try {
      made = await memoriesFrom(event);
    } catch (error) {
      // One event that fails doesn't stop the rest. It's read again on a later run, and after a few tries it's marked
      // read and left (`extractFailedAt`), so it isn't retried until it expires. The detail only in the server log.
      const attempts = (event.extractAttempts ?? 0) + 1;
      const giveUp = attempts >= EXTRACT_ATTEMPTS;
      console.error(
        `jobs: extract: event ${event.id} failed (attempt ${attempts}${giveUp ? ", giving up" : ""}):`,
        error instanceof Error ? error.message : String(error),
      );
      await events().updateOne(
        { _id: event._id },
        {
          $set: {
            claimedAt: null,
            extractAttempts: attempts,
            ...(giveUp ? { processedAt: new Date(), extractFailedAt: new Date() } : {}),
          },
        },
      );
      continue;
    }
    for (const id of made) {
      result.changed++;
      result.changedIds.push(id);
    }
    await events().updateOne({ _id: event._id }, { $set: { processedAt: new Date(), claimedAt: null } });
  }
  return result;
}

// The memories one event makes: the ids of those that are new.
async function memoriesFrom(event: EventDoc): Promise<string[]> {
  const role =
    typeof event.payload.role === "string" ? event.payload.role : event.kind === "assistant" ? "assistant" : undefined;
  const text = typeof event.payload.text === "string" ? event.payload.text : "";
  const made: string[] = [];
  for (const found of extract(text)) {
    const status = statusFor(role, event.kind);
    const { memory, created } = await addMemory({
      scope: event.scope,
      kind: found.kind,
      text: found.text,
      status,
      trust: status === "active" ? "explicit" : "inferred",
      confidence: status === "active" ? found.confidence : Math.min(found.confidence, 0.5),
      provenance: {
        sessionID: event.sessionID,
        messageID: typeof event.payload.messageID === "string" ? event.payload.messageID : null,
        eventId: event.id,
        source: event.kind === "assistant" || role === "assistant" ? "assistant" : "prompt",
      },
    });
    if (created) made.push(memory._id.toHexString());
  }
  return made;
}

export const extractStage: Stage = {
  name: "extract",
  run: ({ limit }) => extractEvents({}, limit),
};
