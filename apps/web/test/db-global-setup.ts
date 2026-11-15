// test:db's one database for the whole run (see run-database.ts), on MONGODB_URI's server: named after A6G_NAMESPACE,
// or at random, so two runs at once don't meet; dropped when the run ends.
import { randomBytes } from "node:crypto";
import { MongoClient } from "mongodb";
import type { TestProject } from "vitest/node";

export default function setup(project: TestProject) {
  const name = `am_run_${process.env.A6G_NAMESPACE?.replace(/[^a-z0-9]/gi, "_") ?? randomBytes(4).toString("hex")}`;
  const base = process.env.MONGODB_URI ?? "mongodb://localhost:9317/?directConnection=true";
  const uri = base.replace(/\/([^/?]*)(\?|$)/, `/${name}$2`);
  project.provide("mongoUri", uri);
  return async () => {
    const client = new MongoClient(uri, { serverSelectionTimeoutMS: 5000 });
    try {
      await client.db(name).dropDatabase();
    } catch (error) {
      console.warn(`test:db: couldn't drop ${name}: ${(error as Error).message}`);
    } finally {
      await client.close();
    }
  };
}
