// Stage four, summarize: a rollup of a session's conversation that no summary covers yet, once there's enough of it.
// A session qualifies with 12 new prompts and replies, or with 4 once it has been quiet for 30 minutes; a compaction's
// summary (server/memory/compress.ts) covers what came before it, so only what's new since is rolled up here.
// Each rollup goes in memory_summaries with its `sourceIds`: the events it was made from and the memories the session
// made or repeated, so forgetting any of them removes the summary too. It's audited (`memory.summarize`).
//
// Its events are marked `summarizedAt`; the summary's `sourceKey` (a hash of them) makes it once even when a run dies
// between writing it and marking them. Running twice changes nothing.
import { createHash } from "node:crypto";
import { redact, type Scope } from "@strata/contracts";
import { ObjectId } from "mongodb";
import { provider } from "../ai/provider.ts";
import { audit } from "../audit.ts";
import { type EventDoc, events, memories, summaries } from "../collections.ts";
import { RUNNER, type Stage, type StageResult } from "./stage.ts";

// The kinds a summary is made from: what the user and the assistant said.
export const SUMMARIZED_KINDS: EventDoc["kind"][] = ["prompt", "assistant"];
export const ENOUGH = 12;
export const ENOUGH_WHEN_QUIET = 4;
const QUIET_MS = 30 * 60_000;
// The most events one summary covers; a longer stretch is rolled up over several runs.
const MOST = 200;

interface Session {
  _id: { org: string; user: string; project: string; sessionID: string };
  count: number;
  last: Date;
}

// Events not summarized yet: read by extract first, so a summary's memories are already made.
const unsummarized = { summarizedAt: null, processedAt: { $ne: null }, kind: { $in: SUMMARIZED_KINDS } };

export const summarizeStage: Stage = {
  name: "summarize",
  run: async ({ runId, limit }) => {
    const now = new Date();
    const result: StageResult = { processed: 0, changed: 0, changedIds: [] };
    const sessions = await events()
      .aggregate<Session>([
        { $match: unsummarized },
        {
          $group: {
            _id: { org: "$scope.org", user: "$scope.user", project: "$scope.project", sessionID: "$sessionID" },
            count: { $sum: 1 },
            last: { $max: "$receivedAt" },
          },
        },
        {
          $match: {
            $or: [
              { count: { $gte: ENOUGH } },
              { count: { $gte: ENOUGH_WHEN_QUIET }, last: { $lte: new Date(now.getTime() - QUIET_MS) } },
            ],
          },
        },
        { $sort: { last: 1 } },
        // Sessions, each up to MOST events: a run reads at most about `limit` events.
        { $limit: Math.max(1, Math.ceil(limit / MOST)) },
      ])
      .toArray();

    const ai = provider();
    for (const session of sessions) {
      const scope: Scope = { org: session._id.org, user: session._id.user, project: session._id.project };
      const filter = {
        ...unsummarized,
        sessionID: session._id.sessionID,
        "scope.org": scope.org,
        "scope.user": scope.user,
        "scope.project": scope.project,
      };
      const read = await events().find(filter).sort({ ts: 1, receivedAt: 1 }).limit(MOST).toArray();
      if (!read.length) continue;
      result.processed += read.length;
      // Events a summary already covers (a compaction's, made before compress marked them) are only marked.
      const covered = new Set(
        (
          await summaries()
            .find(
              { "scope.user": scope.user, sourceIds: { $in: read.map((e) => e.id) } },
              { projection: { sourceIds: 1 } },
            )
            .toArray()
        ).flatMap((s) => s.sourceIds),
      );
      const batch = read.filter((e) => !covered.has(e.id));
      const eventIds = batch.map((e) => e.id);
      const messages = batch
        .map((e) => ({ role: roleOf(e), text: redact(typeof e.payload.text === "string" ? e.payload.text : "") }))
        .filter((m) => m.text.trim());
      // Too little left once the covered events are out: marked, and nothing made.
      const summary = batch.length >= ENOUGH_WHEN_QUIET && messages.length ? await ai.summarize(messages) : null;
      if (summary) {
        // Every memory this conversation said: made from these events, made earlier in the session (a later batch
        // repeating it folds into that one), or made elsewhere and seen again here (`alsoSeenIn`). So forgetting it
        // reaches this summary too. A memory the session didn't repeat may be named as well; forget then removes a
        // summary more, never one fewer.
        const made = (
          await memories()
            .find(
              {
                "scope.org": scope.org,
                "scope.user": scope.user,
                "scope.project": scope.project,
                $or: [
                  { "provenance.eventId": { $in: eventIds } },
                  { "provenance.sessionID": session._id.sessionID },
                  { alsoSeenIn: session._id.sessionID },
                ],
              },
              { projection: { _id: 1 } },
            )
            .toArray()
        ).map((m) => m._id.toHexString());
        const sourceKey = createHash("sha1").update(eventIds.join("\n")).digest("hex");
        const _id = new ObjectId();
        const written = await summaries().updateOne(
          { sessionID: session._id.sessionID, "scope.user": scope.user, sourceKey },
          {
            $setOnInsert: {
              _id,
              sessionID: session._id.sessionID,
              scope,
              summary: redact(summary),
              sourceIds: [...eventIds, ...made],
              source: "job",
              sourceKey,
              createdAt: now,
            },
          },
          { upsert: true },
        );
        if (written.upsertedCount) {
          result.changed++;
          result.changedIds.push(_id.toHexString());
          await audit({
            actor: RUNNER,
            action: "memory.summarize",
            targetIds: [_id.toHexString()],
            scope,
            detail: { runId: runId.toHexString(), sessionID: session._id.sessionID, events: batch.length },
          });
        }
      }
      // Marked whether or not there was anything to say, so an empty stretch isn't read again.
      await events().updateMany({ _id: { $in: read.map((e) => e._id) } }, { $set: { summarizedAt: now } });
    }
    return result;
  },
};

const roleOf = (e: EventDoc): string =>
  typeof e.payload.role === "string" ? e.payload.role : e.kind === "assistant" ? "assistant" : "user";
