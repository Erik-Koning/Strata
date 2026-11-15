// closeMongo and the client's first connect (task #302): mongo() starts connecting and returns at once, and queries run
// without waiting for it, so a script can be done before the connect is. closeMongo waits for that connect to settle
// before it closes the client; a script that closes straight after its first call, or with nothing called at all,
// exits 0 with nothing on stderr. On the run's database (test/run-database.ts), emptied afterwards.
import { execFile } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { afterAll, describe, expect, it } from "vitest";
import { emptyDatabase, runDatabaseUri } from "./run-database.ts";

process.env.MONGODB_URI = runDatabaseUri();
process.env.MEMORY_AI_PROVIDER = "stub";

const { db, mongo, closeMongo } = await import("../server/db.ts");

const dbModule = fileURLToPath(new URL("../server/db.ts", import.meta.url));
const scratch = mkdtempSync(join(tmpdir(), "strata-db-close-"));
const run = promisify(execFile);
// Runs a script against the app's db module in a process of its own, and returns its exit code and stderr.
async function script(body: string) {
  const file = join(scratch, `close-${Math.random().toString(36).slice(2)}.ts`);
  writeFileSync(file, `import { closeMongo, db, mongo } from ${JSON.stringify(dbModule)};\n${body}\n`);
  try {
    const { stdout, stderr } = await run(process.execPath, [file], { env: { ...process.env } });
    return { code: 0, out: stdout, err: stderr };
  } catch (error) {
    const e = error as { code: number; stdout: string; stderr: string };
    return { code: e.code, out: e.stdout, err: e.stderr };
  }
}

afterAll(async () => {
  await emptyDatabase(db()).catch(() => {});
  await closeMongo();
  rmSync(scratch, { recursive: true, force: true });
});

describe("closeMongo", () => {
  it("waits for the client's first connect before closing it", async () => {
    await closeMongo();
    const client = mongo();
    let opened = false;
    client.once("open", () => {
      opened = true;
    });
    await closeMongo();
    expect(opened).toBe(true);
    // The next call makes a fresh client, which works.
    expect(mongo()).not.toBe(client);
    await db().collection("probe").insertOne({ n: 1 });
    expect(await db().collection("probe").countDocuments()).toBe(1);
  });

  it("lets a script that closes straight after mongo() exit 0", async () => {
    for (let i = 0; i < 3; i++) {
      const result = await script(`mongo();\nawait closeMongo();\nconsole.log("closed");`);
      expect(result).toMatchObject({ code: 0, err: "" });
      expect(result.out).toContain("closed");
    }
  });

  it("lets a script that closes straight after one query exit 0", async () => {
    for (let i = 0; i < 3; i++) {
      const result = await script(
        `console.log(await db().collection("user").countDocuments({ email: "nobody@strata.test" }));\nawait closeMongo();`,
      );
      expect(result).toMatchObject({ code: 0, err: "" });
      expect(result.out.trim()).toBe("0");
    }
  });

  it("does nothing when no client was made", async () => {
    await closeMongo();
    await expect(closeMongo()).resolves.toBeUndefined();
  });
});
