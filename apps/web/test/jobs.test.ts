// The jobs runner's frame, without a database: the stages are the brief's, in its order, and the ones later tasks fill
// do nothing yet.
import { JOB_STAGES } from "@strata/contracts";
import { ObjectId } from "mongodb";
import { describe, expect, it } from "vitest";
import { STAGES } from "../server/jobs/runner.ts";

describe("the pipeline", () => {
  it("runs the brief's stages in the brief's order", () => {
    expect(JOB_STAGES).toEqual(["extract", "dedupe", "embed", "summarize", "score", "policy"]);
    expect(Object.keys(STAGES)).toEqual([...JOB_STAGES]);
    for (const name of JOB_STAGES) expect(STAGES[name].name).toBe(name);
  });

  it("has placeholders after extract that change nothing", async () => {
    for (const name of JOB_STAGES.slice(1))
      expect(await STAGES[name].run({ runId: new ObjectId(), limit: 10 })).toEqual({
        processed: 0,
        changed: 0,
        changedIds: [],
      });
  });
});
