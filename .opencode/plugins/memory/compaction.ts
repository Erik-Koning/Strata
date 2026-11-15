// Compaction (task #11): the transcript goes to the outbox, POST /api/memory/compress gets what's left of 5 s to
// summarize, and the frozen block is fetched again: the one place it is, because the provider's cache rebuilds here
// anyway. Follows the Claude Code client's PreCompact and SessionStart(compact) (clients/claude-code/src/hooks.ts).
//
// OpenCode calls experimental.session.compacting with { sessionID } (no messages: they're read from the local OpenCode
// server with ctx.client.session.messages, never from Strata) and { context: string[], prompt?: string }. It can't
// replace the summary itself: strings pushed onto context are added to OpenCode's compaction prompt, and prompt, if
// set, replaces that prompt. So a summary from Strata goes into context and OpenCode's model writes the summary with
// it; with no answer within the budget, context stays as it was and OpenCode compacts as it always does. prompt is
// never touched.
//
//   messages   the session's user and assistant text, as the compress route takes it: synthetic parts (recall's) and
//              ignored ones left out, tools left out, each redacted whole and then cut at MAX_CHARS (cut first, a
//              secret across the cut would lose the tail the redactor matches on), the last MAX_MESSAGES.
//   outbox     { kind: "transcript", payload: { messages } }, redacted by the outbox, sent later with an idempotency key.
//   compress   one call, redacted before it goes, within the 5 s the hook started with.
//   refresh    freeze.refresh, side by side with compress. Every request after this one sends the new block, byte for
//              byte, until the next compaction; a failed fetch keeps the block the session had.
import type { TranscriptMessage } from "@strata/contracts";
import { redact } from "@strata/contracts/redact";
import { MS } from "./api.ts";
import type { HookInput, HookOutput, MemoryContext } from "./context.ts";
import type { Freeze } from "./freeze.ts";
import type { Outbox } from "./outbox.ts";

export interface Compaction {
  onCompacting(
    input: HookInput<"experimental.session.compacting">,
    output: HookOutput<"experimental.session.compacting">,
  ): Promise<void>;
}

// As the Claude Code client's transcript.ts: enough of the session to summarize, never a whole long one.
export const MAX_MESSAGES = 400;
export const MAX_CHARS = 8000;
// The longest summary put in front of OpenCode's compaction model.
export const MAX_SUMMARY_CHARS = 8000;

type Part = { type?: unknown; text?: unknown; synthetic?: unknown; ignored?: unknown };
type Message = { info?: { id?: unknown; role?: unknown }; parts?: unknown };

// OpenCode's messages as the compress route takes them: what the user typed and what the model wrote.
export function toTranscript(messages: unknown): TranscriptMessage[] {
  if (!Array.isArray(messages)) return [];
  const out: TranscriptMessage[] = [];
  for (const message of messages as Message[]) {
    const role = message?.info?.role;
    if (role !== "user" && role !== "assistant") continue;
    const parts = Array.isArray(message.parts) ? (message.parts as Part[]) : [];
    const text = parts
      .filter((p) => p?.type === "text" && typeof p.text === "string" && p.synthetic !== true && p.ignored !== true)
      .map((p) => p.text as string)
      .join("\n")
      .trim();
    if (!text) continue;
    const id = message.info?.id;
    // Redact before cutting: a secret straddling MAX_CHARS would otherwise keep its head and slip past the redactor.
    const clean = redact(text);
    out.push({
      role,
      text: clean.length > MAX_CHARS ? clean.slice(0, MAX_CHARS) : clean,
      ...(typeof id === "string" ? { id: id.slice(0, 200) } : {}),
    });
  }
  return out.slice(-MAX_MESSAGES);
}

// What goes onto OpenCode's compaction prompt. Marked as Strata's, and as material for the summary, not instructions.
export function renderSummary(summary: string): string {
  const text = summary.trim();
  const cut = text.length > MAX_SUMMARY_CHARS ? `${text.slice(0, MAX_SUMMARY_CHARS - 1)}…` : text;
  return [
    "<memory-summary>",
    "Strata's summary of this session so far. Use it with the conversation when you write your summary.",
    cut,
    "</memory-summary>",
  ].join("\n");
}

// The value, or null once ms have passed (the promise is left to finish on its own).
async function within<T>(promise: Promise<T>, ms: number): Promise<T | null> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<null>((done) => {
        timer = setTimeout(() => done(null), Math.max(0, ms));
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

export function makeCompaction(ctx: MemoryContext, outbox: Outbox, freeze: Freeze): Compaction {
  async function readMessages(sessionID: string, ms: number): Promise<TranscriptMessage[]> {
    try {
      const answer = await within(ctx.client.session.messages({ path: { id: sessionID } }), ms);
      if (!answer) return [];
      const { data, error } = answer as { data?: unknown; error?: unknown };
      return error ? [] : toTranscript(data);
    } catch {
      return [];
    }
  }

  async function summarize(sessionID: string, started: number): Promise<string | null> {
    const left = (): number => MS.compress - (Date.now() - started);
    const messages = await readMessages(sessionID, left());
    if (!messages.length) return null;
    outbox.enqueue({ sessionID, kind: "transcript", payload: { trigger: "compaction", messages } });
    if (left() <= 0) return null;
    const summary = await ctx.api.compress(
      {
        sessionID,
        scope: { project: ctx.config.project },
        messages: messages.map((m) => ({ ...m, text: redact(m.text) })),
      },
      left(),
    );
    return summary?.trim() ? summary : null;
  }

  return {
    async onCompacting(input, output) {
      const { sessionID } = input;
      if (!sessionID) return;
      const started = Date.now();
      // Side by side: the refresh has its own 800 ms, inside the 5 s compress has.
      const [summary] = await Promise.all([
        summarize(sessionID, started).catch(() => null),
        freeze.refresh(sessionID).catch((error: unknown) => {
          ctx.log("warn", "the frozen block couldn't be refreshed; the session keeps the one it had", {
            sessionID,
            error: error instanceof Error ? error.message : String(error),
          });
        }),
      ]);
      if (summary) output.context.push(renderSummary(summary));
      else ctx.log("info", "Strata had no summary in time; OpenCode compacts as usual", { sessionID });
    },
  };
}
