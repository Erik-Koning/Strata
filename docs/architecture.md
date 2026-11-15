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

| Collection                                   | What                                                                                      | Key indexes                                     |
| -------------------------------------------- | ----------------------------------------------------------------------------------------- | ----------------------------------------------- |
| `memory_events`                              | Raw capture, redacted on the way in; expires after 30 days                                | `id` unique (the idempotency key), TTL          |
| `memories`                                   | `scope{org,project,user}`, kind, text, embedding, provenance, trust, confidence, status   | scope+status, text index, vector index, textKey |
| `memory_summaries`                           | Rollups (at a compaction, or by the summarize stage), with the `sourceIds` they came from | sessionID, sourceIds                            |
| `memory_audit`                               | Who saved, forgot, compressed, made or revoked what                                       | ts                                              |
| `api_keys`                                   | A person's keys: name, prefix, SHA-256 only, last used, last client                       | hash unique                                     |
| `user`, `session`, `account`, `verification` | Better Auth                                                                               | Better Auth's own                               |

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
4. `memory_save` and "Add a memory" make `active`, `explicit` memories directly (in OpenCode, `memory_save` only after
   the person says yes to its permission prompt).

The jobs runner (`server/jobs/`) runs the stages in the brief's order (extract > dedupe > embed > summarize > score >
policy), one file each, under a lock, recording each run in `job_runs` and what it changed in the audit log.
`POST /api/jobs/run` takes the service token only (an API key is 403) and answers 409 while a run is in progress. In
development `instrumentation.ts` runs it every `JOBS_INTERVAL_MS` (30 s; 0 turns it off); in production the host's
cron calls the route. Extract runs inline on ingest too (the same function), so the stage only picks up what that missed.

Each stage reads at most 500 documents a run (the lock's 10-minute lease isn't renewed, so runs stay short), and a
stage that fails is recorded with a fixed message (`The embed stage failed; …`); what it threw goes only to the server
log.

- **Dedupe** (`jobs/dedupe.ts`): each live memory, oldest first, against the older candidate and active memories of
  exactly its scope, by the cosine similarity of their embeddings (computed in the app, exactly: the vector index sees
  new writes a moment late, and a pair it missed would never be compared again). At or above the provider's
  `duplicateCosine` (0.85 for the stub: a rewording passes, "money in cents" / "money in dollars" doesn't) the newer
  one is `superseded`, its `supersedes` naming the memory kept, which gains 0.05 confidence (to 0.99 at most). The
  nearest older active memory is kept; a candidate never takes an active memory's place (an active memory near an older
  candidate supersedes the candidate), and two candidates are left for a person. Nothing is deleted, provenance stays on
  both, and each is audited (`memory.supersede`, with the similarity and threshold). `dedupedModel` marks a memory
  compared, once per embedding model, so a second run changes nothing; it's cleared when a memory becomes active (Keep,
  or `memory_save` with a candidate's words), so a kept candidate is compared again and supersedes the older candidates
  near it; the newer candidates of its scope are cleared too, so they're compared again and superseded by it. Each memory is compared with at most the 5000 live memories of its scope just older than it.
- **Embed** (`jobs/embed.ts`): every candidate or active memory whose `embeddingModel` (`stub/256`) isn't the current
  provider's is embedded again, 64 texts a call. `addMemory` embeds as it makes a memory, so this catches a provider
  change; a memory waiting for it is deduped on the run after.

- **Summarize** (`jobs/summarize.ts`): a session's prompts and replies that no summary covers yet (`summarizedAt`),
  once extract has read them, are rolled up when there are 12, or 4 after 30 quiet minutes, up to 200 a summary.
  `sourceIds` names the events and every memory the session made or repeated (its `provenance.sessionID`, or the
  session in `alsoSeenIn`), so forgetting any of them removes the summary, even when the words first became a memory
  in another session or an earlier stretch of this one. A compaction
  marks the events it covered, so they aren't rolled up again; `sourceKey` (a hash of the events) makes one summary
  even when a run dies before marking them. Audited as `memory.summarize`.
- **Score** (`jobs/score.ts`): each live memory's trust and confidence from plain rules, never its text or status.
  Start: asked for (memory_save, "Add a memory") 0.9, the user's own words 0.8, observed 0.6, inferred 0.4; +0.05 for
  each other session that said it (in the same words, `alsoSeenIn`, which `addMemory` records; or in other words, a
  memory dedupe superseded with it), up to +0.15; −0.05 for each 90 days since `updatedAt`, up to −0.2; a candidate at
  most 0.6. An inferred memory said in three sessions becomes `observed`; trust never goes down. Scored again when it
  changes, and once a day for recency (`scoredAt`).
- **Policy** (`jobs/policy.ts`, decision d3): `expiresAt` from `updatedAt` (last made, said again, kept or changed)
  by kind and trust, in days:

  |            | explicit | observed | inferred |
  | ---------- | -------- | -------- | -------- |
  | preference | 730      | 365      | 30       |
  | convention | 730      | 365      | 30       |
  | decision   | 365      | 180      | 30       |
  | fact       | 180      | 90       | 30       |
  | summary    | 90       | 60       | 30       |

  A candidate lives at most 90 days. A live memory past its expiry is archived, and a superseded one 30 days after it
  was superseded; never deleted, each audited (`memory.archive`, with why). Keep on an archived memory starts it over.

**Only user-turn content becomes active without a person.** Extract makes what the user said in their own turn
active; memory_save, "Add a memory" and Keep are a person's actions. No stage sets a memory active:
`test/jobs-policy.db.test.ts` runs the whole pipeline over every other kind of event, repeated across sessions, as
months pass, and holds it to that.

**Forget takes the words, not just the memory** (`server/memory/forget.ts`, decision d5). It deletes the memories, the
event each was made from and every summary naming either; in the person's other events that hold a memory's words
(any field of the payload of every event in the sessions it names, `provenance.sessionID` and `alsoSeenIn`, and, since
`alsoSeenIn` keeps only 20, in every session where an event of its project has the words in its main text) the words,
matched by `textKey`'s words (any case and spacing, whatever stops end them: "closed." finds "closed!") and stopping
at word edges in any script (`cinéma` keeps its `ma`), become `[REDACTED:forgotten]` and the rest of the event stays.
A summary made from any of those events (a compaction's, the summarize stage's) is removed too, since it may say the
words in its own, and so is any of the person's summaries in the memory's project whose own text holds them: a
compaction's text comes from the messages the client sends but its sources only from the events stored by then, so
one made before the outbox delivered the repeating event doesn't name it. The dry run counts those events with the
deleted ones, and those summaries; the audit records both.

Its searches by text (the events' main text and the summaries, by project) are regular expressions with no index of
their own: an event's runs on `by_user_recent`'s person prefix and a summary's over the collection, so each costs a scan
of the person's events or every summary. A text index wouldn't serve (the words must match in order, at word edges, in
every field), so none was added. When two memories forgotten together overlap without either holding the other's
words ("the blue box" and "box on fridays"), the first replaced can take the shared words, and the second is then
missed where they overlap; the longer goes first, so a memory that holds another's words is taken whole.

**A forget removes only what a dry run listed** (task #42). The API, the app's dialog and both clients' tools reach it
in two steps: the dry run (`forgetDryRun`) counts what would go and returns `confirm`, a one-use token (`fc_` and 32 hex
characters) bound to the person and the ids it listed, kept only as its SHA-256 in `forget_confirms` and lapsing after
10 minutes (`FORGET_CONFIRM_MINUTES`; a TTL index clears what nobody confirmed). The real forget (`forgetConfirmed`)
sends that confirm, and may send the same ids; it removes those ids only, so a memory that matches a query after its
dry run stays. A confirm that's unknown, spent, lapsed or another person's is refused with 409 `confirm_expired`, other
ids with 409 `confirm_mismatch`, and a forget without one with 400; nothing is removed. A dry run that finds nothing
gives no confirm. The dialog counts again when its confirm had lapsed, and says so.

An event extract fails on is tried on the next runs and, after three, marked read with `extractFailedAt` (the detail in
the server log), so it never stops the rest. A run still marked `running` when the next starts died; the next marks it
`failed` and `abandoned`.

Still to build: the real AI providers behind `server/ai/provider.ts` (each with its own `duplicateCosine`).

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

### Proving the cache

"Cache-read tokens do not drop after turn 2" needs a real provider, so it's a script the operator runs, not a test:
`pnpm check:cache` (`scripts/check-cache.ts`). In your own shell, with `ANTHROPIC_API_KEY`, `MEMORY_API_URL` and
`MEMORY_API_TOKEN` set and the app running, it drives one real `claude -p` session for three turns (`--resume` for
turns 2 and 3) with this repository's plugin loaded (`--installed` uses your installed copy instead, `--model <name>`
picks the model), and prints each turn's cache-creation and cache-read tokens. It refuses to run without the key or
with `MEMORY_AI_PROVIDER=stub` (the team's environment), and never prints the key; `--dry-run` shows what it would do.

Before turn 1 it asks `MEMORY_API_URL/api/health` and stops (exit 2) unless the API answers ok: with the API down the
plugin injects nothing, and a pass would prove nothing. `ANTHROPIC_API_KEY` stays in your shell; it isn't in
`.env.example` and never goes in a file.

Reading it: **PASS** (exit 0) when turn 3's cache-read tokens are not lower than turn 2's: nothing already sent
changed. **FAIL** (exit 1): turn 3 re-created what turn 2 read from the cache, or turn 1 wrote or read the cache and
turn 2 read none of it (a rerun within the cache's lifetime makes turn 1 a full hit: it reads the cache and writes
nothing); either way bytes already sent changed (the frozen block, the tool list or an old message).
**INCONCLUSIVE** (exit 2, with the reason): turn 1 neither wrote nor read the cache and turn 2 read nothing (the
conversation is below the model's minimum cacheable length, or the provider didn't cache); a turn made more than one
model call (`num_turns` isn't 1, so its totals could hide a drop); or a turn failed, with what `claude` said. The
session is real: its prompts are captured in your Strata like any other. The script drives Claude Code only. For
OpenCode, whose plugin is below, the same three turns and the same reading apply to the cache-read and cache-write
tokens OpenCode records on each assistant message, in the operator's own OpenCode with a real provider. The team's
`scripts/oc-sandbox.sh` (task #6) runs the stub provider, which caches nothing, so it can't prove this.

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
  store only. The block is fetched in `chat.message`, after capture and alongside recall (`freeze.ensure`): once per
  session, `GET /api/memory/frozen` within 800 ms, rendered by the contracts' `renderFrozen` and kept as `fz:<sessionID>`,
  so a restarted OpenCode sends the same bytes. It freezes empty (and an empty block pushes nothing) when the fetch
  fails, or when the session already has messages (read from the local OpenCode server, one message at most; an
  unreadable history counts as one), since new bytes in front of a conversation under way would break its cache.
  Capture has its own catch, so a capture error is logged and the block is still frozen on that first prompt. Only
  compaction refreshes it (`freeze.refresh`), keeping the old block when that fetch fails.
- **Per-turn recall.** `chat.message` runs once per new user message, before OpenCode saves it; parts left in
  `output.parts` are saved with it and sent on every later request, unchanged. Editing the user's text part would show
  in the TUI, so recall adds its own text part with `synthetic: true`: the TUI, the web UI, copy, revert and fork all
  leave synthetic text out of what the user sees, and the model still gets it (OpenCode's plan-mode reminders work the
  same way). A part's id starts with `prt_` and must sort after the user's own: `recall.ts` takes the larger of now's
  number and one past the message's largest part number (OpenCode keeps the low 48 bits of ms × 4096 + a counter).
  The query is the user's own text parts (never synthetic or ignored ones), redacted, at most 8000 characters;
  `POST /api/memory/recall` with `{ sessionID, scope: { project }, query, k: 6 }`, 800 ms with a hard deadline on top of
  the fetch's own. No answer, an error or no hits adds nothing: the message goes as typed. The plugin doesn't rank (the
  API does) and doesn't capture the prompt again (the outbox did, before recall, so the event never holds the recalled
  text). Recall and `freeze.ensure` run side by side, so a session's first prompt waits one 800 ms budget, not two.
- **Compaction.** The hook can't hand OpenCode a finished summary. It can add to the compaction prompt (`context`) or
  replace it (`prompt`, never touched). `compaction.ts` reads the session from the local OpenCode server (user and
  assistant text only: no tools, no synthetic or ignored parts, so recall's own part isn't sent back; each message redacted
  whole, then cut at 8000 characters, the last 400), queues it in the outbox as a `transcript` event, and sends it, redacted, to
  `POST /api/memory/compress` within what's left of 5 s from the hook's start. A summary goes into `context` inside
  `<memory-summary>` (at most 8000 characters) and OpenCode's model writes the summary with it; with no answer in time,
  no summary, or no text in the session, `context` stays empty and OpenCode compacts as it always does. Side by side,
  `freeze.refresh` fetches the frozen block again (800 ms): the one place it's re-fetched, since the cache rebuilds
  here anyway. Every request after it sends the new block byte for byte until the next compaction, after a restart
  too; a failed fetch keeps the block the session had (`test/compaction.test.ts`).
- **Tools.** `args` is a zod raw shape made with `tool.schema` (the plugin package's own zod 4.1.8, not the contracts');
  `execute(args, context)` gets `{ sessionID, messageID, agent, directory, worktree, abort, metadata(), ask() }` and
  returns a string or `{ title?, output, metadata?, attachments? }`. The tool list is fixed at load.
  `tools.ts` registers `memory_search` (recall, `k` 1–20, default 6), `memory_save` (save; `kind` one of preference,
  fact, decision, convention, default fact) and `memory_forget` (ids or a query with `dryRun`, then the dry run's
  `confirm` for real), as the
  Claude Code MCP server does. Each is one API call (5 s), redacts what it sends, keeps no state, and answers a failure
  with a sentence ("Strata didn't answer, so nothing was saved…"), never a throw.
  A person says yes before anything is kept or removed: `memory_save` and a real (not dry-run) `memory_forget` call
  `context.ask({ permission: "memory_save" | "memory_forget", … })` first, as the Claude Code client's MCP permission
  prompt does. In 1.19.5, `Permission.ask` checks the agent's rules (the last match wins): the built-in agents start
  from `"*": "allow"`, so the prompt comes from `.opencode/opencode.json`'s `permission: { memory_save: "ask",
  memory_forget: "ask" }`, merged last. A refusal rejects with `PermissionRejectedError`; the tool lets it through, so
  no request goes out and OpenCode stops the turn as it does for any refused tool. Search lists memories one per line
  inside `<memories>`, whitespace collapsed and cut at 600 characters as `render.ts` does, and says the lines are data,
  so a stored memory can't forge a line (and steer a forget to other ids). Forget's dry run lists no memory text: it
  gives the counts of memories, summaries and events it would remove and a plain `Ids: …` line.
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
port. The acceptance tests live beside it. A real `opencode` runs only through the team's sandbox (below), never the
operator's own.

### The OpenCode sandbox

`scripts/oc-sandbox.sh <opencode arguments>` runs a real `opencode` with this repository's plugin loaded, against the
team's app and a stub model provider, with every file OpenCode keeps or reads under the sandbox's run folder:
`.a6g/run/opencode/` in the current worktree (git ignores it), or `OC_SANDBOX_RUN`, which must be an absolute path with
no `.` or `..` components, a proper subfolder of the checkout or of the system temp folder (`/tmp`, or macOS's per-user
one; symlinks are resolved before the check): `/`, the checkout or the temp folder itself, and anything outside them is
refused before anything is created or started, so it can never name the folders the operator's own OpenCode keeps.
It never reads the operator's own OpenCode data, config, sessions, provider keys, global Claude Code instructions or
skills. `opencode` starts from an empty environment and receives exactly an allowlist: the script runs a bash with an
empty environment (`exec -c`) that reads the allowlisted `NAME=value` entries off a pipe, exports them and execs
`opencode`; never `env -i NAME=value`, which would put the token on a command line that `ps` shows to every local
account. The allowlist: the four XDG homes (`XDG_DATA_HOME`, `XDG_CONFIG_HOME`, `XDG_STATE_HOME`, `XDG_CACHE_HOME`)
under the run folder; `HOME` and `OPENCODE_TEST_HOME` at its `home/` (opencode 1.19.5 also reads `~/.opencode` as a
config directory, `~/.claude/CLAUDE.md` into every system prompt, `~/.claude/skills`, `~/.agents/skills` and
`~/.gitconfig`, all relative to that home); `OPENCODE_TEST_MANAGED_CONFIG_DIR` at its `managed/` in place of
`/Library/Application Support/opencode`; `TMPDIR`; `OPENCODE_DISABLE_CLAUDE_CODE=1` and
`OPENCODE_DISABLE_EXTERNAL_SKILLS=1` on top; `PATH`, the terminal's settings and `MEMORY_*`. Because the environment
starts empty rather than being pruned, nothing else from the caller's shell reaches it: no provider key, no
`OPENCODE_CONFIG*`, `OPENCODE_DB` or `OPENCODE_API_KEY`, and neither the entries an `unset` loop can't remove (exported
functions, `BASH_FUNC_*`; entries whose names aren't shell identifiers; a readonly `SHELLOPTS`, which would carry the
caller's shell options into `opencode`). What `opencode` gets beyond the allowlist is only what a shell sets on start:
`PWD`, `SHLVL` and `OLDPWD`. A bare `opencode` is refused by the team's guard for the same reason.
`scripts/test/oc-sandbox.test.ts` runs the script against a fake binary that prints its environment and holds it to this
list, with `OC_SANDBOX_RUN` pointing at a temporary folder it removes afterwards, so a test run leaves nothing in the
checkout's `.a6g/run/opencode/`; it also proves each refusal of `OC_SANDBOX_RUN`.

| Piece                                               | What                                                                                                                                                                                                                                                                                                                                                                                               |
| --------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `.a6g/run/opencode/tool/`                           | `opencode-ai` from npm, installed on first use and pinned to the plugin's `@opencode-ai/plugin` version (1.19.5), so the host matches the API                                                                                                                                                                                                                                                      |
| `.a6g/run/opencode/config/opencode/opencode.json`   | Written on every run: one provider, `stub`, `@ai-sdk/openai-compatible` at `http://127.0.0.1:9318/v1`; `model` and `small_model` `stub/stub-1`; sharing and auto-update off                                                                                                                                                                                                                        |
| `.opencode/opencode.json` (the repository's)        | Loads the plugin from `./plugins/memory`, as it would for anyone who clones the repository                                                                                                                                                                                                                                                                                                         |
| `scripts/stub-provider.ts`                          | The stub provider, bound to 127.0.0.1 only and answering only a `Host` that names this machine (421 otherwise, against DNS rebinding); `pnpm sandbox:stub` runs it alone, `STUB_PORT` changes the port. The script starts it if nothing listens on the port, checks `/_stub/health` before trusting whatever does listen, and stops what it started afterwards (`OC_SANDBOX_KEEP_STUB=1` keeps it) |
| `.a6g/run/opencode/stub/requests.jsonl`             | The stub's record: for every request, the system messages' text in order, every message's text, the tool names offered, and the reply. Also `GET /_stub/requests` while it runs, `DELETE` to clear                                                                                                                                                                                                 |
| `.a6g/run/opencode/data/strata/opencode/<project>/` | The plugin's own store (the outbox, frozen blocks), beside OpenCode's data, as for any user                                                                                                                                                                                                                                                                                                        |

The plugin's settings come from the environment, as they do for a real user: `MEMORY_API_URL` and `MEMORY_API_TOKEN`
are taken from the team's `app.env` (`A6G_APP_ENV` names another file; values already in the caller's shell win), read
line by line, never sourced, never printed and never put on a command line: `opencode` gets them in its environment.
Without a token the plugin registers nothing and `opencode` still runs against the stub. `MEMORY_PROJECT` defaults to
`A6G_NAMESPACE` when that's set, so each harness run's memory stays in a project of its own.

The stub answers deterministically from the last user message: `echo-system …` returns the system messages it received
joined with `\n---\n` (byte for byte, so a test can compare the frozen block across requests), `tool <name> <json>`
makes one call to a tool OpenCode offered (the next turn answers with the result), anything else is `stub: ` and the
text. OpenCode sends two requests for a first prompt: a title request on `small_model` (one short system entry, no
tools) and the turn itself (OpenCode's prompt, the plugin's block last, the tool list): a test comparing system bytes
keeps to the requests that carry tools. Flags that keep the run offline and self-contained:
`OPENCODE_DISABLE_AUTOUPDATE`, `OPENCODE_DISABLE_DEFAULT_PLUGINS` (the bundled auth plugins would be fetched from npm),
`OPENCODE_DISABLE_MODELS_FETCH` (the binary carries its models snapshot) and `OPENCODE_DISABLE_LSP_DOWNLOAD`. Proven on
2026-11-14: `scripts/oc-sandbox.sh run "hello"` answered `stub: hello`, and with the token the plugin registered and
made its store for the run's project; run with a caller `HOME` holding a marker `.claude/CLAUDE.md`, a marker skill and
a `.opencode/opencode.json` with marker instructions, `echo-system` returned a system prompt with none of them, and the
stub's record held none either (the plugin's tools were offered as usual).

## Testing

Five levels, each where the gate runs it: unit (`pnpm test`, Vitest per package, no database), database and API
(`pnpm test:db`, on a database of its own on `MONGODB_URI`), the brief's acceptance list for both clients
(`pnpm test:acceptance`: the Claude Code client's `test-acceptance/`, its hooks as real processes against a fake API,
then the OpenCode plugin's `test/acceptance.test.ts`, its hooks through the fake host against a fake API; each runs
alone with its package's `test:acceptance`), the end-to-end suite (`pnpm test:e2e`, Playwright, against a running app),
and the page checks (`a6g pages`, the factory's, driven by `.a6g/harness.json`). The first three are the packages'; the
last two are the harness, described here.

### The suite

`playwright.config.ts` at the root and `e2e/` (typechecked by `tsc -p e2e`, through `e2e/tsconfig.json`, at the start of the
root `pnpm test`; the root `pnpm typecheck` covers the workspace packages, not `e2e/`):

| Where                                 | What                                                                                                                                |
| ------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------- |
| `e2e/auth.setup.ts`                   | The `auth` project: signs in as each seed user and saves `e2e/.auth/<state>.json` (ignored)                                         |
| `e2e/cleanup.teardown.ts`             | The `cleanup` project, run when the specs are through: removes what the run made (`apps/web/scripts/db-teardown.ts`) and its states |
| `e2e/fixtures/namespace.ts`           | `NAMESPACE` (`A6G_NAMESPACE`), `named()` for ids that must be unique, `PROJECT`                                                     |
| `e2e/fixtures/env.ts`                 | The team's app and database addresses (notes.md), for the default base and the cleanup                                              |
| `e2e/fixtures/users.ts`               | The sign-in states (`member`, `member2`, `tester`): made-up accounts named after the namespace, and what each is for                |
| `e2e/fixtures/app.ts`                 | What a person does, by role and label: sign up, sign in, add and forget a memory, make and revoke keys; `MemoryApi` for a client    |
| `e2e/fixtures/test.ts`                | `test` and `expect` for every spec: Playwright's with a fixed clock on each page                                                    |
| `e2e/access.spec.ts`                  | `@access`: one person's key is refused another's scope on every route; the record is unchanged                                      |
| `e2e/journeys/journey-<id>-*.spec.ts` | One file per journey, each test tagged `@journey-<id>`; the journey's test tasks add to it                                          |
| `e2e/fixtures/opencode.ts`            | Journey 2's real OpenCode: `scripts/oc-sandbox.sh serve` on ports of the run's own, driven over its HTTP API, behind a relay        |

The app is never started by the tests: `PLAYWRIGHT_BASE_URL` says where it runs (the team's, `http://localhost:9316`,
by default). To run it against your own preview:

```sh
PORT=9340 MONGODB_URI='mongodb://localhost:9317/<your-branch>?directConnection=true' pnpm dev                 # one terminal
PLAYWRIGHT_BASE_URL=http://localhost:9340 MONGODB_URI='mongodb://localhost:9317/<your-branch>?directConnection=true' pnpm test:e2e
```

`MONGODB_URI` is the database your preview uses: the cleanup project removes the run's accounts there (only the API
touches MongoDB, so the suite has to be told; against the team's app it knows). Page checks against a preview:
`rm -rf e2e/.auth && a6g pages shots --base http://localhost:9340`. The states in `e2e/.auth` are sessions in whichever
database made them, and a `localhost` cookie is sent to every port, so a state made against the team's app is dead on
a preview and sends every signed-in page to `/sign-in`; with the folder gone, the factory signs in against your base.

The factory runs the same suite with `a6g e2e try [files…]` (your worktree, recording nothing) and `a6g e2e run` (the
integration branch, recorded; a journey is done only while its `@journey-<id>` tests pass), and the page checks with
`a6g pages shots --base <url> [ids…]`.

**Isolation.** Every run has a namespace (`A6G_NAMESPACE`: the factory sets one per run; a local run makes one). The
`auth` project signs up three accounts, `<namespace>-<state>@strata.test`, through the app's own sign-up page (a
password derived from the namespace, `e2e/fixtures/users.ts`; made-up people on a reserved domain):

- `member`: what the page checks photograph. Furnished through the app: four memories added on `/memories`, a key made
  on `/connect`, and with that key a session's events sent to the API, from which the pipeline makes one active memory
  and one candidate. No spec writes to it, so `/connect`, `/audit` and the overview show the same picture run after run.
- `member2`: a neighbour with one memory of their own, for the access tests to reach for.
- `tester`: furnished like the member, for the specs that make and remove records (keys, memories, audit rows).

Each account is a boundary of its own (the app shows a person only their own memory), so inside it the texts stay fixed.
A second run with the same namespace signs in instead and adds nothing twice.

**Cleanup.** When the specs are through, however they went, the `cleanup` project (the `chromium` project's teardown)
runs `apps/web/scripts/db-teardown.ts` for the run's namespace: the three accounts go with their sessions, memories, events,
summaries, audit entries and keys, and then the state files in `e2e/.auth`, which were those accounts' sessions.
Nothing of another namespace is touched, and the `seed` namespace is refused (`a6g env reset` remakes it). The page
checks run the `auth` project alone, so their states stay for them; their `pages-<id>` accounts are removed by nobody
yet (see the harness task's report). A namespace a run left behind (a run killed before its teardown) goes with
`A6G_NAMESPACE=<namespace> MONGODB_URI=<its database> pnpm --filter @strata/web run db:teardown`, from the repository
root.

**Writing a spec.** Import `test` and `expect` from `e2e/fixtures/test.ts`. A signed-in spec says so with
`test.use({ storageState: stateFile("member") })`. Find things as a person does (`getByRole`, `getByLabel`, visible
text), assert each of the journey's criteria where a person sees it, and tag the test with its journey. Make records
through the app or the API with a key made on `/connect`, name anything that must be unique with `named()`, open a
record by the id you made, and remove what you made in a `finally` (forget by a query of the run's name, or
`forgetMemoryIfShown`; revoke the key), so it goes whether or not the test got that far. Write only as the `tester`
(or `member2`): the `member` is the page checks' picture, and a key or a memory made on it changes `/connect`,
`/audit` and the overview under them. Never change or remove a record your run didn't make. No `retries`, `grep`, `testIgnore`, `skip` or `fixme`: a test
that fails at random is a harness bug to find; after merges the factory retries once itself and records a test that
passes only then as flaky.

### The manifest

`.a6g/harness.json` tells the factory what the harness adds: the suite (`e2e.config`), the sign-in project and its
state files (`auth`), and every page people reach (`pages`): its path, the sign-in it's seen with (`as`), who must be
refused it (`refuses`: `member` on the sign-in and sign-up pages, which send a signed-in person home; `signed-out` on
every page behind the session, which `proxy.ts` sends to `/sign-in`), and `mask` for what changes on its own or is
personal: `time` (the Ago component), `aside .truncate` (the viewer's name and email), on the overview the two tiles
that count by the clock ("Events today", "Sessions this week": they follow when the account's session was sent), and on
`/connect` the code lines, the `kbd` path and the key prefixes. No `schemes` entry: the app follows the browser's `prefers-color-scheme`, which the
factory emulates. The factory checks each page at desktop 1440, laptop 1024 and phone 390, light and dark: axe,
overflow, touch targets (`team.json pages.minTarget`), focus, and a screenshot compared with the last one passed.

A new page goes in `pages`; a new kind of person goes in `auth.states` and `e2e/auth.setup.ts`. A branch that checks
less (a page gone or refusing fewer, a sign-in gone, fewer tests) needs the operator's approval to merge.

### Seed data

`pnpm db:seed` (run by `a6g env reset`) makes, under `A6G_NAMESPACE` (default `seed`) and once each: a Better Auth
account `<namespace>-member@strata.test` (password `<namespace>-member-seed-pw`, or `SEED_PASSWORD`), memories of every
status and kind with provenance of every source, a session's events, audit entries and an API key, so the pages have
something to show and a person can sign in to look. The suite doesn't depend on it: each run makes its own.

## Running it

The team's environment (`.a6g/adapters/env.sh`): the app on 9316, MongoDB (`mongodb/mongodb-atlas-local:8.0`) on 9317,
the stub AI provider inside the app (`MEMORY_AI_PROVIDER=stub`), and the sandbox's stub model provider on 9318 when a
sandbox run needs it (`scripts/oc-sandbox.sh`, above). Production: one container of `apps/web` and MongoDB Atlas (vector
and text search are Atlas features). CI is still to write.

The image (`Dockerfile` at the root): `docker build -t strata-web .` makes a Node 24 slim image of the web app's
standalone build that runs as `node`, listens on `PORT` (3000 by default) and checks itself on `/api/health`. Nothing
is baked in; give it `MONGODB_URI`, `MEMORY_API_TOKEN` (optional: people use API keys), `MEMORY_AI_PROVIDER` (`stub`
unless set, with the provider's own key), `BETTER_AUTH_SECRET`, `BETTER_AUTH_URL` and `PUBLIC_PLUGIN_SOURCE` at run
time: `docker run -p 3000:3000 -e MONGODB_URI -e BETTER_AUTH_SECRET -e BETTER_AUTH_URL -e PUBLIC_PLUGIN_SOURCE …
strata-web`.

`BETTER_AUTH_SECRET` is required in production: without it (or with one under 32 characters) the server prints which
setting is missing, never a value, and exits 1 at start (`instrumentation.ts`). There is no default and it is never
derived from `MEMORY_API_TOKEN`, so rotating either leaves the other alone. `next build` doesn't need it. Outside
production (the team's environment, tests) an unset secret is made at random once per server process, so restarting a
development server signs everyone out (#89).

To release: build the image, run `docker run --rm -e MONGODB_URI strata-web pnpm db:indexes` against the release's
database (idempotent; it waits for the vector index and exits 1 if it isn't queryable; it reads only the database's
settings, `storeConfig()` in `server/config.ts`, so it needs no session secret, while the server's start still checks
everything (#92)), then replace the running
container, with `PUBLIC_PLUGIN_SOURCE` set to the repository's git URL: /connect tells people to install the plugin
from it, and without it shows no source at all (the container's own path means nothing on their machines). `db:seed`
isn't in the image: it's for the team's environment.

`apps/web/next-env.d.ts` is generated, never committed: `next dev` writes it with imports from `.next/dev/types`,
`next typegen` and `next build` from `.next/types`, so a tracked copy flips with every gate. It's gitignored;
`pnpm typecheck` (`next typegen && tsc -p .`) writes it before `tsc` reads it, so a fresh checkout typechecks before
any build. If `tsc` complains it's missing, run `next typegen` (#24).
