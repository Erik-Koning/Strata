// Journey 2: the OpenCode plugin captures, injects and recalls without breaking the cache. The first test is the
// contract every client depends on: the API answers a client without a key with 401, in the one envelope, before
// reading anything. The second is the journey itself: a real OpenCode in the team's sandbox (scripts/oc-sandbox.sh,
// e2e/fixtures/opencode.ts), the plugin loaded, a stub model provider, and the team's app behind a relay, proven
// through the API's answers and the stub's record: what the model was sent, byte for byte.
import { rmSync } from "node:fs";
import { join } from "node:path";
import { forgetListed, MemoryApi, makeKey, revokeKeys } from "../fixtures/app.ts";
import { named, PROJECT } from "../fixtures/namespace.ts";
import {
  listening,
  OpenCodeClient,
  type Relayed,
  ROOT,
  type StubRequest,
  startRelay,
  startSandbox,
  stubRequests,
  until,
  warmMemoryApi,
} from "../fixtures/opencode.ts";
import { expect, test } from "../fixtures/test.ts";
import { stateFile } from "../fixtures/users.ts";

test("the memory API refuses a client without a key, or with a wrong one, before reading anything", {
  tag: "@journey-2",
}, async ({ request }) => {
  for (const api of [new MemoryApi(request, null), new MemoryApi(request, "am_not-a-key-at-all")]) {
    const responses = await Promise.all([
      api.get("frozen", { sessionID: "e2e-session", project: PROJECT }),
      api.post("recall", { sessionID: "e2e-session", scope: { project: PROJECT }, query: "anything" }),
      api.post("events", { batch: [] }),
      api.post("compress", { sessionID: "e2e-session", scope: { project: PROJECT }, messages: [] }),
    ]);
    for (const response of responses) {
      expect(response.status()).toBe(401);
      expect(await response.json()).toMatchObject({ error: { code: "unauthorized", message: expect.any(String) } });
    }
  }
});

// A model request that carried the tool list is a turn's (OpenCode's title request and the compaction request carry
// none); the plugin's block is the last system entry of each.
const turns = (requests: StubRequest[]): StubRequest[] => requests.filter((r) => r.tools.length > 0);
const userTexts = (request: StubRequest): string[] =>
  request.messages.filter((m) => m.role === "user").map((m) => m.text);
type Event = { id: string; kind: string; payload: Record<string, unknown> };
// Every event the API acknowledged (202), in the order the batches arrived, with the batch's answer.
const acknowledged = (calls: Relayed[]): { events: Event[]; answers: { accepted: number; duplicates: number }[] } => {
  const batches = calls.filter((c) => c.path === "/api/memory/events" && c.status === 202);
  return {
    events: batches.flatMap((c) => ((c.body as { batch?: Event[] })?.batch ?? []) as Event[]),
    answers: batches.map((c) => c.response as { accepted: number; duplicates: number }),
  };
};

test.describe("a developer's OpenCode session, in the sandbox", () => {
  test.use({ storageState: stateFile("tester") });

  test("is captured once through the outbox, gets the same frozen bytes on every request, recall in its own turn only, a summary from the API, and no memory saved or forgotten without a yes", {
    tag: "@journey-2",
  }, async ({ page, request, baseURL }) => {
    // A real opencode starts (and, once per machine, installs), and the outbox is refused for a while on purpose.
    test.setTimeout(300_000);
    const run = named("j2");
    const project = `${run}/opencode`;
    const keyName = `${run} opencode sandbox`;
    const before = `The ${run} release checklist ends with a quokkavault sync.`;
    const during = `The ${run} deploys are announced in the wombat channel.`;
    // Prompts that ask for a tool share no word with any memory in reach (the two above, and the tester's furnished
    // "Use pnpm, never npm or yarn.", which is in every project) and carry none of the pipeline's cue words (never,
    // always, remember…): recall would add its part to the message, and the stub decides from the whole message text,
    // so a tool call it can parse has to arrive with nothing recalled.
    const notKept = "Keep this one out: the person declined.";
    const key = await makeKey(page, keyName);
    const api = new MemoryApi(request, key);
    const scope = { project };
    const relay = await startRelay(baseURL ?? "http://localhost:9316");
    let sandbox: Awaited<ReturnType<typeof startSandbox>> | null = null;
    let client: OpenCodeClient | null = null;
    try {
      // A memory the person already has before the session: it belongs in the frozen block.
      const saved = await api.post("save", { scope, text: before, kind: "convention" });
      expect(saved.status(), await saved.text()).toBe(201);
      const beforeId = ((await saved.json()) as { memory: { _id: string } }).memory._id;

      // Recall and frozen once, discarded, so turn 1's 800 ms budget is measured on a served route and not on a
      // database's first query (#296: a cold database after a reset took over a second for each, and the plugin
      // failed open as the brief says it must).
      await warmMemoryApi(api, project);

      // The outbox's target is refused until it has tried more than once: the API is "down".
      relay.refuse.add("/api/memory/events");
      sandbox = await startSandbox({ apiUrl: relay.url, token: key, project });
      client = new OpenCodeClient(sandbox, { answer: () => "reject" });
      await client.listen();
      const session = await client.createSession(`${run} journey`);

      // Turn 1: nothing to recall for it. The plugin fetches the frozen block once, and it's the last system entry.
      await session.prompt("hello there");
      let recorded = turns(await stubRequests(sandbox.stubUrl));
      expect(recorded, "the stub provider recorded the first turn").toHaveLength(1);
      const first = recorded[0]!;
      expect(first.tools).toEqual(expect.arrayContaining(["memory_search", "memory_save", "memory_forget"]));
      const block = first.system.at(-1) ?? "";
      expect(block).toMatch(/^<memory-frozen>\n/);
      expect(block).toContain(`- [convention] ${before}`);
      expect(block).toMatch(/<\/memory-frozen>$/);
      expect(userTexts(first)).toEqual(["hello there"]);

      // A memory saved while the session runs: recall may find it, the frozen block must not change for it.
      const later = await api.post("save", { scope, text: during, kind: "fact" });
      expect(later.status(), await later.text()).toBe(201);

      // Turn 2: recalls the first memory, as a part of this message only; message 1's bytes and the block don't move.
      await session.prompt(`What ends the ${run} release checklist?`);
      recorded = turns(await stubRequests(sandbox.stubUrl));
      expect(recorded).toHaveLength(2);
      const second = recorded[1]!;
      expect(second.system).toEqual(first.system);
      const [typed1, typed2] = userTexts(second);
      expect(typed1).toBe("hello there");
      // The stub records a message's parts run together: the typed text, then recall's synthetic part.
      expect(
        (typed2 ?? "").startsWith(`What ends the ${run} release checklist?<memory>\nRecalled for this message:\n`),
      ).toBe(true);
      expect(typed2).toContain(before);
      for (const text of userTexts(first)) expect(text).not.toContain("<memory>");

      // Meanwhile the outbox has been refused more than once and nothing is stored: then the API is "back".
      await until(
        async () => relay.calls.filter((c) => c.path === "/api/memory/events" && c.refused).length,
        (n) => n >= 2,
        "the plugin's outbox should keep trying POST /api/memory/events while the API refuses it",
      );
      expect(relay.calls.filter((c) => c.path === "/api/memory/events" && !c.refused)).toHaveLength(0);
      relay.refuse.delete("/api/memory/events");

      // Turn 3: a tool call. The model asks for memory_search; the tool answers (nothing matches that word); the model
      // replies with the result, so the turn took two model requests.
      await session.prompt('tool memory_search {"query":"zxqv"}');
      recorded = turns(await stubRequests(sandbox.stubUrl));
      expect(recorded).toHaveLength(4);
      expect(recorded[2]!.reply).toMatchObject({ kind: "tool", name: "memory_search" });
      const toolResult = recorded[3]!.messages.find((m) => m.role === "tool");
      expect(toolResult?.text).toContain("Nothing in memory matches");
      expect(recorded[3]!.reply).toMatchObject({ kind: "text", text: expect.stringContaining("tool result") });

      // Turn 4: the model tries memory_save; OpenCode asks the person (.opencode/opencode.json: "ask"); they say no.
      await session.prompt(`tool memory_save {"text":${JSON.stringify(notKept)},"kind":"fact"}`);
      expect(session.asked.map((a) => a.permission)).toEqual(["memory_save"]);
      expect(session.asked[0]).toMatchObject({ patterns: [notKept], response: "reject" });
      // Nothing with those words was saved. (The app's own pipeline may meanwhile make memories of the prompts
      // themselves, as it does for any user turn; those carry the whole prompt as their text, never this one.)
      const activeTexts = async (): Promise<string[]> => {
        const frozenNow = await api.get("frozen", { sessionID: `${run}-check`, project });
        expect(frozenNow.ok()).toBe(true);
        return ((await frozenNow.json()) as { memories: { text: string }[] }).memories.map((m) => m.text);
      };
      expect(await activeTexts()).not.toContain(notKept);

      // Turns 5 and 6: a forget dry-runs first (no question asked: nothing is removed), then the real forget asks,
      // naming what the dry run listed, and the person says no: the memory stays.
      await session.prompt(`tool memory_forget {"ids":[${JSON.stringify(beforeId)}],"dryRun":true}`);
      const dryRun = (await session.messages())
        .flatMap((m) => m.parts)
        .find((p) => p.type === "tool" && p.tool === "memory_forget");
      const output = String((dryRun?.state as { output?: unknown } | undefined)?.output ?? "");
      const confirm = /confirm: (\S+) \(it works once/.exec(output)?.[1];
      expect(confirm, `the dry run's output names a confirm: ${output}`).toBeTruthy();
      expect(session.asked).toHaveLength(1);
      await session.prompt(`tool memory_forget {"confirm":${JSON.stringify(confirm)}}`);
      expect(session.asked.map((a) => a.permission)).toEqual(["memory_save", "memory_forget"]);
      expect(session.asked[1]).toMatchObject({ response: "reject" });
      expect(session.asked[1]!.patterns).toEqual([beforeId]);
      expect(await activeTexts()).toEqual(expect.arrayContaining([before, during]));

      // Every turn so far was sent with the very same system bytes.
      recorded = turns(await stubRequests(sandbox.stubUrl));
      for (const turn of recorded) expect(turn.system).toEqual(first.system);
      const turnsBefore = recorded.length;

      // Compaction: the plugin sends the transcript to the API and puts its summary on OpenCode's compaction prompt.
      await session.summarize();
      const compress = await until(
        async () => relay.calls.find((c) => c.path === "/api/memory/compress" && c.status === 200),
        (c) => c !== undefined,
        "the plugin should have asked POST /api/memory/compress for a summary during compaction",
        15_000,
      );
      const summary = (compress?.response as { summary?: string } | undefined)?.summary ?? "";
      expect(summary, "the API answered compress with a summary").toBeTruthy();
      const compaction = (await stubRequests(sandbox.stubUrl)).filter((r) => r.tools.length === 0);
      expect(compaction, "the stub recorded the compaction request").toHaveLength(1);
      const compactionPrompt = userTexts(compaction[0]!).join("\n");
      expect(compactionPrompt).toContain(`<memory-summary>\nStrata's summary of this session so far.`);
      expect(compactionPrompt).toContain(summary);
      expect(compactionPrompt).toContain("</memory-summary>");

      // After it, the block is refreshed once (the memory saved mid-session is in it now) and stays put again.
      await session.prompt("hello again");
      await session.prompt("and once more");
      recorded = turns(await stubRequests(sandbox.stubUrl));
      expect(recorded).toHaveLength(turnsBefore + 2);
      const [afterOne, afterTwo] = recorded.slice(-2);
      expect(afterTwo!.system).toEqual(afterOne!.system);
      const refreshed = afterOne!.system.at(-1) ?? "";
      expect(refreshed).toMatch(/^<memory-frozen>\n/);
      expect(refreshed).toContain(`- [convention] ${before}`);
      expect(refreshed).toContain(`- [fact] ${during}`);
      expect(block).not.toContain(during);

      // The outbox drains: both prompts, the tool call, the transcript and the summary reach the API, each once.
      const delivered = await until(
        async () => acknowledged(relay.calls),
        ({ events }) =>
          events.some((e) => e.kind === "prompt" && e.payload.text === "and once more") &&
          events.some((e) => e.kind === "transcript") &&
          events.some((e) => e.kind === "event" && e.payload.type === "compact_summary"),
        "the outbox should deliver the whole session (the last prompt, the transcript and the compaction summary)",
        60_000,
      );
      // Stopping takes the whole sandbox with it: the script, OpenCode and the stub it started. Nothing is left listening
      // on the run's ports (an earlier fixture left both under PID 1 every run).
      const { ports } = sandbox;
      await sandbox.stop();
      sandbox = null;
      expect(await listening(ports.opencode), "opencode still listens after stop()").toBe(false);
      expect(await listening(ports.stub), "the stub provider still listens after stop()").toBe(false);
      const { events, answers } = acknowledged(relay.calls);
      expect(events.length).toBeGreaterThanOrEqual(delivered.events.length);
      const ids = events.map((e) => e.id);
      expect(new Set(ids).size, "no event id was acknowledged twice").toBe(ids.length);
      expect(answers.reduce((n, a) => n + a.accepted, 0)).toBe(ids.length);
      expect(answers.reduce((n, a) => n + a.duplicates, 0)).toBe(0);
      const prompts = events.filter((e) => e.kind === "prompt").map((e) => e.payload.text);
      expect(prompts).toContain("hello there");
      expect(prompts).toContain(`What ends the ${run} release checklist?`);
      expect(prompts.filter((t) => t === "hello there")).toHaveLength(1);
      // The prompt was captured as typed: recall's part never becomes the user's words.
      for (const text of prompts) expect(String(text)).not.toContain("<memory>");
      const tools = events.filter((e) => e.kind === "tool").map((e) => e.payload);
      expect(tools).toContainEqual({ tool: "memory_search", status: "ok", callID: expect.any(String) });
      for (const tool of tools) expect(Object.keys(tool).sort()).toEqual(["callID", "status", "tool"]);
      expect(events.some((e) => e.kind === "session" && e.payload.event === "compacted")).toBe(true);
      // And the API holds each of them: sent again, every one is a duplicate and none is accepted.
      const again = await api.post("events", { batch: events });
      expect(again.status(), await again.text()).toBe(202);
      expect(await again.json()).toEqual({ accepted: 0, duplicates: events.length });
    } finally {
      client?.stopListening();
      if (sandbox) await sandbox.stop();
      await relay.close();
      // The run's own: the plugin's store for its project, its memories, its key.
      rmSync(
        join(ROOT, ".a6g", "run", "opencode", "data", "strata", "opencode", project.replace(/[^A-Za-z0-9._-]+/g, "_")),
        {
          recursive: true,
          force: true,
        },
      );
      // Everything in the project is this run's (the pipeline's rows from its prompts included); the cleanup project
      // removes the account anyway, so a failure here is only noise.
      for (const text of [before, during, notKept]) {
        await forgetListed(api, scope, { query: `"${text}"` }).catch(() => undefined);
      }
      await revokeKeys(page, keyName);
    }
  });
});
