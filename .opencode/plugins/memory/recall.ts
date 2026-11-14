// Per-turn recall (task #10): the new prompt's text goes to POST /api/memory/recall (800 ms, fails open), and what comes
// back is added to THIS message only, as an extra text part with synthetic: true. OpenCode's TUI and web UI leave
// synthetic text parts out of the user's message (and out of copy, revert and fork), while the model still gets them.
// The part is saved with the message, so later requests send the same bytes again. Nothing already sent is touched:
// not the system prompt (that's freeze.ts's, and only from storage), not earlier messages, not the tool list, and not
// the user's own part either. Follows the Claude Code client's UserPromptSubmit (clients/claude-code/src/hooks.ts).
//
// OpenCode calls chat.message once per new user message, before saving it, with { sessionID, agent, model,
// messageID, variant } and { message, parts }; parts pushed onto output.parts are saved with the message. A new part
// needs an id that starts with "prt_" and sorts after the user's own parts.
//
// No ranking here: the API decides what's relevant. No capture either: outbox.onUserMessage (#8) has already recorded
// the prompt, as typed, before this runs. The API decides; the plugin asks once, waits at most 800 ms, and adds one part.
import { randomBytes } from "node:crypto";
import { redact } from "@strata/contracts/redact";
import { renderRecall } from "@strata/contracts/render";
import { MS } from "./api.ts";
import type { HookInput, HookOutput, MemoryContext } from "./context.ts";
import type { Freeze } from "./freeze.ts";

// How many memories one turn asks for (the Claude Code client's RECALL_K).
export const RECALL_K = 6;
// The longest query the API takes (RecallRequest.query).
const MAX_QUERY = 8000;

export interface Recall {
  // The `chat.message` hook's recall: asks the API about this prompt and adds what it finds as a synthetic part.
  onUserMessage(input: HookInput<"chat.message">, output: HookOutput<"chat.message">): Promise<void>;
}

type Part = HookOutput<"chat.message">["parts"][number];
type TextPart = Extract<Part, { type: "text" }>;

// What the user typed in this message: its own text parts, never a synthetic or ignored one.
export function typedText(parts: readonly Part[]): string {
  return parts
    .filter((p): p is TextPart => p.type === "text" && !p.synthetic && !p.ignored)
    .map((p) => p.text)
    .join("\n");
}

// OpenCode's ids: "prt_", 12 hex digits (the low 48 bits) of (milliseconds * 4096 + a counter), then 14 random
// characters, so a later id sorts after. The new part's number is now's, or one more than the largest number among the
// message's parts, whichever is greater, so it sorts after every part the user's message already has.
const ALPHABET = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz";
const LOW_48 = (1n << 48n) - 1n;
export function partIdAfter(parts: readonly { id?: unknown }[], now: number = Date.now()): string {
  let n = (BigInt(now) * 4096n) & LOW_48;
  for (const part of parts) {
    const match = typeof part.id === "string" ? /^prt_([0-9a-f]{12})/.exec(part.id) : null;
    if (!match?.[1]) continue;
    const next = BigInt(`0x${match[1]}`) + 1n;
    if (next > n) n = next;
  }
  const hex = (n & LOW_48).toString(16).padStart(12, "0");
  const tail = Array.from(randomBytes(14), (b) => ALPHABET[b % 62]).join("");
  return `prt_${hex}${tail}`;
}

// The promise's value, or the fallback once ms have passed: a hard deadline, whatever the fetch does with its signal.
async function within<T>(promise: Promise<T>, ms: number, fallback: T): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const elapsed = new Promise<T>((resolve) => {
    timer = setTimeout(() => resolve(fallback), ms);
    timer.unref?.();
  });
  try {
    return await Promise.race([promise.catch(() => fallback), elapsed]);
  } finally {
    clearTimeout(timer);
  }
}

export function makeRecall(ctx: MemoryContext, _freeze: Freeze): Recall {
  return {
    async onUserMessage(input, output) {
      const sessionID = input.sessionID;
      const typed = typedText(output.parts);
      if (!sessionID || !typed.trim()) return;
      // The query is redacted here too: a secret in a prompt never leaves the machine, not even to be searched for.
      const query = redact(typed).trim().slice(0, MAX_QUERY);
      if (!query) return;
      const memories = await within(
        ctx.api.recall({ sessionID, scope: { project: ctx.config.project }, query, k: RECALL_K }, MS.recall),
        MS.recall,
        [],
      );
      const text = renderRecall(memories);
      // Nothing found, or no answer in time: the prompt goes exactly as typed.
      if (!text) return;
      const part: TextPart = {
        id: partIdAfter(output.parts),
        sessionID,
        messageID: input.messageID ?? output.message.id,
        type: "text",
        text,
        synthetic: true,
      };
      output.parts.push(part);
    },
  };
}
