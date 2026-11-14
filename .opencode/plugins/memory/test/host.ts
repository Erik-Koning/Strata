// A fake OpenCode host: it loads the plugin the way OpenCode 1.19.5 does and drives its hooks the way OpenCode's own
// code calls them, so the plugin's behaviour (and the acceptance tests) can be proven without running OpenCode.
//
// What it copies from OpenCode's source (the 1.19.5 binary's bundled code):
// - loading: the default export must be an object with an id and a server() function, and no tui();
// - a prompt: chat.message(input, { message, parts }) before the message is saved; whatever the hook leaves in parts
//   is what's saved and sent from then on;
// - each model request: experimental.chat.system.transform({ sessionID, model }, { system }) on a fresh array whose
//   first entry is OpenCode's own prompt; afterwards, when there are more than two entries and the first is
//   unchanged, entries 2..n are joined with "\n" into one;
// - tools: tool.execute.after({ tool, sessionID, callID, args }, { title, output, metadata });
// - compaction: experimental.session.compacting({ sessionID }, { context: [], prompt: undefined });
// - events: event({ event }) for every bus event;
// - shutdown: dispose().
import { randomBytes } from "node:crypto";
import type { Hooks, PluginInput, PluginModule, PluginOptions } from "@opencode-ai/plugin";

// OpenCode's base system prompt: stands in for the bytes before the plugin's.
export const BASE_SYSTEM = "You are OpenCode, the best coding agent on the planet.";

type Env = Record<string, string | undefined>;
type TextPart = { id: string; sessionID: string; messageID: string; type: "text"; text: string; synthetic?: boolean };
type Part = TextPart | ({ id: string; type: string } & Record<string, unknown>);
interface StoredMessage {
  info: { id: string; sessionID: string; role: "user" | "assistant"; time: { created: number } };
  parts: Part[];
}

export interface ModelRequest {
  sessionID: string;
  system: string[];
  // Every message's parts as the model gets them: what was saved, in order.
  messages: StoredMessage[];
}

export interface LogLine {
  level: string;
  message: string;
  extra?: Record<string, unknown>;
}

// OpenCode's ids: a prefix, then 12 hex digits of (milliseconds * 4096 + a counter), then 14 random characters, so ids
// made later sort after.
let lastMs = 0;
let counter = 0;
export function opencodeId(prefix: "msg" | "prt" | "ses" | "call"): string {
  const now = Date.now();
  if (now !== lastMs) {
    lastMs = now;
    counter = 0;
  }
  counter++;
  const n = BigInt(now) * 4096n + BigInt(counter);
  const hex = n.toString(16).padStart(12, "0").slice(-12);
  const alphabet = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz";
  const tail = Array.from(randomBytes(14), (b) => alphabet[b % 62]).join("");
  return `${prefix}_${hex}${tail}`;
}

// What OpenCode checks before it calls a server plugin (its loader's "strict" mode).
export function checkModule(mod: { default?: unknown }): PluginModule {
  const value = mod.default;
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new TypeError("Plugin must default export an object with server()");
  const plugin = value as Record<string, unknown>;
  if (typeof plugin.server !== "function") throw new TypeError("Plugin must default export an object with server()");
  if ("tui" in plugin) throw new TypeError("Plugin must default export either server() or tui(), not both");
  if (typeof plugin.id !== "string" || !plugin.id.trim()) throw new TypeError("Path plugin must export id");
  return plugin as unknown as PluginModule;
}

export interface FakeHost {
  hooks: Hooks;
  logs: LogLine[];
  requests: ModelRequest[];
  sessions: Map<string, StoredMessage[]>;
  // The user sends a message: chat.message, then the save, then one model request.
  prompt(sessionID: string, text: string): Promise<{ parts: Part[]; request: ModelRequest }>;
  // Another model request in the same session without a new user message (a tool loop's next step).
  request(sessionID: string): Promise<ModelRequest>;
  tool(sessionID: string, tool: string, args: unknown, result?: { title: string; output: string }): Promise<void>;
  compact(sessionID: string): Promise<{ context: string[]; prompt?: string }>;
  emit(event: { type: string; properties: Record<string, unknown> }): Promise<void>;
  dispose(): Promise<void>;
}

export interface HostOptions {
  // The plugin's server() for this environment; by default the module's own, which reads process.env.
  server?: PluginModule["server"];
  env?: Env;
  options?: PluginOptions;
  worktree?: string;
  // Messages already in a session before the plugin sees it (a resumed session).
  history?: Map<string, StoredMessage[]>;
}

export async function startHost(mod: { default?: unknown }, opts: HostOptions = {}): Promise<FakeHost> {
  const plugin = checkModule(mod);
  const logs: LogLine[] = [];
  const requests: ModelRequest[] = [];
  const sessions = opts.history ?? new Map<string, StoredMessage[]>();
  const worktree = opts.worktree ?? process.cwd();

  const client = {
    app: {
      log: async ({ body }: { body: LogLine & { service: string } }) => {
        logs.push({ level: body.level, message: body.message, extra: body.extra });
        return { data: true };
      },
    },
    session: {
      messages: async ({ path }: { path: { id: string } }) => ({ data: sessions.get(path.id) ?? [] }),
    },
  };
  const input = {
    client: client as unknown as PluginInput["client"],
    project: { id: "project", worktree, time: { created: 0 } },
    directory: worktree,
    worktree,
    experimental_workspace: { register: () => undefined },
    serverUrl: new URL("http://127.0.0.1:4096"),
    $: (() => {
      throw new Error("the fake host has no shell");
    }) as unknown as PluginInput["$"],
  } satisfies PluginInput;

  const server = opts.server ?? plugin.server;
  const hooks = await server(input, opts.options);
  const messagesOf = (sessionID: string): StoredMessage[] => {
    let list = sessions.get(sessionID);
    if (!list) {
      list = [];
      sessions.set(sessionID, list);
    }
    return list;
  };

  async function request(sessionID: string): Promise<ModelRequest> {
    const system = [BASE_SYSTEM];
    const first = BASE_SYSTEM;
    await hooks["experimental.chat.system.transform"]?.(
      { sessionID, model: {} as Parameters<NonNullable<Hooks["experimental.chat.system.transform"]>>[0]["model"] },
      { system },
    );
    if (system.length > 2 && system[0] === first) {
      const rest = system.slice(1);
      system.length = 0;
      system.push(first, rest.join("\n"));
    }
    const sent: ModelRequest = { sessionID, system: [...system], messages: structuredClone(messagesOf(sessionID)) };
    requests.push(sent);
    return sent;
  }

  return {
    hooks,
    logs,
    requests,
    sessions,
    async prompt(sessionID, text) {
      const messageID = opencodeId("msg");
      const message = { id: messageID, sessionID, role: "user" as const, time: { created: Date.now() } };
      const parts: Part[] = [{ id: opencodeId("prt"), sessionID, messageID, type: "text", text }];
      await hooks["chat.message"]?.(
        { sessionID, agent: "build", model: { providerID: "stub", modelID: "stub" }, messageID },
        { message: message as never, parts: parts as never },
      );
      messagesOf(sessionID).push({ info: message, parts: structuredClone(parts) });
      return { parts, request: await request(sessionID) };
    },
    request,
    async tool(sessionID, tool, args, result = { title: tool, output: "ok" }) {
      await hooks["tool.execute.after"]?.(
        { tool, sessionID, callID: opencodeId("call"), args },
        { ...result, metadata: {} },
      );
    },
    async compact(sessionID) {
      const output: { context: string[]; prompt?: string } = { context: [], prompt: undefined };
      await hooks["experimental.session.compacting"]?.({ sessionID }, output);
      return output;
    },
    async emit(event) {
      await hooks.event?.({ event: event as never });
    },
    async dispose() {
      await hooks.dispose?.();
    },
  };
}
