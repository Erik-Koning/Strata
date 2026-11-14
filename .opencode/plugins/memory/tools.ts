// The memory tools (task #12): memory_search, memory_save and memory_forget, each one API call.
//
// A server plugin registers tools as its hooks' `tool` map: name -> tool({ description, args, execute }). args is a
// zod raw shape built with tool.schema (the plugin package's own zod); execute(args, context) gets
// { sessionID, messageID, agent, directory, worktree, abort, metadata(), ask() } and returns a string, or
// { title?, output, metadata?, attachments? }. The tool list is fixed when the plugin loads: never changed mid-session.
//
// The skeleton (#7) registers none yet.
import type { ToolDefinition } from "@opencode-ai/plugin";
import type { MemoryContext } from "./context.ts";

export function makeTools(_ctx: MemoryContext): Record<string, ToolDefinition> {
  return {};
}
