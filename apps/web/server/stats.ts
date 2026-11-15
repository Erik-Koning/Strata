// What the pages show: one person's memory, their sessions and their clients.
import { MEMORY_KINDS, MEMORY_STATUSES, type MemoryKind, type MemoryStatus } from "@strata/contracts";
import { ObjectId } from "mongodb";
import { DEFAULT_ORG } from "./api-auth.ts";
import { audit, userActor } from "./audit.ts";
import { type AuditDoc, apiKeys, audits, events, type MemoryDoc, memories } from "./collections.ts";
import { compareAgain } from "./memory/store.ts";

const DAY = 24 * 60 * 60 * 1000;
// A memory's id as the pages carry it: 24 hex characters (ObjectId.isValid also takes any 12-character string).
const HEX_ID = /^[0-9a-f]{24}$/i;

export interface Overview {
  active: number;
  candidates: number;
  events24h: number;
  sessions7d: number;
  projects: string[];
  lastSeen: { at: Date; client: string | null; key: string } | null;
  keys: number;
}

export async function overview(userId: string): Promise<Overview> {
  const own = { "scope.org": DEFAULT_ORG, "scope.user": userId };
  const since = new Date(Date.now() - DAY);
  const [active, candidates, events24h, sessions, projectsA, projectsB, lastKey, keys] = await Promise.all([
    memories().countDocuments({ ...own, status: "active" }),
    memories().countDocuments({ ...own, status: "candidate" }),
    events().countDocuments({ "scope.user": userId, receivedAt: { $gte: since } }),
    events().distinct("sessionID", { "scope.user": userId, receivedAt: { $gte: new Date(Date.now() - 7 * DAY) } }),
    memories().distinct("scope.project", own),
    events().distinct("scope.project", { "scope.user": userId }),
    apiKeys()
      .find({ userId, revokedAt: null, lastUsedAt: { $ne: null } })
      .sort({ lastUsedAt: -1 })
      .limit(1)
      .next(),
    apiKeys().countDocuments({ userId, revokedAt: null }),
  ]);
  const projects = [...new Set([...projectsA, ...projectsB])].filter((p) => p !== "*").sort();
  return {
    active,
    candidates,
    events24h,
    sessions7d: sessions.length,
    projects,
    lastSeen: lastKey?.lastUsedAt ? { at: lastKey.lastUsedAt, client: lastKey.lastClient, key: lastKey.name } : null,
    keys,
  };
}

export interface SessionRow {
  sessionID: string;
  project: string;
  client: string | null;
  first: Date;
  last: Date;
  events: number;
  prompts: number;
}

export async function recentSessions(userId: string, limit = 6): Promise<SessionRow[]> {
  return events()
    .aggregate<SessionRow>([
      { $match: { "scope.user": userId } },
      { $sort: { receivedAt: -1 } },
      { $limit: 5000 },
      {
        $group: {
          _id: "$sessionID",
          project: { $first: "$scope.project" },
          client: { $first: "$client" },
          first: { $min: "$ts" },
          last: { $max: "$ts" },
          events: { $sum: 1 },
          prompts: { $sum: { $cond: [{ $eq: ["$kind", "prompt"] }, 1, 0] } },
        },
      },
      { $sort: { last: -1 } },
      { $limit: limit },
      { $project: { _id: 0, sessionID: "$_id", project: 1, client: 1, first: 1, last: 1, events: 1, prompts: 1 } },
    ])
    .toArray();
}

export interface MemoryQuery {
  q?: string;
  status?: MemoryStatus | "all";
  kind?: MemoryKind | "all";
  project?: string;
  page?: number;
  // One memory, whatever its status: where an /audit entry links.
  id?: string;
}

export const PAGE_SIZE = 20;

export async function listMemories(
  userId: string,
  query: MemoryQuery,
): Promise<{ rows: MemoryDoc[]; total: number; page: number; pages: number }> {
  const filter: Record<string, unknown> = { "scope.org": DEFAULT_ORG, "scope.user": userId };
  // One memory by id, in any status (the audit links to archived and superseded ones too); a malformed id matches
  // nothing.
  if (query.id !== undefined) filter._id = HEX_ID.test(query.id) ? new ObjectId(query.id) : null;
  else if (query.status && query.status !== "all" && MEMORY_STATUSES.includes(query.status))
    filter.status = query.status;
  else filter.status = { $in: ["active", "candidate"] };
  if (query.kind && query.kind !== "all" && MEMORY_KINDS.includes(query.kind)) filter.kind = query.kind;
  if (query.project) filter["scope.project"] = query.project;
  if (query.q?.trim()) filter.$text = { $search: query.q.trim().slice(0, 200) };
  const total = await memories().countDocuments(filter);
  const pages = Math.max(1, Math.ceil(total / PAGE_SIZE));
  const page = Math.min(Math.max(1, query.page ?? 1), pages);
  const rows = await memories()
    .find(filter, { projection: { embedding: 0 } })
    .sort({ _id: -1 })
    .skip((page - 1) * PAGE_SIZE)
    .limit(PAGE_SIZE)
    .toArray();
  return { rows, total, page, pages };
}

export async function recentMemories(userId: string, limit = 5): Promise<MemoryDoc[]> {
  return memories()
    .find(
      { "scope.org": DEFAULT_ORG, "scope.user": userId, status: { $in: ["active", "candidate"] } },
      { projection: { embedding: 0 } },
    )
    .sort({ _id: -1 })
    .limit(limit)
    .toArray();
}

// The audit page's filter: what a governance question looks for, each a set of actions.
export const AUDIT_FILTERS = {
  all: null,
  forgets: ["memory.forget"],
  memories: [
    "memory.save",
    "memory.compress",
    "memory.promote",
    "memory.supersede",
    "memory.summarize",
    "memory.archive",
  ],
  keys: ["key.create", "key.revoke"],
} as const satisfies Record<string, AuditDoc["action"][] | null>;
export type AuditFilter = keyof typeof AUDIT_FILTERS;

export const AUDIT_PAGE_SIZE = 50;

// The actions whose targets are memories, and so can be named on /audit while the memory is still kept. A forget's
// targets are gone (its entry says what's safe instead); compress and summarize name summaries, not memories.
const MEMORY_TARGETS: AuditDoc["action"][] = ["memory.save", "memory.promote", "memory.archive", "memory.supersede"];

// How much of a memory's text an audit entry shows: enough to tell two entries apart.
export const EXCERPT_CHARS = 140;

export function excerpt(text: string, max = EXCERPT_CHARS): string {
  const flat = text.replace(/\s+/g, " ").trim();
  if (flat.length <= max) return flat;
  const cut = flat.slice(0, max);
  const space = cut.lastIndexOf(" ");
  return `${(space > max * 0.6 ? cut.slice(0, space) : cut).replace(/[\s,.;:–—-]+$/, "")}…`;
}

// A memory an audit entry is about, as it is now: what /audit names it by and links to.
export interface AuditSubject {
  excerpt: string;
  kind: MemoryKind;
  status: MemoryStatus;
}

// One page of a person's audit trail, newest first: what they did, what their keys did, and what was done to their
// memory (scope.user). `pages` counts at least one page, and a page past the end shows the last one.
export async function auditTrail(
  userId: string,
  query: { page?: number; filter?: AuditFilter; pageSize?: number } = {},
): Promise<{
  rows: AuditDoc[];
  total: number;
  page: number;
  pages: number;
  // The memories this page's entries are about, by id, while each is still the person's; a forgotten one is missing.
  subjects: Record<string, AuditSubject>;
}> {
  const keyIds = (
    await apiKeys()
      .find({ userId }, { projection: { _id: 1 } })
      .toArray()
  ).map((k) => k._id.toHexString());
  const size = query.pageSize ?? AUDIT_PAGE_SIZE;
  const actions = query.filter && Object.hasOwn(AUDIT_FILTERS, query.filter) ? AUDIT_FILTERS[query.filter] : null;
  const filter = {
    $or: [{ "scope.user": userId }, { "actor.id": userId }, { "actor.id": { $in: keyIds } }],
    ...(actions ? { action: { $in: [...actions] } } : {}),
  };
  const total = await audits().countDocuments(filter);
  const pages = Math.max(1, Math.ceil(total / size));
  const page = Math.min(Math.max(1, Math.floor(query.page ?? 1) || 1), pages);
  const rows = await audits()
    .find(filter)
    // _id breaks ties between entries written in the same millisecond, so no entry shows on two pages or none.
    .sort({ ts: -1, _id: -1 })
    .skip((page - 1) * size)
    .limit(size)
    .toArray();
  return { rows, total, page, pages, subjects: await auditSubjects(userId, rows) };
}

async function auditSubjects(userId: string, rows: AuditDoc[]): Promise<Record<string, AuditSubject>> {
  const ids = [
    ...new Set(
      rows
        .filter((e) => MEMORY_TARGETS.includes(e.action))
        .flatMap((e) => e.targetIds)
        .filter((id) => HEX_ID.test(id)),
    ),
  ];
  if (!ids.length) return {};
  const found = await memories()
    .find(
      // Only the person's own: an entry that names someone else's memory never shows its words.
      { _id: { $in: ids.map((id) => new ObjectId(id)) }, "scope.org": DEFAULT_ORG, "scope.user": userId },
      { projection: { _id: 1, text: 1, kind: 1, status: 1 } },
    )
    .toArray();
  return Object.fromEntries(
    found.map((m) => [m._id.toHexString(), { excerpt: excerpt(m.text), kind: m.kind, status: m.status }]),
  );
}

// The statuses a person may move a memory to, each from the statuses it may start at.
const STATUS_FROM: Record<"active" | "archived", MemoryStatus[]> = {
  active: ["candidate", "archived", "active"],
  archived: ["active", "archived"],
};

// Keep (a candidate made active, an archived one restored, or an active one's expiry started over) and a person's
// Archive, each written to the audit with the status it had and the one it has now.
export async function setStatus(
  userId: string,
  id: string,
  status: "active" | "archived",
  actor: AuditDoc["actor"] = userActor(userId),
): Promise<boolean> {
  if (!ObjectId.isValid(id)) return false;
  if (!Object.hasOwn(STATUS_FROM, status)) return false;
  const from = STATUS_FROM[status];
  const before = await memories().findOneAndUpdate(
    // Only the moves the page offers: a superseded memory stays superseded, and a candidate is kept, never archived.
    { _id: new ObjectId(id), "scope.org": DEFAULT_ORG, "scope.user": userId, status: { $in: from } },
    // Kept (or restored): dedupe compares it again (dedupedModel cleared), now as an active memory.
    {
      $set: {
        status,
        ...(status === "active" ? { trust: "explicit", dedupedModel: null } : {}),
        updatedAt: new Date(),
      },
    },
    { projection: { _id: 1, scope: 1, status: 1, kind: 1, trust: 1 } },
  );
  if (!before) return false;
  // Archive on a memory that's already archived changes nothing worth recording. Keep on an active memory does:
  // it restarts the memory's expiry, so it stays audited.
  if (before.status === "archived" && status === "archived") return true;
  await audit({
    actor,
    action: status === "active" ? "memory.promote" : "memory.archive",
    targetIds: [before._id.toHexString()],
    scope: before.scope,
    detail: {
      from: before.status,
      to: status,
      kind: before.kind,
      ...(status === "active" ? { trustWas: before.trust } : { reason: "manual" }),
    },
  });
  // And the newer candidates near it, which it may now supersede.
  if (status === "active") await compareAgain(before);
  return true;
}
