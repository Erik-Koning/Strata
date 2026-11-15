// A real OpenCode in the team's sandbox, for the OpenCode journey: `scripts/oc-sandbox.sh serve` (never a bare
// `opencode`), with the repository's plugin loaded, the stub model provider on a port of the run's own, and the plugin
// pointed at a relay this file runs in front of the app. The relay is what lets a spec refuse the API for a while (to
// see the outbox retry) and read what the plugin sent and what the API answered, since only the API touches MongoDB
// and nothing lists a session's events. The stub's record (GET /_stub/requests) is what the model saw: every system
// entry's bytes, every message's text, the tools offered.
//
// Everything OpenCode keeps lands under .a6g/run/opencode/ in this checkout (the sandbox's rule); the operator's own
// OpenCode is never read. The token the plugin gets is an API key the spec made on /connect, handed over in the
// sandbox's environment (the script passes MEMORY_* through), never on a command line.
import { type ChildProcess, spawn } from "node:child_process";
import { createServer as createHttpServer, type IncomingMessage, type Server } from "node:http";
import { createServer as createNetServer } from "node:net";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
const SANDBOX = resolve(ROOT, "scripts", "oc-sandbox.sh");
export const STUB_MODEL = { providerID: "stub", modelID: "stub-1" };

export function freePort(): Promise<number> {
  return new Promise((done, fail) => {
    const server = createNetServer();
    server.once("error", fail);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      const port = typeof address === "object" && address ? address.port : 0;
      server.close(() => done(port));
    });
  });
}

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((done, fail) => {
    const parts: Buffer[] = [];
    req.on("data", (chunk: Buffer) => parts.push(chunk));
    req.on("end", () => done(Buffer.concat(parts).toString("utf8")));
    req.on("error", fail);
  });
}

// One request the plugin made to the API, and what it got back.
export interface Relayed {
  method: string;
  path: string;
  body: unknown;
  // What the relay answered: the API's status, or 503 while the path was refused.
  status: number;
  response: unknown;
  refused: boolean;
}

export interface Relay {
  url: string;
  calls: Relayed[];
  // Paths the relay answers 503 to without asking the API ("the API is down" to the plugin, which backs off and retries).
  refuse: Set<string>;
  close(): Promise<void>;
}

const parse = (text: string): unknown => {
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
};

// A relay on this machine in front of the app at `apiBase`: the plugin accepts plain http only to this machine, so
// this is the one way to stand between it and the team's app.
export async function startRelay(apiBase: string): Promise<Relay> {
  const calls: Relayed[] = [];
  const refuse = new Set<string>();
  const server: Server = createHttpServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://relay");
    const path = url.pathname;
    const text = await readBody(req);
    const body = text ? parse(text) : null;
    const answer = (status: number, payload: string, type = "application/json"): void => {
      res.writeHead(status, { "content-type": type });
      res.end(payload);
    };
    if (refuse.has(path)) {
      const payload = { error: { code: "unavailable", message: "refused by the journey's relay" } };
      calls.push({ method: req.method ?? "", path, body, status: 503, response: payload, refused: true });
      return answer(503, JSON.stringify(payload));
    }
    try {
      const headers: Record<string, string> = {};
      for (const name of ["authorization", "content-type", "x-memory-client"]) {
        const value = req.headers[name];
        if (typeof value === "string") headers[name] = value;
      }
      const upstream = await fetch(`${apiBase}${path}${url.search}`, {
        method: req.method,
        headers,
        body: text || undefined,
        redirect: "manual",
      });
      const payload = await upstream.text();
      calls.push({
        method: req.method ?? "",
        path,
        body,
        status: upstream.status,
        response: parse(payload),
        refused: false,
      });
      answer(upstream.status, payload, upstream.headers.get("content-type") ?? "application/json");
    } catch (error) {
      const payload = { error: { code: "relay", message: error instanceof Error ? error.message : String(error) } };
      calls.push({ method: req.method ?? "", path, body, status: 502, response: payload, refused: false });
      answer(502, JSON.stringify(payload));
    }
  });
  await new Promise<void>((done, fail) => {
    server.once("error", fail);
    server.listen(0, "127.0.0.1", () => done());
  });
  const address = server.address();
  const port = typeof address === "object" && address ? address.port : 0;
  return {
    url: `http://127.0.0.1:${port}`,
    calls,
    refuse,
    close: () =>
      new Promise((done) => {
        server.closeAllConnections();
        server.close(() => done());
      }),
  };
}

export interface SandboxOptions {
  // The plugin's settings, handed to the sandbox in its environment.
  apiUrl: string;
  token: string;
  project: string;
  // How long to give `opencode serve` to listen. The first run on a machine installs opencode-ai from npm first.
  startMs?: number;
}

export interface Sandbox {
  // The OpenCode server's address.
  url: string;
  // The stub model provider's address (its record is GET <stubUrl>/_stub/requests).
  stubUrl: string;
  // Everything the sandbox script and opencode printed so far.
  output(): string;
  stop(): Promise<void>;
}

// What the stub model provider recorded for one model request (scripts/stub-provider.ts, RecordedRequest).
export interface StubRequest {
  ts: string;
  system: string[];
  messages: { role: string; text: string }[];
  tools: string[];
  reply: { kind: "text"; text: string } | { kind: "tool"; name: string; arguments: string; id: string };
}

export async function stubRequests(stubUrl: string): Promise<StubRequest[]> {
  const response = await fetch(`${stubUrl}/_stub/requests`);
  if (!response.ok) throw new Error(`the stub provider's record answered ${response.status}`);
  return (await response.json()) as StubRequest[];
}

// Runs `scripts/oc-sandbox.sh serve` on ports of the run's own and waits, within a bound, for it to listen.
export async function startSandbox(options: SandboxOptions): Promise<Sandbox> {
  const [port, stubPort] = await Promise.all([freePort(), freePort()]);
  const stubUrl = `http://127.0.0.1:${stubPort}`;
  const env: Record<string, string> = {};
  // The sandbox builds opencode's environment from an allowlist; what it needs from ours is PATH and HOME (for npm and
  // git), the stub's port, and the plugin's three settings. The token goes in the environment, never an argument.
  for (const name of ["PATH", "HOME", "TMPDIR", "LANG", "LC_ALL", "TERM", "USER", "SHELL"]) {
    const value = process.env[name];
    if (value) env[name] = value;
  }
  Object.assign(env, {
    STUB_PORT: String(stubPort),
    MEMORY_API_URL: options.apiUrl,
    MEMORY_API_TOKEN: options.token,
    MEMORY_PROJECT: options.project,
    NO_COLOR: "1",
  });
  const child: ChildProcess = spawn(SANDBOX, ["serve", "--port", String(port), "--hostname", "127.0.0.1"], {
    cwd: ROOT,
    env,
    stdio: ["ignore", "pipe", "pipe"],
  });
  let output = "";
  child.stdout?.on("data", (chunk: Buffer) => {
    output += chunk.toString();
  });
  child.stderr?.on("data", (chunk: Buffer) => {
    output += chunk.toString();
  });
  const exit: { seen: { code: number | null; signal: NodeJS.Signals | null } | null } = { seen: null };
  child.on("exit", (code, signal) => {
    exit.seen = { code, signal };
  });

  const stop = (): Promise<void> =>
    new Promise((done) => {
      if (exit.seen || child.exitCode !== null) return done();
      const timer = setTimeout(() => {
        child.kill("SIGKILL");
      }, 10_000);
      child.once("exit", () => {
        clearTimeout(timer);
        done();
      });
      // SIGTERM: opencode disposes its plugins (the outbox's last flush) and exits; the script stops the stub it started.
      child.kill("SIGTERM");
    });

  const startMs = options.startMs ?? 180_000;
  const started = Date.now();
  while (!/opencode server listening on/.test(output)) {
    if (exit.seen) {
      throw new Error(
        `the sandbox exited (code ${exit.seen.code}, signal ${exit.seen.signal}) before opencode listened:\n${output.trim()}`,
      );
    }
    if (Date.now() - started > startMs) {
      await stop();
      throw new Error(
        `opencode serve didn't listen within ${Math.round(startMs / 1000)} s (the first run on a machine installs ` +
          `opencode-ai from npm: see .a6g/run/opencode/install.log). The sandbox said:\n${output.trim()}`,
      );
    }
    await new Promise((tick) => setTimeout(tick, 200));
  }
  return { url: `http://127.0.0.1:${port}`, stubUrl, output: () => output, stop };
}

// A permission OpenCode asked a person for (its `permission.asked` event in 1.19.5).
export interface Asked {
  id: string;
  sessionID: string;
  permission: string;
  patterns: string[];
  metadata: Record<string, unknown>;
  // What the session was told.
  response: "once" | "always" | "reject";
}

export interface OpenCodeSession {
  id: string;
  // Sends a prompt and waits for the turn to end (OpenCode answers once the model has replied), within a bound: a turn
  // that never ends fails with what the stub recorded, so a plugin that never reached the stub is told from a timeout.
  prompt(text: string, boundMs?: number): Promise<void>;
  // Compaction, through the server's own route: the plugin's compacting hook runs inside it.
  summarize(): Promise<void>;
  // The session's messages as OpenCode keeps them.
  messages(): Promise<StoredMessage[]>;
  // The permissions OpenCode asked for so far, each with the answer this client gave.
  asked: Asked[];
}

export interface StoredMessage {
  info: { id: string; role: "user" | "assistant"; summary?: boolean };
  parts: {
    id: string;
    type: string;
    text?: string;
    synthetic?: boolean;
    tool?: string;
    state?: Record<string, unknown>;
  }[];
}

export interface OpenCodeClientOptions {
  // What to answer each permission OpenCode asks for, by its name; anything else is rejected.
  answer?: (asked: Omit<Asked, "response">) => Asked["response"];
}

// OpenCode's HTTP API (the SDK's routes), driven directly so nothing but this machine's sandbox is talked to.
export class OpenCodeClient {
  private readonly base: string;
  private readonly stubUrl: string;
  private readonly answer: NonNullable<OpenCodeClientOptions["answer"]>;
  private readonly directory: string;
  readonly asked: Asked[] = [];
  private events: AbortController | null = null;

  constructor(sandbox: Sandbox, options: OpenCodeClientOptions = {}) {
    this.base = sandbox.url;
    this.stubUrl = sandbox.stubUrl;
    this.answer = options.answer ?? (() => "reject");
    this.directory = `directory=${encodeURIComponent(ROOT)}`;
  }

  private url(path: string): string {
    return `${this.base}${path}?${this.directory}`;
  }

  private async post(path: string, body: unknown, signal?: AbortSignal): Promise<Response> {
    return fetch(this.url(path), {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
      signal,
    });
  }

  // Listens to OpenCode's event stream and answers each permission it asks for. Started before the first prompt.
  async listen(): Promise<void> {
    const controller = new AbortController();
    this.events = controller;
    const response = await fetch(this.url("/event"), { signal: controller.signal });
    if (!response.ok || !response.body) throw new Error(`OpenCode's event stream answered ${response.status}`);
    const reader = response.body.getReader();
    const asked = this.asked;
    const answer = this.answer;
    const reply = (sessionID: string, permissionID: string, body: { response: Asked["response"] }) =>
      this.post(`/session/${sessionID}/permissions/${permissionID}`, body);
    void (async () => {
      let buffer = "";
      try {
        for (;;) {
          const { value, done } = await reader.read();
          if (done) break;
          buffer += Buffer.from(value).toString("utf8");
          const frames = buffer.split("\n\n");
          buffer = frames.pop() ?? "";
          for (const frame of frames) {
            const data = frame
              .split("\n")
              .filter((line) => line.startsWith("data:"))
              .map((line) => line.slice(5).trim())
              .join("\n");
            if (!data) continue;
            let event: { type?: string; properties?: Record<string, unknown> };
            try {
              event = JSON.parse(data) as typeof event;
            } catch {
              continue;
            }
            if (event.type !== "permission.asked") continue;
            const p = event.properties ?? {};
            const request = {
              id: String(p.id ?? ""),
              sessionID: String(p.sessionID ?? ""),
              permission: String(p.permission ?? p.type ?? ""),
              patterns: Array.isArray(p.patterns) ? p.patterns.map(String) : [],
              metadata: (p.metadata as Record<string, unknown>) ?? {},
            };
            const response = answer(request);
            asked.push({ ...request, response });
            await reply(request.sessionID, request.id, { response });
          }
        }
      } catch {
        // The stream ends with the server, or when this client stops listening.
      }
    })();
  }

  stopListening(): void {
    this.events?.abort();
    this.events = null;
  }

  async createSession(title: string): Promise<OpenCodeSession> {
    const created = await this.post("/session", { title });
    if (!created.ok) throw new Error(`OpenCode refused to create a session: ${created.status} ${await created.text()}`);
    const { id } = (await created.json()) as { id: string };
    const post = this.post.bind(this);
    const url = this.url.bind(this);
    const stubUrl = this.stubUrl;
    return {
      id,
      asked: this.asked,
      async prompt(text, boundMs = 60_000) {
        const before = (await stubRequests(stubUrl)).length;
        const signal = AbortSignal.timeout(boundMs);
        let response: Response;
        try {
          response = await post(
            `/session/${id}/message`,
            { parts: [{ type: "text", text }], model: STUB_MODEL },
            signal,
          );
        } catch (error) {
          const after = (await stubRequests(stubUrl).catch(() => [])).length;
          const reached = after - before;
          throw new Error(
            reached === 0
              ? `the prompt ${JSON.stringify(text)} didn't finish within ${boundMs / 1000} s and the stub provider recorded no ` +
                  `request for it: OpenCode (with the plugin loaded) never reached the stub at ${stubUrl}. ` +
                  `(${error instanceof Error ? error.message : String(error)})`
              : `the prompt ${JSON.stringify(text)} didn't finish within ${boundMs / 1000} s though the stub answered ${reached} ` +
                  `request(s) for it: OpenCode didn't end the turn. (${error instanceof Error ? error.message : String(error)})`,
          );
        }
        if (!response.ok) {
          throw new Error(
            `OpenCode answered ${response.status} to the prompt ${JSON.stringify(text)}: ${await response.text()}`,
          );
        }
      },
      async summarize() {
        const response = await post(`/session/${id}/summarize`, STUB_MODEL, AbortSignal.timeout(60_000));
        if (!response.ok)
          throw new Error(`OpenCode answered ${response.status} to summarize: ${await response.text()}`);
      },
      async messages() {
        const response = await fetch(url(`/session/${id}/message`));
        if (!response.ok) throw new Error(`OpenCode answered ${response.status} listing the session's messages`);
        return (await response.json()) as StoredMessage[];
      },
    };
  }
}

// Polls until `read` gives a value `ok` accepts, within a bound; otherwise fails with `why` and the last value seen.
export async function until<T>(
  read: () => Promise<T>,
  ok: (value: T) => boolean,
  why: string,
  boundMs = 30_000,
  everyMs = 250,
): Promise<T> {
  const started = Date.now();
  let last: T = await read();
  while (!ok(last)) {
    if (Date.now() - started > boundMs) {
      throw new Error(
        `${why} (waited ${Math.round(boundMs / 1000)} s; last seen: ${JSON.stringify(last).slice(0, 1500)})`,
      );
    }
    await new Promise((tick) => setTimeout(tick, everyMs));
    last = await read();
  }
  return last;
}
