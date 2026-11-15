// The brief's acceptance list, for the OpenCode plugin as OpenCode runs it: the module loaded with OpenCode's own
// checks, its hooks called the way OpenCode 1.19.5's code calls them (test/host.ts), against a fake API on a real port.
// The same three items as clients/claude-code/test-acceptance/plugin.test.ts, so `pnpm test:acceptance` at the root
// proves both clients; the fourth item (only user-turn content promotes to active) is the API's, proven by its own tests
// and journey 3. The hook-by-hook detail is in the tests beside this file; this is the list, in one place.
//   1. Bytes already sent in a session never change: the frozen block is the last system entry, the same on every
//      request and after a restart of the host, and a turn only ever adds its own recall to its own message.
//   2. With the API down, a prompt goes ahead at once with nothing added, and once the API is back every captured
//      event arrives exactly once.
//   3. Only the user's own words are captured as the user's; a tool's input and output are never captured.
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { MemoryEvent, MemoryHit } from "@strata/contracts";
import { renderRecall } from "@strata/contracts/render";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as mod from "../index.ts";
import { OUTBOX } from "../outbox.ts";
import { renderFrozen } from "../render.ts";
import { openStore } from "../store.ts";
import { duplicates, type FakeApi, freePort, startFakeApi, TOKEN } from "./fake-api.ts";
import { BASE_SYSTEM, type FakeHost, startHost } from "./host.ts";

const PROJECT = "github.com/acme/app";
const frozen = [
  { _id: "6750a0000000000000000001", kind: "preference", text: "Prefers pnpm over npm." },
  { _id: "6750a0000000000000000002", kind: "convention", text: "Tests sit next to the code." },
] as MemoryHit[];
const recalled = [{ _id: "6750a0000000000000000003", kind: "decision", text: "Ship on Tuesdays." }] as MemoryHit[];

const newHome = (): string => mkdtempSync(join(tmpdir(), "strata-oc-acceptance-"));
const envFor = (url: string, home: string) => ({
  MEMORY_API_URL: url,
  MEMORY_API_TOKEN: TOKEN,
  MEMORY_PROJECT: PROJECT,
  MEMORY_HOME: home,
});
// What the outbox still holds on disk.
const waiting = (home: string): MemoryEvent[] => {
  const store = openStore(home);
  return store.keys(OUTBOX).map((k) => JSON.parse(store.get(k) ?? "") as MemoryEvent);
};
const text = (parts: { type: string; text?: string }[]): string =>
  parts
    .filter((p) => p.type === "text")
    .map((p) => p.text ?? "")
    .join("\n");

let fakes: FakeApi[] = [];
let hosts: FakeHost[] = [];
async function fakeApi(port?: number): Promise<FakeApi> {
  const fake = await startFakeApi(port);
  fakes.push(fake);
  return fake;
}
async function host(url: string, home: string, opts: { flushMs?: number; history?: FakeHost["sessions"] } = {}) {
  const started = await startHost(mod, {
    server: mod.makeServer(envFor(url, home), { flushMs: opts.flushMs }),
    history: opts.history,
  });
  hosts.push(started);
  return started;
}
afterEach(async () => {
  for (const h of hosts) await h.dispose();
  hosts = [];
  for (const f of fakes) await f.close();
  fakes = [];
});

describe("acceptance: OpenCode plugin", () => {
  it("1. never changes bytes already sent: the frozen block is last and identical on every request and after a restart; a turn adds only its own recall", async () => {
    const fake = await fakeApi();
    fake.frozen = frozen;
    const home = newHome();
    const h = await host(fake.url, home);

    const first = await h.prompt("ses_1", "Set up the repo.");
    const block = renderFrozen(frozen);
    expect(first.request.system).toEqual([BASE_SYSTEM, block]);
    expect(first.request.system.at(-1)).toBe(block);
    // Nothing was recalled for it, so the message went as typed.
    expect(text(first.request.messages[0]?.parts ?? [])).toBe("Set up the repo.");

    // The server's memories change under the session; the second turn recalls; the bytes already sent don't move.
    fake.frozen = [{ _id: "6750a0000000000000000009", kind: "fact", text: "Something newer." }] as MemoryHit[];
    fake.recalled = recalled;
    const step = await h.request("ses_1");
    const second = await h.prompt("ses_1", "When do we ship?");
    for (const later of [step, second.request]) expect(later.system).toEqual(first.request.system);
    const [m1, m2] = second.request.messages;
    expect(text(m1?.parts ?? [])).toBe("Set up the repo.");
    expect(text(m2?.parts ?? [])).toBe(`When do we ship?\n${renderRecall(recalled)}`);
    expect(m2?.parts.at(-1)).toMatchObject({ type: "text", synthetic: true, text: renderRecall(recalled) });

    // OpenCode restarts: the same folder, the session's history, a frozen endpoint that now says something else.
    fake.frozen = [];
    fake.recalled = [];
    const restarted = await host(fake.url, home, { history: new Map(h.sessions) });
    const third = await restarted.prompt("ses_1", "And after the restart?");
    expect(third.request.system).toEqual(first.request.system);
    expect(third.request.messages.slice(0, 2).map((m) => text(m.parts))).toEqual([
      "Set up the repo.",
      `When do we ship?\n${renderRecall(recalled)}`,
    ]);
    expect(fake.requests.filter((r) => r.path === "/api/memory/frozen")).toHaveLength(1);
  });

  it("2. with the API down, prompts go ahead at once with nothing added; once it's back, every event arrives exactly once", async () => {
    const port = await freePort();
    const home = newHome();
    const h = await host(`http://127.0.0.1:${port}`, home, { flushMs: 50 });
    await h.emit({ type: "session.created", properties: { info: { id: "ses_2" } } });

    const started = Date.now();
    for (let i = 0; i < 5; i++) {
      const { request } = await h.prompt("ses_2", `Prompt number ${i}`);
      expect(request.system).toEqual([BASE_SYSTEM]);
      expect(text(request.messages.at(-1)?.parts ?? [])).toBe(`Prompt number ${i}`);
      await h.tool("ses_2", "read", { path: "x" });
    }
    // Each prompt waited at most the recall budget (800 ms) on an API that refused the connection at once.
    expect(Date.now() - started).toBeLessThan(800);
    await new Promise((done) => setTimeout(done, 200));
    expect(waiting(home)).toHaveLength(11);

    const fake = await fakeApi(port);
    await vi.waitFor(() => expect(waiting(home)).toHaveLength(0), { timeout: 15_000, interval: 100 });
    expect(fake.events.size).toBe(11);
    expect(duplicates(fake)).toBe(0);
    const kinds = [...fake.events.values()].map((e) => e.kind);
    expect(kinds.filter((k) => k === "prompt")).toHaveLength(5);
    expect(kinds.filter((k) => k === "tool")).toHaveLength(5);
    expect(kinds.filter((k) => k === "session")).toHaveLength(1);
  }, 20_000);

  it("3. prompts are captured as the user's, and a tool's input and output never are", async () => {
    const fake = await fakeApi();
    fake.recalled = recalled;
    const home = newHome();
    const h = await host(fake.url, home, { flushMs: 50 });

    await h.prompt("ses_3", "Read the config and tell me the port.");
    await h.tool(
      "ses_3",
      "read",
      { filePath: "/srv/app/.env" },
      { title: ".env", output: "PORT=8080\nSECRET_FILE_CONTENT=do-not-capture" },
    );
    await h.emit({ type: "session.idle", properties: { sessionID: "ses_3" } });
    await vi.waitFor(() => expect(fake.events.size).toBe(2), { timeout: 5_000, interval: 50 });

    const events = [...fake.events.values()];
    const prompt = events.find((e) => e.kind === "prompt");
    const tool = events.find((e) => e.kind === "tool");
    // The user's words, as typed: the recall the turn added is never captured as theirs.
    expect(prompt?.payload).toMatchObject({ role: "user", text: "Read the config and tell me the port." });
    expect(JSON.stringify(prompt)).not.toContain("Ship on Tuesdays");
    // The tool: its name and that it worked, and nothing it read or wrote.
    expect(tool?.payload).toMatchObject({ tool: "read", status: "ok" });
    expect(Object.keys(tool?.payload ?? {}).sort()).toEqual(["callID", "status", "tool"]);
    const wire = JSON.stringify(fake.requests);
    for (const leak of ["/srv/app/.env", "PORT=8080", "SECRET_FILE_CONTENT", "do-not-capture"]) {
      expect(wire).not.toContain(leak);
    }
  });
});
