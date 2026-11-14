// Compaction (task #11): the transcript goes to the outbox, POST /api/memory/compress gets 5 s to summarize, and the
// frozen block is fetched again (the cache rebuilds at a compaction anyway).
//
// OpenCode calls experimental.session.compacting with { sessionID } (no messages: read them with
// ctx.client.session.messages) and { context: string[], prompt?: string }. It can't replace the summary itself:
// strings pushed onto context are added to OpenCode's compaction prompt, and prompt, if set, replaces that prompt.
// So a summary from Strata goes into context; with none, OpenCode compacts as it always does.
//
// The skeleton (#7) wires the hooks to these functions; they do nothing yet.
import type { HookInput, HookOutput, MemoryContext } from "./context.ts";
import type { Freeze } from "./freeze.ts";
import type { Outbox } from "./outbox.ts";

export interface Compaction {
  onCompacting(
    input: HookInput<"experimental.session.compacting">,
    output: HookOutput<"experimental.session.compacting">,
  ): Promise<void>;
}

export function makeCompaction(_ctx: MemoryContext, _outbox: Outbox, _freeze: Freeze): Compaction {
  return {
    async onCompacting() {},
  };
}
