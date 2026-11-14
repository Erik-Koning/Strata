// The plugin as OpenCode loads it, driven through the fake host.
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import * as mod from "../index.ts";
import { type FakeApi, startFakeApi, TOKEN } from "./fake-api.ts";
import { BASE_SYSTEM, checkModule, startHost } from "./host.ts";

const here = dirname(fileURLToPath(import.meta.url));
const pluginDir = resolve(here, "..");

let fake: FakeApi;
beforeEach(async () => {
  fake = await startFakeApi();
});
afterEach(async () => {
  await fake.close();
});
const envFor = (url: string) => ({
  MEMORY_API_URL: url,
  MEMORY_API_TOKEN: TOKEN,
  MEMORY_PROJECT: "github.com/acme/app",
  MEMORY_HOME: mkdtempSync(join(tmpdir(), "strata-oc-home-")),
});

describe("loading", () => {
  it("has the shape OpenCode's loader requires: an id and a server(), no tui()", () => {
    const plugin = checkModule(mod);
    expect(plugin.id).toBe("strata-memory");
    expect(typeof plugin.server).toBe("function");
  });

  it("is found the way OpenCode finds a path plugin: opencode.json names the folder, package.json the entry", () => {
    const config = JSON.parse(readFileSync(resolve(pluginDir, "../../opencode.json"), "utf8"));
    expect(config.plugin).toContain("./plugins/memory");
    const pkg = JSON.parse(readFileSync(join(pluginDir, "package.json"), "utf8"));
    expect(pkg.exports["./server"]).toBe("./index.ts");
    expect(pkg.dependencies["@opencode-ai/plugin"]).toBe("1.19.5");
  });

  it("registers every hook the later tasks fill, each to its own module", async () => {
    const host = await startHost(mod, { server: mod.makeServer(envFor(fake.url)) });
    expect(Object.keys(host.hooks).sort()).toEqual(
      [
        "chat.message",
        "dispose",
        "event",
        "experimental.chat.system.transform",
        "experimental.session.compacting",
        "tool",
        "tool.execute.after",
      ].sort(),
    );
    await host.dispose();
  });

  it("stays off, and registers nothing, without MEMORY_API_URL and MEMORY_API_TOKEN", async () => {
    const host = await startHost(mod, { server: mod.makeServer({ MEMORY_API_URL: fake.url }) });
    expect(host.hooks).toEqual({});
    const { request } = await host.prompt("ses_off", "hello");
    expect(request.system).toEqual([BASE_SYSTEM]);
    expect(host.logs.map((l) => l.message)).toContain(
      "MEMORY_API_URL or MEMORY_API_TOKEN isn't set, or the address isn't https (or http to this machine); Strata stays off",
    );
    expect(fake.requests).toEqual([]);
  });
});

describe("a session through the skeleton", () => {
  it("lets every hook run without changing what OpenCode sends, and stays off the network", async () => {
    const host = await startHost(mod, { server: mod.makeServer(envFor(fake.url)) });
    const first = await host.prompt("ses_1", "Use tabs in this repo.");
    expect(first.parts).toHaveLength(1);
    await host.tool("ses_1", "bash", { command: "ls" });
    await host.emit({ type: "session.idle", properties: { sessionID: "ses_1" } });
    const second = await host.prompt("ses_1", "And what about tests?");
    // No summary from the API: compaction then leaves OpenCode's prompt as it was (compaction.test.ts has the rest).
    fake.summary = null;
    const compacted = await host.compact("ses_1");
    expect(compacted).toEqual({ context: [], prompt: undefined });
    expect(first.request.system).toEqual([BASE_SYSTEM]);
    expect(second.request.system).toEqual(first.request.system);
    expect(second.request.messages[0]).toEqual(first.request.messages[0]);
    await host.dispose();
    expect(host.logs.filter((l) => l.level === "error")).toEqual([]);
  });
});
