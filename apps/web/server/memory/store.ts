// Making a memory: redacted, embedded, and not twice. Every path that adds one (ingest, save, seed) comes through here.
import { createHash } from "node:crypto";
import { type MemoryKind, type MemoryStatus, redact, type Scope, type TrustLevel } from "@strata/contracts";
import { ObjectId } from "mongodb";
import { embeddingModel, provider } from "../ai/provider.ts";
import { type MemoryDoc, memories } from "../collections.ts";
import { normalize } from "./extract.ts";

export interface NewMemory {
  scope: Scope;
  kind: MemoryKind;
  text: string;
  status: MemoryStatus;
  trust: TrustLevel;
  confidence: number;
  provenance: MemoryDoc["provenance"];
}

// The memory, or the one already there with the same words in the same scope (promoted, if the new one is active).
export async function addMemory(input: NewMemory): Promise<{ memory: MemoryDoc; created: boolean }> {
  const text = redact(input.text).trim();
  const key = textKey(text);
  const existing = await memories().findOne({
    "scope.org": input.scope.org,
    "scope.user": input.scope.user,
    "scope.project": input.scope.project,
    textKey: key,
    status: { $in: ["candidate", "active"] },
  });
  if (existing) {
    if (existing.status === "candidate" && input.status === "active") {
      await memories().updateOne(
        { _id: existing._id },
        // Now active, so dedupe compares it again (server/jobs/dedupe.ts).
        { $set: { status: "active", trust: input.trust, dedupedModel: null, updatedAt: new Date() } },
      );
      await compareAgain(existing);
      // The promoting session repeated it too: recorded, so its summary names the memory and forget reaches it.
      await seenAgain(existing, input.provenance.sessionID);
      return { memory: { ...existing, status: "active", trust: input.trust, dedupedModel: null }, created: false };
    }
    await seenAgain(existing, input.provenance.sessionID);
    return { memory: existing, created: false };
  }
  const ai = provider();
  const [embedding = []] = await ai.embed([text]);
  const now = new Date();
  const memory: MemoryDoc = {
    _id: new ObjectId(),
    scope: input.scope,
    kind: input.kind,
    text,
    textKey: key,
    embedding,
    embeddingModel: embeddingModel(ai),
    provenance: input.provenance,
    trust: input.trust,
    confidence: input.confidence,
    status: input.status,
    supersedes: null,
    createdAt: now,
    updatedAt: now,
    expiresAt: null,
  };
  await memories().insertOne(memory);
  return { memory, created: true };
}

// The same words from another session: evidence the score stage counts, and a fresh start for policy's expiry. Its
// status, text and trust stay as they are; the same session saying it again counts once.
async function seenAgain(existing: MemoryDoc, sessionID: string | null): Promise<void> {
  if (!sessionID || sessionID === existing.provenance.sessionID) return;
  await memories().updateOne(
    { _id: existing._id, alsoSeenIn: { $ne: sessionID } },
    { $push: { alsoSeenIn: { $each: [sessionID], $slice: -20 } }, $set: { updatedAt: new Date() } },
  );
}

// A memory just made active (kept, restored or saved again): dedupe compares it again, and the newer candidates of its
// scope too. Dedupe compares each memory only with older ones, so a newer candidate already compared, while this one
// was a candidate it couldn't supersede, would otherwise stay in the review queue beside it.
export async function compareAgain(memory: Pick<MemoryDoc, "_id" | "scope">): Promise<void> {
  await memories().updateMany(
    {
      "scope.org": memory.scope.org,
      "scope.user": memory.scope.user,
      "scope.project": memory.scope.project,
      status: "candidate",
      _id: { $gt: memory._id },
    },
    { $set: { dedupedModel: null } },
  );
}

export const textKey = (text: string): string => createHash("sha1").update(normalize(text)).digest("hex");

export const hit = (m: Pick<MemoryDoc, "_id" | "kind" | "text">) => ({
  _id: m._id.toHexString(),
  kind: m.kind,
  text: m.text,
});
