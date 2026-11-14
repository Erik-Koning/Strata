import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { loadConfig, memoryHome, normalizeRemote } from "../config.ts";

const where = mkdtempSync(join(tmpdir(), "strata-oc-config-"));

describe("config", () => {
  it("is off without both the address and the token", () => {
    expect(loadConfig({}, where)).toBeNull();
    expect(loadConfig({ MEMORY_API_URL: "http://127.0.0.1:9316" }, where)).toBeNull();
    expect(loadConfig({ MEMORY_API_TOKEN: "t" }, where)).toBeNull();
    expect(loadConfig({ MEMORY_API_URL: " ", MEMORY_API_TOKEN: "t" }, where)).toBeNull();
  });

  it("reads the token from the environment only, never from the plugin's options", () => {
    expect(loadConfig({ MEMORY_API_URL: "http://x" }, where, { token: "t", apiToken: "t" })).toBeNull();
    const config = loadConfig({ MEMORY_API_TOKEN: "t" }, where, { apiUrl: "http://from-options:9316/" });
    expect(config?.apiUrl).toBe("http://from-options:9316");
  });

  it("prefers the environment's address and project to the options'", () => {
    const config = loadConfig(
      { MEMORY_API_URL: "http://env:1///", MEMORY_API_TOKEN: "t", MEMORY_PROJECT: "github.com/acme/app" },
      where,
      { apiUrl: "http://options:2", project: "other" },
    );
    expect(config).toMatchObject({ apiUrl: "http://env:1", project: "github.com/acme/app" });
  });

  it("names the project after the folder when there is no git origin", () => {
    const config = loadConfig({ MEMORY_API_URL: "http://x", MEMORY_API_TOKEN: "t" }, where);
    expect(config?.project).toBe(where.split("/").at(-1));
  });

  it("keeps its state under the XDG data folder, beside OpenCode's and never inside it", () => {
    expect(memoryHome({ XDG_DATA_HOME: "/data" }, "github.com/acme/app")).toBe(
      "/data/strata/opencode/github.com_acme_app",
    );
    expect(memoryHome({ MEMORY_HOME: "/elsewhere", XDG_DATA_HOME: "/data" }, "p")).toBe("/elsewhere");
  });

  it("names a project the way the Claude Code client does", () => {
    expect(normalizeRemote("git@github.com:acme/app.git")).toBe("github.com/acme/app");
    expect(normalizeRemote("https://user@GitHub.com/acme/app.git")).toBe("github.com/acme/app");
    expect(normalizeRemote("ssh://git@github.com/acme/app/")).toBe("github.com/acme/app");
    expect(normalizeRemote("")).toBeNull();
    expect(normalizeRemote("not a url")).toBeNull();
  });
});
