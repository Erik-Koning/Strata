// The durable outbox and capture: what's written, when it's sent, and that each event reaches the API exactly once.
import { copyFileSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { MemoryEvent } from "@strata/contracts";
import { afterEach, describe, expect, it, vi } from "vitest";
import { type ApiFailure, makeApi } from "../api.ts";
import type { Config } from "../config.ts";
import type { MemoryContext } from "../context.ts";
import * as mod from "../index.ts";
import { DEAD, DISPOSE_MS, makeOutbox, OUTBOX, type Outbox } from "../outbox.ts";
import { openStore } from "../store.ts";
import { duplicates, type FakeApi, freePort, startFakeApi, TOKEN } from "./fake-api.ts";
import { startHost } from "./host.ts";

const PROJECT = "github.com/acme/app";
// Made-up secrets in the shape the redactor knows, built here so no file holds one.
const FAKE_GITHUB_TOKEN = ["ghp", "_", "abcdefghijklmnopqrstuvwxyz0123456789"].join("");
const FAKE_ANTHROPIC_KEY = ["sk", "-ant-api03-", "abcdefghijklmnopqrstuvwx"].join("");
const tempHome = () => mkdtempSync(join(tmpdir(), "strata-oc-outbox-"));

let fake: FakeApi | null = null;
afterEach(async () => {
  await fake?.close();
  fake = null;
});

// An outbox as index.ts makes one: the API's failures for /api/memory/events are handed back to it.
function outboxFor(
  url: string,
  home = tempHome(),
  log: MemoryContext["log"] = () => undefined,
): { outbox: Outbox; ctx: MemoryContext; failures: ApiFailure[] } {
  const config: Config = { apiUrl: url, token: TOKEN, home, project: PROJECT };
  const failures: ApiFailure[] = [];
  let outbox: Outbox | null = null;
  const api = makeApi(config, {
    onFailure: (f) => {
      failures.push(f);
      outbox?.onApiFailure(f);
    },
  });
  const ctx: MemoryContext = {
    config,
    api,
    store: openStore(home),
    client: {} as MemoryContext["client"],
    log,
  };
  outbox = makeOutbox(ctx);
  return { outbox, ctx, failures };
}

const prompt = (n: number) => ({
  sessionID: "ses_1",
  kind: "prompt" as const,
  payload: { role: "user", text: `m ${n}` },
});
const stored = (ctx: MemoryContext): MemoryEvent[] =>
  ctx.store.keys(OUTBOX).map((k) => JSON.parse(ctx.store.get(k) ?? "") as MemoryEvent);

describe("enqueue", () => {
  it("redacts before anything reaches the disk, and writes only the plugin's own files", () => {
    const { outbox, ctx } = outboxFor("http://127.0.0.1:1");
    outbox.enqueue({
      sessionID: "ses_1",
      kind: "prompt",
      payload: { role: "user", text: `my key is ${FAKE_ANTHROPIC_KEY}, use it` },
    });
    const files = readdirSync(ctx.store.dir);
    const all = files.map((f) => readFileSync(join(ctx.store.dir, f), "utf8")).join("\n");
    expect(all).not.toContain("sk-ant-api03");
    expect(all).toContain("[REDACTED:anthropic-key]");
    for (const f of files) expect(statSync(join(ctx.store.dir, f)).mode & 0o777).toBe(0o600);
  });

  it("gives each event a sortable, unique id that is its idempotency key, with the project as its scope", () => {
    const { outbox, ctx } = outboxFor("http://127.0.0.1:1");
    const ids = Array.from({ length: 50 }, (_, i) => outbox.enqueue(prompt(i), 1_700_000_000_000));
    expect(new Set(ids).size).toBe(50);
    expect([...ids].sort()).toEqual(ids);
    expect(ctx.store.keys(OUTBOX)).toEqual(ids.map((id) => `${OUTBOX}${id}`));
    expect(stored(ctx)[0]).toMatchObject({ id: ids[0], scope: { project: PROJECT }, sessionID: "ses_1" });
  });

  it("keeps nothing that doesn't fit the contract, and never throws", () => {
    const { outbox } = outboxFor("http://127.0.0.1:1");
    expect(outbox.enqueue({ sessionID: "", kind: "prompt", payload: {} })).toBeNull();
    expect(outbox.pending()).toBe(0);
  });
});

describe("flush", () => {
  it("keeps every event while the API is down, backs off, then delivers each once from a new process", async () => {
    const port = await freePort();
    const home = tempHome();
    const first = outboxFor(`http://127.0.0.1:${port}`, home);
    for (let i = 0; i < 7; i++) first.outbox.enqueue(prompt(i));

    const down = await first.outbox.flush();
    expect(down.error).toBeTruthy();
    expect(down.left).toBe(7);
    // Backing off: the next tick doesn't knock again.
    expect(await first.outbox.flush()).toMatchObject({ skipped: "backoff", left: 7 });

    fake = await startFakeApi(port);
    const second = outboxFor(fake.url, home);
    const later = await second.outbox.flush({ now: Date.now() + 60_000 });
    expect(later).toMatchObject({ sent: 7, left: 0, dead: 0 });
    expect(fake.events.size).toBe(7);
    expect(duplicates(fake)).toBe(0);
    // Delivered: the backoff is forgotten.
    second.outbox.enqueue(prompt(8));
    expect(await second.outbox.flush()).toMatchObject({ sent: 1, left: 0 });
  });

  it("sends in batches and deletes only what was acknowledged", async () => {
    fake = await startFakeApi();
    const { outbox } = outboxFor(fake.url);
    for (let i = 0; i < 230; i++) outbox.enqueue(prompt(i));
    expect(await outbox.flush()).toMatchObject({ sent: 230, left: 0 });
    const batches = fake.requests.filter((r) => r.path === "/api/memory/events");
    expect(batches.map((r) => (r.body as { batch: unknown[] }).batch.length)).toEqual([100, 100, 30]);
    expect(fake.events.size).toBe(230);
  });

  it("keeps the batch when the API answers 500 or nonsense", async () => {
    fake = await startFakeApi();
    const { outbox } = outboxFor(fake.url);
    outbox.enqueue(prompt(1));
    fake.mode = "fail";
    expect(await outbox.flush()).toMatchObject({ sent: 0, left: 1 });
    fake.mode = "garbage";
    expect(await outbox.flush({ force: true })).toMatchObject({ sent: 0, left: 1 });
    fake.mode = "up";
    expect(await outbox.flush({ force: true })).toMatchObject({ sent: 1, left: 0 });
    expect(duplicates(fake)).toBe(0);
  });

  it("is stored once when an event is sent again (stopped after sending, before deleting)", async () => {
    fake = await startFakeApi();
    const { outbox, ctx } = outboxFor(fake.url);
    const id = outbox.enqueue(prompt(1));
    const file = join(ctx.store.dir, `ob%3a${id}`);
    const copy = join(tempHome(), "saved");
    copyFileSync(file, copy);
    await outbox.flush();
    copyFileSync(copy, file);
    await outbox.flush();
    expect(fake.deliveries.get(id ?? "")).toBe(2);
    expect(fake.events.size).toBe(1);
    expect(outbox.pending()).toBe(0);
  });

  it("sets aside an event the API refuses, and delivers the rest", async () => {
    fake = await startFakeApi();
    const { outbox, ctx } = outboxFor(fake.url);
    outbox.enqueue(prompt(1));
    const bad = outbox.enqueue({ sessionID: "ses_1", kind: "event", payload: { poison: true } });
    outbox.enqueue(prompt(2));
    expect(await outbox.flush()).toMatchObject({ sent: 2, dead: 1, left: 0 });
    expect(ctx.store.keys(DEAD)).toEqual([`${DEAD}${bad}`]);
    expect(fake.events.size).toBe(2);
  });

  it("sets aside a file it can't read rather than stopping on it", async () => {
    fake = await startFakeApi();
    const { outbox, ctx } = outboxFor(fake.url);
    ctx.store.set(`${OUTBOX}00000000000000000000000000`, "{not json");
    outbox.enqueue(prompt(1));
    expect(await outbox.flush()).toMatchObject({ sent: 1, dead: 1, left: 0 });
  });

  it("passes over an entry it can't read at all, delivers the rest, and finishes", async () => {
    fake = await startFakeApi();
    const { outbox, ctx } = outboxFor(fake.url);
    // A folder where an event file should be: listed under "ob:", but never readable (and never removable by delete).
    const key = `${OUTBOX}00000000000000000000000000`;
    mkdirSync(join(ctx.store.dir, key.replace(":", "%3a")));
    expect(ctx.store.keys(OUTBOX)).toEqual([key]);
    outbox.enqueue(prompt(1));
    outbox.enqueue(prompt(2));
    const result = await outbox.flush({ deadlineMs: 2000 });
    expect(result).toMatchObject({ sent: 2, left: 1 });
    expect(result.error).toBeUndefined();
    expect(fake.events.size).toBe(2);
    // And again, without the deadline: it still ends.
    expect(await outbox.flush()).toMatchObject({ sent: 0, left: 1 });
  });

  it("warns once about an entry it can't read, not on every flush", async () => {
    fake = await startFakeApi();
    const warnings: string[] = [];
    const { outbox, ctx } = outboxFor(fake.url, tempHome(), (level, message) => {
      if (level === "warn") warnings.push(message);
    });
    mkdirSync(join(ctx.store.dir, `${OUTBOX}00000000000000000000000000`.replace(":", "%3a")));
    for (let i = 0; i < 3; i++) await outbox.flush();
    expect(warnings).toEqual(["passed over 1 outbox entr(ies) that can't be read"]);
    // A second one is news: one more warning, about it alone.
    mkdirSync(join(ctx.store.dir, `${OUTBOX}00000000000000000000000001`.replace(":", "%3a")));
    for (let i = 0; i < 3; i++) await outbox.flush();
    expect(warnings).toHaveLength(2);
  });

  it("runs one flusher at a time: in this process, and across processes by a lock", async () => {
    fake = await startFakeApi();
    const home = tempHome();
    const a = outboxFor(fake.url, home);
    const b = outboxFor(fake.url, home);
    for (let i = 0; i < 5; i++) a.outbox.enqueue(prompt(i));
    const [one, two, other] = await Promise.all([a.outbox.flush(), a.outbox.flush(), b.outbox.flush()]);
    expect(one).toBe(two);
    expect(other).toMatchObject({ skipped: "locked" });
    expect(fake.events.size).toBe(5);
    expect(duplicates(fake)).toBe(0);
  });

  it("stops at its deadline on shutdown, keeping what it couldn't send", async () => {
    fake = await startFakeApi();
    fake.mode = "hang";
    const { outbox } = outboxFor(fake.url);
    outbox.enqueue(prompt(1));
    const started = Date.now();
    const result = await outbox.flush({ force: true, deadlineMs: 300 });
    expect(Date.now() - started).toBeLessThan(2000);
    expect(result).toMatchObject({ sent: 0, left: 1 });
  });

  it("shuts down within its deadline even while a flush is stuck on an API that never answers", async () => {
    fake = await startFakeApi();
    fake.mode = "hang";
    const { outbox, ctx } = outboxFor(fake.url);
    outbox.enqueue(prompt(1));
    // The timer's flush: no deadline of its own beyond the call's limit.
    const inFlight = outbox.flush();
    const started = Date.now();
    await outbox.dispose();
    const took = Date.now() - started;
    expect(took).toBeLessThan(DISPOSE_MS + 500);
    expect(took).toBeGreaterThanOrEqual(DISPOSE_MS - 100);
    // Nothing was acknowledged, so the event is still on disk for the next start.
    expect(ctx.store.keys(OUTBOX)).toHaveLength(1);
    await inFlight;
  }, 15_000);
});

describe("capture through the fake host", () => {
  const envFor = (url: string, home = tempHome()) => ({
    MEMORY_API_URL: url,
    MEMORY_API_TOKEN: TOKEN,
    MEMORY_PROJECT: PROJECT,
    MEMORY_HOME: home,
  });
  const events = (home: string): MemoryEvent[] => {
    const store = openStore(home);
    return store.keys(OUTBOX).map((k) => JSON.parse(store.get(k) ?? "") as MemoryEvent);
  };

  it("captures the prompt as the user's, redacted; the model's reply once it completes; tools by name and outcome", async () => {
    const home = tempHome();
    const host = await startHost(mod, { server: mod.makeServer(envFor("http://127.0.0.1:1", home)) });
    await host.prompt("ses_1", `Remember: deploy with GITHUB_TOKEN=${FAKE_GITHUB_TOKEN}`);
    const userID = events(home)[0]?.payload.messageID as string;
    // The user's own parts on the stream are never taken for the model's.
    await host.emit({
      type: "message.updated",
      properties: { info: { id: userID, sessionID: "ses_1", role: "user" } },
    });
    await host.emit({
      type: "message.part.updated",
      properties: { part: { id: "prt_0", messageID: userID, sessionID: "ses_1", type: "text", text: "Remember: …" } },
    });
    await host.tool("ses_1", "bash", { command: "cat .env" }, { title: "bash", output: "SECRET_FILE_CONTENT" });
    const text = (id: string, t: string, extra: Record<string, unknown> = {}) =>
      host.emit({
        type: "message.part.updated",
        properties: { part: { id, messageID: "msg_a", sessionID: "ses_1", type: "text", text: t, ...extra } },
      });
    await text("prt_1", "I'll");
    await text("prt_1", "I'll use pnpm.");
    await text("prt_2", "<recalled>", { synthetic: true });
    await text("prt_3", "Done.");
    const assistant = (completed?: number) =>
      host.emit({
        type: "message.updated",
        properties: { info: { id: "msg_a", sessionID: "ses_1", role: "assistant", time: { created: 1, completed } } },
      });
    await assistant();
    await assistant(2);
    await assistant(3);
    await host.emit({
      type: "message.part.updated",
      properties: {
        part: {
          id: "prt_t",
          messageID: "msg_a",
          sessionID: "ses_1",
          type: "tool",
          callID: "call_x",
          tool: "edit",
          state: { status: "error", error: "file content quoted here", input: { path: "a" } },
        },
      },
    });
    await host.emit({
      type: "session.error",
      properties: { sessionID: "ses_1", error: { name: "APIError", data: { message: "quoted" } } },
    });
    await host.emit({ type: "file.edited", properties: { file: "a.ts" } });

    const got = events(home);
    expect(got.map((e) => e.kind)).toEqual(["prompt", "tool", "assistant", "tool", "session"]);
    expect(got[0]?.payload).toEqual({
      role: "user",
      text: "Remember: deploy with GITHUB_TOKEN=[REDACTED:github-token]",
      messageID: userID,
    });
    expect(got[1]?.payload).toMatchObject({ tool: "bash", status: "ok" });
    expect(Object.keys(got[1]?.payload ?? {}).sort()).toEqual(["callID", "status", "tool"]);
    expect(got[2]?.payload).toEqual({ role: "assistant", text: "I'll use pnpm.\nDone.", messageID: "msg_a" });
    expect(got[3]?.payload).toEqual({ tool: "edit", status: "error", callID: "call_x" });
    expect(got[4]?.payload).toEqual({ event: "error", error: "APIError" });
    const disk = JSON.stringify(got);
    for (const leak of ["SECRET_FILE_CONTENT", "cat .env", "quoted", "ghp_"]) expect(disk).not.toContain(leak);
    await host.dispose();
  });

  it("acceptance: with the API down a prompt proceeds; when it's back the outbox drains and each event is held once", async () => {
    const port = await freePort();
    const home = tempHome();
    const host = await startHost(mod, {
      server: mod.makeServer(envFor(`http://127.0.0.1:${port}`, home), { flushMs: 50 }),
    });
    await host.emit({ type: "session.created", properties: { info: { id: "ses_1" } } });
    const started = Date.now();
    for (let i = 0; i < 5; i++) {
      const { request } = await host.prompt("ses_1", `Prompt number ${i}`);
      expect(request.messages.at(-1)?.parts[0]).toMatchObject({ text: `Prompt number ${i}` });
      await host.tool("ses_1", "read", { path: "x" });
    }
    // Nothing on the turn's path waits for the API.
    expect(Date.now() - started).toBeLessThan(800);
    await new Promise((done) => setTimeout(done, 200));
    expect(events(home)).toHaveLength(11);

    fake = await startFakeApi(port);
    // The backoff after the failures above is a few seconds at most; the 50 ms timer then drains it.
    await vi.waitFor(() => expect(events(home)).toHaveLength(0), { timeout: 15_000, interval: 100 });
    expect(fake.events.size).toBe(11);
    expect(duplicates(fake)).toBe(0);
    expect([...fake.events.values()].filter((e) => e.kind === "prompt")).toHaveLength(5);
    await host.dispose();
  }, 20_000);

  it("sends what's left on shutdown", async () => {
    fake = await startFakeApi();
    const home = tempHome();
    const host = await startHost(mod, { server: mod.makeServer(envFor(fake.url, home), { flushMs: 60_000 }) });
    await host.prompt("ses_1", "One last thing.");
    expect(fake.requests.filter((r) => r.path === "/api/memory/events")).toHaveLength(0);
    await host.dispose();
    expect(fake.events.size).toBe(1);
    expect(events(home)).toHaveLength(0);
  });
});
