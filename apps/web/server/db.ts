// One MongoClient for the app, kept across hot reloads. The database is the one MONGODB_URI names (agentic_memory for
// the team's environment; a database of its own per builder and per test run).
//
// A client whose first connect fails is closed by the driver for good (every later call throws "Topology is closed"),
// so the client connects as soon as it's made and is dropped when that fails: the next call makes a fresh one, and the
// app works again once MongoDB answers, without a restart. A client that has connected recovers from outages itself.
import { type Db, MongoClient } from "mongodb";
import { storeConfig } from "./config.ts";

const cache = globalThis as typeof globalThis & { strataMongo?: MongoClient };

export function mongo(): MongoClient {
  if (cache.strataMongo) return cache.strataMongo;
  const client = new MongoClient(storeConfig().mongoUri, {
    appName: "strata",
    maxPoolSize: 10,
    serverSelectionTimeoutMS: 5000,
  });
  cache.strataMongo = client;
  // Calls made meanwhile wait for this connect and fail with it; the caller sees the error, the cache forgets the client.
  client.connect().catch(() => {
    if (cache.strataMongo === client) delete cache.strataMongo;
    void client.close().catch(() => {});
  });
  return client;
}

// The URI's database, or strata when it names none.
export function db(): Db {
  const name = new URL(storeConfig().mongoUri.replace(/^mongodb(\+srv)?:/, "http:")).pathname.replace(/^\//, "");
  return mongo().db(name || "strata");
}

export async function closeMongo(): Promise<void> {
  const client = cache.strataMongo;
  delete cache.strataMongo;
  await client?.close();
}
