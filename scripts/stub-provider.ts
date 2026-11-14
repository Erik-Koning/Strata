// A stub OpenAI-compatible provider for the OpenCode sandbox (scripts/oc-sandbox.sh). It stands in for a real model so
// a real `opencode` can run against the team's app with no key anywhere: it answers chat completions (streaming and
// not) deterministically, and it keeps a record of every request it received, so a test can compare the system prompt
// bytes across requests or see what the plugin put into a prompt.
//
// It binds 127.0.0.1 only: a provider endpoint with no authentication must never be reachable from off this machine.
// It also answers only requests whose Host header names this machine (127.0.0.1, localhost, ::1): a page in a browser
// on this machine can't read the record through a name that resolves here (DNS rebinding).
//
//   node scripts/stub-provider.ts                      # 127.0.0.1:9318 (STUB_PORT changes the port)
//   STUB_RECORD_FILE=requests.jsonl node scripts/stub-provider.ts   # also appends each request to that file
//
// Replies, from the last user message's text:
//   "echo-system …"            the system messages the request carried, joined with "\n---\n" (byte for byte);
//   "tool <name> <json args>"  one tool call to that tool with those arguments (then the next turn answers as usual);
//   anything else              "stub: " and the text.
// Own routes, for tests:  GET /_stub/health, GET /_stub/requests (the record), DELETE /_stub/requests (clears it).
import { appendFileSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { fileURLToPath } from "node:url";

export const HOST = "127.0.0.1";
export const DEFAULT_PORT = 9318;
export const MODEL = "stub-1";

type ContentPart = { type?: string; text?: string };
type Message = { role: string; content?: string | ContentPart[] | null; tool_call_id?: string; name?: string };
type Tool = { type?: string; function?: { name?: string; description?: string; parameters?: unknown } };
interface ChatRequest {
  model?: string;
  messages?: Message[];
  tools?: Tool[];
  stream?: boolean;
}

// One recorded request: what the provider was asked, as the model would see it.
export interface RecordedRequest {
  ts: string;
  path: string;
  model: string | null;
  stream: boolean;
  // Every system message's text, in order. The plugin's frozen block is the last entry OpenCode sends.
  system: string[];
  // Every message, flattened to its text (tool results included), in order.
  messages: { role: string; text: string }[];
  tools: string[];
  reply: Reply;
}

export type Reply = { kind: "text"; text: string } | { kind: "tool"; name: string; arguments: string; id: string };

export interface StubOptions {
  port?: number;
  recordFile?: string;
}

export interface Stub {
  server: Server;
  // The address it listens on, once started.
  url: string;
  requests: RecordedRequest[];
  close(): Promise<void>;
}

export function textOf(content: Message["content"]): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content.map((part) => (typeof part.text === "string" ? part.text : "")).join("");
}

// What the stub says to a request. Pure: the same request always gives the same reply.
export function decide(request: ChatRequest): Reply {
  const messages = request.messages ?? [];
  const lastUser = [...messages].reverse().find((m) => m.role === "user");
  const text = textOf(lastUser?.content).trim();
  const lastMessage = messages[messages.length - 1];
  // A tool's result just came back: answer with it, so the turn ends.
  if (lastMessage?.role === "tool") {
    return { kind: "text", text: `stub: tool result ${textOf(lastMessage.content).slice(0, 400)}` };
  }
  if (text.startsWith("echo-system")) {
    const system = messages.filter((m) => m.role === "system").map((m) => textOf(m.content));
    return { kind: "text", text: system.join("\n---\n") };
  }
  const tool = /^tool\s+([A-Za-z0-9_.-]+)\s+(\{[\s\S]*\})\s*$/.exec(text);
  if (tool) {
    const name = tool[1] ?? "";
    const offered = (request.tools ?? []).some((t) => t.function?.name === name);
    if (offered) {
      let args = tool[2] ?? "{}";
      try {
        args = JSON.stringify(JSON.parse(args));
      } catch {
        // Sent as typed; the model may be asked for broken JSON on purpose.
      }
      return { kind: "tool", name, arguments: args, id: `call_${hash(text)}` };
    }
    return { kind: "text", text: `stub: no tool named ${name} was offered` };
  }
  return { kind: "text", text: `stub: ${text.slice(0, 2000)}` };
}

export function record(request: ChatRequest, path: string, reply: Reply): RecordedRequest {
  const messages = request.messages ?? [];
  return {
    ts: new Date().toISOString(),
    path,
    model: request.model ?? null,
    stream: request.stream === true,
    system: messages.filter((m) => m.role === "system").map((m) => textOf(m.content)),
    messages: messages.map((m) => ({ role: m.role, text: textOf(m.content) })),
    tools: (request.tools ?? []).map((t) => t.function?.name ?? "").filter(Boolean),
    reply,
  };
}

function hash(text: string): string {
  let h = 2166136261;
  for (let i = 0; i < text.length; i++) h = (Math.imul(h ^ text.charCodeAt(i), 16777619) >>> 0) as number;
  return h.toString(16).padStart(8, "0");
}

function usage(request: ChatRequest, reply: Reply) {
  const prompt = Math.ceil(JSON.stringify(request.messages ?? []).length / 4);
  const completion = Math.ceil((reply.kind === "text" ? reply.text : reply.arguments).length / 4) + 1;
  return { prompt_tokens: prompt, completion_tokens: completion, total_tokens: prompt + completion };
}

function completion(id: string, request: ChatRequest, reply: Reply) {
  const message =
    reply.kind === "text"
      ? { role: "assistant", content: reply.text }
      : {
          role: "assistant",
          content: null,
          tool_calls: [{ id: reply.id, type: "function", function: { name: reply.name, arguments: reply.arguments } }],
        };
  return {
    id,
    object: "chat.completion",
    created: Math.floor(Date.now() / 1000),
    model: request.model ?? MODEL,
    choices: [{ index: 0, message, finish_reason: reply.kind === "text" ? "stop" : "tool_calls", logprobs: null }],
    usage: usage(request, reply),
  };
}

function* chunks(id: string, request: ChatRequest, reply: Reply): Generator<unknown> {
  const created = Math.floor(Date.now() / 1000);
  const base = { id, object: "chat.completion.chunk", created, model: request.model ?? MODEL };
  const choice = (delta: unknown, finish: string | null) => ({
    ...base,
    choices: [{ index: 0, delta, finish_reason: finish, logprobs: null }],
  });
  yield choice({ role: "assistant", content: "" }, null);
  if (reply.kind === "text") {
    // In pieces, like a real stream, split at a fixed width so the pieces are deterministic too.
    for (let i = 0; i < reply.text.length; i += 48) yield choice({ content: reply.text.slice(i, i + 48) }, null);
    yield choice({}, "stop");
  } else {
    yield choice(
      { tool_calls: [{ index: 0, id: reply.id, type: "function", function: { name: reply.name, arguments: "" } }] },
      null,
    );
    yield choice({ tool_calls: [{ index: 0, function: { arguments: reply.arguments } }] }, null);
    yield choice({}, "tool_calls");
  }
  yield { ...base, choices: [], usage: usage(request, reply) };
}

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const parts: Buffer[] = [];
    req.on("data", (chunk: Buffer) => parts.push(chunk));
    req.on("end", () => resolve(Buffer.concat(parts).toString("utf8")));
    req.on("error", reject);
  });
}

function json(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(body));
}

// The Host header names this machine, with or without a port: 127.0.0.1, localhost, [::1]. Anything else is a request
// steered here through another name, and is refused before any route is looked at.
export function hostIsLocal(host: string | undefined): boolean {
  if (!host) return false;
  const name = host.startsWith("[") ? host.slice(0, host.indexOf("]") + 1) : host.replace(/:\d+$/, "");
  return name === "127.0.0.1" || name === "localhost" || name === "[::1]";
}

export function createStub(options: StubOptions = {}): Stub {
  const requests: RecordedRequest[] = [];
  let counter = 0;

  const server = createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://stub");
    const path = url.pathname.replace(/\/+$/, "") || "/";
    try {
      if (!hostIsLocal(req.headers.host)) {
        return json(res, 421, {
          error: { message: "the stub answers only to this machine's own names", type: "misdirected_request" },
        });
      }
      if (req.method === "GET" && path === "/_stub/health") return json(res, 200, { ok: true, model: MODEL });
      if (req.method === "GET" && path === "/_stub/requests") return json(res, 200, requests);
      if (req.method === "DELETE" && path === "/_stub/requests") {
        requests.length = 0;
        return json(res, 200, { ok: true });
      }
      if (req.method === "GET" && /\/models$/.test(path)) {
        return json(res, 200, {
          object: "list",
          data: [{ id: MODEL, object: "model", created: 0, owned_by: "strata-stub" }],
        });
      }
      if (req.method === "POST" && /\/chat\/completions$/.test(path)) {
        let request: ChatRequest;
        try {
          request = JSON.parse(await readBody(req)) as ChatRequest;
        } catch {
          return json(res, 400, { error: { message: "the body isn't JSON", type: "invalid_request_error" } });
        }
        const reply = decide(request);
        const recorded = record(request, path, reply);
        requests.push(recorded);
        if (options.recordFile) appendFileSync(options.recordFile, `${JSON.stringify(recorded)}\n`);
        const id = `chatcmpl-stub-${++counter}`;
        if (request.stream) {
          res.writeHead(200, {
            "content-type": "text/event-stream",
            "cache-control": "no-cache",
            connection: "keep-alive",
          });
          for (const chunk of chunks(id, request, reply)) res.write(`data: ${JSON.stringify(chunk)}\n\n`);
          res.end("data: [DONE]\n\n");
          return;
        }
        return json(res, 200, completion(id, request, reply));
      }
      json(res, 404, { error: { message: `no route ${req.method} ${path}`, type: "invalid_request_error" } });
    } catch (error) {
      json(res, 500, {
        error: { message: error instanceof Error ? error.message : String(error), type: "server_error" },
      });
    }
  });

  const stub: Stub = {
    server,
    requests,
    get url() {
      const address = server.address() as AddressInfo | null;
      return address ? `http://${HOST}:${address.port}` : "";
    },
    close: () =>
      new Promise((resolve, reject) => {
        server.closeAllConnections();
        server.close((error) => (error ? reject(error) : resolve()));
      }),
  };
  return stub;
}

export function listen(stub: Stub, port: number): Promise<void> {
  return new Promise((resolve, reject) => {
    stub.server.once("error", reject);
    // 127.0.0.1 only, never 0.0.0.0 or :: — the sandbox's provider is this machine's alone.
    stub.server.listen(port, HOST, () => resolve());
  });
}

async function main(): Promise<void> {
  const port = Number(process.env.STUB_PORT ?? DEFAULT_PORT);
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    console.error(`stub-provider: STUB_PORT must be a port number, not ${JSON.stringify(process.env.STUB_PORT)}`);
    process.exit(2);
  }
  const stub = createStub({ recordFile: process.env.STUB_RECORD_FILE || undefined });
  await listen(stub, port);
  console.log(`stub-provider: listening on ${stub.url}/v1 (model ${MODEL})`);
  const stop = () => void stub.close().then(() => process.exit(0));
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  main().catch((error) => {
    console.error(`stub-provider: ${error instanceof Error ? error.message : String(error)}`);
    process.exit(1);
  });
}
