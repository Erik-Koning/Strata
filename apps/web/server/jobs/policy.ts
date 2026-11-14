// Stage six, policy: expiry by kind and trust, and archiving what's superseded (decision d3). A placeholder until #16
// fills it. Nothing becomes active here: only a person's action does that.
import { NOTHING, type Stage } from "./stage.ts";

export const policyStage: Stage = {
  name: "policy",
  run: async () => NOTHING,
};
