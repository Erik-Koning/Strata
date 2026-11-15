// Keep and Archive on the memories page (setStatus) against MongoDB, on the run's database (test/run-database.ts),
// emptied before and after: each writes one audit entry naming the memory, who did it, and the status it had and has
// now; archiving what is already archived writes nothing; someone else's memory changes nothing and writes nothing. A
// person is kept in the audit by their id and the label "you", never their display name, whatever label a caller
// passes. Only the moves the page offers go through: a superseded memory, a candidate archived or any other status is
// refused.
import { ObjectId } from "mongodb";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { emptyDatabase, runDatabaseUri } from "./run-database.ts";

process.env.MONGODB_URI = runDatabaseUri();
process.env.MEMORY_AI_PROVIDER = "stub";

const { addMemory } = await import("../server/memory/store.ts");
const { setStatus, auditTrail, listMemories, excerpt, EXCERPT_CHARS } = await import("../server/stats.ts");
const { audit, userActor } = await import("../server/audit.ts");
const { saveMemory } = await import("../server/memory/save.ts");
const { forgetConfirmed, forgetDryRun } = await import("../server/memory/forget.ts");
const { createKey } = await import("../server/keys.ts");
const { db, closeMongo } = await import("../server/db.ts");
const { ensureIndexes } = await import("../server/indexes.ts");
const { memories, audits, apiKeys } = await import("../server/collections.ts");
type MemoryDoc = import("../server/collections.ts").MemoryDoc;
type AuditDoc = import("../server/collections.ts").AuditDoc;

const scope = { org: "default", project: "acme/api", user: "lin" };
// What the memories page used to pass: the account's display name as the label.
const NAME = "Lin Okafor";
const named = { kind: "user" as const, id: "lin", label: NAME };
const actor = { kind: "user" as const, id: "lin", label: "you" };
const add = async (text: string, status: MemoryDoc["status"]) => {
  const { memory } = await addMemory({
    scope,
    kind: "convention",
    text,
    status,
    trust: status === "candidate" ? "inferred" : "explicit",
    confidence: 0.5,
    provenance: { sessionID: "s-audit", messageID: null, eventId: null, source: "prompt" },
  });
  return memory._id.toHexString();
};

beforeAll(async () => {
  await emptyDatabase(db());
  await ensureIndexes({ wait: false });
});
beforeEach(async () => {
  await Promise.all([memories().deleteMany({}), audits().deleteMany({})]);
});
afterAll(async () => {
  await emptyDatabase(db());
  await closeMongo();
});

describe("Keep and Archive on the memories page are audited", () => {
  it("keeping a candidate writes one memory.promote entry, from candidate to active", async () => {
    const id = await add("Branch names start with the ticket number.", "candidate");
    expect(await setStatus("lin", id, "active", named)).toBe(true);
    const entries = await audits().find({ targetIds: id }).toArray();
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({
      action: "memory.promote",
      actor,
      scope: { user: "lin", project: "acme/api" },
      detail: { from: "candidate", to: "active", kind: "convention", trustWas: "inferred" },
    });
    // And it's in the person's audit trail, the audit page's source.
    expect((await auditTrail("lin")).rows.map((e) => e.action)).toContain("memory.promote");
  });

  it("archiving a memory writes one memory.archive entry, from active to archived, by the person", async () => {
    const id = await add("Commit messages are in the imperative.", "active");
    expect(await setStatus("lin", id, "archived", named)).toBe(true);
    const entries = await audits().find({ targetIds: id }).toArray();
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({
      action: "memory.archive",
      actor,
      detail: { from: "active", to: "archived", reason: "manual" },
    });
  });

  it("restoring an archived memory is audited as a keep from archived", async () => {
    const id = await add("Tests live next to the code.", "archived");
    expect(await setStatus("lin", id, "active")).toBe(true);
    // Without an actor given, the owner is named by their id.
    expect(await audits().findOne({ targetIds: id })).toMatchObject({
      action: "memory.promote",
      actor,
      detail: { from: "archived", to: "active" },
    });
  });

  it("archiving a memory that's already archived writes nothing; keeping an active one is still audited", async () => {
    const archived = await add("Prefer named exports.", "archived");
    expect(await setStatus("lin", archived, "archived", actor)).toBe(true);
    expect(await audits().countDocuments({ targetIds: archived })).toBe(0);
    expect((await memories().findOne({ _id: new ObjectId(archived) }))?.status).toBe("archived");

    const active = await add("Run the linter before committing.", "active");
    expect(await setStatus("lin", active, "active", actor)).toBe(true);
    expect(await audits().findOne({ targetIds: active })).toMatchObject({
      action: "memory.promote",
      detail: { from: "active", to: "active" },
    });
  });

  it("someone else's memory, or an id that isn't one, changes nothing and writes nothing", async () => {
    const id = await add("Use pnpm, not npm.", "candidate");
    expect(await setStatus("sam", id, "active")).toBe(false);
    expect(await setStatus("lin", "not-an-id", "active")).toBe(false);
    expect(await memories().findOne({ status: "active" })).toBeNull();
    expect(await audits().countDocuments({})).toBe(0);
  });

  it("refuses the moves the page doesn't offer: a superseded memory, a candidate archived, a status that isn't one", async () => {
    const superseded = await add("Indent with two spaces.", "superseded");
    expect(await setStatus("lin", superseded, "active", actor)).toBe(false);
    expect(await setStatus("lin", superseded, "archived", actor)).toBe(false);
    expect((await memories().findOne({ _id: new ObjectId(superseded) }))?.status).toBe("superseded");

    const candidate = await add("Squash before merging.", "candidate");
    expect(await setStatus("lin", candidate, "archived", actor)).toBe(false);
    expect((await memories().findOne({ _id: new ObjectId(candidate) }))?.status).toBe("candidate");

    // What a crafted server action call could send: no status but active or archived is ever written.
    const active = await add("Keep functions short.", "active");
    for (const status of ["superseded", "candidate", "deleted", "constructor", ""]) {
      expect(await setStatus("lin", active, status as "active", actor)).toBe(false);
    }
    expect((await memories().findOne({ _id: new ObjectId(active) }))?.status).toBe("active");
    expect(await audits().countDocuments({})).toBe(0);
  });
});

describe("a person is 'you' in the audit, never their name", () => {
  it("userActor names the person by id with the label 'you'", () => {
    expect(userActor("lin")).toEqual(actor);
  });

  it("an entry written with the display name as its label keeps 'you'", async () => {
    await audit({ actor: named, action: "memory.forget", targetIds: [], scope: null, detail: {} });
    const entry = await audits().findOne({ action: "memory.forget" });
    expect(entry?.actor).toEqual(actor);
  });

  it("save, forget, Keep, Archive and a key, each by the named person, store no name", async () => {
    const saved = await saveMemory({
      actor: named,
      scope,
      text: "Deploys happen on Tuesdays.",
      kind: "fact",
      sessionID: null,
      source: "manual",
    });
    const kept = await add("Keep functions small.", "candidate");
    const archived = await add("Avoid default exports.", "active");
    await setStatus("lin", kept, "active", named);
    await setStatus("lin", archived, "archived", named);
    await createKey("lin", "Laptop");
    const dry = await forgetDryRun({ actor: named, owner: { org: "default", user: "lin" }, ids: [kept] });
    await forgetConfirmed({ actor: named, owner: { org: "default", user: "lin" }, confirm: dry.confirm ?? "" });

    const entries = await audits().find({}).toArray();
    expect(saved).toBeTruthy();
    expect(new Set(entries.map((e) => e.action))).toEqual(
      new Set(["memory.save", "memory.promote", "memory.archive", "key.create", "memory.forget"]),
    );
    for (const entry of entries) expect(entry.actor).toEqual(actor);
    expect(JSON.stringify(entries)).not.toContain(NAME);
  });

  it("a service or a key keeps its own label", async () => {
    await audit({
      actor: { kind: "key", id: "k1", label: "Laptop" },
      action: "memory.compress",
      targetIds: [],
      scope: null,
      detail: {},
    });
    expect((await audits().findOne({ action: "memory.compress" }))?.actor.label).toBe("Laptop");
  });
});

describe("the audit page's trail pages, newest first, and filters by what was done", () => {
  // 120 entries for lin a second apart (the newest last), every tenth a forget and every 25th a key made by lin's key;
  // three with the same timestamp; and someone else's, which never show.
  const seed = async () => {
    // lin's key, so what it did is in lin's trail; the entry its making wrote goes, so only the seeded ones count.
    await apiKeys().deleteMany({});
    const keyId = (await createKey("lin", "Laptop")).doc._id.toHexString();
    await audits().deleteMany({});
    const base = Date.UTC(2026, 0, 1);
    const own = Array.from({ length: 120 }, (_, i) => ({
      actor: i % 25 === 0 ? { kind: "key" as const, id: keyId, label: "Laptop" } : actor,
      action: (i % 25 === 0 ? "key.create" : i % 10 === 0 ? "memory.forget" : "memory.save") as AuditDoc["action"],
      targetIds: [`t${i}`],
      scope: i % 25 === 0 ? null : { org: "default", user: "lin" },
      detail: {},
      ts: new Date(base + Math.min(i, 117) * 1000),
    }));
    const other = Array.from({ length: 30 }, (_, i) => ({
      actor: { kind: "user" as const, id: "sam", label: "you" },
      action: "memory.forget" as const,
      targetIds: [`sam${i}`],
      scope: { org: "default", user: "sam" },
      detail: {},
      ts: new Date(base + i * 1000 + 500),
    }));
    await audits().insertMany([...own, ...other]);
  };

  it("pages every entry exactly once, newest first, and counts them all", async () => {
    await seed();
    const a = await auditTrail("lin", { page: 1, pageSize: 50 });
    const b = await auditTrail("lin", { page: 2, pageSize: 50 });
    const c = await auditTrail("lin", { page: 3, pageSize: 50 });
    expect([a.total, a.pages, a.page, b.page, c.page]).toEqual([120, 3, 1, 2, 3]);
    expect([a.rows.length, b.rows.length, c.rows.length]).toEqual([50, 50, 20]);
    const all = [...a.rows, ...b.rows, ...c.rows];
    expect(new Set(all.map((e) => e.targetIds[0])).size).toBe(120);
    expect(all.some((e) => e.targetIds[0]?.startsWith("sam"))).toBe(false);
    for (let i = 1; i < all.length; i++) expect(all[i - 1]!.ts >= all[i]!.ts).toBe(true);
    // The oldest entry, beyond the first 100, is reachable.
    expect(c.rows.at(-1)?.targetIds).toEqual(["t0"]);
  });

  it("clamps a page past the end, or below one, to the last or the first", async () => {
    await seed();
    expect((await auditTrail("lin", { page: 99, pageSize: 50 })).page).toBe(3);
    expect((await auditTrail("lin", { page: 0, pageSize: 50 })).page).toBe(1);
    expect((await auditTrail("lin", { page: Number.NaN })).page).toBe(1);
    const empty = await auditTrail("nobody", { page: 4 });
    expect(empty).toEqual({ rows: [], total: 0, page: 1, pages: 1, subjects: {} });
  });

  it("filters to forgets or to keys, a key's actions included, and ignores a filter that isn't one", async () => {
    await seed();
    const forgets = await auditTrail("lin", { filter: "forgets" });
    // i % 10 === 0 and not i % 25 === 0: 0, 50 and 100 are keys, so 12 - 3 = 9 forgets.
    expect(forgets.total).toBe(9);
    expect(forgets.rows.every((e) => e.action === "memory.forget")).toBe(true);
    const keys = await auditTrail("lin", { filter: "keys" });
    expect(keys.total).toBe(5);
    expect(keys.rows.every((e) => e.action === "key.create")).toBe(true);
    expect((await auditTrail("lin", { filter: "memories" })).total).toBe(120 - 9 - 5);
    expect((await auditTrail("lin", { filter: "constructor" as "all" })).total).toBe(120);
  });
});

describe("the audit page names the memory each entry is about (task #147)", () => {
  const owner = { org: "default", user: "lin" };
  const forgetIds = async (ids: string[]) => {
    const dry = await forgetDryRun({ actor, owner, ids });
    await forgetConfirmed({ actor, owner, confirm: dry.confirm ?? "" });
  };

  it("names a memory still kept by an excerpt of its words, in any status, keyed by its id", async () => {
    const kept = await add("Branch names start with the ticket number.", "candidate");
    const archived = await add("Avoid default exports.", "active");
    await setStatus("lin", kept, "active");
    await setStatus("lin", archived, "archived");
    const { subjects } = await auditTrail("lin");
    expect(subjects[kept]).toEqual({
      excerpt: "Branch names start with the ticket number.",
      kind: "convention",
      status: "active",
    });
    expect(subjects[archived]).toMatchObject({ excerpt: "Avoid default exports.", status: "archived" });
  });

  it("tells two saves of the same kind apart, and names neither once forgotten", async () => {
    const a = await saveMemory({
      actor,
      scope,
      text: "Deploys happen on Tuesdays.",
      kind: "fact",
      sessionID: null,
      source: "manual",
    });
    const b = await saveMemory({
      actor,
      scope,
      text: "The API runs on port 4000.",
      kind: "fact",
      sessionID: null,
      source: "manual",
    });
    const ids = [a._id.toHexString(), b._id.toHexString()];
    const before = await auditTrail("lin");
    expect(ids.map((id) => before.subjects[id]?.excerpt)).toEqual([
      "Deploys happen on Tuesdays.",
      "The API runs on port 4000.",
    ]);
    await forgetIds([ids[0]!]);
    const after = await auditTrail("lin");
    expect(after.subjects[ids[0]!]).toBeUndefined();
    expect(after.subjects[ids[1]!]).toBeDefined();
    // The save entry for the forgotten memory is still there; only its words are gone from what the page gets.
    expect(after.rows.filter((e) => e.action === "memory.save")).toHaveLength(2);
    expect(JSON.stringify(after)).not.toContain("Tuesdays");
  });

  it("a forget records the kind, project and age of what went, never its words", async () => {
    const id = await add("Staging deploys need a ticket.", "active");
    const made = (await memories().findOne({ _id: new ObjectId(id) }))?.createdAt;
    await forgetIds([id]);
    const entry = await audits().findOne({ action: "memory.forget" });
    expect(entry?.detail.forgotten).toEqual([
      { kind: "convention", project: "acme/api", createdAt: made?.toISOString() },
    ]);
    expect(JSON.stringify(entry)).not.toContain("Staging");
    expect((await auditTrail("lin")).subjects).toEqual({});
  });

  it("never names someone else's memory, even when an entry in the person's trail points at it", async () => {
    const { memory } = await addMemory({
      scope: { ...scope, user: "sam" },
      kind: "fact",
      text: "Sam's private note.",
      status: "active",
      trust: "explicit",
      confidence: 0.9,
      provenance: { sessionID: null, messageID: null, eventId: null, source: "manual" },
    });
    await audit({ actor, action: "memory.save", targetIds: [memory._id.toHexString()], scope: owner, detail: {} });
    expect((await auditTrail("lin")).subjects).toEqual({});
  });

  it("names both memories of a supersede, and none of a compress or a key", async () => {
    const gone = await add("Use tabs.", "archived");
    const kept = await add("Indent with tabs.", "active");
    const summary = new ObjectId().toHexString();
    await audit({
      actor,
      action: "memory.supersede",
      targetIds: [gone, kept],
      scope: owner,
      detail: { superseded: gone, kept },
    });
    await audit({ actor, action: "memory.compress", targetIds: [summary], scope: owner, detail: {} });
    expect(Object.keys((await auditTrail("lin")).subjects).sort()).toEqual([gone, kept].sort());
  });

  it("keeps an excerpt short, on a word boundary, on one line", () => {
    expect(excerpt("  Two\n  lines ")).toBe("Two lines");
    const long = excerpt("word ".repeat(100));
    expect(long.length).toBeLessThanOrEqual(EXCERPT_CHARS + 1);
    expect(long.endsWith("word…")).toBe(true);
    expect(excerpt("x".repeat(300))).toBe(`${"x".repeat(EXCERPT_CHARS)}…`);
  });

  it("the memories page shows one memory by id, whatever its status, and nothing for a bad or someone else's id", async () => {
    const archived = await add("Avoid default exports.", "archived");
    await add("Keep functions small.", "active");
    const one = await listMemories("lin", { id: archived });
    expect(one.rows.map((m) => m._id.toHexString())).toEqual([archived]);
    expect((await listMemories("lin", { id: "not-an-id" })).total).toBe(0);
    expect((await listMemories("sam", { id: archived })).total).toBe(0);
  });
});
