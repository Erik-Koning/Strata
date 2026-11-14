// One run at a time: a single lock document, held as a lease. A run that dies keeps it only until the lease ends.
import { MongoServerError, type ObjectId } from "mongodb";
import { jobLocks } from "../collections.ts";

const PIPELINE = "pipeline";

// True when this run now holds the lock; false when another run does.
export async function acquire(runId: ObjectId, leaseMs: number): Promise<boolean> {
  const now = new Date();
  try {
    // Matches only a lapsed lock; when a live one exists the upsert collides with its _id, and that means "held".
    await jobLocks().updateOne(
      { _id: PIPELINE, until: { $lt: now } },
      { $set: { runId, until: new Date(now.getTime() + leaseMs) } },
      { upsert: true },
    );
    return true;
  } catch (error) {
    if (error instanceof MongoServerError && error.code === 11000) return false;
    throw error;
  }
}

export async function release(runId: ObjectId): Promise<void> {
  await jobLocks().deleteOne({ _id: PIPELINE, runId });
}
