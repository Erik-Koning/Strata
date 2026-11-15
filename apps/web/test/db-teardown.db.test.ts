// pnpm db:teardown's bounds, against MongoDB, on a database of its own beside the run's (test/run-database.ts), without
// the app's indexes, emptied before each test and dropped afterwards: the script runs as it does for the harness (node
// scripts/db-teardown.ts) and removes one namespace's accounts and every record of theirs, and nothing else: not
// another namespace (even one whose name starts the same), not a person's account, not the seed namespace (refused, in
// any case), and nothing at all when no namespace is set.
import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { emptyDatabase, runDatabaseUri } from "./run-database.ts";

// Its records are bare (no event id), so not the run's database, whose indexes the other files made. It's emptied
// rather than dropped between tests: a dropped database keeps its files open in mongod for minutes (run-database.ts).
process.env.MONGODB_URI = runDatabaseUri().replace(/\/([^/?]*)(\?|$)/, "/$1_teardown$2");
process.env.MEMORY_AI_PROVIDER = "stub";

const { db, closeMongo } = await import("../server/db.ts");
const { ObjectId } = await import("mongodb");

const appDir = fileURLToPath(new URL("..", import.meta.url));
const run = promisify(execFile);
// Runs the script with the given namespace (undefined: none set), and returns its exit code and output.
async function teardown(namespace: string | undefined) {
  const env: NodeJS.ProcessEnv = { ...process.env, MONGODB_URI: process.env.MONGODB_URI };
  delete env.A6G_NAMESPACE;
  if (namespace !== undefined) env.A6G_NAMESPACE = namespace;
  try {
    const { stdout, stderr } = await run(process.execPath, ["scripts/db-teardown.ts"], { cwd: appDir, env });
    return { code: 0, out: stdout + stderr };
  } catch (error) {
    const e = error as { code: number; stdout: string; stderr: string };
    return { code: e.code, out: e.stdout + e.stderr };
  }
}

const RECORDS = ["memories", "memory_events", "memory_summaries", "memory_audit", "api_keys"] as const;
// An account with a session, a Better Auth account row, and one of each of the app's own records.
async function account(email: string) {
  const _id = new ObjectId();
  const userId = _id.toHexString();
  const keyId = new ObjectId();
  await db().collection("user").insertOne({ _id, email, name: email });
  await db()
    .collection("session")
    .insertOne({ userId: _id, token: randomBytes(8).toString("hex") });
  await db().collection("account").insertOne({ userId: _id, providerId: "credential" });
  const scope = { org: "default", project: "acme/api", user: userId };
  await db()
    .collection("memories")
    .insertOne({ scope, text: `memory of ${email}` });
  await db()
    .collection("memory_events")
    .insertOne({ scope, text: `event of ${email}` });
  await db()
    .collection("memory_summaries")
    .insertOne({ scope, text: `summary of ${email}` });
  await db().collection("api_keys").insertOne({ _id: keyId, userId, name: "key" });
  await db()
    .collection("memory_audit")
    .insertOne({ scope, actor: { id: userId }, action: "save" });
  // An entry the account's key made in a scope that isn't the account's own.
  await db()
    .collection("memory_audit")
    .insertOne({ scope: { ...scope, user: "someone" }, actor: { id: keyId.toHexString() }, action: "recall" });
  return userId;
}
// What's left of an account: its user row, sessions, account rows and records.
async function left(userId: string) {
  const _id = new ObjectId(userId);
  const counts: Record<string, number> = {
    user: await db().collection("user").countDocuments({ _id }),
    session: await db().collection("session").countDocuments({ userId: _id }),
    account: await db().collection("account").countDocuments({ userId: _id }),
  };
  for (const c of RECORDS) {
    const filter =
      c === "api_keys"
        ? { userId }
        : c === "memory_audit"
          ? { $or: [{ "scope.user": userId }, { "actor.id": userId }] }
          : { "scope.user": userId };
    counts[c] = await db().collection(c).countDocuments(filter);
  }
  return counts;
}
const whole = { user: 1, session: 1, account: 1, memories: 1, memory_events: 1, memory_summaries: 1, api_keys: 1 };

let ids: Record<"run" | "runOther" | "longer" | "other" | "seed" | "person", string>;
beforeEach(async () => {
  await emptyDatabase(db());
  ids = {
    run: await account("e2e-member@strata.test"),
    runOther: await account("e2e-admin@strata.test"),
    longer: await account("e2e-run-member@strata.test"),
    other: await account("other-member@strata.test"),
    seed: await account("seed-member@strata.test"),
    person: await account("e2e-member@example.com"),
  };
});
afterAll(async () => {
  await db().dropDatabase();
  await closeMongo();
});

describe("db:teardown", () => {
  it("removes the namespace's accounts and every record of theirs", async () => {
    const result = await teardown("e2e");
    expect(result.code).toBe(0);
    expect(result.out).toContain("2 accounts removed");
    for (const id of [ids.run, ids.runOther]) {
      const counts = await left(id);
      expect(Object.values(counts).every((n) => n === 0)).toBe(true);
    }
    // The audit entries the accounts' keys made elsewhere went too.
    expect(await db().collection("memory_audit").countDocuments({ "scope.user": "someone" })).toBe(4);
  });

  it("exits cleanly, removing nothing, for a namespace that owns nothing", async () => {
    const result = await teardown("e2e-nothing");
    expect(result.code).toBe(0);
    expect(result.out).toContain("(e2e-nothing): 0 accounts removed");
    expect(result.out).not.toContain("Error");
    expect(await db().collection("user").countDocuments()).toBe(6);
  });

  it("leaves other namespaces, a longer namespace that starts the same, and people's accounts untouched", async () => {
    await teardown("e2e");
    for (const id of [ids.longer, ids.other, ids.seed, ids.person]) {
      expect(await left(id)).toMatchObject({ ...whole, memory_audit: 1 });
    }
  });

  it("matches the namespace as written in any case", async () => {
    const result = await teardown("E2E");
    expect(result.code).toBe(0);
    expect((await left(ids.run)).user).toBe(0);
    expect((await left(ids.other)).user).toBe(1);
  });

  it("refuses the seed namespace in any case, removing nothing", async () => {
    for (const ns of ["seed", "SEED", "Seed"]) {
      const result = await teardown(ns);
      expect(result.code).toBe(2);
      expect(result.out).toContain("nothing removed");
    }
    expect(await db().collection("user").countDocuments()).toBe(6);
    expect((await left(ids.seed)).memories).toBe(1);
  });

  it("stops with nothing removed when no namespace is set", async () => {
    for (const ns of [undefined, ""]) {
      const result = await teardown(ns);
      expect(result.code).toBe(2);
      expect(result.out).toContain("nothing removed");
    }
    expect(await db().collection("user").countDocuments()).toBe(6);
    for (const c of RECORDS) expect(await db().collection(c).countDocuments()).toBeGreaterThan(0);
  });
});
