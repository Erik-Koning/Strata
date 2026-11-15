// Forgetting: the memories named (or every one a query matches), the events they came from, their words in the person's
// other events (decision d5), and every summary made from any of those. The event a memory was made from is deleted; an
// event elsewhere that repeated it keeps everything but the words, which become a fixed marker, and a summary made from
// it (a compaction's, the summarize stage's) is removed, since it may hold the words in its own. A dry run counts what
// would go or change and touches nothing, so a person sees it before they confirm. What went is in the audit log.
//
// The API and the app reach it in two steps only (task #42): `forgetDryRun` counts and hands back a one-use token bound
// to the person and the ids it listed; `forgetConfirmed` takes that token and forgets those ids and no others. So a
// forget removes nothing a dry run didn't list first, whoever calls it.
import { createHash, randomBytes } from "node:crypto";
import { FORGET_CONFIRM_MINUTES, type ForgetResponse, type Scope } from "@strata/contracts";
import { type AnyBulkWriteOperation, ObjectId } from "mongodb";
import { audit } from "../audit.ts";
import {
  type AuditDoc,
  type EventDoc,
  events,
  forgetConfirms,
  type MemoryDoc,
  memories,
  summaries,
} from "../collections.ts";
import { ApiError } from "../http.ts";
import { normalize } from "./extract.ts";

export const FORGOTTEN = "[REDACTED:forgotten]";

export interface ForgetInput {
  actor: AuditDoc["actor"];
  // Whose memory: always the person; the project only narrows a query.
  owner: Pick<Scope, "org" | "user"> & { project?: string };
  ids?: string[];
  query?: string;
  dryRun: boolean;
  // What the dry run went by, for the audit, when a confirmed forget goes by the ids it listed.
  by?: "ids" | "query";
}

type Target = Pick<
  MemoryDoc,
  "_id" | "scope" | "kind" | "text" | "textKey" | "provenance" | "alsoSeenIn" | "createdAt"
>;

// How many forgotten memories the audit describes, one by one: enough for /audit to name what went.
export const FORGOTTEN_DESCRIBED = 20;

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
    .find(filter, {
      projection: { _id: 1, scope: 1, kind: 1, text: 1, textKey: 1, provenance: 1, alsoSeenIn: 1, createdAt: 1 },
    })
    .limit(500)
    .toArray();
  const ids = targets.map((m) => m._id.toHexString());
  const eventIds = targets.map((m) => m.provenance?.eventId).filter((id): id is string => Boolean(id));
  const eventFilter = { id: { $in: eventIds }, "scope.org": input.owner.org, "scope.user": input.owner.user };
  if (!ids.length) return { dryRun: input.dryRun, ids, memories: 0, summaries: 0, events: 0 };
  const { rewrites, rewritten, holding } = await repeats(input.owner, targets, eventIds);
  const summaryFilter = {
    "scope.org": input.owner.org,
    "scope.user": input.owner.user,
    $or: [{ sourceIds: { $in: [...ids, ...eventIds, ...rewritten] } }, { _id: { $in: holding } }],
  };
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
      by: input.by ?? (input.ids?.length ? "ids" : "query"),
      summaries: result.summaries,
      events: result.events,
      eventsDeleted: e.deletedCount,
      eventsRedacted: redacted,
      // What's safe to say about what went, so /audit can name it: never its words, which are gone.
      forgotten: targets.slice(0, FORGOTTEN_DESCRIBED).map((t) => ({
        kind: t.kind,
        project: t.scope.project ?? null,
        createdAt: t.createdAt.toISOString(),
      })),
    },
  });
  return result;
}

const hashOf = (confirm: string) => createHash("sha256").update(confirm).digest("hex");

// Step one: what would go, and the token that forgets exactly that. Nothing found, no token.
export async function forgetDryRun(input: Omit<ForgetInput, "dryRun" | "by">): Promise<ForgetResponse> {
  const result = await forget({ ...input, dryRun: true });
  if (!result.ids.length) return { ...result, confirm: null, confirmExpiresAt: null };
  const confirm = `fc_${randomBytes(16).toString("hex")}`;
  const now = new Date();
  const expiresAt = new Date(now.getTime() + FORGET_CONFIRM_MINUTES * 60_000);
  await forgetConfirms().insertOne({
    _id: hashOf(confirm),
    org: input.owner.org,
    user: input.owner.user,
    ids: result.ids,
    by: input.ids?.length ? "ids" : "query",
    createdAt: now,
    expiresAt,
  });
  return { ...result, confirm, confirmExpiresAt: expiresAt.toISOString() };
}

export interface ConfirmedInput {
  actor: AuditDoc["actor"];
  owner: Pick<Scope, "org" | "user">;
  confirm: string;
  // When given, the ids the caller means: they must be the ones the dry run listed, or nothing goes.
  ids?: string[];
}

// Step two: the token's ids, for its own person, once, before it lapses. A token that's unknown, used, lapsed or
// another person's is refused the same way, and removes nothing.
export async function forgetConfirmed(input: ConfirmedInput): Promise<ForgetResponse> {
  const pending = await forgetConfirms().findOneAndDelete({
    _id: hashOf(input.confirm),
    org: input.owner.org,
    user: input.owner.user,
    expiresAt: { $gt: new Date() },
  });
  if (!pending)
    throw new ApiError(
      409,
      "confirm_expired",
      `That confirm isn't valid: it lapses ${FORGET_CONFIRM_MINUTES} minutes after its dry run and works once. Run the dry run again, show what it lists, then forget with its confirm.`,
    );
  if (input.ids?.length && !sameSet(input.ids, pending.ids))
    throw new ApiError(
      409,
      "confirm_mismatch",
      "Those ids aren't the ones the dry run listed, so nothing was forgotten. Run the dry run again for these ids.",
    );
  return forget({ actor: input.actor, owner: input.owner, ids: pending.ids, dryRun: false, by: pending.by });
}

const sameSet = (a: string[], b: string[]) => {
  const set = new Set(b);
  return new Set(a).size === set.size && a.every((id) => set.has(id));
};

// The person's events, other than the ones being deleted, that hold a forgotten memory's words, each with the words
// replaced, and their ids (a summary made from one goes too). Looked for in every field of the payload (a tool's
// arguments, a transcript's messages too) of every event in the sessions the memory names (where it was made, and
// `alsoSeenIn`) and, since `alsoSeenIn` keeps only the last 20, in every session where an event of the memory's project
// has the words in its main text. Also the ids of the person's summaries in the memory's project whose own text holds
// the words: a compaction's text comes from the messages the client sends, but its sources only from the events stored
// by then, so one made before the repeating event was captured doesn't name it. A match counts when it is the memory's
// words: the same words in any case and spacing, whatever stops end them. Longer phrases go first, so one forgotten
// memory that holds another's words is taken whole.
async function repeats(
  owner: ForgetInput["owner"],
  targets: Target[],
  deleted: string[],
): Promise<{ rewrites: AnyBulkWriteOperation<EventDoc>[]; rewritten: string[]; holding: ObjectId[] }> {
  const matchers = targets
    .map((t) => ({ project: t.scope.project, key: words(t.text), re: phrase(t.text) }))
    .filter((m): m is Matcher => Boolean(m.re))
    .sort((a, b) => b.key.length - a.key.length);
  if (!matchers.length) return { rewrites: [], rewritten: [], holding: [] };
  const mine = { "scope.org": owner.org, "scope.user": owner.user };
  const named = targets.flatMap((t) => [t.provenance?.sessionID, ...(t.alsoSeenIn ?? [])]);
  const found: unknown[] = await events().distinct("sessionID", {
    ...mine,
    $or: matchers.map((m) => ({ "scope.project": m.project, "payload.text": new RegExp(m.re.loose, "i") })),
  });
  const sessions = [...new Set([...named, ...found])].filter((s): s is string => typeof s === "string" && s !== "");
  const cursor = events().find(
    { ...mine, id: { $nin: deleted }, sessionID: { $in: sessions } },
    { projection: { _id: 1, id: 1, scope: 1, payload: 1 } },
  );
  const rewrites: AnyBulkWriteOperation<EventDoc>[] = [];
  const rewritten: string[] = [];
  for await (const event of cursor) {
    const mine = matchers.filter((m) => m.project === event.scope.project);
    let changed = false;
    const payload = walk(event.payload, (text) => {
      const next = without(text, mine);
      if (next !== text) changed = true;
      return next;
    }) as Record<string, unknown>;
    if (!changed) continue;
    rewrites.push({ updateOne: { filter: { _id: event._id }, update: { $set: { payload } } } });
    rewritten.push(event.id);
  }
  const candidates = await summaries()
    .find(
      { ...mine, $or: matchers.map((m) => ({ "scope.project": m.project, summary: new RegExp(m.re.loose, "i") })) },
      { projection: { _id: 1, scope: 1, summary: 1 } },
    )
    .toArray();
  const holding = candidates
    .filter(
      (s) =>
        without(
          s.summary,
          matchers.filter((m) => m.project === s.scope.project),
        ) !== s.summary,
    )
    .map((s) => s._id);
  return { rewrites, rewritten, holding };
}

interface Matcher {
  project: string;
  key: string;
  re: Phrase;
}

// The text with every match of the memories' words replaced by the marker.
function without(text: string, matchers: Matcher[]): string {
  let next = text;
  for (const m of matchers)
    next = next.replace(new RegExp(m.re.strict, "giu"), (found) => (words(found) === m.key ? FORGOTTEN : found));
  return next;
}

// The words a memory says, as textKey compares them (any case, any spacing), with every stop or space at the end
// dropped: normalize drops only the last run of stops, so "closed. ." would keep one and not match "closed!".
const words = (text: string): string => normalize(text).replace(/[\s.!]+$/, "");

// The memory's words as a pattern: any case, any run of spacing between words, and any stops after the last word
// (the phrase is built without them, so "closed." finds "closed!"). `strict` stops at word edges in any script (a
// letter, digit or underscore next to it is part of another word, so "cinéma" isn't matched by "ma"), for JavaScript
// with the u flag; `loose` has no edges, to find candidate sessions and summaries in MongoDB, whose driver drops the u
// flag. Every match is checked against the memory's words before it's replaced.
interface Phrase {
  strict: string;
  loose: string;
}
const STARTS = /^[\p{L}\p{N}_]/u;
const ENDS = /[\p{L}\p{N}_]$/u;
function phrase(text: string): Phrase | null {
  const parts = words(text).split(" ").filter(Boolean);
  if (!parts.length) return null;
  const body = parts.map((w) => w.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("\\s+");
  const start = STARTS.test(parts[0]!) ? "(?<![\\p{L}\\p{N}_])" : "";
  const end = ENDS.test(parts.at(-1)!) ? "(?![\\p{L}\\p{N}_])" : "";
  return { strict: `${start}${body}${end}[.!]*`, loose: body };
}

function walk(value: unknown, fn: (text: string) => string): unknown {
  if (typeof value === "string") return fn(value);
  if (Array.isArray(value)) return value.map((item) => walk(item, fn));
  if (value && typeof value === "object" && Object.getPrototypeOf(value) === Object.prototype)
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, walk(v, fn)]));
  return value;
}
