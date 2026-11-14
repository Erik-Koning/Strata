// Per-turn recall (task #10): the new prompt's text goes to POST /api/memory/recall (800 ms, fails open), and what comes
// back is added to THIS message only, as an extra text part with synthetic: true. OpenCode's TUI and web UI leave
// synthetic text parts out of the user's message (and out of copy, revert and fork), while the model still gets them.
// The part is saved with the message, so later requests send the same bytes again. Nothing already sent is touched.
//
// OpenCode calls chat.message once per new user message, before saving it, with { sessionID, agent, model,
// messageID, variant } and { message, parts }; parts pushed onto output.parts are saved with the message. A new part
// needs an id that starts with "prt_" and sorts after the user's own parts.
//
// The skeleton (#7) wires the hooks to these functions; they do nothing yet.
import type { HookInput, HookOutput, MemoryContext } from "./context.ts";
import type { Freeze } from "./freeze.ts";

export interface Recall {
  // The `chat.message` hook, last part (after capture and freeze.ensure, which index.ts calls): recall for this prompt.
  onUserMessage(input: HookInput<"chat.message">, output: HookOutput<"chat.message">): Promise<void>;
}

export function makeRecall(_ctx: MemoryContext, _freeze: Freeze): Recall {
  return {
    async onUserMessage() {},
  };
}
