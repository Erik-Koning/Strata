import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  apiProblem,
  claudeArgs,
  failureReason,
  KEY_NAME,
  main,
  readTurnUsage,
  refusals,
  type TurnUsage,
  verdict,
} from "../check-cache.ts";

// What `claude -p --output-format json` prints for one turn, trimmed to the fields the script reads.
function sample(usage: Record<string, number>, extra: Record<string, unknown> = {}): string {
  return JSON.stringify({
    type: "result",
    subtype: "success",
    is_error: false,
    session_id: "0f8e2a4c-sess",
    num_turns: 1,
    result: "one",
    usage: { input_tokens: 4, output_tokens: 2, ...usage },
    ...extra,
  });
}

const turn = (cacheCreation: number, cacheRead: number, sessionId = "s1", numTurns = 1): TurnUsage => ({
  sessionId,
  input: 4,
  cacheCreation,
  cacheRead,
  output: 2,
  numTurns,
});

describe("readTurnUsage", () => {
  it("reads the cache-read and cache-creation tokens and the session", () => {
    const u = readTurnUsage(sample({ cache_creation_input_tokens: 9120, cache_read_input_tokens: 14_003 }));
    expect(u).toEqual({
      sessionId: "0f8e2a4c-sess",
      input: 4,
      cacheCreation: 9120,
      cacheRead: 14_003,
      output: 2,
      numTurns: 1,
    });
  });

  it("counts missing token fields as zero", () => {
    expect(readTurnUsage(sample({})).cacheRead).toBe(0);
  });

  it("refuses a failed turn, output that isn't JSON, and output without usage", () => {
    expect(() => readTurnUsage(sample({}, { is_error: true, subtype: "error_during_execution" }))).toThrow(/failed/);
    expect(() => readTurnUsage("Invalid API key")).toThrow(/not JSON/);
    expect(() => readTurnUsage(JSON.stringify({ subtype: "success", session_id: "s" }))).toThrow(/no usage/);
  });

  it("keeps a failed turn's reason", () => {
    const failed = sample({}, { is_error: true, subtype: "success", result: "Credit balance is too low" });
    expect(() => readTurnUsage(failed)).toThrow(/Credit balance is too low/);
    expect(failureReason(failed)).toBe("Credit balance is too low");
    expect(failureReason("", "boom")).toBe("boom");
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

  it("fails when turn 1 wrote the cache and turn 2 read nothing from it", () => {
    const v = verdict([turn(18_000, 0), turn(18_120, 0), turn(130, 18_120)]);
    expect(v.outcome).toBe("fail");
    expect(v.lines.at(-1)).toMatch(/FAIL: turn 1 wrote 18000 .* bytes sent in turn 1 changed by turn 2/);
  });

  it("fails when turn 1 was a full cache hit and turn 2 read nothing", () => {
    // Run again within the cache's lifetime: turn 1 reads everything and writes nothing.
    const v = verdict([turn(0, 18_000), turn(18_120, 0), turn(130, 18_120)]);
    expect(v.outcome).toBe("fail");
    expect(v.lines.at(-1)).toMatch(
      /FAIL: turn 1 read 18000 tokens from the cache and turn 2 read none: bytes sent in turn 1/,
    );
  });

  it("is inconclusive only when turn 1 neither wrote nor read and turn 2 read nothing", () => {
    const v = verdict([turn(0, 0), turn(0, 0), turn(0, 0)]);
    expect(v.outcome).toBe("inconclusive");
    expect(v.lines.at(-1)).toMatch(/^INCONCLUSIVE: turns 1 and 2 neither wrote nor read/);
  });

  it("is inconclusive when a turn made more than one model call", () => {
    const v = verdict([turn(18_000, 0), turn(120, 18_000, "s1", 2), turn(130, 18_120)]);
    expect(v.outcome).toBe("inconclusive");
    expect(v.lines.at(-1)).toMatch(/turn 2 made 2 model calls/);
    expect(verdict([turn(18_000, 0, "s1", 0), turn(120, 18_000), turn(130, 18_120)]).outcome).toBe("inconclusive");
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

describe("apiProblem", () => {
  const answer = (status: number, body: unknown) => vi.fn(async () => Response.json(body, { status }));

  it("is empty when /api/health answers ok", async () => {
    const f = answer(200, { ok: true });
    expect(await apiProblem("http://api.test/", f as unknown as typeof fetch)).toBe("");
    expect(f).toHaveBeenCalledWith("http://api.test/api/health", expect.anything());
  });

  it("names the problem when the API is down, not ok or unreachable", async () => {
    expect(await apiProblem("http://api.test", answer(503, { ok: false }) as unknown as typeof fetch)).toMatch(
      /answered 503 \(not ok\)/,
    );
    expect(await apiProblem("http://api.test", answer(200, { ok: false }) as unknown as typeof fetch)).toMatch(
      /answered 200/,
    );
    const refused = vi.fn(async () => {
      throw new Error("connect ECONNREFUSED");
    }) as unknown as typeof fetch;
    expect(await apiProblem("http://api.test", refused)).toMatch(/didn't answer \(connect ECONNREFUSED\)/);
  });
});

describe("main", () => {
  let dir: string;
  let server: Server | undefined;
  let healthOk = true;
  let out: string[];
  let err: string[];

  // A fake `claude` on the PATH: it prints `stdout` and exits with `code`, and never reaches a provider.
  async function fakeClaude(stdout: string, code: number): Promise<void> {
    await writeFile(join(dir, "out.json"), stdout);
    const bin = join(dir, "claude");
    await writeFile(bin, `#!/bin/sh\ncat "${join(dir, "out.json")}"\nexit ${code}\n`);
    await chmod(bin, 0o755);
  }

  async function env(): Promise<Record<string, string | undefined>> {
    server = createServer((_req, res) => {
      res.writeHead(healthOk ? 200 : 503, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: healthOk }));
    });
    await new Promise<void>((ready) => server?.listen(0, "127.0.0.1", ready));
    const { port } = server.address() as AddressInfo;
    return {
      PATH: `${dir}${delimiter}${process.env.PATH ?? ""}`,
      [KEY_NAME]: "test-placeholder",
      MEMORY_API_URL: `http://127.0.0.1:${port}`,
      MEMORY_API_TOKEN: "test-placeholder",
    };
  }

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "check-cache-"));
    healthOk = true;
    out = [];
    err = [];
    vi.spyOn(console, "log").mockImplementation((...a) => void out.push(a.join(" ")));
    vi.spyOn(console, "error").mockImplementation((...a) => void err.push(a.join(" ")));
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await new Promise<void>((closed) => (server ? server.close(() => closed()) : closed()));
    server = undefined;
    await rm(dir, { recursive: true, force: true });
  });

  it("labels a failed claude run INCONCLUSIVE with what it said", async () => {
    await fakeClaude(sample({}, { is_error: true, result: "Invalid API key · Please run /login" }), 1);
    expect(await main([], await env())).toBe(2);
    expect(err.join("\n")).toMatch(/^INCONCLUSIVE: turn 1 failed \(claude exited with 1\): Invalid API key/m);
  });

  it("stops with exit 2 before turn 1 when the API isn't up", async () => {
    healthOk = false;
    await fakeClaude(sample({ cache_creation_input_tokens: 100 }), 0);
    expect(await main([], await env())).toBe(2);
    expect(err.join("\n")).toMatch(/the Strata API isn't up/);
    expect(out.join("\n")).not.toMatch(/turn 1:/);
  });

  it("runs three turns and prints the verdict", async () => {
    await fakeClaude(sample({ cache_creation_input_tokens: 100, cache_read_input_tokens: 5000 }), 0);
    expect(await main([], await env())).toBe(0);
    expect(out.join("\n")).toMatch(/turn 3: claude -p/);
    expect(out.join("\n")).toMatch(/PASS: turn 3 read 5000 cached tokens, turn 2 5000/);
  });

  it("refuses --model without a name", async () => {
    const e = await env();
    expect(await main(["--model"], e)).toBe(1);
    expect(await main(["--model", "--installed"], e)).toBe(1);
    expect(err.join("\n")).toMatch(/--model needs a model name/);
  });
});
