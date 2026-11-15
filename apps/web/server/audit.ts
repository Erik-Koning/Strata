// The audit log: who saved, forgot, compressed or promoted what, and who made or revoked a key. Written for every
// change people should be able to trace; shown on /audit.
import type { AuditDoc } from "./collections.ts";
import { audits } from "./collections.ts";

// A person in the audit is their user id and the label "you", never their display name: the audit is a durable log,
// and a name copied into it would outlast a rename or the account (Article 8). /audit prints "you" for them.
export const userActor = (userId: string): AuditDoc["actor"] => ({ kind: "user", id: userId, label: "you" });

export async function audit(entry: Omit<AuditDoc, "_id" | "ts">): Promise<void> {
  // Whatever label a caller passed for a person, what's kept is "you".
  const actor = entry.actor.kind === "user" ? userActor(entry.actor.id) : entry.actor;
  await audits().insertOne({ ...entry, actor, ts: new Date() });
}
