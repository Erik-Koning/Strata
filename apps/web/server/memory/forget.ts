// Forgetting: the memories named (or every one a query matches), the events they came from, every summary made from
// either, and their words in the person's other events (decision d5). The event a memory was made from is deleted; an
// event elsewhere that repeated it keeps everything but the words, which become a fixed marker. A dry run counts what
// would go or change and touches nothing, so a person sees it before they confirm. What went is in the audit log.
import type { ForgetResponse, Scope } from "@strata/contracts";
import { type AnyBulkWriteOperation, ObjectId } from "mongodb";
import { audit } from "../audit.ts";
import { type AuditDoc, type EventDoc, events, type MemoryDoc, memories, summaries } from "../collections.ts";
import { normalize } from "./extract.ts";
import { textKey } from "./store.ts";

export const FORGOTTEN = "[REDACTED:forgotten]";

export interface ForgetInput {
  actor: AuditDoc["actor"];
  // Whose memory: always the person; the project only narrows a query.
  owner: Pick<Scope, "org" | "user"> & { project?: string };
  ids?: string[];
  query?: string;
  dryRun: boolean;
}

type Target = Pick<MemoryDoc, "_id" | "scope" | "text" | "textKey" | "provenance" | "alsoSeenIn">;

export async function forget(input: ForgetInput): Promise<ForgetResponse> {
  const own = { "scope.org": input.owner.org, "scope.user": input.owner.user };
  const filter = input.ids?.length
    ? { ...own, _id: { $in: input.ids.map((id) => new ObjectId(id)) } }
    : {
        ...own,
        ...(input.owner.project ? { "scope.project": input.owner.project } : {}),
        $text: { $search: input.query ?? "" },
      };
  const targets: Target[] = await memories()
    .find(filter, { projection: { _id: 1, scope: 1, text: 1, textKey: 1, provenance: 1, alsoSeenIn: 1 } })
    .limit(500)
    .toArray();
  const ids = targets.map((m) => m._id.toHexString());
  const eventIds = targets.map((m) => m.provenance?.eventId).filter((id): id is string => Boolean(id));
  const summaryFilter = { "scope.user": input.owner.user, sourceIds: { $in: [...ids, ...eventIds] } };
  const eventFilter = { id: { $in: eventIds }, "scope.org": input.owner.org, "scope.user": input.owner.user };
  if (!ids.length) return { dryRun: input.dryRun, ids, memories: 0, summaries: 0, events: 0 };
  const rewrites = await repeats(input.owner, targets, eventIds);
  if (input.dryRun) {
    const [summaryCount, eventCount] = await Promise.all([
      summaries().countDocuments(summaryFilter),
      events().countDocuments(eventFilter),
    ]);
    return { dryRun: true, ids, memories: ids.length, summaries: summaryCount, events: eventCount + rewrites.length };
  }
  const [m, s, e, r] = await Promise.all([
    memories().deleteMany({ ...own, _id: { $in: targets.map((t) => t._id) } }),
    summaries().deleteMany(summaryFilter),
    events().deleteMany(eventFilter),
    rewrites.length ? events().bulkWrite(rewrites, { ordered: false }) : null,
  ]);
  const redacted = r?.modifiedCount ?? 0;
  const result = {
    dryRun: false,
    ids,
    memories: m.deletedCount,
    summaries: s.deletedCount,
    events: e.deletedCount + redacted,
  };
  await audit({
    actor: input.actor,
    action: "memory.forget",
    targetIds: ids,
    scope: input.owner,
    detail: {
      by: input.ids?.length ? "ids" : "query",
      summaries: result.summaries,
      events: result.events,
      eventsDeleted: e.deletedCount,
      eventsRedacted: redacted,
    },
  });
  return result;
}

// The person's events, other than the ones being deleted, that hold a forgotten memory's words, each with the words
// replaced. Looked for in every field of the payload (a tool's arguments, a transcript's messages too) of every event in
// the sessions the memory names (where it was made, and `alsoSeenIn`) and, since `alsoSeenIn` keeps only the last 20,
// in every session where an event of the memory's project has the words in its main text. A match counts when its
// textKey is the memory's: the same words, in any case and spacing.
async function repeats(
  owner: ForgetInput["owner"],
  targets: Target[],
  deleted: string[],
): Promise<AnyBulkWriteOperation<EventDoc>[]> {
  const matchers = targets
    .map((t) => ({ project: t.scope.project, key: t.textKey, re: phrase(t.text) }))
    .filter((m): m is { project: string; key: string; re: RegExp } => Boolean(m.re));
  if (!matchers.length) return [];
  const mine = { "scope.org": owner.org, "scope.user": owner.user };
  const named = targets.flatMap((t) => [t.provenance?.sessionID, ...(t.alsoSeenIn ?? [])]);
  const found: unknown[] = await events().distinct("sessionID", {
    ...mine,
    $or: matchers.map((m) => ({ "scope.project": m.project, "payload.text": m.re })),
  });
  const sessions = [...new Set([...named, ...found])].filter((s): s is string => typeof s === "string" && s !== "");
  const cursor = events().find(
    { ...mine, id: { $nin: deleted }, sessionID: { $in: sessions } },
    { projection: { _id: 1, scope: 1, payload: 1 } },
  );
  const out: AnyBulkWriteOperation<EventDoc>[] = [];
  for await (const event of cursor) {
    const mine = matchers.filter((m) => m.project === event.scope.project);
    let changed = false;
    const payload = walk(event.payload, (text) => {
      let next = text;
      for (const m of mine)
        next = next.replace(new RegExp(m.re.source, "gi"), (words) => (textKey(words) === m.key ? FORGOTTEN : words));
      if (next !== text) changed = true;
      return next;
    }) as Record<string, unknown>;
    if (changed) out.push({ updateOne: { filter: { _id: event._id }, update: { $set: { payload } } } });
  }
  return out;
}

// The memory's words as a pattern: any case, any run of spacing between words, and the end stops normalize drops.
function phrase(text: string): RegExp | null {
  const words = normalize(text).split(" ").filter(Boolean);
  if (!words.length) return null;
  const body = words.map((w) => w.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("\\s+");
  const start = /^\w/.test(words[0]!) ? "(?<!\\w)" : "";
  const end = /\w$/.test(words.at(-1)!) ? "(?!\\w)" : "";
  return new RegExp(`${start}${body}${end}[.!]*`, "i");
}

function walk(value: unknown, fn: (text: string) => string): unknown {
  if (typeof value === "string") return fn(value);
  if (Array.isArray(value)) return value.map((item) => walk(item, fn));
  if (value && typeof value === "object" && Object.getPrototypeOf(value) === Object.prototype)
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, walk(v, fn)]));
  return value;
}
