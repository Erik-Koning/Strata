import { describe, expect, it } from "vitest";
import { landingOrder } from "../app/(app)/memories/focus.ts";

// After Forget, Keep, Archive or Restore takes a row out of the list, focus goes to the next row, or the previous one
// when it was the last (rubric 1).
describe("landingOrder", () => {
  const ids = ["a", "b", "c", "d"];

  it("goes to the next row first, then the ones before, nearest first", () => {
    expect(landingOrder(ids, ["b"])).toEqual(["c", "d", "a"]);
  });

  it("goes to the previous row when the last one goes", () => {
    expect(landingOrder(ids, ["d"])).toEqual(["c", "b", "a"]);
  });

  it("skips every row that goes with it, measuring from the last one", () => {
    expect(landingOrder(ids, ["a", "c"])).toEqual(["d", "b"]);
    expect(landingOrder(ids, ["b", "d"])).toEqual(["c", "a"]);
  });

  it("has nowhere to go when every row goes, or none of them was in the list", () => {
    expect(landingOrder(ids, ids)).toEqual([]);
    expect(landingOrder(ids, ["z"])).toEqual([]);
    expect(landingOrder([], ["a"])).toEqual([]);
  });
});
