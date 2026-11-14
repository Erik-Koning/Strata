// The jobs runner's frame, without a database: the stages are the brief's, in its order, and the ones later tasks fill
// do nothing yet; a stage's failure is a fixed message.
import { JOB_STAGES } from "@strata/contracts";
import { ObjectId } from "mongodb";
import { describe, expect, it } from "vitest";
import { STAGES, stageFailed } from "../server/jobs/runner.ts";

describe("the pipeline", () => {
  it("runs the brief's stages in the brief's order", () => {
    expect(JOB_STAGES).toEqual(["extract", "dedupe", "embed", "summarize", "score", "policy"]);
    expect(Object.keys(STAGES)).toEqual([...JOB_STAGES]);
    for (const name of JOB_STAGES) expect(STAGES[name].name).toBe(name);
  });

  it("has placeholders after embed that change nothing", async () => {
    for (const name of JOB_STAGES.slice(3))
      expect(await STAGES[name].run({ runId: new ObjectId(), limit: 10 })).toEqual({
        processed: 0,
        changed: 0,
        changedIds: [],
      });
  });

  it("names only the stage when one fails, never what it threw", () => {
    expect(stageFailed("embed")).toBe("The embed stage failed; the server log has the detail.");
  });
});
