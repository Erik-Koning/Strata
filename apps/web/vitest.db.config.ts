import { defineConfig } from "vitest/config";

// Database and API tests, one file at a time, on one database of their own for the run on MONGODB_URI's server, dropped
// afterwards (test/db-global-setup.ts, test/run-database.ts).
export default defineConfig({
  test: {
    include: ["test/**/*.db.test.ts"],
    globalSetup: ["test/db-global-setup.ts"],
    testTimeout: 60_000,
    hookTimeout: 180_000,
    fileParallelism: false,
  },
});
