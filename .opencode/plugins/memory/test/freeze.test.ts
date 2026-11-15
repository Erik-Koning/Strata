// The frozen block through the fake OpenCode host: fetched once, pushed last, the same bytes on every request and after
// a restart, empty for a session already under way, and never a network call on the system path.
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { MemoryHit } from "@strata/contracts";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { makeApi } from "../api.ts";
import type { MemoryContext } from "../context.ts";
import { frozenBlock, makeFreeze } from "../freeze.ts";
import * as mod from "../index.ts";
import { renderFrozen } from "../render.ts";
import { openStore } from "../store.ts";
import { type FakeApi, freePort, startFakeApi, TOKEN } from "./fake-api.ts";
import { BASE_SYSTEM, type FakeHost, type HostOptions, opencodeId, startHost } from "./host.ts";

const memories: MemoryHit[] = [
  { _id: "6750a0000000000000000002", kind: "convention", text: "Tests sit next to the code." },
  { _id: "6750a0000000000000000001", kind: "preference", text: "Prefers pnpm over npm." },
] as MemoryHit[];

let fake: FakeApi;
let hosts: FakeHost[] = [];
beforeEach(async () => {
  fake = await startFakeApi();
});
afterEach(async () => {
  for (const host of hosts) await host.dispose();
  hosts = [];
  await fake.close();
});

const newHome = (): string => mkdtempSync(join(tmpdir(), "strata-oc-freeze-"));
const envFor = (url: string, home: string) => ({
  MEMORY_API_URL: url,
  MEMORY_API_TOKEN: TOKEN,
  MEMORY_PROJECT: "github.com/acme/app",
  MEMORY_HOME: home,
});
async function host(home: string, url = fake.url, history?: HostOptions["history"]) {
  const started = await startHost(mod, { server: mod.makeServer(envFor(url, home)), history });
  hosts.push(started);
  return started;
}
const frozenCalls = (api: FakeApi): number => api.requests.filter((r) => r.path === "/api/memory/frozen").length;

describe("the frozen block", () => {
  it("is the last system entry, rendered by the shared renderer, and byte-identical on every request", async () => {
    fake.frozen = memories;
    const h = await host(newHome());
    const first = await h.prompt("ses_a", "Set up the repo.");
    const block = renderFrozen(memories);
    expect(block).toContain("- [preference] Prefers pnpm over npm.\n- [convention] Tests sit next to the code.");
    expect(first.request.system).toEqual([BASE_SYSTEM, block]);

    // The server's memories change mid-session; the session keeps what it was sent.
    fake.frozen = [{ _id: "6750a0000000000000000003", kind: "fact", text: "Something new." }] as MemoryHit[];
    const step = await h.request("ses_a");
    const second = await h.prompt("ses_a", "Now the tests.");
    for (const later of [step, second.request]) expect(later.system).toEqual(first.request.system);
    expect(frozenCalls(fake)).toBe(1);
    expect(fake.requests.find((r) => r.path === "/api/memory/frozen")?.client).toMatch(/^opencode\//);
  });

  it("stays last when OpenCode joins the entries after its own prompt", async () => {
    fake.frozen = memories;
    const h = await host(newHome());
    // Another plugin's entry before ours: OpenCode joins entries 2..n with "\n", and ours ends the joined one.
    const original = h.hooks["experimental.chat.system.transform"];
    h.hooks["experimental.chat.system.transform"] = async (input, output) => {
      output.system.push("Another plugin's instructions.");
      await original?.(input, output);
    };
    const { request } = await h.prompt("ses_join", "hello");
    expect(request.system).toEqual([BASE_SYSTEM, `Another plugin's instructions.\n${renderFrozen(memories)}`]);
  });

  it("is the same bytes after OpenCode restarts, with no second fetch", async () => {
    fake.frozen = memories;
    const home = newHome();
    const before = await (await host(home)).prompt("ses_r", "First message.");
    fake.frozen = [];
    const restarted = await host(home, fake.url, new Map(hosts[0]!.sessions));
    const after = await restarted.prompt("ses_r", "After the restart.");
    expect(after.request.system).toEqual(before.request.system);
    expect(frozenCalls(fake)).toBe(1);
  });

  it("stays empty for a session that already has history, and never fetches for it", async () => {
    fake.frozen = memories;
    const messageID = opencodeId("msg");
    const history = new Map([
      [
        "ses_old",
        [
          {
            info: { id: messageID, sessionID: "ses_old", role: "user" as const, time: { created: 1 } },
            parts: [
              { id: opencodeId("prt"), sessionID: "ses_old", messageID, type: "text" as const, text: "Earlier." },
            ],
          },
        ],
      ],
    ]);
    const h = await host(newHome(), fake.url, history);
    const first = await h.prompt("ses_old", "Picking up where we left off.");
    const second = await h.prompt("ses_old", "And again.");
    expect(first.request.system).toEqual([BASE_SYSTEM]);
    expect(second.request.system).toEqual([BASE_SYSTEM]);
    expect(frozenCalls(fake)).toBe(0);
  });

  it("still freezes the block on the first prompt when capturing that prompt throws", async () => {
    fake.frozen = memories;
    const h = await host(newHome());
    const sessionID = "ses_capture";
    const messageID = opencodeId("msg");
    const message = { id: messageID, sessionID, role: "user" as const, time: { created: Date.now() } };
    // A part capture can't read: reading whether it's synthetic throws.
    const part = { id: opencodeId("prt"), sessionID, messageID, type: "text" as const, text: "Set up the repo." };
    const broken = Object.defineProperty({ ...part }, "synthetic", {
      get() {
        throw new Error("a part capture can't read");
      },
    });
    await h.hooks["chat.message"]?.(
      { sessionID, agent: "build", model: { providerID: "stub", modelID: "stub" }, messageID },
      { message: message as never, parts: [broken] as never },
    );
    h.sessions.set(sessionID, [{ info: message, parts: [part] }]);

    const block = renderFrozen(memories);
    const first = await h.request(sessionID);
    expect(first.system).toEqual([BASE_SYSTEM, block]);
    // The next prompt sees history, and keeps the block it has rather than freezing an empty one.
    const second = await h.prompt(sessionID, "Now the tests.");
    expect(second.request.system).toEqual(first.system);
    expect(frozenCalls(fake)).toBe(1);
    expect(h.logs).toContainEqual(
      expect.objectContaining({ level: "error", message: "capture failed; the session goes on without memory" }),
    );
  });

  it("freezes empty when the API is down, and doesn't try again when it comes back", async () => {
    const port = await freePort();
    const h = await host(newHome(), `http://127.0.0.1:${port}`);
    const first = await h.prompt("ses_down", "hello");
    expect(first.request.system).toEqual([BASE_SYSTEM]);

    const up = await startFakeApi(port);
    up.frozen = memories;
    try {
      const second = await h.prompt("ses_down", "again");
      expect(second.request.system).toEqual([BASE_SYSTEM]);
      expect(frozenCalls(up)).toBe(0);
    } finally {
      await up.close();
    }
  });

  it("gives a hanging API 800 ms, then freezes empty and lets the prompt go on", async () => {
    fake.mode = "hang";
    const h = await host(newHome());
    const started = Date.now();
    const { request } = await h.prompt("ses_hang", "hello");
    expect(Date.now() - started).toBeLessThan(2500);
    expect(request.system).toEqual([BASE_SYSTEM]);
  });

  it("pushes nothing when there are no memories, or the request has no session", async () => {
    const h = await host(newHome());
    expect((await h.prompt("ses_empty", "hello")).request.system).toEqual([BASE_SYSTEM]);
    fake.frozen = memories;
    const system = [BASE_SYSTEM];
    await h.hooks["experimental.chat.system.transform"]?.({ model: {} as never }, { system });
    expect(system).toEqual([BASE_SYSTEM]);
  });

  it("never touches the network on the system path", async () => {
    fake.frozen = memories;
    const h = await host(newHome());
    await h.prompt("ses_net", "hello");
    const seen = fake.requests.length;
    // A request for a session it hasn't seen yet, and many for one it has: the store only.
    await h.request("ses_unseen");
    for (let i = 0; i < 5; i++) await h.request("ses_net");
    expect(fake.requests.length).toBe(seen);
    expect((await h.request("ses_unseen")).system).toEqual([BASE_SYSTEM]);
  });
});

describe("makeFreeze", () => {
  // What the history check asked OpenCode's server for.
  let asked: unknown[] = [];
  const contextFor = (url: string, history: unknown[] | Error = []): MemoryContext => {
    const config = { apiUrl: url, token: TOKEN, home: newHome(), project: "github.com/acme/app" };
    asked = [];
    return {
      config,
      api: makeApi(config),
      store: openStore(config.home),
      client: {
        session: {
          messages: async (options: unknown) => {
            asked.push(options);
            if (history instanceof Error) throw history;
            return { data: history };
          },
        },
      } as unknown as MemoryContext["client"],
      log: () => undefined,
    };
  };

  it("fetches once when two prompts race at the start of a session", async () => {
    fake.frozen = memories;
    const ctx = contextFor(fake.url);
    const freeze = makeFreeze(ctx);
    await Promise.all([freeze.ensure("s1"), freeze.ensure("s1"), freeze.ensure("s1")]);
    expect(frozenCalls(fake)).toBe(1);
    expect(frozenBlock(ctx.store, "s1")).toBe(renderFrozen(memories));
  });

  it("asks OpenCode for one message to know whether a session has history, not the whole session", async () => {
    fake.frozen = memories;
    const ctx = contextFor(fake.url, [{ info: { id: "msg_1" }, parts: [] }]);
    await makeFreeze(ctx).ensure("s_long");
    expect(asked).toEqual([{ path: { id: "s_long" }, query: { limit: 1 } }]);
    expect(frozenBlock(ctx.store, "s_long")).toBe("");
    expect(frozenCalls(fake)).toBe(0);
  });

  it("freezes empty when the session's history can't be read", async () => {
    fake.frozen = memories;
    const ctx = contextFor(fake.url, new Error("the OpenCode server didn't answer"));
    await makeFreeze(ctx).ensure("s2");
    expect(frozenBlock(ctx.store, "s2")).toBe("");
    expect(frozenCalls(fake)).toBe(0);
  });

  it("refreshes only when asked (compaction), and keeps the block it had when that fetch fails", async () => {
    fake.frozen = memories;
    const ctx = contextFor(fake.url);
    const freeze = makeFreeze(ctx);
    await freeze.ensure("s3");
    const newer = [{ _id: "6750a0000000000000000003", kind: "fact", text: "Something new." }] as MemoryHit[];
    fake.frozen = newer;
    await freeze.ensure("s3");
    expect(frozenBlock(ctx.store, "s3")).toBe(renderFrozen(memories));
    await freeze.refresh("s3");
    expect(frozenBlock(ctx.store, "s3")).toBe(renderFrozen(newer));
    fake.mode = "fail";
    await freeze.refresh("s3");
    expect(frozenBlock(ctx.store, "s3")).toBe(renderFrozen(newer));
  });

  it("reads a damaged kept block as none, and pushes nothing for it", async () => {
    const ctx = contextFor(fake.url);
    ctx.store.set("fz:s4", "{not json");
    expect(frozenBlock(ctx.store, "s4")).toBeNull();
    const output = { system: [BASE_SYSTEM] };
    await makeFreeze(ctx).onSystem({ sessionID: "s4", model: {} as never }, output);
    expect(output.system).toEqual([BASE_SYSTEM]);
  });
});
