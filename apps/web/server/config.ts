// The app's settings, read once from the environment and checked. Every name is in .env.example with no value.
import { randomBytes } from "node:crypto";
import { dirname, resolve } from "node:path";
import { z } from "zod";

const Settings = z.object({
  MONGODB_URI: z.string().min(1, "MONGODB_URI is required (the team's is in .a6g/run/env/app.env)"),
  // A service token with every scope: tests, scripts, the OpenCode sandbox. Optional: people use API keys.
  MEMORY_API_TOKEN: z.string().min(24).optional(),
  MEMORY_AI_PROVIDER: z.enum(["stub", "openai", "anthropic"]).default("stub"),
  BETTER_AUTH_SECRET: z.string().min(32).optional(),
  BETTER_AUTH_URL: z.string().url().optional(),
  PORT: z.coerce.number().int().positive().default(9316),
  // How often the development server runs the jobs (ms); 0 turns the interval off. Production uses its host's cron.
  JOBS_INTERVAL_MS: z.coerce.number().int().min(0).default(30_000),
  // Where people get the plugin from, shown on /connect: a git URL or a path on their machines.
  PUBLIC_PLUGIN_SOURCE: z.string().trim().optional(),
});

export interface Config {
  mongoUri: string;
  serviceToken: string | null;
  aiProvider: "stub" | "openai" | "anthropic";
  authSecret: string;
  baseURL: string;
  jobsIntervalMs: number;
  // What /connect tells people to install the plugin from; null when nothing usable is known (see pluginSource).
  pluginSource: string | null;
}

// Where the plugin is: this repository, which is also a Claude Code plugin marketplace (.claude-plugin/marketplace.json).
// The setting wins. Without it, only a development server, run from the checkout, knows a path people can use: anywhere
// else the working directory is the server's own (in the image, /app/apps/web), which doesn't exist on their machines.
export function pluginSource(setting: string | undefined, nodeEnv: string | undefined, cwd: string): string | null {
  if (setting) return setting;
  if (nodeEnv !== "development") return null;
  return cwd.endsWith("/apps/web") ? dirname(dirname(cwd)) : resolve(/*turbopackIgnore: true*/ cwd);
}

// The session secret, which signs session cookies and everything else Better Auth signs. A production server refuses to
// start without BETTER_AUTH_SECRET: a default would be a secret anyone reading this repository knows. Anywhere else a
// missing one is made at random once per process (kept on globalThis, so every module instance of a development server
// agrees), which signs everyone out when the server restarts. `next build` runs as production too, but only prerenders:
// it signs nothing that outlives it, so it gets a random one rather than needing the real secret at build time. It never
// comes from the service token: rotating one must not change the other.
export function sessionSecret(setting: string | undefined, nodeEnv: string | undefined, phase?: string): string {
  if (setting) return setting;
  if (nodeEnv === "production" && phase !== "phase-production-build")
    throw new Error("Settings: BETTER_AUTH_SECRET is required in production (at least 32 random characters)");
  const held = globalThis as typeof globalThis & { strataDevSessionSecret?: string };
  held.strataDevSessionSecret ??= randomBytes(32).toString("base64url");
  return held.strataDevSessionSecret;
}

let cached: Config | null = null;

export function config(): Config {
  if (cached) return cached;
  const parsed = Settings.safeParse(process.env);
  if (!parsed.success)
    throw new Error(`Settings: ${parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ")}`);
  const env = parsed.data;
  const authSecret = sessionSecret(env.BETTER_AUTH_SECRET, process.env.NODE_ENV, process.env.NEXT_PHASE);
  cached = {
    mongoUri: env.MONGODB_URI,
    serviceToken: env.MEMORY_API_TOKEN ?? null,
    aiProvider: env.MEMORY_AI_PROVIDER,
    authSecret,
    baseURL: env.BETTER_AUTH_URL ?? `http://localhost:${env.PORT}`,
    jobsIntervalMs: env.JOBS_INTERVAL_MS,
    pluginSource: pluginSource(env.PUBLIC_PLUGIN_SOURCE || undefined, process.env.NODE_ENV, process.cwd()),
  };
  return cached;
}

// For a production server's start (instrumentation.ts): Next only logs an error thrown there and keeps serving, so a
// missing or invalid setting ends the process instead. The message names the setting, never a value.
export function configOrExit(): Config {
  try {
    return config();
  } catch (error) {
    console.error(`Strata can't start: ${(error as Error).message}`);
    process.exit(1);
  }
}

// For tests that change the environment between cases.
export function resetConfig(): void {
  cached = null;
}
