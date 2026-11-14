// The frozen block (task #9): long-term memory, fetched once per session and then the same bytes on every request,
// because the provider caches the conversation's prefix and one changed byte throws the cache away. Kept in storage as
// "fz:<sessionID>" ({ "block": "…" }, as the Claude Code client keeps it), so a restarted OpenCode sends exactly what
// was sent before. Follows clients/claude-code/src/freeze.ts.
//
//   first prompt   chat.message calls ensure(): a session with nothing kept and no history fetches (GET
//                  /api/memory/frozen, 800 ms), renders and keeps the block. A failed fetch freezes it empty.
//   history        a session that already has messages but nothing kept (one started before the plugin was on, or
//                  whose block was lost) freezes empty: a block now would put new bytes in front of a conversation
//                  already under way. So does one whose history can't be read.
//   each request   experimental.chat.system.transform pushes the kept block as the LAST system entry. Storage only:
//                  no network on that path, ever. An empty block pushes nothing.
//   compaction     refresh(): the one place the block is fetched again (the cache rebuilds there anyway). A failed
//                  fetch keeps the block it had.
//
// OpenCode calls experimental.chat.system.transform before every model request with { sessionID, model } and a fresh
// system array whose first entry is its own prompt; afterwards, when the array has more than two entries and the first
// is unchanged, it joins entries 2..n into one with "\n". A block pushed last therefore stays last, and stays
// byte-identical as long as what comes before it does. sessionID is missing when OpenCode generates an agent outside
// any session: then nothing is pushed.
import { MS } from "./api.ts";
import type { HookInput, HookOutput, MemoryContext } from "./context.ts";
import { renderFrozen } from "./render.ts";
import type { Store } from "./store.ts";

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

const key = (sessionID: string): string => `fz:${sessionID}`;

// The kept block, or null when this session has none yet (or what's kept can't be read). No network.
export function frozenBlock(store: Store, sessionID: string): string | null {
  const raw = store.get(key(sessionID));
  if (raw === null) return null;
  try {
    const { block } = JSON.parse(raw) as { block?: unknown };
    return typeof block === "string" ? block : null;
  } catch {
    return null;
  }
}

function keep(store: Store, sessionID: string, block: string): void {
  store.set(key(sessionID), JSON.stringify({ block }));
}

// Whether the session already has messages, from the local OpenCode server (never Strata). One message is enough to
// know, so a long session's whole history isn't loaded. Anything but a clear "no"
// (an error, a strange answer, no answer within the budget) counts as yes: freezing empty is the safe side.
async function hasHistory(ctx: MemoryContext, sessionID: string): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const timeout = new Promise<"timeout">((done) => {
      timer = setTimeout(() => done("timeout"), MS.frozen);
    });
    const answer = await Promise.race([
      ctx.client.session.messages({ path: { id: sessionID }, query: { limit: 1 } }),
      timeout,
    ]);
    if (answer === "timeout") return true;
    const { data, error } = answer as { data?: unknown; error?: unknown };
    return Boolean(error) || !Array.isArray(data) || data.length > 0;
  } catch {
    return true;
  } finally {
    clearTimeout(timer);
  }
}

// The rendered block, or null when the API couldn't answer.
async function fetchBlock(ctx: MemoryContext, sessionID: string): Promise<string | null> {
  const memories = await ctx.api.frozen({ sessionID, project: ctx.config.project }, MS.frozen);
  return memories === null ? null : renderFrozen(memories);
}

export function makeFreeze(ctx: MemoryContext): Freeze {
  const { store } = ctx;
  // One fetch per session at a time: two prompts racing at the start of a session must not freeze two blocks.
  const pending = new Map<string, Promise<void>>();
  const once = (sessionID: string, work: () => Promise<void>): Promise<void> => {
    const running = pending.get(sessionID);
    if (running) return running;
    const started = work().finally(() => pending.delete(sessionID));
    pending.set(sessionID, started);
    return started;
  };

  return {
    ensure(sessionID) {
      if (!sessionID || frozenBlock(store, sessionID) !== null) return Promise.resolve();
      return once(sessionID, async () => {
        if (frozenBlock(store, sessionID) !== null) return;
        if (await hasHistory(ctx, sessionID)) {
          ctx.log("info", "this session already has history; its frozen block stays empty", { sessionID });
          return keep(store, sessionID, "");
        }
        keep(store, sessionID, (await fetchBlock(ctx, sessionID)) ?? "");
      });
    },
    async refresh(sessionID) {
      if (!sessionID) return;
      await pending.get(sessionID)?.catch(() => undefined);
      const fresh = await fetchBlock(ctx, sessionID);
      if (fresh !== null) keep(store, sessionID, fresh);
      else if (frozenBlock(store, sessionID) === null) keep(store, sessionID, "");
    },
    async onSystem(input, output) {
      if (!input.sessionID) return;
      const block = frozenBlock(store, input.sessionID);
      if (block) output.system.push(block);
    },
  };
}
