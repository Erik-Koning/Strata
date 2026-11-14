// pnpm db:seed: made-up data for the governance UI and the harness, under a namespace (A6G_NAMESPACE, else "seed"),
// so what one run makes is told from another's and never touched by it. One account, made through Better Auth so a
// person can sign in as it; memories of every status and kind, with provenance of every source; a session's events;
// an audit entry or two; an API key. Idempotent: the account, each memory (by its text in its scope), the key and the
// audit entries are kept once.
//
// Sign in as <namespace>-member@strata.test with the password "<namespace>-member-seed-pw" (SEED_PASSWORD overrides
// it). Made-up people on a reserved domain, in the team's own database: never a real person or a real credential.

import { audit, userActor } from "../server/audit.ts";
import { auth } from "../server/auth.ts";
import { audits, events, memories } from "../server/collections.ts";
import { closeMongo, db } from "../server/db.ts";
import { ensureIndexes } from "../server/indexes.ts";
import { createKey, listKeys } from "../server/keys.ts";
import { addMemory, textKey } from "../server/memory/store.ts";

const ns = (process.env.A6G_NAMESPACE ?? "seed").toLowerCase().replace(/[^a-z0-9-]+/g, "-");
const email = `${ns}-member@strata.test`;
const name = "Seed Member";
const password = process.env.SEED_PASSWORD ?? `${ns}-member-seed-pw`;
const PROJECT = "acme/web";
const SESSION = `${ns}-seed-session-0001`;

await ensureIndexes();

// The account, through Better Auth (the same path as the sign-up page), once.
const users = db().collection<{ _id: unknown; email: string }>("user");
let found = await users.findOne({ email });
if (!found) {
  await auth().api.signUpEmail({ body: { name, email, password } });
  found = await users.findOne({ email });
  if (!found) throw new Error("db:seed: the account wasn't made");
}
const userId = String(found._id);
const scope = (project: string) => ({ org: "default", user: userId, project });
const actor = userActor(userId);

type Source = "prompt" | "assistant" | "tool" | "compaction" | "manual" | "seed";
const seeds: {
  project: string;
  kind: "preference" | "fact" | "decision" | "convention" | "summary";
  text: string;
  status: "active" | "candidate" | "archived" | "superseded";
  source: Source;
  session?: boolean;
}[] = [
  { project: "*", kind: "preference", text: "Use pnpm, never npm or yarn.", status: "active", source: "manual" },
  {
    project: "*",
    kind: "convention",
    text: "Tests sit next to the code they test, named *.test.ts.",
    status: "active",
    source: "prompt",
    session: true,
  },
  {
    project: PROJECT,
    kind: "decision",
    text: "Auth is Better Auth on MongoDB; no third-party identity provider.",
    status: "active",
    source: "prompt",
    session: true,
  },
  {
    project: PROJECT,
    kind: "fact",
    text: "Staging deploys from the release branch, not from main.",
    status: "active",
    source: "tool",
  },
  {
    project: PROJECT,
    kind: "summary",
    text: "Session on the audit log: added the key.revoke action and its icon; forgot two stale memories.",
    status: "active",
    source: "compaction",
    session: true,
  },
  {
    project: PROJECT,
    kind: "convention",
    text: "The assistant suggested keeping API handlers under 80 lines.",
    status: "candidate",
    source: "assistant",
    session: true,
  },
  {
    project: PROJECT,
    kind: "preference",
    text: "The assistant guessed that the team prefers tabs to spaces.",
    status: "candidate",
    source: "assistant",
    session: true,
  },
  {
    project: PROJECT,
    kind: "fact",
    text: "The old CI ran on CircleCI; that moved to GitHub Actions in 2025.",
    status: "archived",
    source: "manual",
  },
  {
    project: PROJECT,
    kind: "decision",
    text: "Sessions expire after 7 days (since changed to 14).",
    status: "superseded",
    source: "prompt",
    session: true,
  },
];

let made = 0;
for (const s of seeds) {
  // The store keeps a text once among the live statuses; an archived or superseded one is kept once here.
  if (await memories().findOne({ "scope.user": userId, "scope.project": s.project, textKey: textKey(s.text) }))
    continue;
  const explicit = s.source === "manual" || s.source === "prompt";
  const { created } = await addMemory({
    scope: scope(s.project),
    kind: s.kind,
    text: s.text,
    status: s.status,
    trust: explicit ? "explicit" : s.source === "tool" || s.source === "compaction" ? "observed" : "inferred",
    confidence: s.status === "candidate" ? 0.45 : explicit ? 0.9 : 0.7,
    provenance: {
      sessionID: s.session ? SESSION : null,
      messageID: null,
      eventId: s.session ? `${ns}-seed-evt-${made + 1}` : null,
      source: s.source,
    },
  });
  if (created) made++;
}

// A session's events, as the clients send them, already read by the extract job (the memories above came from them).
let eventsMade = 0;
if (!(await events().findOne({ sessionID: SESSION }))) {
  const at = (minutes: number) => new Date(Date.now() - (120 - minutes) * 60_000);
  const result = await events().insertMany([
    {
      id: `${ns}-seed-evt-1`,
      sessionID: SESSION,
      scope: scope(PROJECT),
      kind: "prompt",
      payload: { role: "user", text: "Remember that tests sit next to the code they test, named *.test.ts." },
      ts: at(0),
      receivedAt: at(0),
      client: "claude-code/1.0",
      processedAt: at(0),
    },
    {
      id: `${ns}-seed-evt-2`,
      sessionID: SESSION,
      scope: scope(PROJECT),
      kind: "assistant",
      payload: { role: "assistant", text: "Always keep API handlers under 80 lines in this repo." },
      ts: at(1),
      receivedAt: at(1),
      client: "claude-code/1.0",
      processedAt: at(1),
    },
    {
      id: `${ns}-seed-evt-3`,
      sessionID: SESSION,
      scope: scope(PROJECT),
      kind: "tool",
      payload: { tool: "Bash", ok: true },
      ts: at(2),
      receivedAt: at(2),
      client: "claude-code/1.0",
      processedAt: at(2),
    },
  ]);
  eventsMade = result.insertedCount;
}

// The key, once (its value is shown nowhere: a seed key is for the list on /connect, not for a client).
let key = "kept";
if (!(await listKeys(userId)).some((k) => k.name === "Seed laptop")) {
  await createKey(userId, "Seed laptop");
  key = "made";
}

// What people read on /audit: a forget with its cascade, and a compaction, besides the key.create createKey wrote.
let audited = 0;
if (!(await audits().findOne({ "actor.id": userId, action: "memory.forget" }))) {
  const stale = await memories().findOne({ "scope.user": userId, status: "archived" });
  await audit({
    actor,
    action: "memory.forget",
    targetIds: stale ? [stale._id.toHexString()] : [],
    scope: scope(PROJECT),
    detail: { summaries: 1, events: 2 },
  });
  await audit({
    actor: { kind: "key", id: "seed", label: "Seed laptop" },
    action: "memory.compress",
    targetIds: [],
    scope: scope(PROJECT),
    detail: { messages: 42, sessionID: SESSION },
  });
  audited = 2;
}
// Earlier seeds wrote the made-up name as the person's audit label; it's "you" now, as every new entry is.
await audits().updateMany(
  { "actor.kind": "user", "actor.id": userId, "actor.label": { $ne: "you" } },
  { $set: { "actor.label": "you" } },
);

console.log(
  `db:seed (${ns}): account ${email}; ${made} memories, ${eventsMade} events and ${audited} audit entries added; key ${key}`,
);
await closeMongo();
