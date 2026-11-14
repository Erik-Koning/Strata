import { describe, expect, it } from "vitest";
import { claudeArgs, KEY_NAME, readTurnUsage, refusals, type TurnUsage, verdict } from "../check-cache.ts";

// What `claude -p --output-format json` prints for one turn, trimmed to the fields the script reads.
function sample(usage: Record<string, number>, extra: Record<string, unknown> = {}): string {
  return JSON.stringify({
    type: "result",
    subtype: "success",
    is_error: false,
    session_id: "0f8e2a4c-sess",
    result: "one",
    usage: { input_tokens: 4, output_tokens: 2, ...usage },
    ...extra,
  });
}

const turn = (cacheCreation: number, cacheRead: number, sessionId = "s1"): TurnUsage => ({
  sessionId,
  input: 4,
  cacheCreation,
  cacheRead,
  output: 2,
});

describe("readTurnUsage", () => {
  it("reads the cache-read and cache-creation tokens and the session", () => {
    const u = readTurnUsage(sample({ cache_creation_input_tokens: 9120, cache_read_input_tokens: 14_003 }));
    expect(u).toEqual({ sessionId: "0f8e2a4c-sess", input: 4, cacheCreation: 9120, cacheRead: 14_003, output: 2 });
  });

  it("counts missing token fields as zero", () => {
    expect(readTurnUsage(sample({})).cacheRead).toBe(0);
  });

  it("refuses a failed turn, output that isn't JSON, and output without usage", () => {
    expect(() => readTurnUsage(sample({}, { is_error: true, subtype: "error_during_execution" }))).toThrow(/failed/);
    expect(() => readTurnUsage("Invalid API key")).toThrow(/not JSON/);
    expect(() => readTurnUsage(JSON.stringify({ subtype: "success", session_id: "s" }))).toThrow(/no usage/);
  });
});

describe("verdict", () => {
  it("passes when turn 3 reads at least as many cached tokens as turn 2", () => {
    const v = verdict([turn(18_000, 0), turn(120, 18_000), turn(130, 18_120)]);
    expect(v.outcome).toBe("pass");
    expect(v.lines.at(-1)).toMatch(/PASS: turn 3 read 18120 cached tokens, turn 2 18000/);
  });

  it("passes when they are equal", () => {
    expect(verdict([turn(18_000, 0), turn(120, 18_000), turn(120, 18_000)]).outcome).toBe("pass");
  });

  it("fails when turn 3 reads fewer cached tokens than turn 2", () => {
    const v = verdict([turn(18_000, 0), turn(120, 18_000), turn(18_250, 0)]);
    expect(v.outcome).toBe("fail");
    expect(v.lines.at(-1)).toMatch(/FAIL: turn 3 read 0 cached tokens, fewer than turn 2's 18000/);
  });

  it("prints cache-creation and cache-read per turn", () => {
    const v = verdict([turn(18_000, 0), turn(120, 18_000), turn(130, 18_120)]);
    expect(v.lines[0]).toMatch(/cache-creation\s+cache-read/);
    expect(v.lines[1]).toMatch(/^1\s+4\s+18000\s+0\s+2$/);
    expect(v.lines[3]).toMatch(/^3\s+4\s+130\s+18120\s+2$/);
  });

  it("is inconclusive when turn 2 read nothing from the cache", () => {
    expect(verdict([turn(0, 0), turn(0, 0), turn(0, 0)]).outcome).toBe("inconclusive");
  });

  it("is inconclusive without three turns of one session", () => {
    expect(verdict([turn(18_000, 0), turn(120, 18_000)]).outcome).toBe("inconclusive");
    expect(verdict([turn(18_000, 0), turn(120, 18_000), turn(130, 18_120, "s2")]).outcome).toBe("inconclusive");
  });
});

describe("refusals", () => {
  const ready = { [KEY_NAME]: "present", MEMORY_API_URL: "http://localhost:9316", MEMORY_API_TOKEN: "present" };

  it("lets the operator's environment run", () => {
    expect(refusals(ready)).toEqual([]);
  });

  it("refuses the team's environment and a missing key, naming the setting and never its value", () => {
    const r = refusals({ ...ready, MEMORY_AI_PROVIDER: "stub", [KEY_NAME]: undefined });
    expect(r).toHaveLength(2);
    expect(r.join(" ")).toMatch(/MEMORY_AI_PROVIDER is stub/);
    expect(r.join(" ")).toMatch(new RegExp(`${KEY_NAME} is not set`));
    expect(refusals({ ...ready, MEMORY_AI_PROVIDER: "stub" }).join(" ")).not.toContain("present");
  });

  it("refuses when the plugin has no address or token", () => {
    expect(refusals({ ...ready, MEMORY_API_TOKEN: "" })).toHaveLength(1);
  });
});

describe("claudeArgs", () => {
  it("starts a session, then resumes it, with the plugin and no built-in tools", () => {
    expect(claudeArgs(0, { pluginDir: "/p" })).toEqual([
      "-p",
      expect.stringContaining("one"),
      "--output-format",
      "json",
      "--tools",
      "",
      "--plugin-dir",
      "/p",
    ]);
    const third = claudeArgs(2, { pluginDir: "/p", sessionId: "s1", model: "m" });
    expect(third.slice(third.indexOf("--resume"))).toEqual(["--resume", "s1", "--plugin-dir", "/p", "--model", "m"]);
  });
});
