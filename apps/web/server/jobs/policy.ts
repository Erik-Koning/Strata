// Stage six, policy (decision d3): how long each memory lives, and archiving what's past it. Expiry counts from when it
// was last made, said again, kept or changed (`updatedAt`), by kind and trust:
//
//   days         explicit  observed  inferred
//   preference      730       365        30
//   convention      730       365        30
//   decision        365       180        30
//   fact            180        90        30
//   summary          90        60        30
//
// A candidate lives at most 90 days whatever its kind: a person keeps it or it goes. A live memory past its expiry is
// archived; a superseded one is archived 30 days after it was superseded. Archived, never deleted: a person can bring
// any of them back, and each is audited (`memory.archive`, with why).
//
// Nothing here makes a memory active, and nothing else in the pipeline does either: only what the user said in their
// own turn, memory_save, "Add a memory" and Keep on the memories page (test/jobs-policy.db.test.ts holds the pipeline
// to it). Running twice changes nothing: expiry is set once per change (`policyAt`), and what's archived is left.
import type { MemoryKind, TrustLevel } from "@strata/contracts";
import type { Filter } from "mongodb";
import { audit } from "../audit.ts";
import { type MemoryDoc, memories } from "../collections.ts";
import { RUNNER, type Stage, type StageResult } from "./stage.ts";

const DAY = 24 * 60 * 60_000;

export const LIFETIME_DAYS: Record<MemoryKind, Record<TrustLevel, number>> = {
  preference: { explicit: 730, observed: 365, inferred: 30 },
  convention: { explicit: 730, observed: 365, inferred: 30 },
  decision: { explicit: 365, observed: 180, inferred: 30 },
  fact: { explicit: 180, observed: 90, inferred: 30 },
  summary: { explicit: 90, observed: 60, inferred: 30 },
};
export const CANDIDATE_MAX_DAYS = 90;
export const SUPERSEDED_GRACE_DAYS = 30;

export function expiryFor(m: Pick<MemoryDoc, "kind" | "trust" | "status" | "updatedAt">): Date {
  const days = Math.min(
    LIFETIME_DAYS[m.kind][m.trust],
    m.status === "candidate" ? CANDIDATE_MAX_DAYS : Number.POSITIVE_INFINITY,
  );
  return new Date(m.updatedAt.getTime() + days * DAY);
}

const LIVE = ["candidate", "active"] as const;
type Pending = Pick<MemoryDoc, "_id" | "kind" | "trust" | "status" | "updatedAt" | "expiresAt">;

export const policyStage: Stage = {
  name: "policy",
  run: async ({ runId, limit }) => {
    const now = new Date();
    const result: StageResult = { processed: 0, changed: 0, changedIds: [] };

    // 1. Expiry for every live memory that's new or changed since policy last saw it (score may raise its trust).
    const due: Pending[] = await memories()
      .find(
        {
          status: { $in: [...LIVE] },
          $or: [
            { policyAt: null },
            { $expr: { $gt: ["$updatedAt", "$policyAt"] } },
            { $expr: { $gt: ["$scoredAt", "$policyAt"] } },
          ],
        },
        { projection: { _id: 1, kind: 1, trust: 1, status: 1, updatedAt: 1, expiresAt: 1 } },
      )
      .sort({ _id: 1 })
      .limit(limit)
      .toArray();
    for (const m of due) {
      result.processed++;
      const expiresAt = expiryFor(m);
      const written = await memories().updateOne(
        // Only if it's still as read; a memory changed meanwhile is seen on the next run.
        { _id: m._id, status: m.status, trust: m.trust, updatedAt: m.updatedAt },
        { $set: { expiresAt, policyAt: now } },
      );
      // A new expiry changes nothing a person sees until it's reached, so it's counted but not audited.
      if (written.modifiedCount === 1 && m.expiresAt?.getTime() !== expiresAt.getTime()) result.changed++;
    }

    // 2. Archive what's past its time: live memories past expiry, superseded ones past the grace period.
    const archive = async (filter: Filter<MemoryDoc>, reason: "expired" | "superseded") => {
      const gone = await memories()
        .find(filter, { projection: { _id: 1, scope: 1, status: 1, kind: 1, trust: 1, expiresAt: 1, updatedAt: 1 } })
        .sort({ _id: 1 })
        .limit(limit)
        .toArray();
      for (const m of gone) {
        result.processed++;
        const written = await memories().updateOne(
          { $and: [{ _id: m._id, status: m.status, updatedAt: m.updatedAt }, filter] },
          { $set: { status: "archived", updatedAt: now } },
        );
        if (written.modifiedCount !== 1) continue;
        result.changed++;
        result.changedIds.push(m._id.toHexString());
        await audit({
          actor: RUNNER,
          action: "memory.archive",
          targetIds: [m._id.toHexString()],
          scope: m.scope,
          detail: {
            runId: runId.toHexString(),
            reason,
            was: m.status,
            kind: m.kind,
            trust: m.trust,
            ...(reason === "expired"
              ? { expiresAt: m.expiresAt?.toISOString() ?? null }
              : { supersededAt: m.updatedAt.toISOString(), graceDays: SUPERSEDED_GRACE_DAYS }),
          },
        });
      }
    };
    // Only an expiry set since its last change: one a person kept a moment ago waits for its new expiry.
    await archive(
      {
        status: { $in: [...LIVE] },
        expiresAt: { $ne: null, $lte: now },
        $expr: { $gte: ["$policyAt", "$updatedAt"] },
      },
      "expired",
    );
    await archive(
      { status: "superseded", updatedAt: { $lte: new Date(now.getTime() - SUPERSEDED_GRACE_DAYS * DAY) } },
      "superseded",
    );
    return result;
  },
};
