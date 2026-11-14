# Strata: architecture

What exists, how the parts talk, and what's next. Every later change reads this first and keeps it true.

## The shape

```
Claude Code ──hooks──▶ clients/claude-code ──HTTPS + bearer key──▶ apps/web (API) ──▶ MongoDB (atlas-local / Atlas)
OpenCode    ──plugin─▶ .opencode/plugins/memory (next) ──────────▶        │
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

## The OpenCode plugin (next)

The brief fixes its files and rules. Its sketch (`Plugin.define`, `ctx.session.hook`, `ctx.storage`) is shorthand:
map each piece onto the real `@opencode-ai/plugin` API and record the mapping here before building. The Claude Code
client is the reference for behaviour; the contracts are shared.

## Testing

Five levels, each where the gate runs it: unit (`pnpm test`, Vitest per package, no database), database and API
(`pnpm test:db`, on a database of its own on `MONGODB_URI`), the plugin's acceptance tests (`pnpm test:acceptance`,
its hooks as real processes), the end-to-end suite (`pnpm test:e2e`, Playwright, against a running app), and the page
checks (`a6g pages`, the factory's, driven by `.a6g/harness.json`). The first three are the packages'; the last two are
the harness, described here.

### The suite

`playwright.config.ts` at the root and `e2e/` (typechecked by `pnpm typecheck` through `e2e/tsconfig.json`):

| Where                                 | What                                                                                                                            |
| ------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------- |
| `e2e/auth.setup.ts`                   | The `auth` project: signs in as each seed user and saves `e2e/.auth/<state>.json` (ignored)                                     |
| `e2e/fixtures/namespace.ts`           | `NAMESPACE` (`A6G_NAMESPACE`), `named()` for ids that must be unique, `PROJECT`                                                 |
| `e2e/fixtures/users.ts`               | The sign-in states (`member`, `member2`): made-up accounts named after the namespace                                            |
| `e2e/fixtures/app.ts`                 | What a person does, by role and label: sign up, sign in, add a memory, make and revoke keys; `MemoryApi` for what a client does |
| `e2e/fixtures/test.ts`                | `test` and `expect` for every spec: Playwright's with a fixed clock on each page                                                |
| `e2e/access.spec.ts`                  | `@access`: one person's key is refused another's scope on every route; the record is unchanged                                  |
| `e2e/journeys/journey-<id>-*.spec.ts` | One file per journey, each test tagged `@journey-<id>`; the journey's test tasks add to it                                      |

The app is never started by the tests: `PLAYWRIGHT_BASE_URL` says where it runs (the team's, `http://localhost:9316`,
by default). To run it against your own preview:

```sh
PORT=9340 MONGODB_URI='mongodb://localhost:9317/<your-branch>?directConnection=true' pnpm dev   # one terminal
PLAYWRIGHT_BASE_URL=http://localhost:9340 pnpm test:e2e                                        # another
```

The factory runs the same suite with `a6g e2e try [files…]` (your worktree, recording nothing) and `a6g e2e run` (the
integration branch, recorded; a journey is done only while its `@journey-<id>` tests pass), and the page checks with
`a6g pages shots --base <url> [ids…]`.

**Isolation.** Every run has a namespace (`A6G_NAMESPACE`: the factory sets one per run; a local run makes one). The
`auth` project signs up `<namespace>-member@strata.test` and `<namespace>-member2@strata.test` through the app's own
sign-up page (a password derived from the namespace, `e2e/fixtures/users.ts`; made-up people on a reserved domain) and
makes, through the app, what the pages show: four memories added on `/memories`, a key made on `/connect`, and with
that key a session's events sent to the API, from which the pipeline makes one active memory and one candidate. Each
account is a boundary of its own (the app shows a person only their own memory), so inside it the texts stay fixed and
the page checks compare the same picture run after run. A second run with the same namespace signs in instead and adds
nothing twice.

**Writing a spec.** Import `test` and `expect` from `e2e/fixtures/test.ts`. A signed-in spec says so with
`test.use({ storageState: stateFile("member") })`. Find things as a person does (`getByRole`, `getByLabel`, visible
text), assert each of the journey's criteria where a person sees it, and tag the test with its journey. Make records
through the app or the API with a key made on `/connect`, name anything that must be unique with `named()`, open a
record by the id you made, and remove what you made at the end (forget by a query of the run's name; revoke the key).
Never change or remove a record your run didn't make. No `retries`, `grep`, `testIgnore`, `skip` or `fixme`: a test
that fails at random is a harness bug to find; after merges the factory retries once itself and records a test that
passes only then as flaky.

### The manifest

`.a6g/harness.json` tells the factory what the harness adds: the suite (`e2e.config`), the sign-in project and its
state files (`auth`), and every page people reach (`pages`): its path, the sign-in it's seen with (`as`), who must be
refused it (`refuses`: `member` on the sign-in and sign-up pages, which send a signed-in person home; `signed-out` on
every page behind the session, which `proxy.ts` sends to `/sign-in`), and `mask` for what changes on its own or is
personal: `time` (the Ago component), `aside .truncate` (the viewer's name and email), and on `/connect` the code lines,
the `kbd` path and the key prefixes. No `schemes` entry: the app follows the browser's `prefers-color-scheme`, which the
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
the stub provider (`MEMORY_AI_PROVIDER=stub`). Production: one container of `apps/web` and MongoDB Atlas (vector and
text search are Atlas features). A Dockerfile and CI are still to write.
