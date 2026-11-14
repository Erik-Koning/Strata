// pnpm db:teardown: removes everything a run of the harness made under its namespace (A6G_NAMESPACE, required): the
// accounts <namespace>-<state>@strata.test (e2e/fixtures/users.ts) with their sessions, and every record of theirs:
// memories, events, summaries, audit entries and API keys. The end-to-end suite runs it as its cleanup project
// (e2e/cleanup.teardown.ts); a person runs it for a namespace a run left behind.
//
// Nothing outside the namespace's accounts is touched: another run, or a person, may be using it. The seed namespace
// (pnpm db:seed, the team's shared data) is refused: `a6g env reset` remakes it.
import type { ObjectId } from "mongodb";
import { apiKeys, audits, events, forgetConfirms, memories, summaries } from "../server/collections.ts";
import { closeMongo, db } from "../server/db.ts";

const raw = process.env.A6G_NAMESPACE;
if (!raw) {
  console.error("db:teardown: A6G_NAMESPACE names the run whose accounts and records go; nothing removed");
  process.exit(2);
}
const ns = raw.toLowerCase().replace(/[^a-z0-9-]+/g, "-");
if (ns === "seed") {
  console.error(
    "db:teardown: the seed namespace is the team's shared data (a6g env reset remakes it); nothing removed",
  );
  process.exit(2);
}

// The run's accounts, by the address the harness gives them, and nothing else: the namespace is matched whole.
const escaped = ns.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const owned = new RegExp(`^${escaped}-[a-z0-9]+@strata\\.test$`);
const users = db().collection<{ _id: ObjectId; email: string }>("user");
const found = await users.find({ email: owned }).toArray();

const removed = { accounts: 0, memories: 0, events: 0, summaries: 0, audits: 0, keys: 0, sessions: 0 };
for (const user of found) {
  const userId = user._id.toHexString();
  // Better Auth keeps userId as an ObjectId; the app's own records keep it as a string. Both forms go.
  const idForms = [userId, user._id];
  const keyIds = (
    await apiKeys()
      .find({ userId }, { projection: { _id: 1 } })
      .toArray()
  ).map((k) => k._id.toHexString());
  removed.memories += (await memories().deleteMany({ "scope.user": userId })).deletedCount;
  removed.events += (await events().deleteMany({ "scope.user": userId })).deletedCount;
  removed.summaries += (await summaries().deleteMany({ "scope.user": userId })).deletedCount;
  removed.audits += (
    await audits().deleteMany({ $or: [{ "scope.user": userId }, { "actor.id": { $in: [userId, ...keyIds] } }] })
  ).deletedCount;
  removed.keys += (await apiKeys().deleteMany({ userId })).deletedCount;
  // Forgets dry-run and never confirmed: they'd lapse on their own within minutes.
  await forgetConfirms().deleteMany({ user: userId });
  removed.sessions += (
    await db()
      .collection("session")
      .deleteMany({ userId: { $in: idForms } })
  ).deletedCount;
  await db()
    .collection("account")
    .deleteMany({ userId: { $in: idForms } });
  await db().collection("verification").deleteMany({ identifier: user.email });
  removed.accounts += (await users.deleteOne({ _id: user._id })).deletedCount;
}

console.log(
  `db:teardown (${ns}): ${removed.accounts} accounts removed, with ${removed.memories} memories, ${removed.events} events, ${removed.summaries} summaries, ${removed.audits} audit entries, ${removed.keys} keys and ${removed.sessions} sessions`,
);
await closeMongo();
