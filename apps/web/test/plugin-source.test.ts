import { describe, expect, it } from "vitest";
import { pluginSource } from "../server/config.ts";

describe("pluginSource", () => {
  it("shows the configured source wherever the server runs", () => {
    const url = "https://git.example.com/acme/strata.git";
    expect(pluginSource(url, "production", "/app/apps/web")).toBe(url);
    expect(pluginSource(url, "development", "/home/dev/strata/apps/web")).toBe(url);
  });

  it("falls back to the checkout in development", () => {
    expect(pluginSource(undefined, "development", "/home/dev/strata/apps/web")).toBe("/home/dev/strata");
    expect(pluginSource(undefined, "development", "/home/dev/strata")).toBe("/home/dev/strata");
  });

  it("never offers the server's own path outside development", () => {
    expect(pluginSource(undefined, "production", "/app/apps/web")).toBeNull();
    expect(pluginSource(undefined, undefined, "/app/apps/web")).toBeNull();
    expect(pluginSource(undefined, "test", "/app/apps/web")).toBeNull();
  });
});
