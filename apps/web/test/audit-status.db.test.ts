// Keep and Archive on the memories page (setStatus) against MongoDB, on a database of its own on MONGODB_URI's server,
// dropped afterwards: each writes one audit entry naming the memory, who did it, and the status it had and has now;
// archiving what is already archived writes nothing; someone else's memory changes nothing and writes nothing.
import { randomBytes } from "node:crypto";
import { ObjectId } from "mongodb";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

const name = `am_auditstatus_${process.env.A6G_NAMESPACE?.replace(/[^a-z0-9]/gi, "_") ?? randomBytes(4).toString("hex")}`;
const base = process.env.MONGODB_URI ?? "mongodb://localhost:9317/?directConnection=true";
process.env.MONGODB_URI = base.replace(/\/([^/?]*)(\?|$)/, `/${name}$2`);
process.env.MEMORY_AI_PROVIDER = "stub";

const { addMemory } = await import("../server/memory/store.ts");
const { setStatus, auditTrail } = await import("../server/stats.ts");
const { db, closeMongo } = await import("../server/db.ts");
const { ensureIndexes } = await import("../server/indexes.ts");
const { memories, audits } = await import("../server/collections.ts");
type MemoryDoc = import("../server/collections.ts").MemoryDoc;

const scope = { org: "default", project: "acme/api", user: "lin" };
const actor = { kind: "user" as const, id: "lin", label: "Lin" };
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
  await ensureIndexes({ wait: false });
});
beforeEach(async () => {
  await Promise.all([memories().deleteMany({}), audits().deleteMany({})]);
});
afterAll(async () => {
  await db().dropDatabase();
  await closeMongo();
});

describe("Keep and Archive on the memories page are audited", () => {
  it("keeping a candidate writes one memory.promote entry, from candidate to active", async () => {
    const id = await add("Branch names start with the ticket number.", "candidate");
    expect(await setStatus("lin", id, "active", actor)).toBe(true);
    const entries = await audits().find({ targetIds: id }).toArray();
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({
      action: "memory.promote",
      actor,
      scope: { user: "lin", project: "acme/api" },
      detail: { from: "candidate", to: "active", kind: "convention", trustWas: "inferred" },
    });
    // And it's in the person's audit trail, the audit page's source.
    expect((await auditTrail("lin")).map((e) => e.action)).toContain("memory.promote");
  });

  it("archiving a memory writes one memory.archive entry, from active to archived, by the person", async () => {
    const id = await add("Commit messages are in the imperative.", "active");
    expect(await setStatus("lin", id, "archived", actor)).toBe(true);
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
      actor: { kind: "user", id: "lin" },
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
});
