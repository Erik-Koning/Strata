// The dedupe stage against MongoDB, with the stub provider (the same words give the same vector), on a database of its
// own on MONGODB_URI's server, dropped afterwards: rewordings collapse into the memory kept, different facts don't, a
// candidate never takes an active memory's place, and running it twice changes nothing.
import { randomBytes } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

const name = `am_dedupe_${process.env.A6G_NAMESPACE?.replace(/[^a-z0-9]/gi, "_") ?? randomBytes(4).toString("hex")}`;
const base = process.env.MONGODB_URI ?? "mongodb://localhost:9317/?directConnection=true";
process.env.MONGODB_URI = base.replace(/\/([^/?]*)(\?|$)/, `/${name}$2`);
process.env.MEMORY_AI_PROVIDER = "stub";

const { dedupeStage } = await import("../server/jobs/dedupe.ts");
const { embedStage } = await import("../server/jobs/embed.ts");
const { runPipeline } = await import("../server/jobs/runner.ts");
const { addMemory } = await import("../server/memory/store.ts");
const { setStatus } = await import("../server/stats.ts");
const { db, closeMongo } = await import("../server/db.ts");
const { ensureIndexes } = await import("../server/indexes.ts");
const { memories, audits } = await import("../server/collections.ts");
const { ObjectId } = await import("mongodb");

type Status = "candidate" | "active";
const scope = { org: "default", project: "acme/api", user: "lin" };
let n = 0;
const add = async (text: string, status: Status, where = scope) => {
  const { memory, created } = await addMemory({
    scope: where,
    kind: "convention",
    text,
    status,
    trust: status === "active" ? "explicit" : "inferred",
    confidence: status === "active" ? 0.8 : 0.5,
    provenance: { sessionID: "s-dedupe", messageID: null, eventId: `dd-${++n}`, source: "prompt" },
  });
  expect(created).toBe(true);
  return memory;
};
const runId = new ObjectId();
const dedupe = (limit = 500) => dedupeStage.run({ runId, limit });
const get = (id: InstanceType<typeof ObjectId>) => memories().findOne({ _id: id });

beforeAll(async () => {
  await ensureIndexes({ wait: false });
});
beforeEach(async () => {
  await memories().deleteMany({});
  await audits().deleteMany({});
});
afterAll(async () => {
  await db().dropDatabase();
  await closeMongo();
});

describe("near-duplicates", () => {
  it("collapses two phrasings of one convention into the older, and audits why", async () => {
    const older = await add("Use tabs, not spaces, for indentation.", "active");
    const newer = await add("Tabs, not spaces, for indentation.", "active");
    expect(newer.textKey).not.toBe(older.textKey);

    const result = await dedupe();
    expect(result).toMatchObject({ processed: 2, changed: 2 });
    expect(result.changedIds.sort()).toEqual([older._id.toHexString(), newer._id.toHexString()].sort());

    const gone = await get(newer._id);
    const kept = await get(older._id);
    expect(gone).toMatchObject({ status: "superseded", supersedes: older._id, text: newer.text });
    expect(gone?.provenance).toEqual(newer.provenance);
    expect(kept).toMatchObject({ status: "active", supersedes: null, confidence: 0.85 });
    expect(kept?.provenance).toEqual(older.provenance);

    const entry = await audits().findOne({ action: "memory.supersede" });
    expect(entry).toMatchObject({
      actor: { kind: "service", id: "jobs", label: "jobs runner" },
      targetIds: [newer._id.toHexString(), older._id.toHexString()],
      scope,
      detail: {
        runId: runId.toHexString(),
        reason: "near-duplicate",
        superseded: newer._id.toHexString(),
        kept: older._id.toHexString(),
        was: "active",
        threshold: 0.85,
        model: "stub/256",
      },
    });
    expect(entry?.detail.similarity).toBeGreaterThanOrEqual(0.85);
  });

  it("keeps two different facts apart, however alike their words", async () => {
    const cents = await add("The API returns money in cents.", "active");
    const dollars = await add("The API returns money in dollars.", "active");
    expect(await dedupe()).toMatchObject({ processed: 2, changed: 0 });
    expect(await get(cents._id)).toMatchObject({ status: "active", confidence: 0.8 });
    expect(await get(dollars._id)).toMatchObject({ status: "active", confidence: 0.8 });
    expect(await audits().countDocuments()).toBe(0);
  });

  it("changes nothing when run twice", async () => {
    await add("We use pnpm for package management.", "active");
    await add("Use pnpm for package management.", "candidate");
    await add("The API returns money in cents.", "active");
    expect((await dedupe()).changed).toBe(2);
    const before = await memories().find().sort({ _id: 1 }).toArray();
    const audited = await audits().countDocuments();

    expect(await dedupe()).toEqual({ processed: 0, changed: 0, changedIds: [] });
    expect(await memories().find().sort({ _id: 1 }).toArray()).toEqual(before);
    expect(await audits().countDocuments()).toBe(audited);
  });

  it("never lets a candidate take an active memory's place: the candidate goes, whichever is older", async () => {
    const candidate = await add("Tabs, not spaces, for indentation.", "candidate");
    const active = await add("Use tabs, not spaces, for indentation.", "active");
    expect((await dedupe()).changed).toBe(2);
    expect(await get(active._id)).toMatchObject({ status: "active", supersedes: null });
    expect(await get(candidate._id)).toMatchObject({ status: "superseded", supersedes: active._id });
    expect((await audits().findOne({ action: "memory.supersede" }))?.detail).toMatchObject({ was: "candidate" });
  });

  it("leaves two candidates for a person to keep or archive", async () => {
    const a = await add("Tabs, not spaces, for indentation.", "candidate");
    const b = await add("Use tabs, not spaces, for indentation.", "candidate");
    expect((await dedupe()).changed).toBe(0);
    expect(await get(a._id)).toMatchObject({ status: "candidate" });
    expect(await get(b._id)).toMatchObject({ status: "candidate" });
  });

  it("compares only within one scope", async () => {
    const here = await add("Use tabs, not spaces, for indentation.", "active");
    const elsewhere = await add("Tabs, not spaces, for indentation.", "active", { ...scope, project: "acme/web" });
    const everyProject = await add("Tabs, not spaces, for indentation.", "active", { ...scope, project: "*" });
    const someoneElse = await add("Tabs, not spaces, for indentation.", "active", { ...scope, user: "sam" });
    expect((await dedupe()).changed).toBe(0);
    for (const m of [here, elsewhere, everyProject, someoneElse])
      expect(await get(m._id)).toMatchObject({ status: "active" });
  });

  it("leaves superseded and archived memories out, both ways", async () => {
    const archived = await add("Use tabs, not spaces, for indentation.", "active");
    await memories().updateOne({ _id: archived._id }, { $set: { status: "archived" } });
    const live = await add("Tabs, not spaces, for indentation.", "active");
    expect((await dedupe()).changed).toBe(0);
    expect(await get(live._id)).toMatchObject({ status: "active" });
    expect(await get(archived._id)).toMatchObject({ status: "archived", supersedes: null });
  });

  it("supersedes a third phrasing by the memory kept, not by the one already gone", async () => {
    const first = await add("Use tabs, not spaces, for indentation.", "active");
    const second = await add("Tabs, not spaces, for indentation.", "active");
    const third = await add("We use tabs, not spaces, for indentation.", "active");
    await dedupe();
    expect(await get(second._id)).toMatchObject({ status: "superseded", supersedes: first._id });
    expect(await get(third._id)).toMatchObject({ status: "superseded", supersedes: first._id });
    expect(await get(first._id)).toMatchObject({ status: "active", confidence: 0.9 });
  });

  it("reads at most `limit` memories a run, oldest first, and the next run takes the rest", async () => {
    const older = await add("Use tabs, not spaces, for indentation.", "active");
    const newer = await add("Tabs, not spaces, for indentation.", "active");
    expect(await dedupe(1)).toMatchObject({ processed: 1, changed: 0 });
    expect(await get(older._id)).toMatchObject({ dedupedModel: "stub/256" });
    expect(await get(newer._id)).not.toHaveProperty("dedupedModel");
    expect(await dedupe(1)).toMatchObject({ processed: 1, changed: 2 });
    expect(await get(newer._id)).toMatchObject({ status: "superseded", supersedes: older._id });
  });

  it("waits for a memory's embedding from the current model, then compares it", async () => {
    const older = await add("Use tabs, not spaces, for indentation.", "active");
    const newer = await add("Tabs, not spaces, for indentation.", "active");
    await memories().updateOne({ _id: newer._id }, { $set: { embedding: [], embeddingModel: null } });
    expect(await dedupe()).toMatchObject({ processed: 1, changed: 0 });
    expect((await embedStage.run({ runId, limit: 500 })).changed).toBe(1);
    expect(await dedupe()).toMatchObject({ processed: 1, changed: 2 });
    expect(await get(newer._id)).toMatchObject({ status: "superseded", supersedes: older._id });
  });
});

describe("a candidate a person keeps", () => {
  it("is compared again once kept, and supersedes the older candidates near it", async () => {
    const older = await add("Tabs, not spaces, for indentation.", "candidate");
    const newer = await add("Use tabs, not spaces, for indentation.", "candidate");
    expect((await dedupe()).changed).toBe(0);
    expect(await get(newer._id)).toMatchObject({ dedupedModel: "stub/256" });

    expect(await setStatus(scope.user, newer._id.toHexString(), "active")).toBe(true);
    expect(await get(newer._id)).toMatchObject({ status: "active", dedupedModel: null });
    expect(await dedupe()).toMatchObject({ processed: 1, changed: 2 });
    expect(await get(older._id)).toMatchObject({ status: "superseded", supersedes: newer._id });
    expect(await get(newer._id)).toMatchObject({ status: "active", dedupedModel: "stub/256" });
  });

  it("is compared again once kept, and supersedes the newer candidates near it", async () => {
    const older = await add("Tabs, not spaces, for indentation.", "candidate");
    const newer = await add("Use tabs, not spaces, for indentation.", "candidate");
    const elsewhere = await add("Use tabs, not spaces, for indentation.", "candidate", {
      ...scope,
      project: "acme/web",
    });
    expect((await dedupe()).changed).toBe(0);

    expect(await setStatus(scope.user, older._id.toHexString(), "active")).toBe(true);
    expect(await get(newer._id)).toMatchObject({ status: "candidate", dedupedModel: null });
    // Another project's candidate isn't compared again: dedupe stays inside a scope.
    expect(await get(elsewhere._id)).toMatchObject({ dedupedModel: "stub/256" });
    expect(await dedupe()).toMatchObject({ processed: 2, changed: 2 });
    expect(await get(newer._id)).toMatchObject({ status: "superseded", supersedes: older._id });
    expect(await get(older._id)).toMatchObject({ status: "active", dedupedModel: "stub/256" });
    expect(await get(elsewhere._id)).toMatchObject({ status: "candidate" });
  });

  it("supersedes the newer candidates near it when memory_save says its words", async () => {
    const older = await add("Tabs, not spaces, for indentation.", "candidate");
    const newer = await add("Use tabs, not spaces, for indentation.", "candidate");
    await dedupe();
    await addMemory({
      scope,
      kind: "convention",
      text: older.text,
      status: "active",
      trust: "explicit",
      confidence: 0.8,
      provenance: { sessionID: "s-dedupe", messageID: null, eventId: "dd-save-older", source: "tool" },
    });
    expect(await dedupe()).toMatchObject({ processed: 2, changed: 2 });
    expect(await get(newer._id)).toMatchObject({ status: "superseded", supersedes: older._id });
  });

  it("is compared again when memory_save says the same words", async () => {
    const older = await add("Tabs, not spaces, for indentation.", "candidate");
    const newer = await add("Use tabs, not spaces, for indentation.", "candidate");
    await dedupe();
    const saved = await addMemory({
      scope,
      kind: "convention",
      text: newer.text,
      status: "active",
      trust: "explicit",
      confidence: 0.8,
      provenance: { sessionID: "s-dedupe", messageID: null, eventId: "dd-save", source: "tool" },
    });
    expect(saved).toMatchObject({ created: false, memory: { _id: newer._id, status: "active", dedupedModel: null } });
    expect(await dedupe()).toMatchObject({ processed: 1, changed: 2 });
    expect(await get(older._id)).toMatchObject({ status: "superseded", supersedes: newer._id });
  });

  // 4998: inside the scope's 5000 newest, near their bottom; 5001: past them.
  it.each([4998, 5001])("is compared with the memories just older than it, under %i newer ones", async (newer) => {
    const older = await add("Tabs, not spaces, for indentation.", "candidate");
    const kept = await add("Use tabs, not spaces, for indentation.", "candidate");
    await dedupe();
    // Newer memories of the same scope, already compared, near nothing.
    const template = (await get(older._id)) as NonNullable<Awaited<ReturnType<typeof get>>>;
    const filler = Array.from({ length: newer }, (_, i) => {
      const embedding = Array.from({ length: 256 }, () => Math.random() - 0.5);
      return {
        ...template,
        _id: new ObjectId(),
        text: `Filler fact number ${i}.`,
        textKey: `filler fact number ${i}`,
        status: "active" as const,
        embedding,
        dedupedModel: "stub/256",
      };
    });
    await memories().insertMany(filler);
    const latest = await add("The API returns money in cents.", "active");

    await setStatus(scope.user, kept._id.toHexString(), "active");
    expect(await dedupe()).toMatchObject({ processed: 2, changed: 2 });
    expect(await get(older._id)).toMatchObject({ status: "superseded", supersedes: kept._id });
    expect(await get(kept._id)).toMatchObject({ status: "active", dedupedModel: "stub/256" });
    expect(await get(latest._id)).toMatchObject({ status: "active", dedupedModel: "stub/256" });
  });
});

describe("in the runner", () => {
  it("counts what dedupe changed, and lists both memories in the run's audit entry", async () => {
    const older = await add("Use tabs, not spaces, for indentation.", "active");
    const newer = await add("Tabs, not spaces, for indentation.", "active");
    const run = await runPipeline({ trigger: "test" });
    expect(run?.status).toBe("ok");
    expect(run?.stages.dedupe).toMatchObject({ processed: 2, changed: 2 });
    expect(run?.stages.embed).toMatchObject({ processed: 0, changed: 0 });
    const entry = await audits().findOne({ action: "job.run", "detail.runId": run?._id.toHexString() });
    expect(entry?.targetIds.sort()).toEqual([older._id.toHexString(), newer._id.toHexString()].sort());
    expect((await runPipeline({ trigger: "test" }))?.stages.dedupe).toMatchObject({ processed: 0, changed: 0 });
  });
});
