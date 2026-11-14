// The policy stage against MongoDB, on a database of its own on MONGODB_URI's server, dropped afterwards: expiry by
// kind and trust, archiving what's past it and what was superseded a month ago, nothing deleted, running twice changes
// nothing. And the brief's rule, through the whole pipeline run again and again as time passes: nothing but what the
// user said in their own turn ever becomes active without a person's action (Keep, memory_save, "Add a memory").
import { randomBytes } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

const name = `am_policy_${process.env.A6G_NAMESPACE?.replace(/[^a-z0-9]/gi, "_") ?? randomBytes(4).toString("hex")}`;
const base = process.env.MONGODB_URI ?? "mongodb://localhost:9317/?directConnection=true";
process.env.MONGODB_URI = base.replace(/\/([^/?]*)(\?|$)/, `/${name}$2`);
process.env.MEMORY_AI_PROVIDER = "stub";

const { policyStage, SUPERSEDED_GRACE_DAYS } = await import("../server/jobs/policy.ts");
const { runPipeline } = await import("../server/jobs/runner.ts");
const { addMemory } = await import("../server/memory/store.ts");
const { saveMemory } = await import("../server/memory/save.ts");
const { setStatus } = await import("../server/stats.ts");
const { db, closeMongo } = await import("../server/db.ts");
const { ensureIndexes } = await import("../server/indexes.ts");
const { events, memories, audits, summaries, jobRuns } = await import("../server/collections.ts");
const { ObjectId } = await import("mongodb");
type MemoryDoc = import("../server/collections.ts").MemoryDoc;

const DAY = 24 * 60 * 60_000;
const scope = { org: "default", project: "acme/api", user: "lin" };
const add = async (text: string, extra: Partial<Pick<MemoryDoc, "kind" | "status" | "trust">> = {}) => {
  const status = extra.status ?? "active";
  const { memory } = await addMemory({
    scope,
    kind: extra.kind ?? "fact",
    text,
    status,
    trust: extra.trust ?? (status === "active" ? "explicit" : "inferred"),
    confidence: 0.5,
    provenance: { sessionID: "s-policy", messageID: null, eventId: null, source: "prompt" },
  });
  return memory;
};
const runId = new ObjectId();
const policy = () => policyStage.run({ runId, limit: 500 });
const get = (id: InstanceType<typeof ObjectId>) => memories().findOne({ _id: id });
// Moves a memory's clock back: as if it was last said, kept or changed `days` ago, and policy had seen it then.
const age = (id: InstanceType<typeof ObjectId>, days: number) =>
  memories().updateOne(
    { _id: id },
    { $set: { updatedAt: new Date(Date.now() - days * DAY), policyAt: null, expiresAt: null } },
  );

beforeAll(async () => {
  await ensureIndexes({ wait: false });
});
beforeEach(async () => {
  await Promise.all([memories().deleteMany({}), audits().deleteMany({}), events().deleteMany({})]);
});
afterAll(async () => {
  await db().dropDatabase();
  await closeMongo();
});

describe("expiry", () => {
  it("sets each live memory's expiry from its kind and trust, and changes nothing when run again", async () => {
    const pref = await add("I prefer small pull requests.", { kind: "preference" });
    const fact = await add("The API returns money in cents.");
    const guess = await add("Releases go out on Tuesdays.", { status: "candidate" });
    const days = async (id: InstanceType<typeof ObjectId>) => {
      const m = await get(id);
      return Math.round(((m?.expiresAt?.getTime() ?? 0) - (m?.updatedAt.getTime() ?? 0)) / DAY);
    };
    expect(await policy()).toMatchObject({ processed: 3, changed: 3, changedIds: [] });
    expect([await days(pref._id), await days(fact._id), await days(guess._id)]).toEqual([730, 180, 30]);
    expect(await policy()).toEqual({ processed: 0, changed: 0, changedIds: [] });
  });

  it("archives a candidate nobody kept past its expiry, and an active memory nobody has said for its lifetime", async () => {
    const guess = await add("Releases go out on Tuesdays.", { status: "candidate" });
    const fact = await add("The API returns money in cents.");
    const pref = await add("I prefer small pull requests.", { kind: "preference" });
    await age(guess._id, 31);
    await age(fact._id, 181);
    await age(pref._id, 181);
    const result = await policy();
    expect(result.changedIds.sort()).toEqual([guess._id.toHexString(), fact._id.toHexString()].sort());
    expect(await get(guess._id)).toMatchObject({ status: "archived", text: "Releases go out on Tuesdays." });
    expect(await get(fact._id)).toMatchObject({ status: "archived" });
    expect(await get(pref._id)).toMatchObject({ status: "active" });
    expect(await memories().countDocuments()).toBe(3);
    const entry = await audits().findOne({ action: "memory.archive", targetIds: guess._id.toHexString() });
    expect(entry).toMatchObject({
      actor: { kind: "service", id: "jobs" },
      scope,
      detail: { runId: runId.toHexString(), reason: "expired", was: "candidate", kind: "fact", trust: "inferred" },
    });
    expect(await policy()).toMatchObject({ changed: 0 });
  });

  it("starts over for a memory a person kept, even one whose old expiry has passed", async () => {
    const guess = await add("Releases go out on Tuesdays.", { status: "candidate" });
    await age(guess._id, 31);
    await memories().updateOne(
      { _id: guess._id },
      { $set: { expiresAt: new Date(Date.now() - DAY), policyAt: new Date(0) } },
    );
    // Keep, on the memories page, after policy last looked.
    expect(await setStatus("lin", guess._id.toHexString(), "active")).toBe(true);
    await policy();
    const kept = await get(guess._id);
    expect(kept).toMatchObject({ status: "active", trust: "explicit" });
    expect(kept?.expiresAt?.getTime()).toBeGreaterThan(Date.now() + 179 * DAY);
  });

  it("archives a superseded memory once its grace period has passed, keeping what it points to", async () => {
    const kept = await add("Use tabs, not spaces, for indentation.", { kind: "convention" });
    const gone = await add("Tabs, not spaces, for indentation.", { kind: "convention" });
    const recent = await add("Indent with tabs, not spaces.", { kind: "convention" });
    for (const [m, days] of [
      [gone, SUPERSEDED_GRACE_DAYS + 1],
      [recent, SUPERSEDED_GRACE_DAYS - 1],
    ] as const)
      await memories().updateOne(
        { _id: m._id },
        { $set: { status: "superseded", supersedes: kept._id, updatedAt: new Date(Date.now() - days * DAY) } },
      );
    const result = await policy();
    expect(result.changedIds).toEqual([gone._id.toHexString()]);
    expect(await get(gone._id)).toMatchObject({ status: "archived", supersedes: kept._id });
    expect(await get(recent._id)).toMatchObject({ status: "superseded" });
    expect(await audits().findOne({ action: "memory.archive" })).toMatchObject({
      detail: { reason: "superseded", graceDays: SUPERSEDED_GRACE_DAYS },
    });
  });
});

describe("only user-turn content becomes active without a person's action", () => {
  const cue = (i: number) => `Remember that service ${i} runs on port ${9000 + i}.`;
  let n = 0;
  const event = (sessionID: string, kind: string, payload: Record<string, unknown>, daysAgo = 0) => {
    const at = new Date(Date.now() - daysAgo * DAY);
    return {
      id: `rule-${++n}`,
      sessionID,
      scope,
      kind: kind as "prompt",
      payload,
      ts: at,
      receivedAt: at,
      client: "test/1",
      processedAt: null,
    };
  };
  // Pushes every clock back, as if `days` passed between runs.
  const passes = async (days: number) => {
    const back = days * DAY;
    for (const field of ["updatedAt", "createdAt", "scoredAt", "policyAt", "expiresAt"] as const)
      await memories().updateMany({ [field]: { $type: "date" } }, [
        { $set: { [field]: { $subtract: [`$${field}`, back] } } },
      ]);
    await events().updateMany({}, [
      { $set: { receivedAt: { $subtract: ["$receivedAt", back] }, ts: { $subtract: ["$ts", back] } } },
    ]);
  };

  it("holds over every kind of event, repeated across sessions, as the pipeline runs and time passes", async () => {
    const docs = [];
    // Not the user's own turn: an assistant's reply, a tool's output, a transcript (even its user lines), a session
    // event, an event naming the user's role, and a prompt naming the assistant's. Each said in five sessions.
    for (let s = 0; s < 5; s++) {
      const sid = `rule-s${s}`;
      docs.push(
        event(sid, "assistant", { role: "assistant", text: `${cue(1)} We always deploy on Fridays.` }),
        event(sid, "tool", { tool: "Bash", text: cue(2) }),
        event(sid, "transcript", { role: "user", text: cue(3) }),
        event(sid, "session", { text: cue(4) }),
        event(sid, "event", { role: "user", text: cue(5) }),
        event(sid, "prompt", { role: "assistant", text: cue(6) }),
        // Enough conversation for summarize to roll each session up.
        ...Array.from({ length: 12 }, (_, i) =>
          event(sid, i % 2 ? "assistant" : "prompt", { role: i % 2 ? "assistant" : "user", text: `Step ${i}.` }),
        ),
      );
    }
    // The user's own turn, once.
    docs.push(event("rule-s0", "prompt", { role: "user", text: "Remember that the API returns money in cents." }));
    await events().insertMany(docs);

    for (let round = 0; round < 6; round++) {
      const run = await runPipeline({ trigger: "test" });
      expect(run?.errors).toEqual([]);
      const active = await memories().find({ status: "active" }).toArray();
      expect(active.map((m) => m.text)).toEqual(["The API returns money in cents."]);
      await passes(round < 3 ? 10 : 40);
    }
    // The pipeline did its work meanwhile: candidates made, scored, rolled up, and archived when nobody kept them.
    expect(await summaries().countDocuments({ source: "job" })).toBe(5);
    const candidates = await memories()
      .find({ text: { $regex: /^Service \d runs/ } })
      .toArray();
    expect(candidates.length).toBeGreaterThan(0);
    expect(candidates.every((m) => m.status === "archived")).toBe(true);
    // Said in five sessions, the assistant's words became observed; still never active.
    expect(await memories().findOne({ text: "Service 1 runs on port 9001." })).toMatchObject({
      trust: "observed",
      status: "archived",
    });
    expect(await memories().countDocuments({ status: "candidate", trust: "explicit" })).toBe(0);
    expect(await jobRuns().countDocuments({ trigger: "test", status: "ok" })).toBe(6);
  });

  it("lets a person promote a candidate: memory_save in the same words, or Keep", async () => {
    const said = await add("Releases go out on Tuesdays.", { status: "candidate" });
    const kept = await add("We always deploy on Fridays.", { status: "candidate" });
    await runPipeline({ trigger: "test" });
    expect(await memories().countDocuments({ status: "active" })).toBe(0);
    await saveMemory({
      actor: { kind: "key", id: "k", label: "laptop" },
      scope,
      text: "Releases go out on Tuesdays.",
      kind: "fact",
      sessionID: "s-tool",
      source: "tool",
    });
    expect(await setStatus("lin", kept._id.toHexString(), "active")).toBe(true);
    await runPipeline({ trigger: "test" });
    expect(await get(said._id)).toMatchObject({ status: "active", trust: "explicit" });
    expect(await get(kept._id)).toMatchObject({ status: "active", trust: "explicit" });
  });
});
