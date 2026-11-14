// Capture and the durable outbox. Every event goes to storage as "ob:<ulid>" (the ulid is its id and its idempotency
// key), redacted before it's written, and is sent in batches to POST /api/memory/events by a flusher that deletes only
// what the API acknowledged (a 202), and backs off while it can't (1 s, 2 s, 4 s … up to 5 min). The API keeps each id
// once, so an event sent twice (the flusher stopped after sending and before deleting) is still stored once.
//
// Nothing here is on a turn's path: enqueue writes one small file and returns; the flush runs on index.ts's timer, after
// a session goes idle (not awaited), and on shutdown (with a deadline). One flusher at a time: in this process by a
// promise, across processes (two OpenCodes in one project share the folder) by a lock file, as the Claude Code client
// does (clients/claude-code/src/outbox.ts, the reference for this behaviour).
//
// What's captured, and never more:
// - the user's prompt, from chat.message, as typed (recall's synthetic part isn't there yet): kind "prompt", role user.
//   Only this is the user's own turn, and only it can become an active memory without a person's action.
// - Claude's (the model's) replies, from the event stream: the text parts of an assistant message, once, when it
//   completes. A compaction's summary message is kind "event" (compact_summary), as in the Claude Code client.
// - tools: the name and whether it worked, never the arguments or the output. tool.execute.after runs only when a tool
//   succeeded; a failed one shows as a tool part in state "error" on the event stream.
// - sessions: created, compacted, and an error's name (never its message, which can quote the conversation).
import { closeSync, mkdirSync, openSync, rmSync, statSync, utimesSync } from "node:fs";
import { join } from "node:path";
import { MemoryEvent } from "@strata/contracts";
import { redactDeep } from "@strata/contracts/redact";
import { type ApiFailure, MS } from "./api.ts";
import type { HookInput, HookOutput, MemoryContext } from "./context.ts";
import { ulid } from "./ulid.ts";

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

export const OUTBOX = "ob:";
export const DEAD = "dead:";
const BACKOFF = "bo:state";
export const BATCH = 100;
const STALE_LOCK_MS = 60_000;
export const MAX_BACKOFF_MS = 5 * 60_000;
// How long shutdown waits for the last flush, at most.
export const DISPOSE_MS = 3000;
// The API's answers that mean "this batch is wrong", not "I'm down": the batch is split and the bad event set aside.
const REFUSED = new Set([400, 413, 422]);
// How many messages' text the plugin holds while they stream (an assistant message is sent once it completes).
const OPEN_MESSAGES = 200;

export type Capture = Omit<MemoryEvent, "id" | "scope" | "ts">;

export interface FlushResult {
  sent: number;
  // Events the API refused as malformed (or that can't be read), set aside under "dead:" so they never block the rest.
  dead: number;
  left: number;
  skipped?: "locked" | "backoff";
  error?: string;
}

export interface FlushOptions {
  // Send even while backing off (shutdown).
  force?: boolean;
  // Stop starting new batches after this many milliseconds; each call's own limit shrinks to what's left.
  deadlineMs?: number;
  now?: number;
}

export interface Outbox {
  // Writes the event to storage, redacted, and returns its id (null if it couldn't be kept); never touches the network,
  // never throws.
  enqueue(event: Capture, now?: number): string | null;
  // Sends what's waiting, in batches. Called on a timer, after a session goes idle, and on shutdown.
  flush(options?: FlushOptions): Promise<FlushResult>;
  pending(): number;
  // index.ts hands the API's failures for /api/memory/events here, so a refused batch is told from an API that's down.
  onApiFailure(failure: ApiFailure): void;
  // The `event` hook: OpenCode's bus events (only MSG_TYPES are kept).
  onEvent(input: HookInput<"event">): Promise<void>;
  // The `chat.message` hook, first part: the user's prompt, as they typed it (before recall adds anything).
  onUserMessage(input: HookInput<"chat.message">, output: HookOutput<"chat.message">): Promise<void>;
  // The `tool.execute.after` hook: the tool's name and whether it worked, never its content.
  onToolAfter(input: HookInput<"tool.execute.after">, output: HookOutput<"tool.execute.after">): Promise<void>;
  dispose(): Promise<void>;
}

interface Backoff {
  failures: number;
  nextAt: number;
}

type Loose = Record<string, unknown> | undefined;
const text = (value: unknown): string => (typeof value === "string" ? value : "");
const record = (value: unknown): Loose =>
  value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;

// A Map that forgets its oldest entries past a size, so a long session can't grow the plugin's memory without end.
function remember<K, V>(map: Map<K, V>, key: K, value: V, max: number): void {
  map.delete(key);
  map.set(key, value);
  while (map.size > max) {
    const oldest = map.keys().next();
    if (oldest.done) break;
    map.delete(oldest.value);
  }
}

// Waits for the promise, or for ms, whichever is first; never keeps the process up.
async function within(promise: Promise<unknown>, ms: number): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const elapsed = new Promise<void>((resolve) => {
    timer = setTimeout(resolve, Math.max(0, ms));
    timer.unref?.();
  });
  try {
    await Promise.race([
      promise.then(
        () => undefined,
        () => undefined,
      ),
      elapsed,
    ]);
  } finally {
    clearTimeout(timer);
  }
}

function takeLock(dir: string, now: number): (() => void) | null {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const lock = join(dir, "flush.lock");
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      closeSync(openSync(lock, "wx", 0o600));
      return () => rmSync(lock, { force: true });
    } catch {
      try {
        // A lock older than a minute is a flusher that died: take it over.
        if (now - statSync(lock).mtimeMs > STALE_LOCK_MS) rmSync(lock, { force: true });
        else return null;
      } catch {
        // Gone between the two calls: try again.
      }
    }
  }
  return null;
}

function touch(dir: string): void {
  try {
    const now = new Date();
    utimesSync(join(dir, "flush.lock"), now, now);
  } catch {
    // The lock is ours; a failed touch only risks another flusher taking it after a minute.
  }
}

export function makeOutbox(ctx: MemoryContext): Outbox {
  const { store, config, api, log } = ctx;
  const home = config.home;

  // The status of the last failed /api/memory/events call (index.ts reports it), read right after a call returns null.
  let lastStatus: number | null = null;
  let running: Promise<FlushResult> | null = null;
  // Unreadable outbox entries already reported: each is warned about once per process, not on every tick.
  const reported = new Set<string>();

  // Streaming text of messages not yet complete: messageID → (partID → text). User messages' ids are kept so their
  // parts (captured from chat.message already) are never taken for the model's.
  const open = new Map<string, Map<string, string>>();
  const users = new Map<string, true>();
  const done = new Map<string, true>();
  // Tool calls already captured (by callID), so a call is one event whichever way it's seen.
  const calls = new Map<string, true>();

  const pending = (): number => store.keys(OUTBOX).length;

  function enqueue(event: Capture, now: number = Date.now()): string | null {
    try {
      const id = ulid(now);
      const parsed = MemoryEvent.safeParse({
        id,
        sessionID: event.sessionID,
        scope: { project: config.project },
        kind: event.kind,
        payload: redactDeep(event.payload),
        ts: new Date(now).toISOString(),
      });
      if (!parsed.success) {
        log("warn", "an event didn't fit the contract and wasn't kept", { kind: event.kind });
        return null;
      }
      store.set(`${OUTBOX}${id}`, JSON.stringify(parsed.data));
      return id;
    } catch (error) {
      log("warn", "couldn't write an event to the outbox", {
        error: error instanceof Error ? error.message : String(error),
      });
      return null;
    }
  }

  function readBackoff(): Backoff {
    try {
      const parsed = JSON.parse(store.get(BACKOFF) ?? "") as Backoff;
      return { failures: Number(parsed.failures) || 0, nextAt: Number(parsed.nextAt) || 0 };
    } catch {
      return { failures: 0, nextAt: 0 };
    }
  }

  // Sends a batch. "sent": acknowledged; "refused": the API won't take it as it is; "down": try again later.
  async function send(events: MemoryEvent[], ms: number): Promise<"sent" | "refused" | "down"> {
    lastStatus = null;
    const answer = await api.events(events, ms);
    if (answer) return "sent";
    return lastStatus !== null && REFUSED.has(lastStatus) ? "refused" : "down";
  }

  function setAside(key: string, raw: string): void {
    store.set(`${DEAD}${key.slice(OUTBOX.length)}`, raw);
    store.delete(key);
  }

  async function run(options: FlushOptions): Promise<FlushResult> {
    const now = options.now ?? Date.now();
    const backoff = readBackoff();
    if (!options.force && backoff.nextAt > now) return { sent: 0, dead: 0, left: pending(), skipped: "backoff" };
    if (!store.keys(OUTBOX).length) {
      if (backoff.failures) store.delete(BACKOFF);
      return { sent: 0, dead: 0, left: 0 };
    }
    const release = takeLock(home, now);
    if (!release) return { sent: 0, dead: 0, left: pending(), skipped: "locked" };
    const started = Date.now();
    const budget = (): number =>
      options.deadlineMs === undefined
        ? Number.POSITIVE_INFINITY
        : Math.max(0, options.deadlineMs - (Date.now() - started));
    let sent = 0;
    let dead = 0;
    let error: string | undefined;
    // Entries listed but not readable (a folder, a file without read permission): there's nothing to set aside, so they're
    // passed over for the rest of this flush and stay where they are. Without this the loop would pick them again forever.
    const unreadable = new Set<string>();
    try {
      while (budget() > 0) {
        const keys = store
          .keys(OUTBOX)
          .filter((key) => !unreadable.has(key))
          .slice(0, BATCH);
        if (!keys.length) break;
        const batch: { key: string; raw: string; event: MemoryEvent }[] = [];
        for (const key of keys) {
          const raw = store.get(key);
          if (raw === null) {
            unreadable.add(key);
            continue;
          }
          let event: MemoryEvent | null = null;
          try {
            const parsed = MemoryEvent.safeParse(JSON.parse(raw));
            if (parsed.success) event = parsed.data;
          } catch {
            event = null;
          }
          if (event) batch.push({ key, raw, event });
          else {
            setAside(key, raw);
            dead++;
          }
        }
        if (!batch.length) continue;
        const ms = (): number => Math.max(1, Math.min(MS.events, budget()));
        const outcome = await send(
          batch.map((b) => b.event),
          ms(),
        );
        if (outcome === "down") {
          error = "the API didn't acknowledge the batch";
          break;
        }
        if (outcome === "sent") {
          for (const { key } of batch) store.delete(key);
          sent += batch.length;
        } else {
          // One of them is bad: send them one by one, and set aside each the API refuses.
          for (const { key, raw, event } of batch) {
            const single = budget() > 0 ? await send([event], ms()) : "down";
            if (single === "down") {
              error = "the API didn't acknowledge an event";
              break;
            }
            if (single === "sent") {
              store.delete(key);
              sent++;
            } else {
              setAside(key, raw);
              dead++;
            }
          }
          if (error) break;
        }
        touch(home);
      }
    } catch (thrown) {
      error = thrown instanceof Error ? thrown.message : String(thrown);
    } finally {
      release();
    }
    if (error) {
      const failures = backoff.failures + 1;
      const wait = Math.min(1000 * 2 ** (failures - 1), MAX_BACKOFF_MS);
      try {
        store.set(BACKOFF, JSON.stringify({ failures, nextAt: Date.now() + wait }));
      } catch {
        // Without the backoff file the next tick simply tries again.
      }
      return { sent, dead, left: pending(), error };
    }
    store.delete(BACKOFF);
    if (dead) log("warn", `set aside ${dead} event(s) the API refused`, { dead });
    const news = [...unreadable].filter((key) => !reported.has(key));
    for (const key of news) reported.add(key);
    if (news.length)
      log("warn", `passed over ${news.length} outbox entr(ies) that can't be read`, {
        unreadable: news.length,
      });
    return { sent, dead, left: pending() };
  }

  function flush(options: FlushOptions = {}): Promise<FlushResult> {
    if (running) return running;
    const current = run(options)
      .catch(
        (thrown): FlushResult => ({
          sent: 0,
          dead: 0,
          left: pending(),
          error: thrown instanceof Error ? thrown.message : String(thrown),
        }),
      )
      .finally(() => {
        if (running === current) running = null;
      });
    running = current;
    return current;
  }

  function captureMessage(info: Record<string, unknown>): void {
    const id = text(info.id);
    const sessionID = text(info.sessionID);
    if (!id || !sessionID) return;
    if (info.role === "user") {
      remember(users, id, true, OPEN_MESSAGES);
      open.delete(id);
      return;
    }
    if (info.role !== "assistant" || done.has(id)) return;
    // Only once it's complete: before that, the text is still streaming in.
    if (!record(info.time)?.completed) return;
    remember(done, id, true, OPEN_MESSAGES);
    const parts = open.get(id);
    open.delete(id);
    const body = parts
      ? [...parts.entries()]
          .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
          .map(([, t]) => t)
          .filter((t) => t.trim())
          .join("\n")
      : "";
    if (!body.trim()) return;
    if (info.summary === true) enqueue({ sessionID, kind: "event", payload: { type: "compact_summary", text: body } });
    else enqueue({ sessionID, kind: "assistant", payload: { role: "assistant", text: body, messageID: id } });
  }

  function capturePart(part: Record<string, unknown>): void {
    const messageID = text(part.messageID);
    const sessionID = text(part.sessionID);
    if (!messageID || !sessionID) return;
    if (part.type === "text") {
      // Synthetic text (recall's part, OpenCode's own reminders) and ignored text were never the model's words.
      if (part.synthetic === true || part.ignored === true) return;
      if (users.has(messageID) || done.has(messageID)) return;
      const id = text(part.id);
      if (!id) return;
      let parts = open.get(messageID);
      if (!parts) {
        parts = new Map();
        remember(open, messageID, parts, OPEN_MESSAGES);
      }
      parts.set(id, text(part.text));
      return;
    }
    if (part.type === "tool") {
      const callID = text(part.callID);
      const state = record(part.state);
      if (!callID || state?.status !== "error" || calls.has(callID)) return;
      remember(calls, callID, true, OPEN_MESSAGES * 10);
      enqueue({ sessionID, kind: "tool", payload: { tool: text(part.tool) || "unknown", status: "error", callID } });
    }
  }

  return {
    enqueue,
    flush,
    pending,
    onApiFailure(failure) {
      if (failure.path === "/api/memory/events") lastStatus = failure.status;
    },
    async onEvent({ event }) {
      const type = (event as { type?: unknown }).type;
      if (!MSG_TYPES.includes(type as (typeof MSG_TYPES)[number])) return;
      const properties = record((event as { properties?: unknown }).properties) ?? {};
      switch (type) {
        case "message.updated": {
          const info = record(properties.info);
          if (info) captureMessage(info);
          return;
        }
        case "message.part.updated": {
          const part = record(properties.part);
          if (part) capturePart(part);
          return;
        }
        case "session.created": {
          const info = record(properties.info);
          const sessionID = text(info?.id);
          if (!sessionID) return;
          const parentID = text(info?.parentID);
          enqueue({ sessionID, kind: "session", payload: { event: "start", ...(parentID ? { parentID } : {}) } });
          return;
        }
        case "session.compacted": {
          const sessionID = text(properties.sessionID);
          if (sessionID) enqueue({ sessionID, kind: "session", payload: { event: "compacted" } });
          return;
        }
        case "session.error": {
          const sessionID = text(properties.sessionID);
          const name = text(record(properties.error)?.name) || "unknown";
          if (sessionID) enqueue({ sessionID, kind: "session", payload: { event: "error", error: name } });
          return;
        }
        case "session.idle":
          // The turn is over: send what it made now rather than at the next tick. Not awaited, so it can't hold
          // anything up.
          void flush();
          return;
      }
    },
    async onUserMessage(input, output) {
      remember(users, input.messageID ?? output.message.id, true, OPEN_MESSAGES);
      const typed = output.parts
        .filter((p) => p.type === "text" && !p.synthetic && !p.ignored)
        .map((p) => (p.type === "text" ? p.text : ""))
        .join("\n");
      if (!typed.trim()) return;
      enqueue({
        sessionID: input.sessionID,
        kind: "prompt",
        payload: { role: "user", text: typed, messageID: input.messageID ?? output.message.id },
      });
    },
    async onToolAfter(input) {
      // Only the name and the outcome: the arguments and the output (files, commands, their results) stay here.
      if (calls.has(input.callID)) return;
      remember(calls, input.callID, true, OPEN_MESSAGES * 10);
      enqueue({
        sessionID: input.sessionID,
        kind: "tool",
        payload: { tool: input.tool, status: "ok", callID: input.callID },
      });
    },
    async dispose() {
      // Shutdown: give a flush already under way the chance to finish, then send the rest once more, backoff or not; all
      // of it within DISPOSE_MS, whatever the API does. A flush still running at the deadline is left to stop with the
      // process: it deletes only what was acknowledged, so what's unsent stays on disk for the next start.
      const started = Date.now();
      const left = (): number => DISPOSE_MS - (Date.now() - started);
      if (running) await within(running, left());
      if (running || left() <= 0) return;
      await within(flush({ force: true, deadlineMs: left() }), left());
    },
  };
}
