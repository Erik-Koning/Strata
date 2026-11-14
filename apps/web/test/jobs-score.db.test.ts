// The score stage against MongoDB, with the stub provider, on a database of its own on MONGODB_URI's server, dropped
// afterwards: confidence and trust follow the evidence (other sessions, in the same words or other words; age), the
// text and the status never move, and running twice changes nothing.
import { randomBytes } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

const name = `am_score_${process.env.A6G_NAMESPACE?.replace(/[^a-z0-9]/gi, "_") ?? randomBytes(4).toString("hex")}`;
const base = process.env.MONGODB_URI ?? "mongodb://localhost:9317/?directConnection=true";
process.env.MONGODB_URI = base.replace(/\/([^/?]*)(\?|$)/, `/${name}$2`);
process.env.MEMORY_AI_PROVIDER = "stub";

const { scoreStage } = await import("../server/jobs/score.ts");
const { dedupeStage } = await import("../server/jobs/dedupe.ts");
const { addMemory } = await import("../server/memory/store.ts");
const { db, closeMongo } = await import("../server/db.ts");
const { ensureIndexes } = await import("../server/indexes.ts");
const { memories } = await import("../server/collections.ts");
const { ObjectId } = await import("mongodb");

const DAY = 24 * 60 * 60_000;
const scope = { org: "default", project: "acme/api", user: "lin" };
const add = (text: string, sessionID: string, status: "active" | "candidate" = "active") =>
  addMemory({
    scope,
    kind: "convention",
    text,
    status,
    trust: status === "active" ? "explicit" : "inferred",
    confidence: status === "active" ? 0.65 : 0.5,
    provenance: { sessionID, messageID: null, eventId: null, source: status === "active" ? "prompt" : "assistant" },
  });
const runId = new ObjectId();
const score = () => scoreStage.run({ runId, limit: 500 });
const get = (id: InstanceType<typeof ObjectId>) => memories().findOne({ _id: id });

beforeAll(async () => {
  await ensureIndexes({ wait: false });
});
beforeEach(async () => {
  await memories().deleteMany({});
});
afterAll(async () => {
  await db().dropDatabase();
  await closeMongo();
});

describe("score", () => {
  it("sets confidence from where a memory came from, and changes nothing when run again", async () => {
    const { memory: said } = await add("We always validate at the edge.", "s1");
    const { memory: inferred } = await add("Releases go out on Tuesdays.", "s1", "candidate");
    const result = await score();
    expect(result).toMatchObject({ processed: 2, changed: 2 });
    expect(await get(said._id)).toMatchObject({ confidence: 0.8, trust: "explicit", status: "active" });
    expect(await get(inferred._id)).toMatchObject({ confidence: 0.4, trust: "inferred", status: "candidate" });
    expect(await score()).toEqual({ processed: 0, changed: 0, changedIds: [] });
  });

  it("raises a memory said again in other sessions, in the same words, and makes a repeated candidate observed", async () => {
    const { memory } = await add("Releases go out on Tuesdays.", "s1", "candidate");
    await score();
    for (const s of ["s1", "s2", "s3", "s3"]) await add("Releases go out on Tuesdays.", s, "candidate");
    const after = await get(memory._id);
    expect(after?.alsoSeenIn).toEqual(["s2", "s3"]);
    expect(await score()).toMatchObject({ processed: 1, changed: 1 });
    // Three sessions: observed (0.6) + 0.1, held at a candidate's 0.6; still a candidate, its words unchanged.
    expect(await get(memory._id)).toMatchObject({
      trust: "observed",
      confidence: 0.6,
      status: "candidate",
      text: "Releases go out on Tuesdays.",
    });
  });

  it("counts the sessions of the near-duplicates dedupe superseded with it", async () => {
    const { memory: kept } = await add("Use tabs, not spaces, for indentation.", "s1");
    await add("Tabs, not spaces, for indentation.", "s2");
    await dedupeStage.run({ runId, limit: 500 });
    await score();
    expect(await get(kept._id)).toMatchObject({ confidence: 0.85, status: "active" });
  });

  it("lowers what nobody has said or kept for a long time, and looks again once a day", async () => {
    const { memory } = await add("We always validate at the edge.", "s1");
    await memories().updateOne({ _id: memory._id }, { $set: { updatedAt: new Date(Date.now() - 200 * DAY) } });
    await score();
    expect((await get(memory._id))?.confidence).toBe(0.7);
    await memories().updateOne({ _id: memory._id }, { $set: { scoredAt: new Date(Date.now() - 2 * DAY) } });
    expect(await score()).toMatchObject({ processed: 1, changed: 0 });
  });

  it("leaves superseded and archived memories as they are", async () => {
    const { memory: a } = await add("We always validate at the edge.", "s1");
    const { memory: b } = await add("Releases go out on Tuesdays.", "s1");
    await memories().updateOne({ _id: a._id }, { $set: { status: "archived" } });
    await memories().updateOne({ _id: b._id }, { $set: { status: "superseded" } });
    expect(await score()).toMatchObject({ processed: 0 });
    expect(await get(a._id)).toMatchObject({ confidence: 0.65 });
  });
});
