// The database tests' database: one per run of test:db, made by db-global-setup.ts and dropped when the run ends. Each
// file empties it before and after its tests, so it starts on the same blank database it always did, with the indexes
// already there.
//
// One database per file used to be made and dropped: each drop leaves its ~36 storage files open in mongod until
// WiredTiger's idle sweep closes them about ten minutes later, so a run held ~500 more open files and a second run
// within ten minutes took the team's MongoDB past its limit of 1024 (TooManyFilesOpen, task #117).
import type { Db } from "mongodb";
import { inject } from "vitest";

declare module "vitest" {
  export interface ProvidedContext {
    mongoUri: string;
  }
}

// MONGODB_URI for this run's database, to set before the app's modules are imported.
export function runDatabaseUri(): string {
  return inject("mongoUri");
}

// Every document gone, the collections and their indexes kept.
export async function emptyDatabase(database: Db): Promise<void> {
  const collections = await database.listCollections({}, { nameOnly: true }).toArray();
  for (const { name } of collections) {
    if (!name.startsWith("system.")) await database.collection(name).deleteMany({});
  }
}
