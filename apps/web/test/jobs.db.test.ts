// The jobs runner end to end, through POST /api/jobs/run, on a database of its own on MONGODB_URI's server, dropped
// afterwards: who may run it, a run over events nothing has read yet, running twice, and one run at a time.
import { randomBytes } from "node:crypto";
import { JobRunResponse } from "@strata/contracts";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const name = `am_jobs_${process.env.A6G_NAMESPACE?.replace(/[^a-z0-9]/gi, "_") ?? randomBytes(4).toString("hex")}`;
const base = process.env.MONGODB_URI ?? "mongodb://localhost:9317/?directConnection=true";
process.env.MONGODB_URI = base.replace(/\/([^/?]*)(\?|$)/, `/${name}$2`);
process.env.MEMORY_API_TOKEN = "test-service-token-0123456789abcdef";
process.env.MEMORY_AI_PROVIDER = "stub";

const { postRun } = await import("../server/jobs/route.ts");
const { runPipeline, STAGES, stageFailed } = await import("../server/jobs/runner.ts");
const { acquire, release } = await import("../server/jobs/lock.ts");
const { postEvents } = await import("../server/memory/routes.ts");
const { db, closeMongo } = await import("../server/db.ts");
const { ensureIndexes } = await import("../server/indexes.ts");
const { createKey } = await import("../server/keys.ts");
const { events, memories, jobRuns, audits } = await import("../server/collections.ts");
const { ObjectId } = await import("mongodb");

const SERVICE = process.env.MEMORY_API_TOKEN;
const run = (token: string | null = SERVICE) =>
  postRun(
    new Request("http://test/api/jobs/run", {
      method: "POST",
      headers: token === null ? {} : { authorization: `Bearer ${token}` },
    }),
  );

const scope = { org: "default", project: "acme/api", user: "lin" };
let n = 0;
// An event as ingest stores it, but not read yet: what the runner finds after a crash between storing and reading.
const stored = (kind: string, payload: Record<string, unknown>) => ({
  id: `job-e-${++n}`,
  sessionID: "s-jobs",
  scope,
  kind: kind as "prompt",
  payload,
  ts: new Date(),
  receivedAt: new Date(),
  client: "test/1",
  processedAt: null,
});

beforeAll(async () => {
  await ensureIndexes({ wait: false });
});
afterAll(async () => {
  await db().dropDatabase();
  await closeMongo();
});

describe("who may run the jobs", () => {
  it("answers 401 with no token or a wrong one", async () => {
    expect((await run(null)).status).toBe(401);
    expect((await run("not-the-service-token-at-all-000000")).status).toBe(401);
    expect((await run("am_nope_nope_nope_nope_nope_nope_nope")).status).toBe(401);
  });

  it("answers 403 to a person's API key", async () => {
    const { key } = await createKey("lin", "laptop");
    const res = await run(key);
    expect(res.status).toBe(403);
    expect((await res.json()).error.code).toBe("forbidden");
  });
});

describe("a run", () => {
  it("reads every event nothing has read yet, and records what each stage did", async () => {
    await events().insertMany([
      stored("prompt", { role: "user", text: "Remember that the API returns money in cents." }),
      stored("assistant", { role: "assistant", text: "In this codebase we always validate at the edge." }),
      stored("tool", { tool: "Bash", status: "ok" }),
    ]);
    const res = await run();
    expect(res.status).toBe(200);
    const body = JobRunResponse.parse(await res.json());
    expect(body.status).toBe("ok");
    expect(body.stages.extract).toMatchObject({ processed: 3, changed: 2 });
    // Extract embeds as it makes each memory, so embed finds nothing; dedupe compares the two and keeps both.
    expect(body.stages.dedupe).toMatchObject({ processed: 2, changed: 0 });
    for (const stage of ["embed", "summarize"] as const)
      expect(body.stages[stage]).toMatchObject({ processed: 0, changed: 0 });
    // Score sets each new memory's confidence by its rules, and policy its expiry.
    expect(body.stages.score).toMatchObject({ processed: 2, changed: 2 });
    expect(body.stages.policy).toMatchObject({ processed: 2, changed: 2 });

    // The same rules as on ingest: the user's own words are active, the assistant's a candidate.
    const user = await memories().findOne({ text: "The API returns money in cents." });
    const assistant = await memories().findOne({ text: "In this codebase we always validate at the edge." });
    expect(user).toMatchObject({ status: "active", trust: "explicit" });
    expect(assistant).toMatchObject({ status: "candidate", trust: "inferred" });
    expect(await events().countDocuments({ "scope.project": "acme/api", processedAt: null })).toBe(0);

    const record = await jobRuns().findOne({ _id: new ObjectId(body.runId) });
    expect(record).toMatchObject({ trigger: "route", status: "ok", errors: [] });
    expect(record?.finishedAt).toBeInstanceOf(Date);
    const entry = await audits().findOne({ action: "job.run", "detail.runId": body.runId });
    expect(entry?.targetIds.sort()).toEqual([user?._id.toHexString(), assistant?._id.toHexString()].sort());
    expect(entry?.actor).toEqual({ kind: "service", id: "jobs", label: "jobs runner" });
  });

  it("changes nothing when run again", async () => {
    const before = await memories().countDocuments();
    const auditsBefore = await audits().countDocuments({ action: "job.run" });
    const body = JobRunResponse.parse(await (await run()).json());
    for (const stage of ["extract", "dedupe", "embed", "summarize", "score", "policy"] as const)
      expect(body.stages[stage]).toMatchObject({ processed: 0, changed: 0 });
    expect(await memories().countDocuments()).toBe(before);
    // A run that changed nothing leaves no audit entry, only its run record.
    expect(await audits().countDocuments({ action: "job.run" })).toBe(auditsBefore);
    expect(await jobRuns().countDocuments({ _id: new ObjectId(body.runId) })).toBe(1);
  });

  it("finds nothing left after ingest, which extracts inline", async () => {
    const e = {
      id: `job-ingest-${Date.now()}`,
      sessionID: "s-jobs",
      scope: { project: "acme/api", user: "lin" },
      kind: "prompt",
      payload: { role: "user", text: "Remember that releases go out on Tuesdays." },
      ts: Date.now(),
    };
    const ingest = await postEvents(
      new Request("http://test/api/memory/events", {
        method: "POST",
        headers: { authorization: `Bearer ${SERVICE}`, "content-type": "application/json" },
        body: JSON.stringify({ batch: [e] }),
      }),
    );
    expect(ingest.status).toBe(202);
    expect(await memories().findOne({ text: "Releases go out on Tuesdays." })).toMatchObject({ status: "active" });
    const body = JobRunResponse.parse(await (await run()).json());
    expect(body.stages.extract).toMatchObject({ processed: 0, changed: 0 });
  });

  it("leaves an event someone else is reading alone, until their claim lapses", async () => {
    const claimed = stored("prompt", { role: "user", text: "Remember that the cache key includes the locale." });
    await events().insertOne({ ...claimed, claimedAt: new Date() });
    let body = JobRunResponse.parse(await (await run()).json());
    expect(body.stages.extract.processed).toBe(0);
    await events().updateOne({ id: claimed.id }, { $set: { claimedAt: new Date(Date.now() - 10 * 60_000) } });
    body = JobRunResponse.parse(await (await run()).json());
    expect(body.stages.extract).toMatchObject({ processed: 1, changed: 1 });
  });

  it("records a stage that fails, and still runs the rest", async () => {
    const result = await runPipeline({
      trigger: "test",
      stages: {
        ...STAGES,
        embed: {
          name: "embed",
          run: async () => {
            throw new Error("embedding service down");
          },
        },
      },
    });
    expect(result?.status).toBe("failed");
    // The run record and the response name the stage; what it threw goes only to the server log.
    expect(result?.errors).toEqual([{ stage: "embed", message: stageFailed("embed") }]);
    expect(result?.stages.embed?.error).toBe(stageFailed("embed"));
    expect(JSON.stringify(await jobRuns().findOne({ _id: result?._id }))).not.toContain("embedding service down");
    expect(result?.stages.policy).toMatchObject({ processed: 0, changed: 0 });
    expect(await jobRuns().findOne({ _id: result?._id })).toMatchObject({ status: "failed" });
  });
});

describe("what a crash leaves", () => {
  it("skips an event extract fails on, reads the rest, and leaves it after a few tries", async () => {
    const bad = stored("prompt", { role: "user", text: "Remember that this one fails." });
    const good = stored("prompt", { role: "user", text: "Remember that the queue is FIFO." });
    await events().insertMany([bad, good]);
    const { extractEvents, EXTRACT_ATTEMPTS } = await import("../server/jobs/extract.ts");
    // The database refuses the one memory: what a bad document or a dropped connection looks like to extract.
    const proto = Object.getPrototypeOf(memories());
    const original = proto.insertOne;
    proto.insertOne = function (this: unknown, doc: { text?: string }, ...rest: unknown[]) {
      if (doc?.text === "This one fails.") return Promise.reject(new Error("write refused"));
      return original.call(this, doc, ...rest);
    };
    try {
      for (let attempt = 1; attempt <= EXTRACT_ATTEMPTS; attempt++) {
        const result = await extractEvents({ id: { $in: [bad.id, good.id] } }, 10);
        if (attempt === 1) expect(result).toMatchObject({ processed: 2, changed: 1 });
        const after = await events().findOne({ id: bad.id });
        expect(after).toMatchObject({ extractAttempts: attempt, claimedAt: null });
        expect(Boolean(after?.processedAt)).toBe(attempt === EXTRACT_ATTEMPTS);
      }
      expect(await events().findOne({ id: bad.id })).toMatchObject({ extractFailedAt: expect.any(Date) });
      expect(await extractEvents({ id: bad.id }, 10)).toMatchObject({ processed: 0 });
    } finally {
      proto.insertOne = original;
    }
    expect(await memories().findOne({ text: "The queue is FIFO." })).toMatchObject({ status: "active" });
    expect(await memories().findOne({ text: "This one fails." })).toBeNull();
  });

  it("marks a run that died while running as failed, on the next run", async () => {
    const dead = new ObjectId();
    await jobRuns().insertOne({
      _id: dead,
      trigger: "interval",
      startedAt: new Date(Date.now() - 60 * 60_000),
      finishedAt: null,
      status: "running",
      stages: {},
      errors: [],
    });
    expect((await run()).status).toBe(200);
    expect(await jobRuns().findOne({ _id: dead })).toMatchObject({ status: "failed", abandoned: true });
    expect(await jobRuns().countDocuments({ status: "running" })).toBe(0);
  });
});

describe("one run at a time", () => {
  it("answers 409 while another run holds the lock, and runs once it's released", async () => {
    const other = new ObjectId();
    expect(await acquire(other, 60_000)).toBe(true);
    const res = await run();
    expect(res.status).toBe(409);
    expect((await res.json()).error.code).toBe("already_running");
    await release(other);
    expect((await run()).status).toBe(200);
  });

  it("takes over a lock whose lease has lapsed", async () => {
    expect(await acquire(new ObjectId(), -1)).toBe(true);
    expect((await run()).status).toBe(200);
  });

  it("turns a second run away while the first is still running", async () => {
    let finish!: () => void;
    let started!: () => void;
    const inside = new Promise<void>((r) => {
      started = r;
    });
    const first = runPipeline({
      trigger: "test",
      stages: {
        ...STAGES,
        score: {
          name: "score",
          run: async () => {
            started();
            await new Promise<void>((r) => {
              finish = r;
            });
            return { processed: 0, changed: 0, changedIds: [] };
          },
        },
      },
    });
    await inside;
    expect((await run()).status).toBe(409);
    finish();
    expect((await first)?.status).toBe("ok");
    expect((await run()).status).toBe(200);
  });
});
