// pnpm check:cache: proves "cache-read tokens do not drop after turn 2" against a real provider.
//
// The operator runs it in their own environment, with their own key. It drives three turns of one real Claude Code
// session (`claude -p`, then `--resume` twice) with the Strata plugin loaded, reads each turn's token usage from the
// JSON output and prints a verdict: pass when turn 3's cache-read tokens are not lower than turn 2's.
//
// It never prints a key, and it refuses to run in the team's environment (MEMORY_AI_PROVIDER=stub or no key).
// `--dry-run` says what it would do and calls nothing. How to read the result: docs/architecture.md, "Proving the cache".

import { execFile } from "node:child_process";
import { resolve } from "node:path";

/** The one key the script needs. Only its presence is ever checked or printed, never its value. */
export const KEY_NAME = "ANTHROPIC_API_KEY";

export const PROMPTS = [
  "This is a prompt-cache check. Reply with the single word: one.",
  "Second turn of the cache check. Reply with the single word: two.",
  "Third turn of the cache check. Reply with the single word: three.",
] as const;

export interface TurnUsage {
  sessionId: string;
  input: number;
  cacheCreation: number;
  cacheRead: number;
  output: number;
  /** How many model calls the turn made. Anything but 1 can hide a drop inside the turn. */
  numTurns: number;
}

export interface Verdict {
  outcome: "pass" | "fail" | "inconclusive";
  lines: string[];
}

/** Why the script won't run here, by setting name only. Empty when it may. */
export function refusals(env: Record<string, string | undefined>): string[] {
  const reasons: string[] = [];
  if (env.MEMORY_AI_PROVIDER === "stub") {
    reasons.push("MEMORY_AI_PROVIDER is stub: this is the team's environment, which has no real provider.");
  }
  if (!env[KEY_NAME]) reasons.push(`${KEY_NAME} is not set: the check needs your own key, read from your environment.`);
  if (!env.MEMORY_API_URL || !env.MEMORY_API_TOKEN) {
    reasons.push("MEMORY_API_URL and MEMORY_API_TOKEN must both be set, or the Strata plugin does nothing.");
  }
  return reasons;
}

/** The arguments to `claude` for turn `turn` (0-based); turns after the first resume the first turn's session. */
export function claudeArgs(turn: number, opts: { pluginDir?: string; sessionId?: string; model?: string }): string[] {
  const args = ["-p", PROMPTS[turn] ?? "", "--output-format", "json", "--tools", ""];
  if (turn > 0) args.push("--resume", opts.sessionId ?? "<session id from turn 1>");
  if (opts.pluginDir) args.push("--plugin-dir", opts.pluginDir);
  if (opts.model) args.push("--model", opts.model);
  return args;
}

const count = (v: unknown): number => (typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : 0);

interface ClaudeResult {
  is_error?: boolean;
  subtype?: string;
  result?: unknown;
  session_id?: unknown;
  num_turns?: unknown;
  usage?: Record<string, unknown>;
}

function parseResult(stdout: string): ClaudeResult | undefined {
  try {
    const out: unknown = JSON.parse(stdout);
    return out && typeof out === "object" ? (out as ClaudeResult) : undefined;
  } catch {
    return undefined;
  }
}

/** What claude said about a failed turn: its JSON `result` when there is one, else the start of its output. */
export function failureReason(stdout: string, stderr = ""): string {
  const r = parseResult(stdout);
  const said = typeof r?.result === "string" && r.result ? r.result : stdout.trim() || stderr.trim();
  return said ? said.slice(0, 500) : "no output";
}

/** One turn's usage from `claude -p --output-format json`. Throws when the turn failed or reports no usage. */
export function readTurnUsage(stdout: string): TurnUsage {
  const r = parseResult(stdout);
  if (!r) throw new Error("claude's output was not JSON");
  if (r.is_error || (r.subtype && r.subtype !== "success"))
    throw new Error(`the turn failed (${r.subtype ?? "error"}): ${failureReason(stdout)}`);
  if (typeof r.session_id !== "string" || !r.session_id) throw new Error("claude's output has no session_id");
  if (!r.usage || typeof r.usage !== "object") throw new Error("claude's output has no usage");
  return {
    sessionId: r.session_id,
    input: count(r.usage.input_tokens),
    cacheCreation: count(r.usage.cache_creation_input_tokens),
    cacheRead: count(r.usage.cache_read_input_tokens),
    output: count(r.usage.output_tokens),
    numTurns: count(r.num_turns),
  };
}

/**
 * The verdict on three turns: pass when turn 3's cache-read tokens are not lower than turn 2's. Turn 2 reading nothing
 * after turn 1 wrote or read the cache is the break itself (fail); it's inconclusive only when turn 1 did neither.
 */
export function verdict(turns: TurnUsage[]): Verdict {
  const lines = ["turn  input  cache-creation  cache-read  output"];
  turns.forEach((t, i) => {
    lines.push(
      [String(i + 1).padEnd(4), String(t.input).padStart(5), String(t.cacheCreation).padStart(14)]
        .concat([String(t.cacheRead).padStart(10), String(t.output).padStart(6)])
        .join("  "),
    );
  });
  const [, t2, t3] = turns;
  if (turns.length !== 3 || !t2 || !t3) {
    return { outcome: "inconclusive", lines: [...lines, `INCONCLUSIVE: expected 3 turns, got ${turns.length}.`] };
  }
  if (new Set(turns.map((t) => t.sessionId)).size !== 1) {
    return { outcome: "inconclusive", lines: [...lines, "INCONCLUSIVE: the turns were not one session."] };
  }
  const multi = turns.findIndex((t) => t.numTurns !== 1);
  if (multi >= 0) {
    return {
      outcome: "inconclusive",
      lines: [
        ...lines,
        `INCONCLUSIVE: turn ${multi + 1} made ${turns[multi]?.numTurns} model calls, not 1, so its totals can hide a drop.`,
      ],
    };
  }
  const [t1] = turns;
  if (t2.cacheRead === 0 && t1 && t1.cacheCreation + t1.cacheRead > 0) {
    // A rerun within the cache's lifetime makes turn 1 a full hit: it reads the cache and writes nothing.
    const used =
      t1.cacheCreation > 0
        ? `wrote ${t1.cacheCreation} tokens to the cache`
        : `read ${t1.cacheRead} tokens from the cache`;
    return {
      outcome: "fail",
      lines: [...lines, `FAIL: turn 1 ${used} and turn 2 read none: bytes sent in turn 1 changed by turn 2.`],
    };
  }
  if (t2.cacheRead === 0) {
    return {
      outcome: "inconclusive",
      lines: [
        ...lines,
        "INCONCLUSIVE: turns 1 and 2 neither wrote nor read the cache (below the model's minimum, or not cached); nothing proven.",
      ],
    };
  }
  if (t3.cacheRead >= t2.cacheRead) {
    return {
      outcome: "pass",
      lines: [...lines, `PASS: turn 3 read ${t3.cacheRead} cached tokens, turn 2 ${t2.cacheRead}.`],
    };
  }
  return {
    outcome: "fail",
    lines: [
      ...lines,
      `FAIL: turn 3 read ${t3.cacheRead} cached tokens, fewer than turn 2's ${t2.cacheRead}: bytes sent earlier changed.`,
    ],
  };
}

/** Whether the Strata API answers at `${url}/api/health`. Empty when it does, else why not. */
export async function apiProblem(url: string, fetchImpl: typeof fetch = fetch): Promise<string> {
  const at = `${url.replace(/\/+$/, "")}/api/health`;
  try {
    const res = await fetchImpl(at, { signal: AbortSignal.timeout(5000) });
    const body = (await res.json().catch(() => undefined)) as { ok?: unknown } | undefined;
    if (res.ok && body?.ok === true) return "";
    return `${at} answered ${res.status}${body?.ok === false ? " (not ok)" : ""}: start the app, or fix MEMORY_API_URL.`;
  } catch (err) {
    const why = err instanceof Error ? err.message : String(err);
    return `${at} didn't answer (${why}): start the app, or fix MEMORY_API_URL.`;
  }
}

interface ClaudeRun {
  ok: boolean;
  stdout: string;
  stderr: string;
  error?: string;
}

function runClaude(args: string[], env: Record<string, string | undefined>): Promise<ClaudeRun> {
  return new Promise((done) => {
    execFile("claude", args, { maxBuffer: 16 * 1024 * 1024, timeout: 300_000, env }, (err, stdout, stderr) => {
      const error = err
        ? `claude exited ${err.killed ? "on the timeout" : `with ${err.code ?? err.signal}`}`
        : undefined;
      done({ ok: !err, stdout: String(stdout), stderr: String(stderr), error });
    });
  });
}

const show = (args: string[]) =>
  `claude ${args.map((a) => (/^[\w./:<>-]+$/.test(a) ? a : JSON.stringify(a))).join(" ")}`;

/** The script itself. Exit codes: 0 pass, 1 fail or refused, 2 inconclusive or the API isn't up. */
export async function main(argv: string[], env: Record<string, string | undefined> = process.env): Promise<number> {
  const dryRun = argv.includes("--dry-run");
  const installed = argv.includes("--installed");
  const modelAt = argv.indexOf("--model");
  const model = modelAt >= 0 ? argv[modelAt + 1] : undefined;
  if (modelAt >= 0 && (!model || model.startsWith("--"))) {
    console.error("--model needs a model name, as in --model claude-sonnet-4-5.");
    return 1;
  }
  const pluginDir = installed ? undefined : resolve(import.meta.dirname, "../clients/claude-code");

  const reasons = refusals(env);
  if (dryRun) {
    console.log("Dry run: nothing is called.\n");
    for (const name of [KEY_NAME, "MEMORY_API_URL", "MEMORY_API_TOKEN", "MEMORY_AI_PROVIDER"]) {
      const value = env[name];
      const state = !value ? "not set" : name === "MEMORY_AI_PROVIDER" || name === "MEMORY_API_URL" ? value : "set";
      console.log(`  ${name}: ${state}`);
    }
    console.log(
      reasons.length ? `\nA real run would refuse:\n  ${reasons.join("\n  ")}` : "\nA real run would go ahead.",
    );
    console.log(`\nIt would run, in ${process.cwd()}:`);
    for (let t = 0; t < 3; t++) console.log(`  ${t + 1}. ${show(claudeArgs(t, { pluginDir, model }))}`);
    console.log(
      "\nthen read usage.cache_read_input_tokens and usage.cache_creation_input_tokens from each turn's JSON",
    );
    console.log("and pass when turn 3's cache-read tokens are not lower than turn 2's.");
    return 0;
  }
  if (reasons.length) {
    console.error(`check:cache won't run here:\n  ${reasons.join("\n  ")}`);
    console.error(
      "\nIt's for your own environment with your own key. `pnpm check:cache --dry-run` shows what it would do.",
    );
    return 1;
  }

  const problem = await apiProblem(env.MEMORY_API_URL ?? "");
  if (problem) {
    console.error(`check:cache won't run: the Strata API isn't up.\n  ${problem}`);
    console.error("\nWithout it the plugin injects nothing, and a pass would prove nothing.");
    return 2;
  }

  const turns: TurnUsage[] = [];
  for (let t = 0; t < 3; t++) {
    const args = claudeArgs(t, { pluginDir, model, sessionId: turns[0]?.sessionId });
    console.log(`turn ${t + 1}: ${show(args)}`);
    const run = await runClaude(args, env);
    if (!run.ok) {
      console.error(
        `INCONCLUSIVE: turn ${t + 1} failed (${run.error ?? "claude exited with an error"}): ${failureReason(run.stdout, run.stderr)}`,
      );
      return 2;
    }
    try {
      turns.push(readTurnUsage(run.stdout));
    } catch (err) {
      console.error(`INCONCLUSIVE: turn ${t + 1}: ${err instanceof Error ? err.message : String(err)}`);
      return 2;
    }
  }
  const v = verdict(turns);
  console.log(`\nsession ${turns[0]?.sessionId}\n${v.lines.join("\n")}`);
  return v.outcome === "pass" ? 0 : v.outcome === "fail" ? 1 : 2;
}

if (process.argv[1] && resolve(process.argv[1]) === import.meta.filename) {
  main(process.argv.slice(2)).then(
    (code) => process.exit(code),
    (err: unknown) => {
      console.error(err instanceof Error ? err.message : String(err));
      process.exit(2);
    },
  );
}
