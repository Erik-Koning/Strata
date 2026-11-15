import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { config, resetConfig, sessionSecret, storeConfig } from "../server/config.ts";

// Every secret here is made by the test itself.
const madeUp = () => crypto.randomUUID() + crypto.randomUUID();

describe("sessionSecret", () => {
  it("uses BETTER_AUTH_SECRET wherever it's set", () => {
    const secret = madeUp();
    expect(sessionSecret(secret, "production")).toBe(secret);
    expect(sessionSecret(secret, "development")).toBe(secret);
  });

  it("refuses production without BETTER_AUTH_SECRET, naming the variable", () => {
    expect(() => sessionSecret(undefined, "production")).toThrow(/BETTER_AUTH_SECRET is required in production/);
    expect(() => sessionSecret(undefined, "production", "phase-production-server")).toThrow(/BETTER_AUTH_SECRET/);
  });

  it("lets `next build` prerender without it, with a random secret nothing keeps", () => {
    const built = sessionSecret(undefined, "production", "phase-production-build");
    expect(built.length).toBeGreaterThanOrEqual(32);
  });

  it("makes one at random outside production, the same for the whole process", () => {
    const dev = sessionSecret(undefined, "development");
    expect(dev.length).toBeGreaterThanOrEqual(32);
    expect(sessionSecret(undefined, "test")).toBe(dev);
    expect(sessionSecret(undefined, undefined)).toBe(dev);
  });
});

describe("config's session secret", () => {
  const token = madeUp();

  beforeEach(() => {
    resetConfig();
    vi.stubEnv("MONGODB_URI", "mongodb://127.0.0.1:1/config-test");
    vi.stubEnv("MEMORY_API_TOKEN", token);
    vi.stubEnv("BETTER_AUTH_SECRET", undefined);
    vi.stubEnv("NEXT_PHASE", undefined);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    resetConfig();
  });

  it("throws in production without BETTER_AUTH_SECRET, even with a service token, and never prints a value", () => {
    vi.stubEnv("NODE_ENV", "production");
    let message = "";
    try {
      config();
    } catch (error) {
      message = (error as Error).message;
    }
    expect(message).toMatch(/BETTER_AUTH_SECRET/);
    expect(message).not.toContain(token);
  });

  it("refuses a short BETTER_AUTH_SECRET without printing it", () => {
    const short = madeUp().slice(0, 20);
    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("BETTER_AUTH_SECRET", short);
    expect(() => config()).toThrow(/BETTER_AUTH_SECRET/);
    resetConfig();
    try {
      config();
    } catch (error) {
      expect((error as Error).message).not.toContain(short);
    }
  });

  it("uses BETTER_AUTH_SECRET in production when it's set", () => {
    const secret = madeUp();
    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("BETTER_AUTH_SECRET", secret);
    expect(config().authSecret).toBe(secret);
  });

  it("never derives the session secret from the service token", () => {
    vi.stubEnv("NODE_ENV", "development");
    const secret = config().authSecret;
    expect(secret).not.toContain(token);
    resetConfig();
    vi.stubEnv("MEMORY_API_TOKEN", madeUp());
    expect(config().authSecret).toBe(secret);
  });
});

// The release step, `docker run --rm -e MONGODB_URI strata-web pnpm db:indexes`, runs in the production image with the
// database's settings alone: what scripts/db-indexes.ts reaches (server/db.ts, server/indexes.ts, the provider) reads
// storeConfig(), never config() and its session secret check (#92).
describe("the database's settings, apart from the app's", () => {
  beforeEach(() => {
    resetConfig();
    for (const name of [
      "MEMORY_API_TOKEN",
      "MEMORY_AI_PROVIDER",
      "BETTER_AUTH_SECRET",
      "BETTER_AUTH_URL",
      "NEXT_PHASE",
    ])
      vi.stubEnv(name, undefined);
    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("MONGODB_URI", "mongodb://127.0.0.1:1/indexes-test");
  });

  afterEach(async () => {
    const { closeMongo } = await import("../server/db.ts");
    await closeMongo();
    vi.unstubAllEnvs();
    resetConfig();
  });

  it("load in production with only MONGODB_URI", () => {
    expect(storeConfig()).toEqual({ mongoUri: "mongodb://127.0.0.1:1/indexes-test", aiProvider: "stub" });
  });

  it("are all db:indexes needs: the database and the provider, with no session secret", async () => {
    const { db } = await import("../server/db.ts");
    const { provider } = await import("../server/ai/provider.ts");
    await import("../server/indexes.ts");
    expect(db().databaseName).toBe("indexes-test");
    expect(provider().name).toBe("stub");
  });

  it("still leave the app's config() refusing to start without BETTER_AUTH_SECRET", () => {
    expect(storeConfig().mongoUri).toBe("mongodb://127.0.0.1:1/indexes-test");
    expect(() => config()).toThrow(/BETTER_AUTH_SECRET is required in production/);
  });

  it("still require MONGODB_URI", () => {
    vi.stubEnv("MONGODB_URI", undefined);
    expect(() => storeConfig()).toThrow(/MONGODB_URI/);
  });
});
