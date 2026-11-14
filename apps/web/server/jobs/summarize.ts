// Stage four, summarize: rollups of a session's events and memories. A placeholder until #16 fills it; summaries are
// made at a compaction for now (server/memory/compress.ts).
import { NOTHING, type Stage } from "./stage.ts";

export const summarizeStage: Stage = {
  name: "summarize",
  run: async () => NOTHING,
};
