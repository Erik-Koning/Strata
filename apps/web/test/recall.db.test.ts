// Recall against MongoDB's vector index, with the stub provider (the same words give the same vector), on a database of
// its own on MONGODB_URI's server, dropped afterwards. The index's status filter trails the collection by about a
// second (#114): a memory superseded or archived a moment ago must not come back in that window.
import { randomBytes } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

const name = `am_recall_${process.env.A6G_NAMESPACE?.replace(/[^a-z0-9]/gi, "_") ?? randomBytes(4).toString("hex")}`;
const base = process.env.MONGODB_URI ?? "mongodb://localhost:9317/?directConnection=true";
process.env.MONGODB_URI = base.replace(/\/([^/?]*)(\?|$)/, `/${name}$2`);
process.env.MEMORY_AI_PROVIDER = "stub";

const { recall } = await import("../server/memory/recall.ts");
const { addMemory } = await import("../server/memory/store.ts");
const { db, closeMongo } = await import("../server/db.ts");
const { ensureIndexes } = await import("../server/indexes.ts");
const { memories, VECTOR_INDEX } = await import("../server/collections.ts");
const { provider } = await import("../server/ai/provider.ts");
const { ObjectId } = await import("mongodb");

const scope = { org: "default", project: "acme/recall", user: "kim" };
let n = 0;
const add = async (text: string) => {
  const { memory } = await addMemory({
    scope,
    kind: "convention",
    text,
    status: "active",
    trust: "explicit",
    confidence: 0.8,
    provenance: { sessionID: "s-recall", messageID: null, eventId: `rc-${++n}`, source: "prompt" },
  });
  return memory;
};

// Until the vector index itself returns the memory as active, so what recall answers next is the index's view.
const indexed = async (id: InstanceType<typeof ObjectId>, text: string) => {
  const [queryVector] = await provider().embed([text]);
  const until = Date.now() + 60_000;
  while (Date.now() < until) {
    const near = await memories()
      .aggregate([
        {
          $vectorSearch: {
            index: VECTOR_INDEX,
            path: "embedding",
            queryVector,
            numCandidates: 100,
            limit: 10,
            filter: { "scope.project": scope.project, status: "active" },
          },
        },
        { $project: { _id: 1 } },
      ])
      .toArray();
    if (near.some((m) => id.equals(m._id))) return;
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error("the vector index never returned the memory");
};

let vector: "ready" | "pending" | "unavailable" = "unavailable";
beforeAll(async () => {
  ({ vector } = await ensureIndexes({ wait: true, timeoutMs: 120_000 }));
});
beforeEach(async () => {
  await memories().deleteMany({});
});
afterAll(async () => {
  await db().dropDatabase();
  await closeMongo();
});

describe("recall right after a status change", () => {
  for (const status of ["superseded", "archived"] as const) {
    it(`leaves out a memory ${status} a moment ago, while the index still has it as active`, async () => {
      expect(vector).toBe("ready");
      const text = `Deploy previews from the ${status} branch only.`;
      const gone = await add(text);
      const kept = await add("Run the linter before every commit.");
      await indexed(gone._id, text);
      await indexed(kept._id, kept.text);

      await memories().updateOne({ _id: gone._id }, { $set: { status, updatedAt: new Date() } });
      const hits = await recall(scope, text, 5);

      expect(hits.map((h) => h._id)).not.toContain(gone._id.toHexString());
      expect((await recall(scope, kept.text, 5)).map((h) => h._id)).toContain(kept._id.toHexString());
    });
  }
});
