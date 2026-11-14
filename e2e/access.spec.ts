// What one person may do to another's memory: nothing. Two people of the same kind, each with a key and a record of
// their own; signed in as one (the tester), the other's (the neighbour's) record is asked for through the API the
// clients call, by its address and by its id, and each is refused with the record as it was. Neither is the member,
// whose pages the checks photograph: the keys made here would show on /connect.
import { frozenOf, MemoryApi, makeKey, memoryRow, revokeKeys, whoAmI } from "./fixtures/app.ts";
import { PROJECT } from "./fixtures/namespace.ts";
import { expect, test } from "./fixtures/test.ts";
import { stateFile } from "./fixtures/users.ts";

test("a key covers only its own person's memory; another's records are refused and stay as they were", {
  tag: "@access",
}, async ({ browser, request }) => {
  const tester = await browser.newContext({ storageState: stateFile("tester") });
  const neighbour = await browser.newContext({ storageState: stateFile("member2") });
  const a = await tester.newPage();
  const b = await neighbour.newPage();
  const KEY_A = "Access test (tester)";
  const KEY_B = "Access test (neighbour)";
  try {
    const apiA = new MemoryApi(request, await makeKey(a, KEY_A));
    const apiB = new MemoryApi(request, await makeKey(b, KEY_B));
    const other = await whoAmI(b);

    // B's own record, by the id B's own key gives it.
    const before = await frozenOf(apiB, PROJECT);
    expect(before.length).toBeGreaterThan(0);
    const target = before[0]!;

    // A names B's scope on every route: refused before anything is read, and nothing comes back.
    const asB = { project: PROJECT, user: other.id };
    const attempts = [
      apiA.post("recall", { sessionID: "e2e-session", scope: asB, query: target.text }),
      apiA.get("frozen", { sessionID: "e2e-session", project: PROJECT, user: other.id }),
      apiA.post("save", { scope: asB, text: "Planted by the neighbour.", kind: "fact" }),
      // Forget's two steps (#42): the dry run that would list B's memory, and a forget that claims to have one.
      apiA.post("forget", { scope: asB, ids: [target._id], dryRun: true }),
      apiA.post("forget", { scope: asB, query: target.text, dryRun: true }),
      apiA.post("forget", { scope: asB, ids: [target._id], confirm: `fc_${"0".repeat(32)}` }),
    ];
    for (const response of await Promise.all(attempts)) {
      expect(response.status()).toBe(403);
      expect(await response.json()).toMatchObject({ error: { code: "forbidden_scope" } });
    }

    // A asks for B's record by id under A's own scope: nothing of A's matches, so the dry run lists nothing and gives
    // no token to forget with.
    const byId = await apiA.post("forget", { scope: { project: PROJECT }, ids: [target._id], dryRun: true });
    expect(byId.status()).toBe(200);
    const listed = (await byId.json()) as { ids: string[]; confirm?: string | null };
    expect(listed).toMatchObject({ ids: [], memories: 0, summaries: 0, events: 0 });
    expect(listed.confirm ?? null).toBeNull();

    // B's record is as it was, for B's client and on B's page; A's page never shows it.
    expect(await frozenOf(apiB, PROJECT)).toContainEqual(target);
    await b.goto("/memories");
    await expect(memoryRow(b, target.text)).toBeVisible();
    await a.goto("/memories");
    await expect(a.getByRole("heading", { name: "What's remembered" })).toBeVisible();
    await expect(memoryRow(a, target.text)).toHaveCount(0);
    await expect(memoryRow(a, "Planted by the neighbour.")).toHaveCount(0);
  } finally {
    // The keys this test made, revoked; nothing else was made.
    await revokeKeys(a, KEY_A);
    await revokeKeys(b, KEY_B);
    await tester.close();
    await neighbour.close();
  }
});
