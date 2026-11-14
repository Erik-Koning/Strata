// The score stage's rules, without a database: where a memory starts by where it came from, what other sessions and
// time do to it, and that a candidate stays below what a person's word earns.
import { describe, expect, it } from "vitest";
import { confidenceFor, type Scored, trustFor } from "../server/jobs/score.ts";

const DAY = 24 * 60 * 60_000;
const now = new Date("2026-11-14T12:00:00Z");
const memory = (extra: Partial<Scored> = {}): Scored => ({
  trust: "explicit",
  status: "active",
  provenance: { sessionID: "s1", messageID: null, eventId: "e1", source: "prompt" },
  updatedAt: now,
  ...extra,
});
const asked = (source: "tool" | "manual") => ({ sessionID: null, messageID: null, eventId: null, source });

describe("confidence", () => {
  it("starts from where it came from: asked for > the user's own words > observed > inferred", () => {
    const tool = confidenceFor(memory({ provenance: asked("tool") }), 1, now);
    const said = confidenceFor(memory(), 1, now);
    const observed = confidenceFor(memory({ trust: "observed" }), 1, now);
    const inferred = confidenceFor(memory({ trust: "inferred" }), 1, now);
    expect([tool, said, observed, inferred]).toEqual([0.9, 0.8, 0.6, 0.4]);
    expect(confidenceFor(memory({ provenance: asked("manual") }), 1, now)).toBe(0.9);
  });

  it("rises with each other session that said it, by at most 0.15", () => {
    expect(confidenceFor(memory(), 2, now)).toBe(0.85);
    expect(confidenceFor(memory(), 3, now)).toBe(0.9);
    expect(confidenceFor(memory(), 4, now)).toBe(0.95);
    expect(confidenceFor(memory(), 20, now)).toBe(0.95);
    expect(confidenceFor(memory({ provenance: asked("tool") }), 20, now)).toBe(0.99);
  });

  it("falls 0.05 for each 90 days since it was last said or kept, by at most 0.2", () => {
    const at = (days: number) => confidenceFor(memory({ updatedAt: new Date(now.getTime() - days * DAY) }), 1, now);
    expect(at(89)).toBe(0.8);
    expect(at(90)).toBe(0.75);
    expect(at(200)).toBe(0.7);
    expect(at(5000)).toBe(0.6);
    // A clock that's behind never raises it.
    expect(at(-30)).toBe(0.8);
  });

  it("keeps a candidate at 0.6 or below however often it's seen, and every memory above 0", () => {
    const candidate = memory({ status: "candidate", trust: "inferred" });
    expect(confidenceFor(candidate, 1, now)).toBe(0.4);
    expect(confidenceFor(candidate, 10, now)).toBe(0.6);
    expect(confidenceFor({ ...candidate, updatedAt: new Date(0) }, 1, now)).toBe(0.2);
    expect(confidenceFor(memory({ trust: "inferred", updatedAt: new Date(0) }), 1, now)).toBeGreaterThanOrEqual(0.05);
  });

  it("is the same for the same evidence: scoring twice changes nothing", () => {
    const m = memory({ trust: "inferred", status: "candidate" });
    expect(confidenceFor(m, 2, now)).toBe(confidenceFor(m, 2, now));
  });
});

describe("trust", () => {
  it("raises an inferred memory said in three sessions to observed, and never lowers one", () => {
    expect(trustFor({ trust: "inferred" }, 2)).toBe("inferred");
    expect(trustFor({ trust: "inferred" }, 3)).toBe("observed");
    expect(trustFor({ trust: "observed" }, 1)).toBe("observed");
    expect(trustFor({ trust: "explicit" }, 1)).toBe("explicit");
  });
});
