// Strata for OpenCode: a thin server plugin. It captures the session, sends it to the Strata API, and puts recalled
// memory in front of the model without changing a byte OpenCode has already sent. Only the API touches MongoDB.
//
// OpenCode loads it from .opencode/opencode.json ("plugin": ["./plugins/memory"]): a path plugin's folder, whose
// package.json names this file as its "./server" entry. OpenCode reads the default export, an object with an id and a
// server(input, options) that returns the hooks. (The plugin package's V2 define({ id, setup }) has no session, tool
// or event hooks in 1.19.5, so this is the API that can do the job. docs/architecture.md has the whole mapping.)
//
// This file only registers. Each hook calls into its own module, and every call goes through `guarded`, so a bug in
// one of them can never stop a session: the hook logs and returns as if the plugin weren't there.
import type { Hooks, Plugin, PluginInput, PluginModule, PluginOptions } from "@opencode-ai/plugin";
import { type ApiFailure, makeApi } from "./api.ts";
import { makeCompaction } from "./compaction.ts";
import { loadConfig } from "./config.ts";
import type { Log, MemoryContext } from "./context.ts";
import { makeFreeze } from "./freeze.ts";
import { makeOutbox } from "./outbox.ts";
import { makeRecall } from "./recall.ts";
import { openStore } from "./store.ts";
import { makeTools } from "./tools.ts";

export const ID = "strata-memory";
// How often the outbox sends what's waiting.
export const FLUSH_MS = 5000;

type Env = Record<string, string | undefined>;

// OpenCode's own log (the local server, through its client). Never the token, never a prompt's content.
function makeLog(client: PluginInput["client"]): Log {
  return (level, message, extra) => {
    try {
      void client.app.log({ body: { service: ID, level, message, extra } }).catch(() => undefined);
    } catch {
      // Logging is best effort.
    }
  };
}

// Runs a hook's handler and swallows whatever it throws: the session must go on.
function guarded<Args extends unknown[]>(
  log: Log,
  name: string,
  handler: (...args: Args) => Promise<void>,
): (...args: Args) => Promise<void> {
  return async (...args) => {
    try {
      await handler(...args);
    } catch (error) {
      logFailure(log, name, error);
    }
  };
}

function logFailure(log: Log, name: string, error: unknown): void {
  log("error", `${name} failed; the session goes on without memory`, {
    error: error instanceof Error ? error.message : String(error),
  });
}

// The server, with the environment it reads made explicit so the tests can hand it their own.
// `timing` lets the tests run the flush timer faster than OpenCode would.
export function makeServer(env: Env = process.env, timing: { flushMs?: number } = {}): Plugin {
  return async (input: PluginInput, options?: PluginOptions): Promise<Hooks> => {
    const log = makeLog(input.client);
    const config = loadConfig(env, input.worktree || input.directory, options ?? {});
    if (!config) {
      log(
        "info",
        "MEMORY_API_URL or MEMORY_API_TOKEN isn't set, or the address isn't https (or http to this machine); Strata stays off",
      );
      return {};
    }
    // The outbox needs to know why a send failed (refused, or down); it's made after the API, so it's told through this.
    let onFailure: (failure: ApiFailure) => void = () => undefined;
    const api = makeApi(config, {
      onFailure: (failure) => {
        log("warn", `Strata API ${failure.path}: ${failure.message}`, { status: failure.status });
        onFailure(failure);
      },
    });
    const ctx: MemoryContext = { config, api, store: openStore(config.home), client: input.client, log };

    const outbox = makeOutbox(ctx);
    onFailure = (failure) => outbox.onApiFailure(failure);
    const freeze = makeFreeze(ctx);
    const recall = makeRecall(ctx, freeze);
    const compaction = makeCompaction(ctx, outbox, freeze);

    // The flush runs on its own timer, never inside a hook, so no turn waits on it. unref: it never keeps OpenCode up.
    const timer = setInterval(() => void outbox.flush().catch(() => undefined), timing.flushMs ?? FLUSH_MS);
    timer.unref?.();

    return {
      event: guarded(log, "event", (event) => outbox.onEvent(event)),
      "chat.message": guarded(log, "chat.message", async (hookInput, output) => {
        // Capture first, so what's stored is what the user typed, before recall adds its part. Its own catch: a
        // capture error must not skip the frozen block, or the session would go on without memory for good.
        try {
          await outbox.onUserMessage(hookInput, output);
        } catch (error) {
          logFailure(log, "capture", error);
        }
        // Then, side by side so a first prompt waits one budget (800 ms) and not two: the frozen block, before this
        // prompt's first model request (the system hook only reads what's kept), and this prompt's recall.
        // allSettled: the hook returns only once both are done, so neither touches the parts after OpenCode saves them.
        const settled = await Promise.allSettled([
          freeze.ensure(hookInput.sessionID),
          recall.onUserMessage(hookInput, output),
        ]);
        for (const result of settled) if (result.status === "rejected") throw result.reason;
      }),
      "experimental.chat.system.transform": guarded(log, "system", (hookInput, output) =>
        freeze.onSystem(hookInput, output),
      ),
      "experimental.session.compacting": guarded(log, "compacting", (hookInput, output) =>
        compaction.onCompacting(hookInput, output),
      ),
      "tool.execute.after": guarded(log, "tool.execute.after", (hookInput, output) =>
        outbox.onToolAfter(hookInput, output),
      ),
      tool: makeTools(ctx),
      dispose: guarded(log, "dispose", async () => {
        clearInterval(timer);
        // The last flush, with a deadline (outbox.ts); what's left is sent at the next start.
        await outbox.dispose();
      }),
    };
  };
}

const plugin: PluginModule = { id: ID, server: makeServer() };
export default plugin;
