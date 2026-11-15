// Compaction through the fake OpenCode host: the transcript goes to the outbox, Strata's summary is added to OpenCode's
// compaction prompt (or nothing is, within 5 s), and the frozen block is fetched again here and nowhere else, then
// sent byte for byte on every request until the next compaction.
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { CompressRequest, MemoryEvent, MemoryHit } from "@strata/contracts";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { MAX_CHARS, MAX_MESSAGES, renderSummary, toTranscript } from "../compaction.ts";
import * as mod from "../index.ts";
import { OUTBOX } from "../outbox.ts";
import { renderFrozen } from "../render.ts";
import { openStore } from "../store.ts";
import { type FakeApi, freePort, startFakeApi, TOKEN } from "./fake-api.ts";
import { BASE_SYSTEM, type FakeHost, type HostOptions, opencodeId, startHost } from "./host.ts";

// Made up, in the shape the redactor knows, built here so no file holds one.
const FAKE_GITHUB_TOKEN = ["ghp", "_", "abcdefghijklmnopqrstuvwxyz0123456789"].join("");

const before: MemoryHit[] = [
  { _id: "6750a0000000000000000001", kind: "preference", text: "Prefers pnpm over npm." },
] as MemoryHit[];
const added = {
  _id: "6750a0000000000000000009",
  kind: "decision",
  text: "The plugin talks only to the API.",
} as MemoryHit;

let fake: FakeApi;
let hosts: FakeHost[] = [];
let homes: string[] = [];
beforeEach(async () => {
  fake = await startFakeApi();
});
afterEach(async () => {
  for (const host of hosts) await host.dispose();
  hosts = [];
  homes = [];
  await fake.close();
});

const newHome = (): string => {
  const home = mkdtempSync(join(tmpdir(), "strata-oc-compaction-"));
  homes.push(home);
  return home;
};
async function host(home = newHome(), url = fake.url, history?: HostOptions["history"]) {
  const env = {
    MEMORY_API_URL: url,
    MEMORY_API_TOKEN: TOKEN,
    MEMORY_PROJECT: "github.com/acme/app",
    MEMORY_HOME: home,
  };
  const started = await startHost(mod, { server: mod.makeServer(env), history });
  hosts.push(started);
  return started;
}
const calls = (api: FakeApi, path: string) => api.requests.filter((r) => r.path === path);
const queued = (home: string): MemoryEvent[] => {
  const store = openStore(home);
  return store.keys(OUTBOX).map((k) => JSON.parse(store.get(k) ?? "null") as MemoryEvent);
};
// The bytes of a request's system prompt, exactly as they'd go to the provider.
const bytes = (system: string[]): Buffer => Buffer.from(JSON.stringify(system), "utf8");

describe("compaction", () => {
  it("adds Strata's summary to OpenCode's compaction prompt, and leaves the prompt itself alone", async () => {
    fake.summary = "They set up the repo and chose pnpm.";
    const h = await host();
    await h.prompt("ses_sum", "Set up the repo.");
    const output = await h.compact("ses_sum");
    expect(output.context).toEqual([renderSummary("They set up the repo and chose pnpm.")]);
    expect(output.context[0]).toContain("<memory-summary>\n");
    expect(output.prompt).toBeUndefined();
    expect(calls(fake, "/api/memory/compress")).toHaveLength(1);
  });

  it("sends the session's own text, redacted, without recall's synthetic parts or tools, and queues it as a transcript", async () => {
    const home = newHome();
    const h = await host(home);
    await h.prompt("ses_tx", `Use the token ${FAKE_GITHUB_TOKEN} for the deploy.`);
    const list = h.sessions.get("ses_tx")!;
    const userID = list[0]!.info.id;
    // What recall would have added to that prompt, and a model reply with a tool call in it.
    list[0]!.parts.push({
      id: opencodeId("prt"),
      sessionID: "ses_tx",
      messageID: userID,
      type: "text",
      text: "<memory>Recalled</memory>",
      synthetic: true,
    });
    const replyID = opencodeId("msg");
    list.push({
      info: { id: replyID, sessionID: "ses_tx", role: "assistant", time: { created: Date.now() } },
      parts: [
        { id: opencodeId("prt"), type: "tool", tool: "bash", state: { output: "SECRET_FILE_CONTENT" } },
        { id: opencodeId("prt"), sessionID: "ses_tx", messageID: replyID, type: "text", text: "Done." },
      ],
    });

    await h.compact("ses_tx");
    const body = calls(fake, "/api/memory/compress")[0]!.body as CompressRequest;
    expect(body.sessionID).toBe("ses_tx");
    expect(body.scope).toEqual({ project: "github.com/acme/app" });
    expect(body.messages).toEqual([
      { role: "user", text: "Use the token [REDACTED:github-token] for the deploy.", id: userID },
      { role: "assistant", text: "Done.", id: replyID },
    ]);
    const sent = JSON.stringify(fake.requests);
    for (const leak of [FAKE_GITHUB_TOKEN, "Recalled", "SECRET_FILE_CONTENT"]) expect(sent).not.toContain(leak);

    const transcript = queued(home).filter((e) => e.kind === "transcript");
    expect(transcript).toHaveLength(1);
    expect(transcript[0]).toMatchObject({ sessionID: "ses_tx", payload: { messages: body.messages } });
    expect(JSON.stringify(queued(home))).not.toContain(FAKE_GITHUB_TOKEN);
  });

  it("leaves OpenCode's default when the API has no summary", async () => {
    fake.summary = null;
    const h = await host();
    await h.prompt("ses_none", "hello");
    expect(await h.compact("ses_none")).toEqual({ context: [], prompt: undefined });
  });

  it("gives compress 5 s, then leaves OpenCode's default and still refreshes the frozen block", async () => {
    fake.frozen = before;
    const h = await host();
    const first = await h.prompt("ses_slow", "hello");
    fake.frozen = [...before, added];
    fake.delays["/api/memory/compress"] = 7000;
    const started = Date.now();
    const output = await h.compact("ses_slow");
    const took = Date.now() - started;
    expect(took).toBeGreaterThanOrEqual(4500);
    expect(took).toBeLessThan(6000);
    expect(output).toEqual({ context: [], prompt: undefined });
    const after = await h.request("ses_slow");
    expect(after.system).not.toEqual(first.request.system);
    expect(after.system).toEqual([BASE_SYSTEM, renderFrozen([...before, added])]);
  }, 15_000);

  it("fails open with the API down: no summary, and the session keeps the block it had", async () => {
    fake.frozen = before;
    const home = newHome();
    const h = await host(home);
    const first = await h.prompt("ses_down", "hello");
    await h.dispose();
    hosts = [];
    const port = await freePort();
    const down = await host(home, `http://127.0.0.1:${port}`, new Map(h.sessions));
    expect(await down.compact("ses_down")).toEqual({ context: [], prompt: undefined });
    expect(bytes((await down.request("ses_down")).system).equals(bytes(first.request.system))).toBe(true);
    // The transcript waits in the outbox for the API to come back.
    expect(queued(home).some((e) => e.kind === "transcript")).toBe(true);
  });

  it("asks nothing of the API for a session with no text, but still refreshes the block", async () => {
    fake.frozen = before;
    const h = await host();
    expect(await h.compact("ses_empty")).toEqual({ context: [], prompt: undefined });
    expect(calls(fake, "/api/memory/compress")).toHaveLength(0);
    expect(calls(fake, "/api/memory/frozen")).toHaveLength(1);
  });

  it("does nothing without a session", async () => {
    const h = await host();
    const output = { context: [] as string[], prompt: undefined };
    await h.hooks["experimental.session.compacting"]?.({ sessionID: "" }, output);
    expect(output.context).toEqual([]);
    expect(fake.requests).toHaveLength(0);
  });
});

describe("the frozen block around a compaction", () => {
  it("is unchanged before it, reflects a memory added mid-session after it, and is byte-identical until the next", async () => {
    fake.frozen = before;
    const h = await host();
    const first = await h.prompt("ses_fz", "Set up the repo.");
    const oldBytes = bytes(first.request.system);
    expect(first.request.system).toEqual([BASE_SYSTEM, renderFrozen(before)]);

    // A memory is added mid-session: nothing already sent changes, on new prompts or tool steps.
    fake.frozen = [...before, added];
    for (const later of [await h.request("ses_fz"), (await h.prompt("ses_fz", "Now the tests.")).request])
      expect(bytes(later.system).equals(oldBytes)).toBe(true);
    expect(calls(fake, "/api/memory/frozen")).toHaveLength(1);

    await h.compact("ses_fz");
    expect(calls(fake, "/api/memory/frozen")).toHaveLength(2);
    const fresh = await h.request("ses_fz");
    expect(fresh.system).toEqual([BASE_SYSTEM, renderFrozen([...before, added])]);
    const newBytes = bytes(fresh.system);

    // The server changes again: every request until the next compaction sends the refreshed block, byte for byte.
    fake.frozen = before;
    for (let i = 0; i < 3; i++) {
      expect(bytes((await h.request("ses_fz")).system).equals(newBytes)).toBe(true);
      expect(bytes((await h.prompt("ses_fz", `Step ${i}.`)).request.system).equals(newBytes)).toBe(true);
    }
    // Fetched at the compaction and nowhere else.
    expect(calls(fake, "/api/memory/frozen")).toHaveLength(2);

    // The next compaction fetches once more.
    await h.compact("ses_fz");
    expect(calls(fake, "/api/memory/frozen")).toHaveLength(3);
    expect((await h.request("ses_fz")).system).toEqual([BASE_SYSTEM, renderFrozen(before)]);
  });

  it("is the refreshed block after OpenCode restarts", async () => {
    fake.frozen = before;
    const home = newHome();
    const h = await host(home);
    await h.prompt("ses_rs", "hello");
    fake.frozen = [added];
    await h.compact("ses_rs");
    const refreshed = (await h.request("ses_rs")).system;
    fake.frozen = before;
    const restarted = await host(home, fake.url, new Map(h.sessions));
    const after = await restarted.prompt("ses_rs", "after the restart");
    expect(bytes(after.request.system).equals(bytes(refreshed))).toBe(true);
    expect(calls(fake, "/api/memory/frozen")).toHaveLength(2);
  });
});

describe("toTranscript", () => {
  const msg = (role: string, ...texts: string[]) => ({
    info: { id: opencodeId("msg"), role },
    parts: texts.map((text) => ({ type: "text", text })),
  });

  it("keeps user and assistant text, joins a message's parts, and skips the rest", () => {
    const out = toTranscript([
      msg("user", "one", "two"),
      msg("system", "not a turn"),
      msg("assistant", "   "),
      { info: { role: "user" }, parts: [{ type: "text", text: "hidden", ignored: true }] },
      { info: { role: "assistant" } },
      null,
    ]);
    expect(out.map((m) => [m.role, m.text])).toEqual([["user", "one\ntwo"]]);
  });

  it("cuts long messages and keeps the last ones", () => {
    const many = Array.from({ length: MAX_MESSAGES + 5 }, (_, i) => msg("user", `m${i}`));
    many.push(msg("assistant", "x".repeat(MAX_CHARS + 10)));
    const out = toTranscript(many);
    expect(out).toHaveLength(MAX_MESSAGES);
    expect(out.at(-1)!.text).toHaveLength(MAX_CHARS);
    expect(out[0]!.text).toBe("m6");
  });

  it("redacts before it cuts, so a secret straddling MAX_CHARS leaves nothing of itself", () => {
    // The token runs from MAX_CHARS - 30 to MAX_CHARS + 10: cut first, its first 30 characters would stay.
    const head = "x".repeat(MAX_CHARS - 31);
    const out = toTranscript([msg("user", `${head} ${FAKE_GITHUB_TOKEN} and more after it`)]);
    const text = out[0]!.text;
    expect(head.length + 1 + FAKE_GITHUB_TOKEN.length).toBeGreaterThan(MAX_CHARS);
    expect(text.length).toBeLessThanOrEqual(MAX_CHARS);
    expect(text).toContain("[REDACTED:github-token]");
    expect(text).not.toContain("ghp_");
    expect(text).not.toContain(FAKE_GITHUB_TOKEN.slice(4, 12));
  });

  it("reads anything else as no messages", () => {
    expect(toTranscript(undefined)).toEqual([]);
    expect(toTranscript({ data: [] })).toEqual([]);
  });
});
