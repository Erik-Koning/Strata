// Stage three, embed: every candidate or active memory without an embedding from the current provider (none at all, or
// one from another provider or dimension) gets one, in batches. addMemory embeds as it makes each memory, so this
// stage picks up what came before a provider changed, and anything made without one. Superseded and archived memories
// are left as they are until a person brings one back.
import type { Filter } from "mongodb";
import { embeddingModel, provider } from "../ai/provider.ts";
import { type MemoryDoc, memories } from "../collections.ts";
import type { Stage, StageResult } from "./stage.ts";

// Texts per call to the provider.
const BATCH = 64;

export const stale = (model: string): Filter<MemoryDoc> => ({
  status: { $in: ["candidate", "active"] },
  embeddingModel: { $ne: model },
});

export const embedStage: Stage = {
  name: "embed",
  run: async ({ limit }) => {
    const ai = provider();
    const model = embeddingModel(ai);
    const pending = await memories()
      .find(stale(model), { projection: { _id: 1, text: 1 } })
      .sort({ _id: 1 })
      .limit(limit)
      .toArray();
    const result: StageResult = { processed: 0, changed: 0, changedIds: [] };
    for (let i = 0; i < pending.length; i += BATCH) {
      const batch = pending.slice(i, i + BATCH);
      const vectors = await ai.embed(batch.map((m) => m.text));
      if (vectors.length !== batch.length || vectors.some((v) => v.length !== ai.dimensions))
        throw new Error(
          `embed: ${model} answered ${vectors.length} vectors for ${batch.length} texts, or the wrong size`,
        );
      const written = await memories().bulkWrite(
        batch.map((m, j) => ({
          updateOne: {
            // The same text it was embedded from, still wanting it: a memory changed meanwhile waits for the next run.
            filter: { $and: [{ _id: m._id, text: m.text }, stale(model)] },
            update: { $set: { embedding: vectors[j] ?? [], embeddingModel: model } },
          },
        })),
        { ordered: false },
      );
      result.processed += batch.length;
      result.changed += written.modifiedCount;
    }
    // Embedding a memory changes nothing a person sees, so it goes in the run's counts but not its audit entry.
    return result;
  },
};
