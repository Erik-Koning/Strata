// Stage two, dedupe: memories that say the same thing in other words. Identical text is caught by textKey when a
// memory is made (server/memory/store.ts); this stage catches the rest by the cosine similarity of their embeddings.
//
// The rule, one memory at a time, oldest first, against the older memories of exactly its scope:
// - near an older active memory (cosine ≥ the provider's duplicateCosine), it's superseded by the nearest one;
// - otherwise, if it's active, the older candidates near it are superseded by it;
// - a candidate never supersedes an active memory, and two candidates are left for a person to keep or archive.
// Superseding sets status `superseded` and `supersedes` to the kept memory's id; nothing is deleted and both keep their
// provenance. The kept memory's confidence goes up a little. Each one is audited (`memory.supersede`) with the
// similarity and the threshold, so a person can see why.
//
// Each memory is compared once per embedding model (`dedupedModel`), so running it twice changes nothing. Memories
// whose embedding isn't from the current model yet wait for the embed stage, and are compared on the next run.
// The similarity is computed here, exactly, over the scope's memories, rather than by $vectorSearch: the search index
// catches up with new writes a moment later, and a duplicate it missed then would never be compared again.
import type { Scope } from "@strata/contracts";
import type { ObjectId } from "mongodb";
import { embeddingModel, provider } from "../ai/provider.ts";
import { audit } from "../audit.ts";
import { type MemoryDoc, memories } from "../collections.ts";
import { RUNNER, type Stage, type StageResult } from "./stage.ts";

// The kept memory's confidence goes up by this, to at most CONFIDENCE_CAP: two people's words agreeing count for a
// little more than one.
const CONFIDENCE_STEP = 0.05;
const CONFIDENCE_CAP = 0.99;
// The most older memories of one scope a run compares against (the newest of them).
const SCOPE_CAP = 5000;

type Compared = Pick<MemoryDoc, "_id" | "scope" | "status" | "embedding" | "confidence">;

export function cosine(a: number[], b: number[]): number {
  if (!a.length || a.length !== b.length) return 0;
  let dot = 0;
  let na = 0;
  let nb = 0;
  for (let i = 0; i < a.length; i++) {
    const x = a[i] ?? 0;
    const y = b[i] ?? 0;
    dot += x * y;
    na += x * x;
    nb += y * y;
  }
  return na && nb ? dot / Math.sqrt(na * nb) : 0;
}

const scopeOf = (s: Scope) => ({ "scope.org": s.org, "scope.user": s.user, "scope.project": s.project });
const scopeKey = (s: Scope) => JSON.stringify([s.org, s.user, s.project]);
const LIVE = ["candidate", "active"] as const;

export const dedupeStage: Stage = {
  name: "dedupe",
  run: async ({ runId, limit }) => {
    const ai = provider();
    const model = embeddingModel(ai);
    const threshold = ai.duplicateCosine;
    const pending: Compared[] = await memories()
      .find(
        { status: { $in: [...LIVE] }, embeddingModel: model, dedupedModel: { $ne: model } },
        { projection: { _id: 1, scope: 1, status: 1, embedding: 1, confidence: 1 } },
      )
      .sort({ _id: 1 })
      .limit(limit)
      .toArray();
    const result: StageResult = { processed: 0, changed: 0, changedIds: [] };
    if (!pending.length) return result;

    // Each scope's live memories up to the newest in this batch (the SCOPE_CAP newest of them), loaded once. A memory
    // older than its scope's window (one kept long after it was made) gets a window of its own: the SCOPE_CAP live
    // memories just older than it. Every window shares one copy of each memory, kept current as this run changes them.
    const newest = pending[pending.length - 1]?._id as ObjectId;
    const known = new Map<string, Compared>();
    const load = async (scope: Scope, below: { $lte: ObjectId } | { $lt: ObjectId }): Promise<Compared[]> =>
      (
        await memories()
          .find(
            { ...scopeOf(scope), status: { $in: [...LIVE] }, embeddingModel: model, _id: below },
            { projection: { _id: 1, scope: 1, status: 1, embedding: 1, confidence: 1 } },
          )
          .sort({ _id: -1 })
          .limit(SCOPE_CAP)
          .toArray()
      )
        .reverse()
        .map((m) => {
          const id = m._id.toHexString();
          const shared = known.get(id) ?? m;
          known.set(id, shared);
          return shared;
        });
    const pools = new Map<string, Compared[]>();
    const pool = async (scope: Scope): Promise<Compared[]> => {
      const key = scopeKey(scope);
      let found = pools.get(key);
      if (!found) {
        found = await load(scope, { $lte: newest });
        pools.set(key, found);
      }
      return found;
    };
    const windowFor = async (memory: Compared): Promise<Compared[]> => {
      const others = await pool(memory.scope);
      return others.some((m) => m._id.equals(memory._id)) ? others : load(memory.scope, { $lt: memory._id });
    };

    const supersede = async (gone: Compared, kept: Compared, similarity: number): Promise<boolean> => {
      // Only if it's still as read: one a person kept, archived or forgot meanwhile stays as they left it.
      const now = new Date();
      const marked = await memories().updateOne(
        { _id: gone._id, status: gone.status },
        { $set: { status: "superseded", supersedes: kept._id, updatedAt: now } },
      );
      if (marked.modifiedCount !== 1) return false;
      const confidence = Math.min(
        CONFIDENCE_CAP,
        Math.max(kept.confidence, Number((kept.confidence + CONFIDENCE_STEP).toFixed(4))),
      );
      await memories().updateOne({ _id: kept._id, status: kept.status }, { $set: { confidence, updatedAt: now } });
      kept.confidence = confidence;
      const from = gone.status;
      gone.status = "superseded";
      await audit({
        actor: RUNNER,
        action: "memory.supersede",
        targetIds: [gone._id.toHexString(), kept._id.toHexString()],
        scope: gone.scope,
        detail: {
          runId: runId.toHexString(),
          reason: "near-duplicate",
          superseded: gone._id.toHexString(),
          kept: kept._id.toHexString(),
          was: from,
          similarity: Number(similarity.toFixed(4)),
          threshold,
          model,
        },
      });
      result.changedIds.push(gone._id.toHexString(), kept._id.toHexString());
      return true;
    };

    for (const memory of pending) {
      const others = await windowFor(memory);
      // The run's own copy, so a change made earlier in this run is seen.
      const id = memory._id.toHexString();
      const self = known.get(id) ?? memory;
      known.set(id, self);
      result.processed++;
      if (self.status === "candidate" || self.status === "active") {
        const older = others
          // ObjectIds sort by when they were made.
          .filter((m) => m.status !== "superseded" && m._id.toHexString() < self._id.toHexString())
          .map((m) => ({ m, similarity: cosine(self.embedding, m.embedding) }))
          .filter((o) => o.similarity >= threshold);
        // The nearest older active memory keeps its place; ties go to the older.
        const keeper = older
          .filter((o) => o.m.status === "active")
          .sort((a, b) => b.similarity - a.similarity || (a.m._id.toHexString() < b.m._id.toHexString() ? -1 : 1))[0];
        if (keeper) await supersede(self, keeper.m, keeper.similarity);
        else if (self.status === "active")
          for (const o of older.filter((o) => o.m.status === "candidate")) await supersede(o.m, self, o.similarity);
      }
      await memories().updateOne({ _id: memory._id }, { $set: { dedupedModel: model } });
    }
    // Documents changed: each superseded memory, and each one kept in another's place.
    result.changedIds = [...new Set(result.changedIds)];
    result.changed = result.changedIds.length;
    return result;
  },
};
