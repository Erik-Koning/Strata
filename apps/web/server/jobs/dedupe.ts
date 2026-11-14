// Stage two, dedupe: memories that say the same thing in other words, superseded by the better one. A placeholder
// until #15 fills it; identical text is already caught by textKey when a memory is made (server/memory/store.ts).
import { NOTHING, type Stage } from "./stage.ts";

export const dedupeStage: Stage = {
  name: "dedupe",
  run: async () => NOTHING,
};
