import { describe, expect, it } from "vitest";
import { STUB_DIMENSIONS, stubEmbed, stubSummarize, words } from "../server/ai/provider.ts";

const cosine = (a: number[], b: number[]) => a.reduce((sum, v, i) => sum + v * (b[i] ?? 0), 0);

describe("the stub provider", () => {
  it("gives the same unit vector for the same text, every time", () => {
    const a = stubEmbed("We always use pnpm in this repository");
    expect(a).toEqual(stubEmbed("We always use pnpm in this repository"));
    expect(a).toHaveLength(STUB_DIMENSIONS);
    expect(Math.abs(cosine(a, a) - 1)).toBeLessThan(1e-3);
  });

  it("puts related texts nearer than unrelated ones", () => {
    const memory = stubEmbed("We always use pnpm, never npm");
    expect(cosine(memory, stubEmbed("which package manager: pnpm or npm?"))).toBeGreaterThan(
      cosine(memory, stubEmbed("the staging database password rotates monthly")),
    );
  });

  it("drops a sentence's closing marks from a word, and keeps the marks inside one", () => {
    expect(words("Deploy on Fridays.")).toEqual(["deploy", "fridays"]);
    expect(words("next.js, c++, c# and v1.2.")).toEqual(["next.js", "c++", "c#", "v1.2"]);
    expect(words("snake_case_ -- well-known-")).toEqual(["snake_case", "well-known"]);
  });

  it("scores rephrasings that differ only in punctuation as duplicates, and a changed word apart", () => {
    const threshold = 0.85; // the stub's duplicateCosine
    expect(
      cosine(
        stubEmbed("Never force-push to main before a deploy."),
        stubEmbed("Never force-push to main before a deploy"),
      ),
    ).toBeGreaterThan(threshold);
    expect(
      cosine(
        stubEmbed("Run the migrations before a deploy."),
        stubEmbed("Run the migrations before a deploy, always."),
      ),
    ).toBeGreaterThan(threshold);
    expect(cosine(stubEmbed("Store money in cents."), stubEmbed("Store money in dollars."))).toBeLessThan(threshold);
    expect(cosine(stubEmbed("money in cents"), stubEmbed("money in dollars"))).toBeLessThan(threshold);
  });

  it("summarizes extractively, and gives nothing for nothing", () => {
    expect(
      stubSummarize([
        { role: "user", text: "Add sign in" },
        { role: "assistant", text: "Added it." },
      ]),
    ).toBe("The user asked: Add sign in\nIt ended with: Added it.");
    expect(stubSummarize([])).toBeNull();
  });
});
