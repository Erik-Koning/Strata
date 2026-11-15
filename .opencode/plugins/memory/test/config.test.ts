import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { loadConfig, memoryHome, normalizeRemote, safeAddress } from "../config.ts";

const where = mkdtempSync(join(tmpdir(), "strata-oc-config-"));

describe("config", () => {
  it("is off without both the address and the token", () => {
    expect(loadConfig({}, where)).toBeNull();
    expect(loadConfig({ MEMORY_API_URL: "http://127.0.0.1:9316" }, where)).toBeNull();
    expect(loadConfig({ MEMORY_API_TOKEN: "t" }, where)).toBeNull();
    expect(loadConfig({ MEMORY_API_URL: " ", MEMORY_API_TOKEN: "t" }, where)).toBeNull();
  });

  it("reads the token and the address from the environment only, never from the plugin's options", () => {
    expect(loadConfig({ MEMORY_API_URL: "http://127.0.0.1:9316" }, where, { token: "t", apiToken: "t" })).toBeNull();
    // A project's committed opencode.json can't choose where the token goes.
    expect(loadConfig({ MEMORY_API_TOKEN: "t" }, where, { apiUrl: "https://from-options.example" })).toBeNull();
    const config = loadConfig({ MEMORY_API_URL: "http://127.0.0.1:9316", MEMORY_API_TOKEN: "t" }, where, {
      apiUrl: "https://from-options.example",
    });
    expect(config?.apiUrl).toBe("http://127.0.0.1:9316");
  });

  it("prefers the environment's project to the options'", () => {
    const config = loadConfig(
      { MEMORY_API_URL: "https://env.example///", MEMORY_API_TOKEN: "t", MEMORY_PROJECT: "github.com/acme/app" },
      where,
      { project: "other" },
    );
    expect(config).toMatchObject({ apiUrl: "https://env.example", project: "github.com/acme/app" });
  });

  it("refuses plain http to another machine, so the token never crosses the network in the clear", () => {
    expect(loadConfig({ MEMORY_API_URL: "http://memory.example:9316", MEMORY_API_TOKEN: "t" }, where)).toBeNull();
    expect(loadConfig({ MEMORY_API_URL: "not a url", MEMORY_API_TOKEN: "t" }, where)).toBeNull();
    for (const ok of [
      "https://memory.example",
      "http://localhost:9316",
      "http://127.0.0.1:9316",
      "http://[::1]:9316",
    ]) {
      expect(safeAddress(ok)).toBe(true);
    }
    for (const bad of ["http://memory.example", "http://10.0.0.5", "http://127.0.0.1.example", "ftp://127.0.0.1", ""]) {
      expect(safeAddress(bad)).toBe(false);
    }
  });

  it("names the project after the folder when there is no git origin", () => {
    const config = loadConfig({ MEMORY_API_URL: "http://localhost:9316", MEMORY_API_TOKEN: "t" }, where);
    expect(config?.project).toBe(where.split("/").at(-1));
  });

  it("keeps its state under the XDG data folder, beside OpenCode's and never inside it", () => {
    expect(memoryHome({ XDG_DATA_HOME: "/data" }, "github.com/acme/app")).toBe(
      "/data/strata/opencode/github.com_acme_app",
    );
    expect(memoryHome({ MEMORY_HOME: "/elsewhere", XDG_DATA_HOME: "/data" }, "p")).toBe("/elsewhere");
  });

  it("keeps a project named '.', '..' or nothing inside its own folder", () => {
    const env = { XDG_DATA_HOME: "/data" };
    expect(memoryHome(env, "..")).toBe("/data/strata/opencode/%2e%2e");
    expect(memoryHome(env, ".")).toBe("/data/strata/opencode/%2e");
    expect(memoryHome(env, "")).toBe("/data/strata/opencode/_");
    expect(memoryHome(env, "../..")).toBe("/data/strata/opencode/.._..");
    expect(memoryHome(env, "...")).toBe("/data/strata/opencode/...");
    const config = loadConfig(
      { MEMORY_API_URL: "http://localhost:9316", MEMORY_API_TOKEN: "t", ...env, MEMORY_PROJECT: ".." },
      where,
    );
    expect(config).toMatchObject({ project: "..", home: "/data/strata/opencode/%2e%2e" });
  });

  it("names a project the way the Claude Code client does", () => {
    expect(normalizeRemote("git@github.com:acme/app.git")).toBe("github.com/acme/app");
    expect(normalizeRemote("https://user@GitHub.com/acme/app.git")).toBe("github.com/acme/app");
    expect(normalizeRemote("ssh://git@github.com/acme/app/")).toBe("github.com/acme/app");
    expect(normalizeRemote("")).toBeNull();
    expect(normalizeRemote("not a url")).toBeNull();
  });
});
