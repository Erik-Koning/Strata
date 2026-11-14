// The frozen block (task #9): fetched once per session (GET /api/memory/frozen, 800 ms; on failure, or when the session
// already has history, frozen empty), kept in storage as "fz:<sessionID>", and pushed as the LAST system entry with the
// same bytes on every request. The system hook reads storage only: no network on that path, ever.
//
// OpenCode calls experimental.chat.system.transform before every model request with { sessionID, model } and the
// system array; after it, when the array has more than two entries and the first is unchanged, OpenCode joins
// entries 2..n into one with "\n". A block pushed last therefore stays last, and stays byte-identical as long as
// what comes before it does. sessionID is missing when OpenCode generates an agent outside any session: push nothing.
//
// The skeleton (#7) wires the hooks to these functions; they do nothing yet.
import type { HookInput, HookOutput, MemoryContext } from "./context.ts";

export interface Freeze {
  // Fetches and stores the session's block if it has none yet. The one place this module touches the network.
  ensure(sessionID: string): Promise<void>;
  // Fetches again and replaces the stored block: only ever called from the compaction hook, where the cache rebuilds.
  refresh(sessionID: string): Promise<void>;
  // The experimental.chat.system.transform hook: appends the stored block, if any. Storage only.
  onSystem(
    input: HookInput<"experimental.chat.system.transform">,
    output: HookOutput<"experimental.chat.system.transform">,
  ): Promise<void>;
}

export function makeFreeze(_ctx: MemoryContext): Freeze {
  return {
    async ensure() {},
    async refresh() {},
    async onSystem() {},
  };
}
