// The stub provider the OpenCode sandbox runs against: deterministic replies, a faithful record, loopback only.
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { request } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import {
  createStub,
  decide,
  HOST,
  hostIsLocal,
  listen,
  MODEL,
  type RecordedRequest,
  type Stub,
} from "../stub-provider.ts";

let stub: Stub;
let dir: string;

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), "stub-provider-"));
  stub = createStub({ recordFile: join(dir, "requests.jsonl") });
  await listen(stub, 0);
});

afterAll(async () => {
  await stub.close();
  rmSync(dir, { recursive: true, force: true });
});

async function chat(body: unknown): Promise<Response> {
  return fetch(`${stub.url}/v1/chat/completions`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: "Bearer stub" },
    body: JSON.stringify(body),
  });
}

function sse(text: string): unknown[] {
  return text
    .split("\n\n")
    .filter((line) => line.startsWith("data: ") && line !== "data: [DONE]")
    .map((line) => JSON.parse(line.slice(6)));
}

describe("the stub provider", () => {
  test("binds 127.0.0.1 only", () => {
    const address = stub.server.address() as AddressInfo;
    expect(address.address).toBe("127.0.0.1");
    expect(HOST).toBe("127.0.0.1");
  });

  test("answers only to this machine's own names (no DNS rebinding)", async () => {
    expect(hostIsLocal("127.0.0.1:9318")).toBe(true);
    expect(hostIsLocal("localhost")).toBe(true);
    expect(hostIsLocal("[::1]:9318")).toBe(true);
    expect(hostIsLocal("stub.attacker.example:9318")).toBe(false);
    expect(hostIsLocal(undefined)).toBe(false);
    // fetch won't send a Host of one's own (a forbidden header), so a plain request stands in for the browser.
    const steered = await new Promise<number>((resolve, reject) => {
      const { port } = stub.server.address() as AddressInfo;
      request({ host: HOST, port, path: "/_stub/requests", headers: { host: "stub.attacker.example" } }, (res) => {
        res.resume();
        resolve(res.statusCode ?? 0);
      })
        .on("error", reject)
        .end();
    });
    expect(steered).toBe(421);
    const health = await fetch(`${stub.url}/_stub/health`);
    expect(health.status).toBe(200);
  });

  test("lists its one model", async () => {
    const response = await fetch(`${stub.url}/v1/models`);
    expect(response.status).toBe(200);
    const body = (await response.json()) as { data: { id: string }[] };
    expect(body.data.map((m) => m.id)).toEqual([MODEL]);
  });

  test("answers a plain completion deterministically", async () => {
    const body = { model: MODEL, messages: [{ role: "user", content: "hello" }] };
    const first = (await (await chat(body)).json()) as {
      choices: { message: { content: string }; finish_reason: string }[];
    };
    const second = (await (await chat(body)).json()) as typeof first;
    expect(first.choices[0]?.message.content).toBe("stub: hello");
    expect(first.choices[0]?.finish_reason).toBe("stop");
    expect(second.choices[0]?.message.content).toBe(first.choices[0]?.message.content);
  });

  test("streams the same text as SSE chunks ending in [DONE], with usage", async () => {
    const response = await chat({
      model: MODEL,
      stream: true,
      messages: [{ role: "user", content: [{ type: "text", text: "a".repeat(100) }] }],
    });
    expect(response.headers.get("content-type")).toBe("text/event-stream");
    const text = await response.text();
    expect(text.trimEnd().endsWith("data: [DONE]")).toBe(true);
    const chunks = sse(text) as {
      choices: { delta: { content?: string }; finish_reason: string | null }[];
      usage?: unknown;
    }[];
    const content = chunks.flatMap((c) => c.choices.map((ch) => ch.delta.content ?? "")).join("");
    expect(content).toBe(`stub: ${"a".repeat(100)}`);
    expect(chunks.some((c) => c.choices.some((ch) => ch.finish_reason === "stop"))).toBe(true);
    expect(chunks[chunks.length - 1]?.usage).toBeTruthy();
  });

  test("echoes the system messages byte for byte on request", async () => {
    const system = ["You are OpenCode.", "<memory>\n- prefers tabs\n</memory>"];
    const response = await chat({
      model: MODEL,
      messages: [...system.map((content) => ({ role: "system", content })), { role: "user", content: "echo-system" }],
    });
    const body = (await response.json()) as { choices: { message: { content: string } }[] };
    expect(body.choices[0]?.message.content).toBe(system.join("\n---\n"));
  });

  test("calls a tool it was offered, and never one it wasn't", async () => {
    const tools = [{ type: "function", function: { name: "memory_search", parameters: {} } }];
    const called = decide({ tools, messages: [{ role: "user", content: 'tool memory_search {"query": "tabs"}' }] });
    expect(called).toMatchObject({ kind: "tool", name: "memory_search", arguments: '{"query":"tabs"}' });
    const refused = decide({ tools, messages: [{ role: "user", content: 'tool memory_forget {"ids": []}' }] });
    expect(refused).toMatchObject({ kind: "text", text: "stub: no tool named memory_forget was offered" });

    const response = await chat({
      model: MODEL,
      stream: true,
      tools,
      messages: [{ role: "user", content: 'tool memory_search {"query": "tabs"}' }],
    });
    const chunks = sse(await response.text()) as {
      choices: {
        delta: { tool_calls?: { function: { name?: string; arguments: string } }[] };
        finish_reason: string | null;
      }[];
    }[];
    const calls = chunks.flatMap((c) => c.choices.flatMap((ch) => ch.delta.tool_calls ?? []));
    expect(calls[0]?.function.name).toBe("memory_search");
    expect(calls.map((c) => c.function.arguments).join("")).toBe('{"query":"tabs"}');
    expect(chunks.some((c) => c.choices.some((ch) => ch.finish_reason === "tool_calls"))).toBe(true);
  });

  test("answers a tool result so the turn ends", () => {
    const reply = decide({
      messages: [
        { role: "user", content: 'tool memory_search {"query": "tabs"}' },
        { role: "assistant", content: null },
        { role: "tool", tool_call_id: "call_1", content: "2 memories" },
      ],
    });
    expect(reply).toEqual({ kind: "text", text: "stub: tool result 2 memories" });
  });

  test("records every request, in the file too, and clears on request", async () => {
    await fetch(`${stub.url}/_stub/requests`, { method: "DELETE" });
    await chat({
      model: MODEL,
      messages: [
        { role: "system", content: "S" },
        { role: "user", content: "one" },
      ],
    });
    await chat({
      model: MODEL,
      messages: [
        { role: "system", content: "S" },
        { role: "user", content: "two" },
      ],
    });
    const recorded = (await (await fetch(`${stub.url}/_stub/requests`)).json()) as RecordedRequest[];
    expect(recorded.map((r) => r.messages.at(-1)?.text)).toEqual(["one", "two"]);
    expect(recorded.map((r) => r.system)).toEqual([["S"], ["S"]]);
    expect(recorded[0]?.reply).toEqual({ kind: "text", text: "stub: one" });
    const lines = readFileSync(join(dir, "requests.jsonl"), "utf8").trim().split("\n");
    expect(lines.length).toBeGreaterThanOrEqual(2);
    expect(JSON.parse(lines[lines.length - 1] ?? "{}")).toMatchObject({ reply: { text: "stub: two" } });
    await fetch(`${stub.url}/_stub/requests`, { method: "DELETE" });
    expect(await (await fetch(`${stub.url}/_stub/requests`)).json()).toEqual([]);
  });

  test("refuses what it doesn't speak", async () => {
    expect((await fetch(`${stub.url}/v1/embeddings`, { method: "POST", body: "{}" })).status).toBe(404);
    const bad = await fetch(`${stub.url}/v1/chat/completions`, { method: "POST", body: "not json" });
    expect(bad.status).toBe(400);
  });
});
