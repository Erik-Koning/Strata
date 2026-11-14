// Capture and the durable outbox (task #8): every event goes to storage as "ob:<ulid>" (the ulid is its idempotency
// key), redacted before it's written, and is sent in batches to POST /api/memory/events, deleted only once the API
// acknowledged it, with backoff while it can't. Nothing here is on a turn's path: enqueue writes to disk and returns.
//
// The skeleton (#7) wires the hooks to these functions; they do nothing yet.
import type { MemoryEvent } from "@strata/contracts";
import type { HookInput, HookOutput, MemoryContext } from "./context.ts";

// What the plugin captures from OpenCode's event stream (the server plugin's `event` hook gets every bus event).
// Verified in @opencode-ai/sdk 1.19.5's Event union.
export const MSG_TYPES = [
  "message.updated",
  "message.part.updated",
  "session.created",
  "session.idle",
  "session.compacted",
  "session.error",
] as const;

export type Capture = Omit<MemoryEvent, "id" | "scope" | "ts">;

export interface Outbox {
  // Writes the event to storage and returns; never touches the network, never throws.
  enqueue(event: Capture): Promise<void>;
  // Sends what's waiting, in batches. Called on a timer, and on shutdown.
  flush(): Promise<void>;
  // The `event` hook: OpenCode's bus events (only MSG_TYPES are kept).
  onEvent(input: HookInput<"event">): Promise<void>;
  // The `chat.message` hook, first part: the user's prompt, as they typed it (before recall adds anything).
  onUserMessage(input: HookInput<"chat.message">, output: HookOutput<"chat.message">): Promise<void>;
  // The `tool.execute.after` hook: the tool's name and whether it worked, never its content.
  onToolAfter(input: HookInput<"tool.execute.after">, output: HookOutput<"tool.execute.after">): Promise<void>;
  dispose(): Promise<void>;
}

export function makeOutbox(_ctx: MemoryContext): Outbox {
  return {
    async enqueue() {},
    async flush() {},
    async onEvent() {},
    async onUserMessage() {},
    async onToolAfter() {},
    async dispose() {},
  };
}
