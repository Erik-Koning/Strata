// The policy stage's table, without a database: how long each kind of memory lives by its trust, counted from when it
// was last said, kept or changed, and a candidate's limit.
import { MEMORY_KINDS, TRUST_LEVELS } from "@strata/contracts";
import { describe, expect, it } from "vitest";
import { CANDIDATE_MAX_DAYS, expiryFor, LIFETIME_DAYS } from "../server/jobs/policy.ts";

const DAY = 24 * 60 * 60_000;
const from = new Date("2026-11-14T12:00:00Z");
const days = (d: Date) => Math.round((d.getTime() - from.getTime()) / DAY);

describe("expiry", () => {
  it("gives preferences and conventions the longest, facts less, inferred memories a month", () => {
    const active = (kind: (typeof MEMORY_KINDS)[number], trust: (typeof TRUST_LEVELS)[number]) =>
      days(expiryFor({ kind, trust, status: "active", updatedAt: from }));
    expect(active("preference", "explicit")).toBe(730);
    expect(active("convention", "explicit")).toBe(730);
    expect(active("decision", "explicit")).toBe(365);
    expect(active("fact", "explicit")).toBe(180);
    expect(active("fact", "observed")).toBe(90);
    for (const kind of MEMORY_KINDS) expect(active(kind, "inferred")).toBe(30);
  });

  it("covers every kind and trust, and orders them explicit ≥ observed ≥ inferred", () => {
    for (const kind of MEMORY_KINDS) {
      const row = LIFETIME_DAYS[kind];
      for (const trust of TRUST_LEVELS) expect(row[trust]).toBeGreaterThan(0);
      expect(row.explicit).toBeGreaterThanOrEqual(row.observed);
      expect(row.observed).toBeGreaterThanOrEqual(row.inferred);
    }
  });

  it("gives a candidate at most 90 days, however it's trusted", () => {
    expect(days(expiryFor({ kind: "preference", trust: "observed", status: "candidate", updatedAt: from }))).toBe(
      CANDIDATE_MAX_DAYS,
    );
    expect(days(expiryFor({ kind: "fact", trust: "inferred", status: "candidate", updatedAt: from }))).toBe(30);
  });

  it("counts from the last change, so a memory said again or kept starts over", () => {
    const later = new Date(from.getTime() + 100 * DAY);
    expect(days(expiryFor({ kind: "fact", trust: "explicit", status: "active", updatedAt: later }))).toBe(280);
  });
});
