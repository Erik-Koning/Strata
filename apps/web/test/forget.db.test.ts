// Forgetting against MongoDB, with the stub provider, on a database of its own on MONGODB_URI's server, dropped
// afterwards: the words go from every event of the person's that repeated them (decision d5), the rest of each event
// stays, the event the memory was made from is deleted, and a dry run counts all of it while changing nothing.
import { randomBytes } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

const name = `am_forget_${process.env.A6G_NAMESPACE?.replace(/[^a-z0-9]/gi, "_") ?? randomBytes(4).toString("hex")}`;
const base = process.env.MONGODB_URI ?? "mongodb://localhost:9317/?directConnection=true";
process.env.MONGODB_URI = base.replace(/\/([^/?]*)(\?|$)/, `/${name}$2`);
process.env.MEMORY_AI_PROVIDER = "stub";

const { extractEvents } = await import("../server/jobs/extract.ts");
const { forget, forgetConfirmed, forgetDryRun, FORGOTTEN } = await import("../server/memory/forget.ts");
const { compress } = await import("../server/memory/compress.ts");
const { addMemory } = await import("../server/memory/store.ts");
const { db, closeMongo } = await import("../server/db.ts");
const { ensureIndexes } = await import("../server/indexes.ts");
const { events, memories, summaries, audits, forgetConfirms } = await import("../server/collections.ts");

const scope = { org: "default", project: "acme/api", user: "lin" };
const WORDS = "Remember that the API returns money in cents.";
let n = 0;

// One event as ingest stores it, then read by extract as the pipeline does first.
async function say(sessionID: string, text: string, opts: { user?: string; project?: string; payload?: object } = {}) {
  const id = `fg-${++n}`;
  await events().insertOne({
    id,
    sessionID,
    scope: { ...scope, user: opts.user ?? scope.user, project: opts.project ?? scope.project },
    kind: "prompt",
    payload: { role: "user", text, ...opts.payload },
    ts: new Date(),
    receivedAt: new Date(),
    client: "test/1",
    processedAt: null,
  });
  await extractEvents({ sessionID }, 1000);
  return id;
}
const memoryId = async () =>
  (await memories().findOne({ "scope.user": "lin", text: "The API returns money in cents." }))?._id.toHexString() ?? "";
const forgetIt = async (id: string, dryRun = false) =>
  forget({
    actor: { kind: "user", id: "lin", label: "Lin" },
    owner: { org: "default", user: "lin" },
    ids: [id],
    dryRun,
  });
const actor = { kind: "user" as const, id: "lin", label: "Lin" };
const textOf = async (id: string) => (await events().findOne({ id }))?.payload.text;

beforeAll(async () => {
  await ensureIndexes({ wait: false });
});
beforeEach(async () => {
  await Promise.all([
    events().deleteMany({}),
    memories().deleteMany({}),
    summaries().deleteMany({}),
    audits().deleteMany({}),
    forgetConfirms().deleteMany({}),
  ]);
});
afterAll(async () => {
  await db().dropDatabase();
  await closeMongo();
});

describe("forget", () => {
  it("takes the words from another session that repeated them, keeping the rest of its turn", async () => {
    const first = await say("s-a", WORDS);
    const repeat = await say("s-b", `Build the invoice page.  remember that the API   returns money in cents! Thanks.`);
    const id = await memoryId();
    expect((await memories().findOne({}))?.alsoSeenIn).toEqual(["s-b"]);

    const result = await forgetIt(id);
    expect(result).toMatchObject({ memories: 1, events: 2 });
    expect(await events().countDocuments({ id: first })).toBe(0);
    expect(await textOf(repeat)).toBe(`Build the invoice page.  remember that ${FORGOTTEN} Thanks.`);
    expect(await events().countDocuments({ "payload.text": /money in cents/i })).toBe(0);
    expect(await audits().findOne({ action: "memory.forget" })).toMatchObject({
      detail: { events: 2, eventsDeleted: 1, eventsRedacted: 1 },
    });
  });

  it("counts the events it would touch on a dry run, and changes nothing", async () => {
    await say("s-a", WORDS);
    const repeat = await say("s-b", `Hi. ${WORDS}`);
    const before = await textOf(repeat);
    const result = await forgetIt(await memoryId(), true);
    expect(result).toMatchObject({ dryRun: true, memories: 1, events: 2 });
    expect(await textOf(repeat)).toBe(before);
    expect(await events().countDocuments({})).toBe(2);
    expect(await memories().countDocuments({})).toBe(1);
  });

  it("reaches a session beyond the last 20 that alsoSeenIn keeps", async () => {
    await say("s-0", WORDS);
    const oldest = await say("s-1", WORDS);
    for (let i = 2; i <= 22; i++) await say(`s-${i}`, WORDS);
    const memory = await memories().findOne({});
    expect(memory?.alsoSeenIn).toHaveLength(20);
    expect(memory?.alsoSeenIn).not.toContain("s-1");

    const result = await forgetIt(await memoryId());
    expect(result.events).toBe(23);
    expect(await textOf(oldest)).toBe(`Remember that ${FORGOTTEN}`);
    expect(await events().countDocuments({ "payload.text": /money in cents/i })).toBe(0);
  });

  it("takes the words from every field of a session's events beyond the last 20, a transcript's messages too", async () => {
    await say("s-0", WORDS);
    await say("s-1", WORDS);
    for (let i = 2; i <= 22; i++) await say(`s-${i}`, WORDS);
    expect((await memories().findOne({}))?.alsoSeenIn).not.toContain("s-1");
    const transcript = `fg-${++n}`;
    await events().insertOne({
      id: transcript,
      sessionID: "s-1",
      scope,
      kind: "transcript",
      payload: {
        trigger: "auto",
        messages: [
          { role: "user", text: `Ok. ${WORDS}` },
          { role: "assistant", text: "Noted: the API returns money in cents." },
        ],
      },
      ts: new Date(),
      receivedAt: new Date(),
      client: "test/1",
      processedAt: new Date(),
    });

    const result = await forgetIt(await memoryId());
    expect(result.events).toBe(24);
    expect((await events().findOne({ id: transcript }))?.payload).toEqual({
      trigger: "auto",
      messages: [
        { role: "user", text: `Ok. Remember that ${FORGOTTEN}` },
        { role: "assistant", text: `Noted: ${FORGOTTEN}` },
      ],
    });
  });

  it("takes the words from any field of a named session's event, a tool's arguments too", async () => {
    await say("s-a", WORDS);
    const tool = `fg-${++n}`;
    await events().insertOne({
      id: tool,
      sessionID: "s-a",
      scope,
      kind: "tool",
      payload: { tool: "memory_save", args: { text: "the api returns money in cents" }, at: 3 },
      ts: new Date(),
      receivedAt: new Date(),
      client: "test/1",
      processedAt: new Date(),
    });
    await forgetIt(await memoryId());
    expect((await events().findOne({ id: tool }))?.payload).toEqual({
      tool: "memory_save",
      args: { text: FORGOTTEN },
      at: 3,
    });
  });

  it("leaves other people's events, other projects' and words that only look alike", async () => {
    await say("s-a", WORDS);
    const other = await say("s-x", WORDS, { user: "sam" });
    const project = await say("s-y", WORDS, { project: "acme/web" });
    const alike = await say("s-b", "The API returns money in centsworth of rounding.");
    const result = await forgetIt(await memoryId());
    expect(result.events).toBe(1);
    expect(await textOf(other)).toBe(WORDS);
    expect(await textOf(project)).toBe(WORDS);
    expect(await textOf(alike)).toBe("The API returns money in centsworth of rounding.");
  });

  it("removes the compaction summary of a session that repeated the words, and counts it", async () => {
    await say("s-a", WORDS);
    const repeat = await say("s-b", `Hi. ${WORDS}`);
    const summary = await compress(actor, scope, "s-b", [{ role: "user", text: `Hi. ${WORDS}` }]);
    expect(summary).toMatch(/money in cents/i);
    expect(await summaries().countDocuments({ sessionID: "s-b" })).toBe(1);
    const id = await memoryId();

    expect(await forgetIt(id, true)).toMatchObject({ dryRun: true, memories: 1, summaries: 1, events: 2 });
    expect(await summaries().countDocuments({ sessionID: "s-b" })).toBe(1);

    expect(await forgetIt(id)).toMatchObject({ dryRun: false, memories: 1, summaries: 1, events: 2 });
    expect(await summaries().countDocuments({ sessionID: "s-b" })).toBe(0);
    expect(await summaries().countDocuments({ summary: /money in cents/i })).toBe(0);
    expect(await textOf(repeat)).toBe(`Hi. Remember that ${FORGOTTEN}`);
  });

  it("stops at the edges of words in any script, so the words inside cinéma stay", async () => {
    await say("s-a", "Remember that ma salle is closed.");
    const accented = await say("s-b", "Au cinéma salle is closed.");
    const plain = await say("s-c", "Oui, ma salle is closed.");
    const id = (await memories().findOne({ text: "Ma salle is closed." }))?._id.toHexString() ?? "";
    expect(id).not.toBe("");
    const result = await forgetIt(id);
    expect(result.events).toBe(2);
    expect(await textOf(accented)).toBe("Au cinéma salle is closed.");
    expect(await textOf(plain)).toBe(`Oui, ${FORGOTTEN}`);
  });

  it("takes the longer of two overlapping memories whole when both are forgotten together", async () => {
    await say("s-a", "Remember that the blue box.");
    await say("s-b", "Remember that we deploy staging from the blue box on fridays.");
    const repeat = await say("s-c", "Note: we deploy staging from the blue box on fridays. Also the blue box!");
    const short = await memories().findOne({ text: "The blue box." });
    const long = await memories().findOne({ text: "We deploy staging from the blue box on fridays." });
    expect(short?._id.getTimestamp().getTime()).toBeLessThanOrEqual(long?._id.getTimestamp().getTime() ?? 0);
    const ids = [short?._id.toHexString() ?? "", long?._id.toHexString() ?? ""];
    expect(ids).not.toContain("");

    await forget({ actor, owner: { org: "default", user: "lin" }, ids, dryRun: false });
    const text = await textOf(repeat);
    expect(text).toBe(`Note: ${FORGOTTEN} Also ${FORGOTTEN}`);
    for (const word of ["deploy", "staging", "fridays", "blue box"]) expect(text).not.toContain(word);
  });
  it("removes a compaction summary made before the repeating event was captured, and counts it", async () => {
    await say("s-a", WORDS);
    // B compacts while its turn is still in the outbox: the summary holds the words but names none of B's events.
    await compress(actor, scope, "s-b", [{ role: "user", text: `Hi. ${WORDS}` }]);
    const early = await summaries().findOne({ sessionID: "s-b" });
    expect(early?.sourceIds).toEqual([]);
    expect(early?.summary).toMatch(/money in cents/i);
    await compress(actor, scope, "s-c", [{ role: "user", text: "The API returns money in centsworth of rounding." }]);
    await compress(actor, { ...scope, project: "acme/web" }, "s-d", [{ role: "user", text: WORDS }]);
    const id = await memoryId();

    expect(await forgetIt(id, true)).toMatchObject({ dryRun: true, memories: 1, summaries: 1, events: 1 });
    expect(await summaries().countDocuments({})).toBe(3);

    expect(await forgetIt(id)).toMatchObject({ dryRun: false, memories: 1, summaries: 1, events: 1 });
    expect(await summaries().countDocuments({ sessionID: "s-b" })).toBe(0);
    expect(await summaries().countDocuments({ sessionID: { $in: ["s-c", "s-d"] } })).toBe(2);
  });

  it("matches the words whatever stops end them, a memory's stray stop too", async () => {
    const { memory } = await addMemory({
      scope,
      kind: "fact",
      text: "The staging gate is closed. .",
      status: "active",
      trust: "explicit",
      confidence: 0.9,
      provenance: { sessionID: "s-a", messageID: null, eventId: null, source: "manual" },
    });
    const bang = await say("s-b", "Heads up: the staging gate is closed! Use prod.");
    const same = await say("s-c", "The staging gate is closed. .");
    const result = await forgetIt(memory._id.toHexString());
    expect(result.events).toBe(2);
    expect(await textOf(bang)).toBe(`Heads up: ${FORGOTTEN} Use prod.`);
    expect(await textOf(same)).toBe(`${FORGOTTEN} .`);
  });
});

// Task #42: a forget removes only what a dry run listed first. The dry run's confirm is bound to the person and those
// ids, works once, and lapses; whatever is wrong with it, nothing is removed.
describe("forget in two steps", () => {
  const lin = { org: "default", user: "lin" };
  const refused = { status: 409, code: "confirm_expired" };

  it("forgets with the dry run's confirm, once, and stores only the confirm's hash", async () => {
    await say("s-a", WORDS);
    const id = await memoryId();
    const dry = await forgetDryRun({ actor, owner: lin, ids: [id] });
    expect(dry).toMatchObject({ dryRun: true, ids: [id], memories: 1 });
    expect(dry.confirm).toMatch(/^fc_[a-f0-9]{32}$/);
    expect(new Date(dry.confirmExpiresAt ?? 0).getTime()).toBeGreaterThan(Date.now());
    expect(await memories().countDocuments()).toBe(1);
    expect(await forgetConfirms().countDocuments({ _id: dry.confirm ?? "" })).toBe(0);

    const done = await forgetConfirmed({ actor, owner: lin, confirm: dry.confirm ?? "" });
    expect(done).toMatchObject({ dryRun: false, ids: [id], memories: 1 });
    expect(await memories().countDocuments()).toBe(0);
    expect(await audits().findOne({ action: "memory.forget" })).toMatchObject({ detail: { by: "ids" } });
    await expect(forgetConfirmed({ actor, owner: lin, confirm: dry.confirm ?? "" })).rejects.toMatchObject(refused);
  });

  it("forgets only what a query's dry run listed, not a memory that matched it since", async () => {
    await say("s-a", WORDS);
    const dry = await forgetDryRun({ actor, owner: lin, query: "cents" });
    expect(dry.memories).toBe(1);
    await say("s-b", "Remember that invoices are rounded to whole cents.");
    expect(await memories().countDocuments({ $text: { $search: "cents" } })).toBe(2);

    const done = await forgetConfirmed({ actor, owner: lin, confirm: dry.confirm ?? "" });
    expect(done.ids).toEqual(dry.ids);
    expect((await memories().find().toArray()).map((m) => m.text)).toEqual(["Invoices are rounded to whole cents."]);
    expect(await audits().findOne({ action: "memory.forget" })).toMatchObject({ detail: { by: "query" } });
  });

  it("refuses a lapsed confirm, another person's, a made-up one and other ids, and removes nothing", async () => {
    await say("s-a", WORDS);
    await say("s-x", "Remember that the build uses pnpm.");
    const id = await memoryId();
    const other = (await memories().findOne({ text: "The build uses pnpm." }))?._id.toHexString() ?? "";

    const lapsed = await forgetDryRun({ actor, owner: lin, ids: [id] });
    await forgetConfirms().updateMany({}, { $set: { expiresAt: new Date(Date.now() - 1000) } });
    await expect(forgetConfirmed({ actor, owner: lin, confirm: lapsed.confirm ?? "" })).rejects.toMatchObject(refused);

    const theirs = await forgetDryRun({ actor, owner: lin, ids: [id] });
    await expect(
      forgetConfirmed({ actor, owner: { org: "default", user: "grace" }, confirm: theirs.confirm ?? "" }),
    ).rejects.toMatchObject(refused);
    await expect(forgetConfirmed({ actor, owner: lin, confirm: `fc_${"0".repeat(32)}` })).rejects.toMatchObject(
      refused,
    );

    const narrow = await forgetDryRun({ actor, owner: lin, ids: [id] });
    await expect(
      forgetConfirmed({ actor, owner: lin, confirm: narrow.confirm ?? "", ids: [id, other] }),
    ).rejects.toMatchObject({ status: 409, code: "confirm_mismatch" });

    expect(await memories().countDocuments()).toBe(2);
    expect(await audits().countDocuments({ action: "memory.forget" })).toBe(0);
  });

  it("gives no confirm when the dry run finds nothing", async () => {
    const dry = await forgetDryRun({ actor, owner: lin, query: "nothing like this" });
    expect(dry).toMatchObject({ memories: 0, confirm: null });
    expect(await forgetConfirms().countDocuments()).toBe(0);
  });
});
