# Strata: architecture

What exists, how the parts talk, and what's next. Every later change reads this first and keeps it true.

## The shape

```
Claude Code ──hooks──▶ clients/claude-code ──HTTPS + bearer key──▶ apps/web (API) ──▶ MongoDB (atlas-local / Atlas)
OpenCode    ──plugin─▶ .opencode/plugins/memory ─────────────────▶        │
                                                                          └──▶ the web pages (Better Auth sessions)
```

One deployable (`apps/web`) and one database. Only the API touches MongoDB. Both clients share
`packages/contracts`: the zod schemas for every wire shape, `redact` and `renderFrozen`/`renderRecall`.

## The data

| Collection                                   | What                                                                                    | Key indexes                                     |
| -------------------------------------------- | --------------------------------------------------------------------------------------- | ----------------------------------------------- |
| `memory_events`                              | Raw capture, redacted on the way in; expires after 30 days                              | `id` unique (the idempotency key), TTL          |
| `memories`                                   | `scope{org,project,user}`, kind, text, embedding, provenance, trust, confidence, status | scope+status, text index, vector index, textKey |
| `memory_summaries`                           | Rollups made at a compaction, with the `sourceIds` they came from                       | sessionID, sourceIds                            |
| `memory_audit`                               | Who saved, forgot, compressed, made or revoked what                                     | ts                                              |
| `api_keys`                                   | A person's keys: name, prefix, SHA-256 only, last used, last client                     | hash unique                                     |
| `user`, `session`, `account`, `verification` | Better Auth                                                                             | Better Auth's own                               |

The vector index (`memories_embedding`) is an Atlas Search index filtered on `scope.org`, `scope.project`,
`scope.user` and `status`. `pnpm db:indexes` creates everything and waits until the vector index is queryable.
Recall uses it where it's ready and the text index otherwise.

`scope.project` is the project a memory belongs to, or `*` for every project of that person.

## Who's who

- **People** sign up with an email and a password (Better Auth). A session cookie, `strata.session_token`. Each
  person sees and governs only their own memory.
- **Clients** send an API key made on the Connect page (`am_…`, shown once, kept as a SHA-256). A key covers its own
  person in the one organisation (`default`) and any project; naming another person or organisation is a 403.
- **The service token** (`MEMORY_API_TOKEN` in the app's environment) covers every scope: tests, scripts, the
  OpenCode sandbox.

## How memory is made

1. A client sends events (`prompt`, `assistant`, `tool`, `transcript`, `session`, `event`). The API stores each once
   and redacts it again.
2. **Extract** (`server/memory/extract.ts`, inline after ingest and as the runner's first stage): a sentence that states a preference, a
   convention, a decision or a fact to remember becomes a memory. What the user said in their own turn is `active`
   and `explicit`. Anything else is a `candidate` (`inferred`) until a person keeps it.
3. Duplicates are caught by `textKey`, a hash of the normalized text within a scope.
4. `memory_save` and "Add a memory" make `active`, `explicit` memories directly.

The jobs runner (`server/jobs/`) runs the stages in the brief's order (extract > dedupe > embed > summarize > score >
policy), one file each, under a lock, recording each run in `job_runs` and what it changed in the audit log.
`POST /api/jobs/run` takes the service token only (an API key is 403) and answers 409 while a run is in progress. In
development `instrumentation.ts` runs it every `JOBS_INTERVAL_MS` (30 s; 0 turns it off); in production the host's
cron calls the route. Extract runs inline on ingest too (the same function), so the stage only picks up what that missed.

Still to build, in the brief's order: dedupe beyond identical text and real embeddings (#15), summarize, score and
policy (#16), which fill the runner's placeholder stages, and the real AI providers behind `server/ai/provider.ts`.

## The Claude Code client, and the cache

| Hook                            | What it does                                                             | Network                    |
| ------------------------------- | ------------------------------------------------------------------------ | -------------------------- |
| `SessionStart` (startup, clear) | Fetches the frozen block once, keeps it per session, sends it as context | 800 ms, else freezes empty |
| `SessionStart` (resume, fork)   | Sends the kept block byte for byte; none kept means none sent            | none                       |
| `SessionStart` (compact)        | Fetches again: the cache rebuilds at a compaction anyway                 | 800 ms                     |
| `UserPromptSubmit`              | Captures the prompt; adds what recall finds to this prompt only          | 800 ms, fails open         |
| `PostToolUse(Failure)`          | Captures the tool's name and whether it worked, never its content        | none (async)               |
| `PreCompact`                    | Captures the transcript; asks the API to summarize                       | 5 s                        |
| `Stop`, `SessionEnd`            | Captures Claude's last reply; starts the outbox flush in the background  | none                       |

The outbox is one file per event under the plugin's data folder, sent in batches by a detached flusher that holds a
lock, deletes only what the API acknowledged, and backs off on failure. Proven by `pnpm test:acceptance` (the hooks as
real processes), and by a real `claude -p` session on 2026-11-14: the block arrived, the prompt and tools were
captured, `memory_save` worked, and the next session answered from memory.

## The OpenCode plugin

`.opencode/plugins/memory` (`@strata/opencode`, in the pnpm workspace, typechecked, linted and tested like the rest).
OpenCode runs TypeScript itself, so there is no build step. It's built on `@opencode-ai/plugin` **1.19.5** (pinned; the
`latest` tag on 2026-11-14), and the mapping below was read from that package's types, `@opencode-ai/sdk` 1.19.5, and
the code bundled in OpenCode 1.19.5's own binary (read, never run). The Claude Code client is the reference for
behaviour; the contracts are shared.

**Which API.** The package has two: the V2 `define({ id, setup(ctx) })` (`@opencode-ai/plugin/v2/promise`), and the
server plugin (`@opencode-ai/plugin`): a default export `{ id, server(input, options) }` whose `server` returns a
`Hooks` object. In 1.19.5 the V2 context only reaches agents, AI SDK, catalog, commands, integrations, references and
skills: no session, prompt, system, compaction, tool or event hooks, and no storage. So the plugin is a server plugin;
the brief's `Plugin.define`/`ctx.session.hook`/`ctx.storage` sketch maps onto it like this:

| The brief's sketch                         | OpenCode 1.19.5                                                                                              | Module (task)         |
| ------------------------------------------ | ------------------------------------------------------------------------------------------------------------ | --------------------- |
| `Plugin.define({ id, setup })`             | `export default { id: "strata-memory", server }`; `server(input, options)` returns the hooks                 | `index.ts` (#7)       |
| `ctx.options`                              | `options`, from `"plugin": [["./plugins/memory", { … }]]` in opencode.json (the project; no URL or token)    | `config.ts` (#7)      |
| `ctx.storage`                              | None exists. A key-value folder of our own: `$XDG_DATA_HOME/strata/opencode/<project>/kv` (or `MEMORY_HOME`) | `store.ts` (#7)       |
| `session.hook("prompt")`, `e.prompt.text`  | `chat.message({ sessionID, agent, model, messageID, variant }, { message, parts })`, before the save         | `recall.ts` (#10)     |
| `session.hook("context")`, `e.system.push` | `experimental.chat.system.transform({ sessionID?, model }, { system: string[] })`, before every request      | `freeze.ts` (#9)      |
| `session.hook("compaction")`, `e.messages` | `experimental.session.compacting({ sessionID }, { context: string[], prompt? })`                             | `compaction.ts` (#11) |
| `tool.hook("execute.after")`               | `tool.execute.after({ tool, sessionID, callID, args }, { title, output, metadata })`                         | `outbox.ts` (#8)      |
| `tool.transform(registerTools)`            | the hooks' `tool` map: `{ memory_search: tool({ description, args, execute }) }`                             | `tools.ts` (#12)      |
| `event.subscribe({ types: MSG_TYPES })`    | the `event({ event })` hook, called for every bus event; the plugin keeps `MSG_TYPES`                        | `outbox.ts` (#8)      |
| the returned cleanup                       | the `dispose()` hook                                                                                         | `index.ts` (#7)       |

What each hook means for the cache rules, as OpenCode's code calls it:

- **Field names.** `sessionID` everywhere, as the brief has it. No hook gets the session's `messages`: compaction reads
  them through `input.client.session.messages({ path: { id } })`, a call to the local OpenCode server, not to Strata.
- **The frozen block.** `experimental.chat.system.transform` is called before every model request on a fresh array whose
  first entry is OpenCode's own prompt. Afterwards, if the array has more than two entries and the first is unchanged,
  OpenCode joins entries 2..n with `"\n"`. A block pushed last stays last, and its bytes are what the plugin pushes.
  `sessionID` is missing when OpenCode generates an agent (no session): then nothing is pushed. The hook reads the
  store only.
- **Per-turn recall.** `chat.message` runs once per new user message, before OpenCode saves it; parts left in
  `output.parts` are saved with it and sent on every later request, unchanged. Editing the user's text part would show
  in the TUI, so recall adds its own text part with `synthetic: true`: the TUI, the web UI, copy, revert and fork all
  leave synthetic text out of what the user sees, and the model still gets it (OpenCode's plan-mode reminders work the
  same way). A part's id starts with `prt_` and must sort after the user's own.
- **Compaction.** The hook can't hand OpenCode a finished summary. It can add to the compaction prompt (`context`) or
  replace it (`prompt`). So Strata's summary goes into `context` and OpenCode's model writes the summary with it; with no
  answer in 5 s, `context` stays empty and OpenCode compacts as it always does. The frozen block is fetched again here.
- **Tools.** `args` is a zod raw shape made with `tool.schema` (the plugin package's own zod 4.1.8, not the contracts');
  `execute(args, context)` gets `{ sessionID, messageID, agent, directory, worktree, abort, metadata(), ask() }` and
  returns a string or `{ title?, output, metadata?, attachments? }`. The tool list is fixed at load.
- **Events.** `MSG_TYPES` is `message.updated`, `message.part.updated`, `session.created`, `session.idle`,
  `session.compacted`, `session.error` (from the SDK's `Event` union).
- **Timeouts.** OpenCode puts none on a hook: each is awaited in line (a slow `tool.execute.after` slows the tool, a slow
  `chat.message` holds the prompt). So the plugin keeps its own budgets: every API call has one (`api.ts`: 800 ms on the
  prompt path, 5 s for compaction, writes and tools), and every hook is wrapped so nothing it throws reaches OpenCode.
- **Loading.** OpenCode auto-loads only files directly in `.opencode/plugins/` (`{plugin,plugins}/*.{ts,js}`), so the
  folder is named in `.opencode/opencode.json` (`"plugin": ["./plugins/memory"]`), and its `package.json` names
  `index.ts` as the `./server` entry. A path plugin must export an `id`.

**How it's put together.** `index.ts` only registers: it builds one context (settings, `api.ts`, the store, OpenCode's
client, a logger) and wires each hook to its module, so the tasks after it each change one file. `api.ts` reads
`MEMORY_API_URL` and `MEMORY_API_TOKEN` from the environment only (never the plugin's options, so a committed
opencode.json can't choose where the token goes; the address must be https, or plain http to this machine), never
follows a redirect (one fails open, so the body never reaches another host), sends the bearer token and
`x-memory-client: opencode/<version>`, and never throws: a failure is `null` or `[]`. Without both settings the plugin registers nothing.

**Capture and the outbox** (`outbox.ts`, the Claude Code client's design). Each event is redacted (the contracts'
`redactDeep`), checked against `MemoryEvent`, and written to the store as `ob:<ulid>`; the ulid is its id and its
idempotency key. Nothing touches the network on a turn's path: the flush runs on a 5 s timer (unref'd), unawaited when a
session goes idle, and at `dispose` (backoff or not, and at most 3 s in all, a flush already under way included; what's
left goes at the next start). It sends
batches of 100 to `POST /api/memory/events` (5 s each), deletes only what came back 202, backs off 1 s, 2 s, 4 s … up to
5 min while the API is down (the state is `bo:state`, so it survives a restart), and sets aside as `dead:<ulid>` an event
the API refuses (400, 413, 422; the batch is split to find it) or a file that isn't a valid event. An entry it can't read
at all (a folder, no permission) is passed over and left in place, so it never stops the flush. One flusher at a time: a promise
in the process, `flush.lock` in the plugin's folder across processes (taken over after a minute). What's captured:

| Source                                               | Event                                                                           |
| ---------------------------------------------------- | ------------------------------------------------------------------------------- |
| `chat.message`: the user's text parts, not synthetic | `prompt`, `{ role: "user", text, messageID }`: the only kind that can be active |
| `message.part.updated` text + `message.updated` done | `assistant`, `{ role: "assistant", text, messageID }`, once per message         |
| the same, for a compaction's summary message         | `event`, `{ type: "compact_summary", text }`                                    |
| `tool.execute.after` (called only on success)        | `tool`, `{ tool, status: "ok", callID }`: never the arguments or the output     |
| a tool part in state `error` on the event stream     | `tool`, `{ tool, status: "error", callID }`                                     |
| `session.created`, `session.compacted`               | `session`, `{ event: "start" \| "compacted" }`                                  |
| `session.error`                                      | `session`, `{ event: "error", error: <its name> }`: never its message           |

Text parts from a user message on the stream, synthetic parts (recall's) and ignored parts are never taken for the
model's words.

**Tests.** `test/host.ts` is a fake OpenCode host: it loads the module with OpenCode's own checks and calls the hooks
the way OpenCode's code does (including the system array's join), against `test/fake-api.ts`, a stand-in API on a real
port. The acceptance tests live beside it. A real `opencode` runs only through the team's sandbox
(`scripts/oc-sandbox.sh`), never the operator's own.

## Running it

The team's environment (`.a6g/adapters/env.sh`): the app on 9316, MongoDB (`mongodb/mongodb-atlas-local:8.0`) on 9317,
the stub provider (`MEMORY_AI_PROVIDER=stub`). Production: one container of `apps/web` and MongoDB Atlas (vector and
text search are Atlas features). A Dockerfile and CI are still to write.
