// Per-turn recall through the fake OpenCode host: what the API finds goes on the NEW prompt only, as a synthetic part
// after the user's own; the system prompt, earlier messages and the user's text stay byte for byte as they were; and a
// slow, failing or missing API leaves the prompt exactly as typed within the 800 ms budget.
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { MemoryHit } from "@strata/contracts";
import { renderFrozen, renderRecall } from "@strata/contracts/render";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { MS } from "../api.ts";
import * as mod from "../index.ts";
import { partIdAfter, RECALL_K } from "../recall.ts";
import { type FakeApi, freePort, startFakeApi, TOKEN } from "./fake-api.ts";
import { BASE_SYSTEM, type FakeHost, opencodeId, startHost } from "./host.ts";

const PROJECT = "github.com/acme/app";
const recalled: MemoryHit[] = [
  { _id: "6750a0000000000000000012", kind: "decision", text: "The API answers in one envelope shape." },
  { _id: "6750a0000000000000000011", kind: "preference", text: "Prefers pnpm over npm." },
] as MemoryHit[];
const frozen: MemoryHit[] = [
  { _id: "6750a0000000000000000001", kind: "convention", text: "Tests sit next to the code." },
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

async function host(url = fake.url): Promise<FakeHost> {
  const env = {
    MEMORY_API_URL: url,
    MEMORY_API_TOKEN: TOKEN,
    MEMORY_PROJECT: PROJECT,
    MEMORY_HOME: mkdtempSync(join(tmpdir(), "strata-oc-recall-")),
  };
  const started = await startHost(mod, { server: mod.makeServer(env) });
  hosts.push(started);
  return started;
}
const recallCalls = (api: FakeApi) => api.requests.filter((r) => r.path === "/api/memory/recall");
const user = (text: string) => expect.objectContaining({ type: "text", text });

describe("per-turn recall", () => {
  it("adds what the API recalled to the new prompt only, as a synthetic part after the user's own", async () => {
    fake.frozen = frozen;
    fake.recalled = recalled;
    const h = await host();
    const { parts, request } = await h.prompt("ses_r", "How should I install deps?");

    expect(parts).toHaveLength(2);
    const [typed, memory] = parts as unknown as [Record<string, unknown>, Record<string, unknown>];
    expect(typed).toEqual(user("How should I install deps?"));
    expect(typed.synthetic).toBeUndefined();
    expect(memory).toMatchObject({ type: "text", synthetic: true, sessionID: "ses_r", messageID: typed.messageID });
    expect(memory.text).toBe(renderRecall(recalled));
    expect(memory.text).toContain("<memory>\nRecalled for this message:\n- [preference] Prefers pnpm over npm.");
    expect(String(memory.id) > String(typed.id)).toBe(true);
    expect(String(memory.id)).toMatch(/^prt_[0-9a-f]{12}[0-9A-Za-z]{14}$/);

    // The system prompt is OpenCode's plus the frozen block: recall never goes there.
    expect(request.system).toEqual([BASE_SYSTEM, renderFrozen(frozen)]);
    expect(request.messages.at(-1)?.parts).toEqual(parts);

    // One call, with the session, the project and the prompt as typed.
    const calls = recallCalls(fake);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.body).toEqual({
      sessionID: "ses_r",
      scope: { project: PROJECT },
      query: "How should I install deps?",
      k: RECALL_K,
    });
    expect(calls[0]?.client).toMatch(/^opencode\//);
  });

  it("never changes a byte already sent: earlier messages and the system prompt stay as they were", async () => {
    fake.frozen = frozen;
    fake.recalled = recalled;
    const h = await host();
    const first = await h.prompt("ses_bytes", "First question.");

    fake.recalled = [{ _id: "6750a0000000000000000099", kind: "fact", text: "Something new." }] as MemoryHit[];
    const step = await h.request("ses_bytes");
    const second = await h.prompt("ses_bytes", "Second question.");

    for (const later of [step, second.request]) {
      expect(later.system).toEqual(first.request.system);
      expect(later.messages[0]).toEqual(first.request.messages[0]);
      expect(JSON.stringify(later.messages[0])).toBe(JSON.stringify(first.request.messages[0]));
    }
    // The new prompt carries this turn's recall, and only it.
    expect(second.parts).toHaveLength(2);
    expect((second.parts[1] as { text: string }).text).toBe(renderRecall(fake.recalled));
    expect(recallCalls(fake)).toHaveLength(2);
  });

  it("adds nothing when the API finds nothing", async () => {
    const h = await host();
    const { parts } = await h.prompt("ses_none", "Anything?");
    expect(parts).toEqual([user("Anything?")]);
    expect(recallCalls(fake)).toHaveLength(1);
  });

  it("leaves the prompt untouched when the API is slower than 800 ms, and doesn't wait for it", async () => {
    fake.recalled = recalled;
    fake.delays["/api/memory/recall"] = 1500;
    const h = await host();
    const started = Date.now();
    const { parts } = await h.prompt("ses_slow", "Slow one.");
    const took = Date.now() - started;

    expect(parts).toEqual([user("Slow one.")]);
    expect(recallCalls(fake)).toHaveLength(1);
    expect(took).toBeGreaterThanOrEqual(MS.recall - 50);
    expect(took).toBeLessThan(MS.recall + 400);
    expect(h.logs.some((l) => l.level === "warn" && /no answer within 800 ms/.test(l.message))).toBe(true);
  });

  it("waits one budget, not two, on a session's first prompt when the frozen block and recall are both slow", async () => {
    fake.frozen = frozen;
    fake.recalled = recalled;
    fake.delays["/api/memory/frozen"] = 1500;
    fake.delays["/api/memory/recall"] = 1500;
    const h = await host();
    const started = Date.now();
    const { parts, request } = await h.prompt("ses_both_slow", "First prompt.");
    expect(Date.now() - started).toBeLessThan(MS.recall + 400);
    expect(parts).toEqual([user("First prompt.")]);
    expect(request.system).toEqual([BASE_SYSTEM]);
  });

  it.each([
    ["down", "fail"],
    ["answering nonsense", "garbage"],
  ] as const)("fails open when the API is %s", async (_label, mode) => {
    fake.recalled = recalled;
    fake.mode = mode;
    const h = await host();
    const { parts } = await h.prompt("ses_fail", "Still works?");
    expect(parts).toEqual([user("Still works?")]);
  });

  it("fails open when nothing is listening", async () => {
    const h = await host(`http://127.0.0.1:${await freePort()}`);
    const { parts } = await h.prompt("ses_gone", "Hello?");
    expect(parts).toEqual([user("Hello?")]);
  });

  it("redacts a secret in the prompt before it's sent as the query, and leaves the user's text alone", async () => {
    fake.recalled = recalled;
    const h = await host();
    const secret = `ghp_${"a1B2".repeat(9)}`;
    const { parts } = await h.prompt("ses_secret", `Why does ${secret} fail?`);
    const query = String((recallCalls(fake)[0]?.body as { query?: string } | undefined)?.query);
    expect(query).not.toContain(secret);
    expect(query).toContain("[REDACTED:github-token]");
    expect((parts[0] as { text: string }).text).toBe(`Why does ${secret} fail?`);
  });

  it("asks nothing for an empty prompt", async () => {
    fake.recalled = recalled;
    const h = await host();
    const { parts } = await h.prompt("ses_empty", "   ");
    expect(parts).toHaveLength(1);
    expect(recallCalls(fake)).toHaveLength(0);
  });

  it("captures the prompt once, as typed, never with the recalled text", async () => {
    fake.recalled = recalled;
    const h = await host();
    await h.prompt("ses_capture", "Remember that I use pnpm.");
    await h.dispose();
    hosts = hosts.filter((x) => x !== h);
    const prompts = [...fake.events.values()].filter((e) => e.kind === "prompt");
    expect(prompts).toHaveLength(1);
    expect(prompts[0]?.payload).toMatchObject({ role: "user", text: "Remember that I use pnpm." });
    expect(JSON.stringify(prompts[0]?.payload)).not.toContain("<memory>");
  });
});

describe("partIdAfter", () => {
  it("sorts after every part the message has, even one stamped later than now", () => {
    const now = Date.now();
    const own = opencodeId("prt");
    expect(partIdAfter([{ id: own }], now) > own).toBe(true);
    const future = partIdAfter([], now + 60_000);
    const next = partIdAfter([{ id: own }, { id: future }], now);
    expect(next > future).toBe(true);
    expect(next.slice(4, 16)).toBe((BigInt(`0x${future.slice(4, 16)}`) + 1n).toString(16).padStart(12, "0"));
  });

  it("ignores ids that aren't OpenCode's", () => {
    const now = Date.now();
    const id = partIdAfter([{ id: "something" }, { id: 42 }, {}], now);
    expect(id.slice(4, 16)).toBe(((BigInt(now) * 4096n) & ((1n << 48n) - 1n)).toString(16).padStart(12, "0"));
  });
});
