import { afterEach, describe, expect, it } from "vitest";
import { respond, TOOLS } from "../src/mcp-server.ts";
import { type FakeApi, startFakeApi } from "./fake-api.ts";
import { apiFor, setup } from "./helpers.ts";

let api: FakeApi | null = null;
afterEach(async () => {
  await api?.close();
  api = null;
});

const call = (id: number, name: string, args: Record<string, unknown>) => ({
  jsonrpc: "2.0",
  id,
  method: "tools/call",
  params: { name, arguments: args },
});

async function connected() {
  api = await startFakeApi();
  const { config } = setup(api.url);
  return { api: apiFor(config), project: config.project, sessionID: "mcp" };
}

describe("the MCP server", () => {
  it("initializes with the protocol version the client asked for", async () => {
    const answer = await respond(
      { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18" } },
      await connected(),
    );
    expect(answer).toMatchObject({
      id: 1,
      result: { protocolVersion: "2025-06-18", serverInfo: { name: "strata" } },
    });
  });

  it("lists the three memory tools, the same whether or not it's connected", async () => {
    const live = await respond({ jsonrpc: "2.0", id: 2, method: "tools/list" }, await connected());
    const offline = await respond(
      { jsonrpc: "2.0", id: 2, method: "tools/list" },
      { api: null, project: "p", sessionID: "mcp" },
    );
    expect(live).toEqual(offline);
    expect(TOOLS.map((t) => t.name)).toEqual(["memory_search", "memory_save", "memory_forget"]);
  });

  it("searches, saves and forgets through the API", async () => {
    const deps = await connected();
    api!.recalled = [{ _id: "6750a0000000000000000009", kind: "decision", text: "One envelope." }];
    const search = (await respond(call(3, "memory_search", { query: "envelope" }), deps)) as {
      result: { content: { text: string }[] };
    };
    expect(search.result.content[0]?.text).toContain("- 6750a0000000000000000009 [decision] One envelope.");

    const save = (await respond(call(4, "memory_save", { text: "Prefers tabs.", kind: "preference" }), deps)) as {
      result: { content: { text: string }[] };
    };
    expect(save.result.content[0]?.text).toContain("[preference] Prefers tabs.");
    const saved = api!.requests.find((r) => r.path === "/api/memory/save");
    expect(saved?.body).toMatchObject({
      text: "Prefers tabs.",
      kind: "preference",
      scope: { project: "github.com/acme/app" },
    });

    const dry = (await respond(
      call(5, "memory_forget", { ids: ["6750a0000000000000000009"], dryRun: true }),
      deps,
    )) as {
      result: { content: { text: string }[] };
    };
    expect(dry.result.content[0]?.text).toMatch(/^Would forget 1 memories, 2 summaries/);
  });

  it("forgets only with the confirm its dry run gave, once", async () => {
    const deps = await connected();
    type Answer = { result: { isError?: boolean; content: { text: string }[] } };
    const forgetCalls = () => api!.requests.filter((r) => r.path === "/api/memory/forget");

    const unasked = (await respond(call(8, "memory_forget", { ids: ["6750a0000000000000000009"] }), deps)) as Answer;
    expect(unasked.result.isError).toBe(true);
    expect(unasked.result.content[0]?.text).toContain("dryRun true first");
    expect(forgetCalls()).toHaveLength(0);

    const dry = (await respond(
      call(9, "memory_forget", { ids: ["6750a0000000000000000009"], dryRun: true }),
      deps,
    )) as Answer;
    const confirm = dry.result.content[0]?.text.match(/confirm: (fc_[a-f0-9]{32})/)?.[1];
    expect(confirm).toBeTruthy();

    const done = (await respond(call(10, "memory_forget", { confirm }), deps)) as Answer;
    expect(done.result.content[0]?.text).toBe("Forgot 1 memories, 2 summaries made from them, and 3 captured events.");
    expect(forgetCalls().at(-1)?.body).toEqual({ scope: { project: "github.com/acme/app" }, confirm, dryRun: false });

    const again = (await respond(call(11, "memory_forget", { confirm }), deps)) as Answer;
    expect(again.result.isError).toBe(true);
    expect(again.result.content[0]?.text).toMatch(/^Nothing was forgotten: /);
  });

  it("says how to connect when it has no address or key", async () => {
    const answer = (await respond(call(6, "memory_search", { query: "x" }), {
      api: null,
      project: "p",
      sessionID: "mcp",
    })) as {
      result: { isError: boolean; content: { text: string }[] };
    };
    expect(answer.result.isError).toBe(true);
    expect(answer.result.content[0]?.text).toContain("MEMORY_API_TOKEN");
  });

  it("answers no notification, and an unknown method with an error", async () => {
    const deps = await connected();
    expect(await respond({ jsonrpc: "2.0", method: "notifications/initialized" }, deps)).toBeNull();
    expect(await respond({ jsonrpc: "2.0", id: 7, method: "resources/list" }, deps)).toMatchObject({
      error: { code: -32601 },
    });
  });
});
