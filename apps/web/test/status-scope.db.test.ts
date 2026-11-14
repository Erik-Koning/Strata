// What the memories page's server actions may do to another person's memory: nothing. changeStatus (Keep, Archive,
// Restore) and previewForget take a memory id from the browser and reach setStatus and forgetDryRun with the signed-in
// person's id; the only thing that stops one person keeping or archiving another's memory by its id is the
// `scope.user` filter in each. This proves that filter, against MongoDB on a database of its own on MONGODB_URI's
// server, dropped afterwards: for another person's id, setStatus returns false and the record is byte-for-byte as it
// was, nothing is audited, and the actor a caller passes grants nothing; a dry run lists nothing and gives no token;
// a token of one's own forgets nobody else's ids, and nobody else's token is spent. The same calls by the owner go
// through, so the ids and the moves are the right ones. Drop the filter and this file fails.
import { randomBytes } from "node:crypto";
import { ObjectId } from "mongodb";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

const name = `am_statusscope_${process.env.A6G_NAMESPACE?.replace(/[^a-z0-9]/gi, "_") ?? randomBytes(4).toString("hex")}`;
const base = process.env.MONGODB_URI ?? "mongodb://localhost:9317/?directConnection=true";
process.env.MONGODB_URI = base.replace(/\/([^/?]*)(\?|$)/, `/${name}$2`);
process.env.MEMORY_AI_PROVIDER = "stub";

const { addMemory } = await import("../server/memory/store.ts");
const { setStatus } = await import("../server/stats.ts");
const { userActor } = await import("../server/audit.ts");
const { forgetConfirmed, forgetDryRun } = await import("../server/memory/forget.ts");
const { db, closeMongo } = await import("../server/db.ts");
const { ensureIndexes } = await import("../server/indexes.ts");
const { memories, audits, forgetConfirms } = await import("../server/collections.ts");
type MemoryDoc = import("../server/collections.ts").MemoryDoc;

// Two people of the same kind in the same org, each with memory of their own. Lin owns what Grace reaches for.
const ORG = "default";
const lin = { org: ORG, user: "lin" };
const grace = { org: ORG, user: "grace" };
const add = async (owner: typeof lin, text: string, status: MemoryDoc["status"]) => {
  const { memory } = await addMemory({
    scope: { ...owner, project: "acme/api" },
    kind: "convention",
    text,
    status,
    trust: status === "candidate" ? "inferred" : "explicit",
    confidence: 0.5,
    provenance: { sessionID: `s-${owner.user}`, messageID: null, eventId: null, source: "prompt" },
  });
  return memory._id.toHexString();
};
const doc = (id: string) => memories().findOne({ _id: new ObjectId(id) });

beforeAll(async () => {
  await ensureIndexes({ wait: false });
});
beforeEach(async () => {
  await Promise.all([memories().deleteMany({}), audits().deleteMany({}), forgetConfirms().deleteMany({})]);
});
afterAll(async () => {
  await db().dropDatabase();
  await closeMongo();
});

describe("Keep, Archive and Restore (setStatus) stop at the person's own memory", () => {
  it("Keep on another person's candidate returns false and leaves the record and the audit as they were", async () => {
    const id = await add(lin, "Branch names start with the ticket number.", "candidate");
    const before = await doc(id);
    expect(before?.status).toBe("candidate");

    expect(await setStatus(grace.user, id, "active")).toBe(false);
    expect(await doc(id)).toEqual(before);
    expect(await audits().countDocuments({})).toBe(0);

    // The owner's own Keep, with the same id and move, goes through: the refusal above was about the person.
    expect(await setStatus(lin.user, id, "active")).toBe(true);
    expect((await doc(id))?.status).toBe("active");
  });

  it("Archive on another person's active memory returns false and leaves it active", async () => {
    const id = await add(lin, "Commit messages are in the imperative.", "active");
    const before = await doc(id);

    expect(await setStatus(grace.user, id, "archived")).toBe(false);
    expect(await doc(id)).toEqual(before);
    expect(await audits().countDocuments({})).toBe(0);

    expect(await setStatus(lin.user, id, "archived")).toBe(true);
    expect((await doc(id))?.status).toBe("archived");
  });

  it("Restore on another person's archived memory returns false and leaves it archived", async () => {
    const id = await add(lin, "Tests live next to the code.", "archived");
    const before = await doc(id);

    expect(await setStatus(grace.user, id, "active")).toBe(false);
    expect(await setStatus(grace.user, id, "archived")).toBe(false);
    expect(await doc(id)).toEqual(before);
    expect(await audits().countDocuments({})).toBe(0);

    expect(await setStatus(lin.user, id, "active")).toBe(true);
    expect((await doc(id))?.status).toBe("active");
  });

  it("the actor a caller passes grants nothing: Grace claiming to be Lin is still refused", async () => {
    const id = await add(lin, "Use pnpm, not npm.", "candidate");
    const before = await doc(id);
    // changeStatus passes userActor(viewer.userId); a crafted caller could pass anyone's. The filter goes by userId.
    expect(await setStatus(grace.user, id, "active", userActor(lin.user))).toBe(false);
    expect(await setStatus(grace.user, id, "archived", { kind: "user", id: lin.user, label: "you" })).toBe(false);
    expect(await doc(id)).toEqual(before);
    expect(await audits().countDocuments({})).toBe(0);
  });

  it("a mixed page: Grace's own memories move and Lin's, asked for in the same breath, don't", async () => {
    const linId = await add(lin, "Indent with two spaces.", "candidate");
    const graceId = await add(grace, "Indent with tabs.", "candidate");
    const linBefore = await doc(linId);

    const results = await Promise.all([
      setStatus(grace.user, graceId, "active"),
      setStatus(grace.user, linId, "active"),
    ]);
    expect(results).toEqual([true, false]);
    expect((await doc(graceId))?.status).toBe("active");
    expect(await doc(linId)).toEqual(linBefore);
    // One audit entry, Grace's, naming Grace's memory and scope; nothing names Lin's.
    const entries = await audits().find({}).toArray();
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({ action: "memory.promote", targetIds: [graceId], scope: { user: "grace" } });
  });
});

describe("the forget preview (forgetDryRun, what previewForget calls) stops at the person's own memory", () => {
  it("a dry run of another person's ids lists nothing, counts nothing and gives no token", async () => {
    const id = await add(lin, "The API returns money in cents.", "active");
    const before = await doc(id);

    const dry = await forgetDryRun({ actor: userActor(grace.user), owner: grace, ids: [id] });
    expect(dry).toEqual({
      dryRun: true,
      ids: [],
      memories: 0,
      summaries: 0,
      events: 0,
      confirm: null,
      confirmExpiresAt: null,
    });
    expect(await forgetConfirms().countDocuments({})).toBe(0);
    expect(await doc(id)).toEqual(before);

    // By query too: Lin's words, searched by Grace, find nothing of Grace's.
    const byQuery = await forgetDryRun({ actor: userActor(grace.user), owner: grace, query: "money cents" });
    expect(byQuery).toMatchObject({ ids: [], memories: 0, confirm: null });

    // The owner's dry run of the same id lists it and hands back a token.
    const own = await forgetDryRun({ actor: userActor(lin.user), owner: lin, ids: [id] });
    expect(own).toMatchObject({ ids: [id], memories: 1 });
    expect(own.confirm).toMatch(/^fc_/);
  });

  it("a token of one's own forgets none of another person's ids, and another person's token isn't spent", async () => {
    const linId = await add(lin, "Deploys happen on Tuesdays.", "active");
    const graceId = await add(grace, "Deploys happen on Thursdays.", "active");
    const linBefore = await doc(linId);

    // Grace's token, sent with Lin's id (what a crafted confirm could send): refused, nothing goes, the token is spent.
    const mine = await forgetDryRun({ actor: userActor(grace.user), owner: grace, ids: [graceId] });
    await expect(
      forgetConfirmed({ actor: userActor(grace.user), owner: grace, confirm: mine.confirm ?? "", ids: [linId] }),
    ).rejects.toMatchObject({ status: 409, code: "confirm_mismatch" });
    expect(await doc(linId)).toEqual(linBefore);
    expect(await doc(graceId)).not.toBeNull();

    // Lin's token, sent by Grace: refused as unknown, Lin's memory stays, and Lin can still spend the token.
    const theirs = await forgetDryRun({ actor: userActor(lin.user), owner: lin, ids: [linId] });
    await expect(
      forgetConfirmed({ actor: userActor(grace.user), owner: grace, confirm: theirs.confirm ?? "" }),
    ).rejects.toMatchObject({ status: 409, code: "confirm_expired" });
    expect(await doc(linId)).toEqual(linBefore);
    expect(await forgetConfirms().countDocuments({ user: lin.user })).toBe(1);
    expect(await audits().countDocuments({ action: "memory.forget" })).toBe(0);

    const forgotten = await forgetConfirmed({ actor: userActor(lin.user), owner: lin, confirm: theirs.confirm ?? "" });
    expect(forgotten).toMatchObject({ ids: [linId], memories: 1 });
    expect(await doc(linId)).toBeNull();
    expect(await doc(graceId)).not.toBeNull();
  });
});
