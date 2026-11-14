// The app's settings, read once from the environment and checked. Every name is in .env.example with no value.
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
});

export interface Config {
  mongoUri: string;
  serviceToken: string | null;
  aiProvider: "stub" | "openai" | "anthropic";
  authSecret: string;
  baseURL: string;
  jobsIntervalMs: number;
}

let cached: Config | null = null;

export function config(): Config {
  if (cached) return cached;
  const parsed = Settings.safeParse(process.env);
  if (!parsed.success)
    throw new Error(`Settings: ${parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ")}`);
  const env = parsed.data;
  // The session secret: set it anywhere real. Without one, a secret derived from the service token keeps sessions valid
  // across restarts of a local run; with neither, a development-only constant.
  const authSecret =
    env.BETTER_AUTH_SECRET ??
    (env.MEMORY_API_TOKEN ? `derived:${env.MEMORY_API_TOKEN}` : "strata-development-secret-only!!");
  cached = {
    mongoUri: env.MONGODB_URI,
    serviceToken: env.MEMORY_API_TOKEN ?? null,
    aiProvider: env.MEMORY_AI_PROVIDER,
    authSecret,
    baseURL: env.BETTER_AUTH_URL ?? `http://localhost:${env.PORT}`,
    jobsIntervalMs: env.JOBS_INTERVAL_MS,
  };
  return cached;
}

// For tests that change the environment between cases.
export function resetConfig(): void {
  cached = null;
}
