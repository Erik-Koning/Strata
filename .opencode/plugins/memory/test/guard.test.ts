// A hook whose module throws must not stop the session: the host's call returns, the error is logged.
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";

vi.mock("../freeze.ts", () => ({
  makeFreeze: () => ({
    ensure: async () => undefined,
    refresh: async () => undefined,
    onSystem: async (_input: unknown, output: { system: string[] }) => {
      throw new Error(`broken after reading ${output.system.length} entries`);
    },
  }),
}));
vi.mock("../recall.ts", () => ({
  makeRecall: () => ({
    onUserMessage: () => new Promise((_, reject) => setTimeout(() => reject(new Error("late failure")), 10)),
  }),
}));

describe("guarded hooks", () => {
  it("swallow and log what a module throws, and the request still goes out", async () => {
    const mod = await import("../index.ts");
    const { startHost, BASE_SYSTEM } = await import("./host.ts");
    const host = await startHost(mod, {
      server: mod.makeServer({
        MEMORY_API_URL: "http://127.0.0.1:9",
        MEMORY_API_TOKEN: "test-only",
        MEMORY_PROJECT: "p",
        MEMORY_HOME: mkdtempSync(join(tmpdir(), "strata-oc-guard-")),
      }),
    });
    const { request, parts } = await host.prompt("ses_1", "hello");
    expect(request.system).toEqual([BASE_SYSTEM]);
    expect(parts).toHaveLength(1);
    const errors = host.logs.filter((l) => l.level === "error");
    expect(errors.map((l) => l.message)).toEqual([
      "chat.message failed; the session goes on without memory",
      "system failed; the session goes on without memory",
    ]);
    expect(errors.map((l) => l.extra?.error)).toEqual(["late failure", "broken after reading 1 entries"]);
    await host.dispose();
  });
});
