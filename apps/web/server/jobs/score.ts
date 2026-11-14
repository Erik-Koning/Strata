// Stage five, score: each memory's confidence, from how often it's recalled, kept or contradicted. A placeholder until
// #16 fills it.
import { NOTHING, type Stage } from "./stage.ts";

export const scoreStage: Stage = {
  name: "score",
  run: async () => NOTHING,
};
