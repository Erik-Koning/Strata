// The summarize stage against MongoDB, with the stub provider (extractive summaries), on a database of its own on
// MONGODB_URI's server, dropped afterwards: a session with enough new conversation gets one rollup naming what it came
// from, a short one waits until it's quiet, what a compaction covered isn't rolled up again, forgetting reaches the
// rollup, and running twice changes nothing.
import { randomBytes } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

const name = `am_summ_${process.env.A6G_NAMESPACE?.replace(/[^a-z0-9]/gi, "_") ?? randomBytes(4).toString("hex")}`;
const base = process.env.MONGODB_URI ?? "mongodb://localhost:9317/?directConnection=true";
process.env.MONGODB_URI = base.replace(/\/([^/?]*)(\?|$)/, `/${name}$2`);
process.env.MEMORY_AI_PROVIDER = "stub";

const { summarizeStage, ENOUGH, ENOUGH_WHEN_QUIET } = await import("../server/jobs/summarize.ts");
const { extractEvents } = await import("../server/jobs/extract.ts");
const { compress } = await import("../server/memory/compress.ts");
const { forget } = await import("../server/memory/forget.ts");
const { db, closeMongo } = await import("../server/db.ts");
const { ensureIndexes } = await import("../server/indexes.ts");
const { events, memories, summaries, audits } = await import("../server/collections.ts");
const { ObjectId } = await import("mongodb");

const scope = { org: "default", project: "acme/api", user: "lin" };
const MIN = 60_000;
let n = 0;
// A session's conversation as ingest stores it, `ago` ms back, then read by extract as the pipeline does first.
async function session(sessionID: string, turns: number, ago = 0) {
  const at = (i: number) => new Date(Date.now() - ago + i);
  const docs = Array.from({ length: turns }, (_, i) => ({
    id: `sum-${++n}`,
    sessionID,
    scope,
    kind: (i % 2 ? "assistant" : "prompt") as "prompt",
    payload:
      i % 2
        ? { role: "assistant", text: `Done step ${i}.` }
        : { role: "user", text: i === 0 ? "Remember that the API returns money in cents." : `Do step ${i + 1}.` },
    ts: at(i),
    receivedAt: at(i),
    client: "test/1",
    processedAt: null,
  }));
  await events().insertMany(docs);
  await extractEvents({ sessionID }, 1000);
  return docs.map((d) => d.id);
}
const runId = new ObjectId();
const summarize = (limit = 500) => summarizeStage.run({ runId, limit });

beforeAll(async () => {
  await ensureIndexes({ wait: false });
});
beforeEach(async () => {
  await Promise.all([
    events().deleteMany({}),
    memories().deleteMany({}),
    summaries().deleteMany({}),
    audits().deleteMany({}),
  ]);
});
afterAll(async () => {
  await db().dropDatabase();
  await closeMongo();
});

describe("summarize", () => {
  it("rolls up a session with enough new conversation, naming its events and their memories", async () => {
    const ids = await session("s-long", ENOUGH);
    const memory = await memories().findOne({ text: "The API returns money in cents." });
    expect(memory).toBeTruthy();

    const result = await summarize();
    expect(result).toMatchObject({ processed: ENOUGH, changed: 1 });
    const rollup = await summaries().findOne({ sessionID: "s-long" });
    expect(rollup).toMatchObject({ scope, source: "job" });
    expect(rollup?.summary).toContain("The user asked: Remember that the API returns money in cents.");
    expect(rollup?.sourceIds.sort()).toEqual([...ids, memory?._id.toHexString()].sort());
    expect(result.changedIds).toEqual([rollup?._id.toHexString()]);
    expect(await events().countDocuments({ sessionID: "s-long", summarizedAt: null })).toBe(0);
    expect(await audits().findOne({ action: "memory.summarize" })).toMatchObject({
      actor: { kind: "service", id: "jobs" },
      targetIds: [rollup?._id.toHexString()],
      scope,
      detail: { runId: runId.toHexString(), sessionID: "s-long", events: ENOUGH },
    });
  });

  it("changes nothing when run again, and rolls up only what's new next time", async () => {
    await session("s-again", ENOUGH);
    await summarize();
    expect(await summarize()).toMatchObject({ processed: 0, changed: 0 });
    expect(await summaries().countDocuments({ sessionID: "s-again" })).toBe(1);
    await session("s-again", ENOUGH);
    expect(await summarize()).toMatchObject({ processed: ENOUGH, changed: 1 });
    const two = await summaries().find({ sessionID: "s-again" }).toArray();
    expect(two).toHaveLength(2);
    // No event is in both; the memory both stretches said is named by both.
    const eventIds = (await events().find({ sessionID: "s-again" }).toArray()).map((e) => e.id);
    const covered = two.map((s) => s.sourceIds.filter((id) => eventIds.includes(id)));
    expect(new Set(covered.flat()).size).toBe(eventIds.length);
    expect(covered.flat()).toHaveLength(eventIds.length);
    const memory = await memories().findOne({ text: "The API returns money in cents." });
    for (const s of two) expect(s.sourceIds).toContain(memory?._id.toHexString());
  });

  it("waits on a short session until it has been quiet for half an hour", async () => {
    await session("s-short", ENOUGH_WHEN_QUIET);
    expect(await summarize()).toMatchObject({ processed: 0, changed: 0 });
    await session("s-quiet", ENOUGH_WHEN_QUIET, 31 * MIN);
    await session("s-tiny", ENOUGH_WHEN_QUIET - 1, 31 * MIN);
    expect(await summarize()).toMatchObject({ changed: 1 });
    expect(await summaries().distinct("sessionID")).toEqual(["s-quiet"]);
  });

  it("leaves events a compaction already summarized, and events extract hasn't read", async () => {
    const ids = await session("s-compacted", ENOUGH);
    await compress({ kind: "service", id: "test", label: "test" }, scope, "s-compacted", [
      { role: "user", text: "Do the thing." },
    ]);
    expect(await events().countDocuments({ id: { $in: ids }, summarizedAt: null })).toBe(0);
    // One a compaction covered before compress marked them: only marked here.
    await events().updateMany({ id: { $in: ids } }, { $set: { summarizedAt: null } });
    expect(await summarize()).toMatchObject({ processed: ENOUGH, changed: 0 });
    expect(await summaries().countDocuments({ sessionID: "s-compacted" })).toBe(1);

    await events().insertMany(
      Array.from({ length: ENOUGH }, (_, i) => ({
        id: `unread-${i}`,
        sessionID: "s-unread",
        scope,
        kind: "prompt" as const,
        payload: { role: "user", text: `Step ${i}.` },
        ts: new Date(),
        receivedAt: new Date(),
        client: "test/1",
        processedAt: null,
      })),
    );
    expect(await summarize()).toMatchObject({ processed: 0, changed: 0 });
  });

  it("makes one rollup even when a run died before marking its events", async () => {
    await session("s-crash", ENOUGH);
    await summarize();
    await events().updateMany({ sessionID: "s-crash" }, { $set: { summarizedAt: null } });
    // The covered check would catch it too; the sourceKey is what holds when sourceIds were forgotten in between.
    await summaries().updateMany({}, { $set: { sourceIds: [] } });
    expect(await summarize()).toMatchObject({ changed: 0 });
    expect(await summaries().countDocuments({ sessionID: "s-crash" })).toBe(1);
  });

  it("is removed when a memory it was made from is forgotten", async () => {
    await session("s-forget", ENOUGH);
    await summarize();
    const memory = await memories().findOne({ text: "The API returns money in cents." });
    const result = await forget({
      actor: { kind: "user", id: "lin", label: "Lin" },
      owner: { org: "default", user: "lin" },
      ids: [memory?._id.toHexString() ?? ""],
      dryRun: false,
    });
    expect(result.summaries).toBe(1);
    expect(await summaries().countDocuments({ sessionID: "s-forget" })).toBe(0);
  });

  it("is removed when the memory was first made in another session that this one repeated", async () => {
    // Session A says it once (too little to summarize); session B says the same words and goes on long enough.
    await session("s-first", 1);
    const memory = await memories().findOne({ text: "The API returns money in cents." });
    expect(memory?.status).toBe("active");
    await session("s-repeat", ENOUGH);
    expect(await memories().countDocuments({})).toBe(1);
    expect((await memories().findOne({ _id: memory?._id }))?.alsoSeenIn).toEqual(["s-repeat"]);
    expect(await summarize()).toMatchObject({ changed: 1 });
    expect((await summaries().findOne({ sessionID: "s-repeat" }))?.summary).toContain("money in cents");

    const result = await forget({
      actor: { kind: "user", id: "lin", label: "Lin" },
      owner: { org: "default", user: "lin" },
      ids: [memory?._id.toHexString() ?? ""],
      dryRun: false,
    });
    expect(result.summaries).toBe(1);
    expect(await summaries().countDocuments({ summary: /money in cents/ })).toBe(0);
  });

  it("is removed when this session's user turn promoted a candidate another session made", async () => {
    // Session A: the assistant says it (a candidate). Session B: the user says the same words, promoting it.
    await events().insertOne({
      id: `sum-${++n}`,
      sessionID: "s-cand",
      scope,
      kind: "assistant",
      payload: { role: "assistant", text: "Remember that the API returns money in cents." },
      ts: new Date(),
      receivedAt: new Date(),
      client: "test/1",
      processedAt: null,
    });
    await extractEvents({ sessionID: "s-cand" }, 1000);
    const memory = await memories().findOne({ text: "The API returns money in cents." });
    expect(memory?.status).toBe("candidate");
    await session("s-promote", ENOUGH);
    const promoted = await memories().findOne({ _id: memory?._id });
    expect(promoted?.status).toBe("active");
    expect(promoted?.alsoSeenIn).toEqual(["s-promote"]);
    expect(await summarize()).toMatchObject({ changed: 1 });
    expect((await summaries().findOne({ sessionID: "s-promote" }))?.summary).toContain("money in cents");

    const result = await forget({
      actor: { kind: "user", id: "lin", label: "Lin" },
      owner: { org: "default", user: "lin" },
      ids: [memory?._id.toHexString() ?? ""],
      dryRun: false,
    });
    expect(result.summaries).toBe(1);
    expect(await summaries().countDocuments({ summary: /money in cents/ })).toBe(0);
  });

  it("is removed when a later stretch of the same session repeated a memory an earlier one made", async () => {
    await session("s-batches", ENOUGH);
    await summarize();
    await session("s-batches", ENOUGH);
    await summarize();
    expect(await summaries().countDocuments({ sessionID: "s-batches" })).toBe(2);
    const memory = await memories().findOne({ text: "The API returns money in cents." });
    const result = await forget({
      actor: { kind: "user", id: "lin", label: "Lin" },
      owner: { org: "default", user: "lin" },
      ids: [memory?._id.toHexString() ?? ""],
      dryRun: false,
    });
    expect(result.summaries).toBe(2);
    expect(await summaries().countDocuments({ summary: /money in cents/ })).toBe(0);
  });
});
