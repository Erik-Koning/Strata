// The dedupe stage's measure, without a database: cosine similarity, and where the stub provider's threshold falls
// between a rewording (one memory) and a changed word (two).
import { describe, expect, it } from "vitest";
import { STUB_DIMENSIONS, stubEmbed } from "../server/ai/provider.ts";
import { cosine } from "../server/jobs/dedupe.ts";

const THRESHOLD = 0.85;
const alike = (a: string, b: string) => cosine(stubEmbed(a), stubEmbed(b));

describe("cosine", () => {
  it("is 1 for the same direction, 0 for none, whatever the length", () => {
    expect(cosine([1, 0], [3, 0])).toBeCloseTo(1);
    expect(cosine([1, 0], [0, 2])).toBeCloseTo(0);
    expect(cosine([1, 1], [-1, -1])).toBeCloseTo(-1);
  });

  it("is 0 for an empty vector or two of different sizes, so they never match", () => {
    expect(cosine([], [])).toBe(0);
    expect(cosine([0, 0], [1, 0])).toBe(0);
    expect(cosine(stubEmbed("we use pnpm"), stubEmbed("we use pnpm").slice(0, STUB_DIMENSIONS - 1))).toBe(0);
  });
});

describe("the stub's near-duplicate threshold", () => {
  it("puts a rewording of one convention above it", () => {
    expect(
      alike("Use tabs, not spaces, for indentation.", "Tabs, not spaces, for indentation."),
    ).toBeGreaterThanOrEqual(THRESHOLD);
    expect(alike("We use pnpm for package management.", "Use pnpm for package management.")).toBeGreaterThanOrEqual(
      THRESHOLD,
    );
  });

  it("puts two facts that differ in one word below it", () => {
    expect(alike("The API returns money in cents.", "The API returns money in dollars.")).toBeLessThan(THRESHOLD);
    expect(alike("Releases go out on Tuesdays.", "Releases go out on Thursdays.")).toBeLessThan(THRESHOLD);
    expect(alike("We use pnpm for package management.", "We use npm for package management.")).toBeLessThan(THRESHOLD);
  });
});
