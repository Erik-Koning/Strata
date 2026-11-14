// The Strata API, as the plugin uses it. Every call has a time budget, and no call ever throws: a failure (the API down,
// slow, refusing, or answering nonsense) comes back as null, so a hook that uses it fails open and the session goes on.
// The caller decides what null means: the outbox keeps its events and backs off, the frozen block freezes empty, recall
// adds nothing, a tool says Strata is unreachable. One exception: forget hands back the API's own refusal (a 400 or a
// 409, such as a confirm that lapsed) as { refused }, so the tool can tell the person what to do, as the Claude Code
// client does. The wire shapes are the contracts package's.
import {
  CLIENT_HEADER,
  type CompressRequest,
  CompressResponse,
  EventsResponse,
  type ForgetRequest,
  ForgetResponse,
  FrozenResponse,
  type MemoryEvent,
  type MemoryHit,
  type RecallRequest,
  RecallResponse,
  type SaveRequest,
  SaveResponse,
} from "@strata/contracts";
import type { z } from "zod";
import { CLIENT, type Config } from "./config.ts";

// The budgets the brief sets: the prompt path 800 ms, compaction 5 s. Writes and tools aren't on a turn's path.
export const MS = { recall: 800, frozen: 800, compress: 5000, events: 5000, tool: 5000 } as const;

export type ApiFailure = { path: string; status: number | null; message: string };
// The API answered and said no, in words meant for the person (its error.message): nothing was done.
export type Refused = { refused: string; status: number };
// The statuses whose message is worth passing on: the request itself was wrong (400) or no longer holds (409).
const REFUSALS = [400, 409];

export interface Api {
  // null: nothing was acknowledged; keep the batch and try again later.
  events(batch: MemoryEvent[], ms?: number): Promise<EventsResponse | null>;
  // [] when nothing was found or the API couldn't answer in time.
  recall(body: Omit<RecallRequest, "k"> & { k?: number }, ms?: number): Promise<MemoryHit[]>;
  // The same route for the memory_search tool, which must tell "nothing found" ([]) from "no answer" (null).
  search(body: Omit<RecallRequest, "k"> & { k?: number }, ms?: number): Promise<MemoryHit[] | null>;
  // null when the API couldn't answer (the caller freezes empty); [] when it answered with nothing.
  frozen(query: { sessionID: string; project: string }, ms?: number): Promise<MemoryHit[] | null>;
  // The summary, or null (no summary, or no answer in time): OpenCode's own compaction then runs as it would.
  compress(body: CompressRequest, ms?: number): Promise<string | null>;
  // { refused } when the API said no (a lapsed or mismatched confirm, a bad request); null when it couldn't answer.
  forget(
    body: Partial<ForgetRequest> & Pick<ForgetRequest, "scope">,
    ms?: number,
  ): Promise<ForgetResponse | Refused | null>;
  save(body: Partial<SaveRequest> & Pick<SaveRequest, "scope" | "text">, ms?: number): Promise<SaveResponse | null>;
}

export interface ApiOptions {
  // Told about each failure, for the log. It never sees the token.
  onFailure?: (failure: ApiFailure) => void;
  fetch?: typeof fetch;
}

export function makeApi(config: Pick<Config, "apiUrl" | "token">, options: ApiOptions = {}): Api {
  const doFetch = options.fetch ?? fetch;
  const fail = (path: string, status: number | null, message: string): null => {
    try {
      options.onFailure?.({ path, status, message });
    } catch {
      // A logger that throws must not turn a fail-open call into a throwing one.
    }
    return null;
  };

  // One call: the parsed answer, the API's refusal in its own words, or null for every other failure (logged).
  async function attempt<S extends z.ZodType>(
    schema: S,
    method: "GET" | "POST",
    path: string,
    body: unknown,
    ms: number,
  ): Promise<{ data: z.infer<S> } | Refused | null> {
    const label = path.split("?")[0] ?? path;
    try {
      const response = await doFetch(`${config.apiUrl}${path}`, {
        method,
        headers: {
          authorization: `Bearer ${config.token}`,
          [CLIENT_HEADER]: CLIENT,
          ...(body === undefined ? {} : { "content-type": "application/json" }),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        signal: AbortSignal.timeout(ms),
        // Never follow a redirect: it would re-send the body (captured sessions, prompts, saved text) wherever the
        // Location names. A redirect is a failure like any other, and fails open.
        redirect: "manual",
      });
      if (response.type === "opaqueredirect" || (response.status >= 300 && response.status < 400)) {
        await response.body?.cancel().catch(() => undefined);
        return fail(label, response.status || null, "redirected; not followed");
      }
      const text = await response.text();
      let parsed: unknown = null;
      try {
        parsed = text ? JSON.parse(text) : null;
      } catch {
        parsed = null;
      }
      if (!response.ok) {
        const message = (parsed as { error?: { message?: unknown } } | null)?.error?.message;
        fail(label, response.status, typeof message === "string" ? message : `HTTP ${response.status}`);
        return typeof message === "string" && message && REFUSALS.includes(response.status)
          ? { refused: message, status: response.status }
          : null;
      }
      const result = schema.safeParse(parsed);
      if (!result.success) return fail(label, response.status, "the answer didn't have the expected shape");
      return { data: result.data };
    } catch (error) {
      const name = (error as { name?: unknown } | null)?.name;
      const timedOut = name === "TimeoutError" || name === "AbortError";
      return fail(label, null, timedOut ? `no answer within ${ms} ms` : "unreachable");
    }
  }

  async function call<S extends z.ZodType>(
    schema: S,
    method: "GET" | "POST",
    path: string,
    body: unknown,
    ms: number,
  ): Promise<z.infer<S> | null> {
    const result = await attempt(schema, method, path, body, ms);
    return result && "data" in result ? result.data : null;
  }

  return {
    events: (batch, ms = MS.events) => call(EventsResponse, "POST", "/api/memory/events", { batch }, ms),
    recall: async (body, ms = MS.recall) =>
      (await call(RecallResponse, "POST", "/api/memory/recall", body, ms))?.memories ?? [],
    search: async (body, ms = MS.tool) =>
      (await call(RecallResponse, "POST", "/api/memory/recall", body, ms))?.memories ?? null,
    frozen: async ({ sessionID, project }, ms = MS.frozen) =>
      (
        await call(
          FrozenResponse,
          "GET",
          `/api/memory/frozen?${new URLSearchParams({ sessionID, project }).toString()}`,
          undefined,
          ms,
        )
      )?.memories ?? null,
    compress: async (body, ms = MS.compress) =>
      (await call(CompressResponse, "POST", "/api/memory/compress", body, ms))?.summary ?? null,
    forget: async (body, ms = MS.tool) => {
      const result = await attempt(ForgetResponse, "POST", "/api/memory/forget", body, ms);
      return result && "data" in result ? result.data : result;
    },
    save: (body, ms = MS.tool) => call(SaveResponse, "POST", "/api/memory/save", body, ms),
  };
}
