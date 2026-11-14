// Stage five, score: each live memory's trust and confidence, refreshed from its evidence by plain rules, never its text
// or its status. The rules, in one place:
// - where it came from sets the start: a person asked for it in so many words (memory_save, "Add a memory") 0.9, the
//   user said it in their own turn 0.8, observed 0.6, inferred 0.4;
// - each other session that said it too (in the same words, `alsoSeenIn`, or in other words, a memory dedupe
//   superseded with it) adds 0.05, up to 0.15;
// - each 90 days since it was last said, kept or changed (`updatedAt`) takes 0.05 off, up to 0.2;
// - a candidate stays at most 0.6 until a person keeps it; everything stays between 0.05 and 0.99;
// - an inferred memory said in three sessions or more becomes `observed`, which policy keeps longer; trust never goes
//   down, and nothing here makes a memory active (only a person's Keep, memory_save or their own words do).
// A memory is scored again when it changes (`updatedAt` after `scoredAt`) and once a day for recency, so a second run
// straight after the first finds nothing.
import { type MemoryDoc, memories } from "../collections.ts";
import type { Stage, StageResult } from "./stage.ts";

const DAY = 24 * 60 * 60_000;
const START = { manual: 0.9, explicit: 0.8, observed: 0.6, inferred: 0.4 } as const;
const PER_SESSION = 0.05;
const SESSIONS_CAP = 0.15;
const AGE_STEP_DAYS = 90;
const PER_AGE_STEP = 0.05;
const AGE_CAP = 0.2;
const CANDIDATE_CAP = 0.6;
const FLOOR = 0.05;
const CEILING = 0.99;
// Distinct sessions at which an inferred memory counts as observed.
const OBSERVED_AT = 3;
// How often recency is looked at again for a memory that hasn't changed.
const RESCORE_MS = DAY;

export type Scored = Pick<MemoryDoc, "trust" | "status" | "provenance" | "updatedAt">;

export function trustFor(m: Pick<MemoryDoc, "trust">, sessions: number): MemoryDoc["trust"] {
  return m.trust === "inferred" && sessions >= OBSERVED_AT ? "observed" : m.trust;
}

// `sessions`: the distinct sessions that said it, its own included (at least 1).
export function confidenceFor(m: Scored, sessions: number, now: Date): number {
  const trust = trustFor(m, sessions);
  const asked = trust === "explicit" && (m.provenance.source === "tool" || m.provenance.source === "manual");
  let c: number = asked ? START.manual : START[trust];
  c += Math.min(SESSIONS_CAP, PER_SESSION * Math.max(0, sessions - 1));
  const steps = Math.floor(Math.max(0, now.getTime() - m.updatedAt.getTime()) / (AGE_STEP_DAYS * DAY));
  c -= Math.min(AGE_CAP, PER_AGE_STEP * steps);
  if (m.status === "candidate") c = Math.min(c, CANDIDATE_CAP);
  return Number(Math.min(CEILING, Math.max(FLOOR, c)).toFixed(4));
}

type Pending = Pick<MemoryDoc, "_id" | "trust" | "status" | "provenance" | "updatedAt" | "confidence" | "alsoSeenIn">;

export const scoreStage: Stage = {
  name: "score",
  run: async ({ limit }) => {
    const now = new Date();
    const pending: Pending[] = await memories()
      .find(
        {
          status: { $in: ["candidate", "active"] },
          $or: [
            { scoredAt: null },
            { scoredAt: { $lt: new Date(now.getTime() - RESCORE_MS) } },
            { $expr: { $gt: ["$updatedAt", "$scoredAt"] } },
          ],
        },
        {
          projection: { _id: 1, trust: 1, status: 1, provenance: 1, updatedAt: 1, confidence: 1, alsoSeenIn: 1 },
        },
      )
      .sort({ scoredAt: 1, _id: 1 })
      .limit(limit)
      .toArray();
    const result: StageResult = { processed: 0, changed: 0, changedIds: [] };
    if (!pending.length) return result;

    // The sessions of the memories dedupe superseded with each one: the same thing said in other words.
    const merged = new Map<string, string[]>();
    for (const m of await memories()
      .find(
        { supersedes: { $in: pending.map((p) => p._id) } },
        { projection: { supersedes: 1, "provenance.sessionID": 1, alsoSeenIn: 1 } },
      )
      .toArray()) {
      const key = m.supersedes?.toHexString() ?? "";
      merged.set(key, [...(merged.get(key) ?? []), m.provenance.sessionID ?? "", ...(m.alsoSeenIn ?? [])]);
    }

    for (const m of pending) {
      result.processed++;
      const sessions = new Set(
        [m.provenance.sessionID, ...(m.alsoSeenIn ?? []), ...(merged.get(m._id.toHexString()) ?? [])].filter(
          (s): s is string => Boolean(s),
        ),
      ).size;
      const trust = trustFor(m, sessions);
      const confidence = confidenceFor(m, Math.max(1, sessions), now);
      // Only if it's still as read: a person who changed it meanwhile is scored on the next run. updatedAt stays, so
      // scoring isn't itself a change that scores it again.
      const set = trust !== m.trust || confidence !== m.confidence ? { trust, confidence } : {};
      const written = await memories().updateOne(
        { _id: m._id, status: m.status, updatedAt: m.updatedAt },
        { $set: { ...set, scoredAt: now } },
      );
      if (written.modifiedCount === 1 && Object.keys(set).length) {
        result.changed++;
        result.changedIds.push(m._id.toHexString());
      }
    }
    return result;
  },
};
