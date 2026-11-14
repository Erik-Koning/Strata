// Stage three, embed: memories without an embedding (or with one from another provider) get one. A placeholder until
// #15 fills it; for now addMemory embeds as it makes each memory.
import { NOTHING, type Stage } from "./stage.ts";

export const embedStage: Stage = {
  name: "embed",
  run: async () => NOTHING,
};
