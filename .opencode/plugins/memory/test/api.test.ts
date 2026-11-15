import { createServer, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import type { MemoryEvent } from "@strata/contracts";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type ApiFailure, makeApi } from "../api.ts";
import { CLIENT } from "../config.ts";
import { type FakeApi, freePort, startFakeApi, TOKEN } from "./fake-api.ts";

const scope = { project: "github.com/acme/app" };
const event = (id: string): MemoryEvent => ({ id, sessionID: "ses_1", scope, kind: "prompt", payload: {}, ts: 1 });

let fake: FakeApi;
let failures: ApiFailure[];
beforeEach(async () => {
  fake = await startFakeApi();
  failures = [];
});
afterEach(async () => {
  await fake.close();
});
const apiFor = (url: string, token = TOKEN) => makeApi({ apiUrl: url, token }, { onFailure: (f) => failures.push(f) });

describe("api", () => {
  it("sends the token as a bearer header and says which client it is", async () => {
    await apiFor(fake.url).recall({ sessionID: "ses_1", scope, query: "tabs or spaces" });
    expect(fake.requests).toHaveLength(1);
    expect(fake.requests[0]?.authorization).toBe(`Bearer ${TOKEN}`);
    expect(fake.requests[0]?.client).toBe(CLIENT);
    expect(CLIENT).toMatch(/^opencode\//);
  });

  it("calls each of the API's routes with the contracts' shapes", async () => {
    fake.frozen = [{ _id: "6750a0000000000000000001", kind: "preference", text: "Tabs." }];
    fake.recalled = [{ _id: "6750a0000000000000000002", kind: "fact", text: "Node 24." }];
    const api = apiFor(fake.url);
    expect(await api.events([event("01J0000000000000000000000A")])).toEqual({ accepted: 1, duplicates: 0 });
    expect(await api.recall({ sessionID: "ses_1", scope, query: "q" })).toEqual(fake.recalled);
    expect(await api.frozen({ sessionID: "ses_1", project: scope.project })).toEqual(fake.frozen);
    expect(await api.compress({ sessionID: "ses_1", scope, messages: [{ role: "user", text: "hi" }] })).toBe(
      "A summary.",
    );
    expect((await api.save({ scope, text: "Use pnpm." }))?.memory.text).toBe("Use pnpm.");
    expect(await api.forget({ scope, ids: ["6750a0000000000000000002"], dryRun: true })).toMatchObject({
      dryRun: true,
    });
    expect(fake.requests.map((r) => `${r.method} ${r.path}`)).toEqual([
      "POST /api/memory/events",
      "POST /api/memory/recall",
      "GET /api/memory/frozen",
      "POST /api/memory/compress",
      "POST /api/memory/save",
      "POST /api/memory/forget",
    ]);
    expect(failures).toEqual([]);
  });

  it("gives up at its time budget and returns empty instead of throwing", async () => {
    fake.mode = "hang";
    const api = apiFor(fake.url);
    const started = Date.now();
    expect(await api.recall({ sessionID: "ses_1", scope, query: "q" }, 150)).toEqual([]);
    const took = Date.now() - started;
    expect(took).toBeGreaterThanOrEqual(140);
    expect(took).toBeLessThan(1000);
    expect(await api.frozen({ sessionID: "ses_1", project: scope.project }, 100)).toBeNull();
    expect(await api.compress({ sessionID: "ses_1", scope, messages: [] }, 100)).toBeNull();
    expect(await api.events([event("01J0000000000000000000000B")], 100)).toBeNull();
    expect(failures.map((f) => f.message)).toEqual([
      "no answer within 150 ms",
      "no answer within 100 ms",
      "no answer within 100 ms",
      "no answer within 100 ms",
    ]);
  });

  it("keeps the brief's budgets by default: 800 ms on the prompt path", async () => {
    fake.mode = "hang";
    const started = Date.now();
    expect(await apiFor(fake.url).recall({ sessionID: "ses_1", scope, query: "q" })).toEqual([]);
    const took = Date.now() - started;
    expect(took).toBeGreaterThanOrEqual(780);
    expect(took).toBeLessThan(2000);
  });

  it("fails open when the API is down, refuses, or answers nonsense", async () => {
    const down = apiFor(`http://127.0.0.1:${await freePort()}`);
    expect(await down.recall({ sessionID: "ses_1", scope, query: "q" })).toEqual([]);
    expect(await down.save({ scope, text: "x" })).toBeNull();

    const wrongToken = apiFor(fake.url, "am_not_the_token");
    expect(await wrongToken.frozen({ sessionID: "ses_1", project: scope.project })).toBeNull();

    fake.mode = "fail";
    expect(await apiFor(fake.url).events([event("01J0000000000000000000000C")])).toBeNull();

    fake.mode = "garbage";
    expect(await apiFor(fake.url).recall({ sessionID: "ses_1", scope, query: "q" })).toEqual([]);

    expect(failures.map((f) => [f.path, f.status, f.message])).toEqual([
      ["/api/memory/recall", null, "unreachable"],
      ["/api/memory/save", null, "unreachable"],
      ["/api/memory/frozen", 401, "no"],
      ["/api/memory/events", 500, "down for the test"],
      ["/api/memory/recall", 200, "the answer didn't have the expected shape"],
    ]);
  });

  it("hands forget the API's refusal in its own words (400, 409), and null for any other failure", async () => {
    const api = apiFor(fake.url);
    const confirm = `fc_${"b".repeat(32)}`;
    fake.forgetRefusal = { status: 409, code: "confirm_expired", message: "That confirm isn't valid." };
    expect(await api.forget({ scope, confirm, dryRun: false })).toEqual({
      refused: "That confirm isn't valid.",
      status: 409,
    });
    expect(failures).toEqual([{ path: "/api/memory/forget", status: 409, message: "That confirm isn't valid." }]);
    fake.forgetRefusal = { status: 403, code: "forbidden", message: "Not yours." };
    expect(await api.forget({ scope, confirm, dryRun: false })).toBeNull();
    fake.forgetRefusal = null;
    fake.mode = "fail";
    expect(await api.forget({ scope, confirm, dryRun: false })).toBeNull();
  });

  it("never follows a redirect: the other port gets neither the token nor the body, and the call returns null", async () => {
    const listen = async (handle: (req: IncomingMessage, body: string) => [number, Record<string, string>]) => {
      const server: Server = createServer((req, res) => {
        let body = "";
        req.on("data", (chunk: Buffer) => {
          body += chunk.toString("utf8");
        });
        req.on("end", () => {
          const [status, headers] = handle(req, body);
          res.writeHead(status, headers).end();
        });
      });
      await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
      return { server, url: `http://127.0.0.1:${(server.address() as AddressInfo).port}` };
    };
    const reached: { authorization: string | undefined; body: string }[] = [];
    const elsewhere = await listen((req, body) => {
      reached.push({ authorization: req.headers.authorization, body });
      return [200, { "content-type": "application/json" }];
    });
    const redirector = await listen((req) => [307, { location: `${elsewhere.url}${req.url ?? "/"}` }]);
    try {
      const api = apiFor(redirector.url);
      expect(await api.save({ scope, text: "the secret plan" })).toBeNull();
      expect(await api.recall({ sessionID: "ses_1", scope, query: "the secret plan" })).toEqual([]);
      expect(await api.events([event("01J0000000000000000000000D")])).toBeNull();
      await new Promise((done) => setTimeout(done, 50));
      expect(reached).toEqual([]);
      expect(failures.map((f) => [f.path, f.status, f.message])).toEqual([
        ["/api/memory/save", 307, "redirected; not followed"],
        ["/api/memory/recall", 307, "redirected; not followed"],
        ["/api/memory/events", 307, "redirected; not followed"],
      ]);
    } finally {
      await Promise.all(
        [redirector.server, elsewhere.server].map((s) => new Promise<void>((done) => s.close(() => done()))),
      );
    }
  });

  it("never lets the token into a failure report", async () => {
    fake.mode = "fail";
    await apiFor(fake.url).recall({ sessionID: "ses_1", scope, query: "q" });
    expect(JSON.stringify(failures)).not.toContain(TOKEN);
  });

  it("stays fail-open when the failure logger itself throws", async () => {
    const api = makeApi(
      { apiUrl: `http://127.0.0.1:${await freePort()}`, token: TOKEN },
      {
        onFailure: () => {
          throw new Error("logger broke");
        },
      },
    );
    await expect(api.recall({ sessionID: "ses_1", scope, query: "q" })).resolves.toEqual([]);
  });
});
