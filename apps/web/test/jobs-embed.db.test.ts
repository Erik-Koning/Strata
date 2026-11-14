// The embed stage against MongoDB, with the stub provider, on a database of its own on MONGODB_URI's server, dropped
// afterwards: a memory without an embedding, or with one from another model, gets the current one; nothing else moves.
import { randomBytes } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

const name = `am_embed_${process.env.A6G_NAMESPACE?.replace(/[^a-z0-9]/gi, "_") ?? randomBytes(4).toString("hex")}`;
const base = process.env.MONGODB_URI ?? "mongodb://localhost:9317/?directConnection=true";
process.env.MONGODB_URI = base.replace(/\/([^/?]*)(\?|$)/, `/${name}$2`);
process.env.MEMORY_AI_PROVIDER = "stub";

const { embedStage } = await import("../server/jobs/embed.ts");
const { stubEmbed } = await import("../server/ai/provider.ts");
const { textKey } = await import("../server/memory/store.ts");
const { db, closeMongo } = await import("../server/db.ts");
const { ensureIndexes } = await import("../server/indexes.ts");
const { memories } = await import("../server/collections.ts");
type MemoryDoc = import("../server/collections.ts").MemoryDoc;
const { ObjectId } = await import("mongodb");

const scope = { org: "default", project: "acme/api", user: "lin" };
// A memory as an older version of the app, or another provider, left it.
const memory = (text: string, extra: Partial<MemoryDoc> = {}): MemoryDoc => ({
  _id: new ObjectId(),
  scope,
  kind: "fact",
  text,
  textKey: textKey(text),
  embedding: [],
  provenance: { sessionID: "s-embed", messageID: null, eventId: null, source: "seed" },
  trust: "explicit",
  confidence: 0.8,
  status: "active",
  supersedes: null,
  createdAt: new Date(0),
  updatedAt: new Date(0),
  expiresAt: null,
  ...extra,
});
const runId = new ObjectId();
const embed = (limit = 500) => embedStage.run({ runId, limit });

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

describe("embed", () => {
  it("embeds a memory that has none, and one from another model, with the current model", async () => {
    const none = memory("The API returns money in cents.");
    const other = memory("Releases go out on Tuesdays.", {
      status: "candidate",
      embedding: [0.6, 0.8, 0],
      embeddingModel: "other/3",
    });
    await memories().insertMany([none, other]);
    expect(await embed()).toMatchObject({ processed: 2, changed: 2 });
    for (const m of [none, other])
      expect(await memories().findOne({ _id: m._id })).toMatchObject({
        embedding: stubEmbed(m.text),
        embeddingModel: "stub/256",
        // Nothing a person sees changes.
        updatedAt: new Date(0),
        status: m.status,
      });
  });

  it("changes nothing when run twice", async () => {
    await memories().insertMany([memory("The API returns money in cents."), memory("Releases go out on Tuesdays.")]);
    await embed();
    const before = await memories().find().sort({ _id: 1 }).toArray();
    expect(await embed()).toEqual({ processed: 0, changed: 0, changedIds: [] });
    expect(await memories().find().sort({ _id: 1 }).toArray()).toEqual(before);
  });

  it("leaves superseded and archived memories alone", async () => {
    const superseded = memory("The API returns money in cents.", { status: "superseded" });
    const archived = memory("Releases go out on Tuesdays.", { status: "archived" });
    await memories().insertMany([superseded, archived]);
    expect(await embed()).toMatchObject({ processed: 0, changed: 0 });
    expect(await memories().findOne({ _id: archived._id })).toMatchObject({ embedding: [] });
  });

  it("reads at most `limit` memories a run, in batches, and the next run takes the rest", async () => {
    await memories().insertMany(Array.from({ length: 150 }, (_, i) => memory(`Fact number ${i} is worth keeping.`)));
    expect(await embed(140)).toMatchObject({ processed: 140, changed: 140 });
    expect(await memories().countDocuments({ embeddingModel: "stub/256" })).toBe(140);
    expect(await embed(140)).toMatchObject({ processed: 10, changed: 10 });
    const sample = await memories().findOne({ text: "Fact number 149 is worth keeping." });
    expect(sample?.embedding).toEqual(stubEmbed("Fact number 149 is worth keeping."));
  });
});
