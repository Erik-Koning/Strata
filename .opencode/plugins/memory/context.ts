// What every part of the plugin is handed: the settings, the API, the storage, OpenCode's own client (for reading a
// session's messages; it talks to the local OpenCode server, never to Strata) and a logger. index.ts makes one per
// plugin instance; the hook modules (outbox, freeze, recall, compaction, tools) each take it and return their handlers.
import type { Hooks, PluginInput } from "@opencode-ai/plugin";
import type { Api } from "./api.ts";
import type { Config } from "./config.ts";
import type { Store } from "./store.ts";

export type Log = (
  level: "debug" | "info" | "warn" | "error",
  message: string,
  extra?: Record<string, unknown>,
) => void;

export interface MemoryContext {
  config: Config;
  api: Api;
  store: Store;
  client: PluginInput["client"];
  log: Log;
}

// The handler types, straight from the plugin package, so a module can't drift from what OpenCode calls.
// (Only the hooks that are functions: `tool`, `auth` and `provider` are maps.)
type HookName = {
  [Name in keyof Hooks]-?: NonNullable<Hooks[Name]> extends (...args: never[]) => unknown ? Name : never;
}[keyof Hooks];
export type Hook<Name extends HookName> = Extract<NonNullable<Hooks[Name]>, (...args: never[]) => unknown>;
export type HookInput<Name extends HookName> = Parameters<Hook<Name>>[0];
export type HookOutput<Name extends HookName> = Parameters<Hook<Name>>[1];
