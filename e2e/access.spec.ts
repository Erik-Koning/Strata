// What one person may do to another's memory: nothing. Two people of the same kind, each with a key and a record of
// their own; signed in as one (the tester), the other's (the neighbour's) record is asked for through the API the
// clients call, by its address and by its id, and each is refused with the record as it was. Neither is the member,
// whose pages the checks photograph: the keys made here would show on /connect.
import type { Request } from "@playwright/test";
import {
  addMemory,
  forgetExactly,
  frozenOf,
  MemoryApi,
  makeKey,
  memoryRow,
  revokeKeys,
  whoAmI,
} from "./fixtures/app.ts";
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
    expect(await byId.json()).toMatchObject({ ids: [], memories: 0, summaries: 0, events: 0, confirm: null });

    // A token of A's own (a dry run of one of A's memories) sent with B's id: the confirm is bound to the ids its dry
    // run listed, so it's refused and nothing goes, A's memory included.
    const mine = await frozenOf(apiA, PROJECT);
    expect(mine.length).toBeGreaterThan(0);
    const own = await apiA.post("forget", { scope: { project: PROJECT }, ids: [mine[0]!._id], dryRun: true });
    expect(own.status()).toBe(200);
    const token = ((await own.json()) as { confirm: string | null }).confirm;
    expect(token).toMatch(/^fc_/);
    const crossed = await apiA.post("forget", { scope: { project: PROJECT }, ids: [target._id], confirm: token });
    expect(crossed.status()).toBe(409);
    expect(await crossed.json()).toMatchObject({ error: { code: "confirm_mismatch" } });
    expect(await frozenOf(apiA, PROJECT)).toContainEqual(mine[0]);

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

// The memories page's own Keep / Archive / Restore (the changeStatus server action, apps/web/app/(app)/memories/
// actions.ts) takes a memory id from the browser. Signed in as the tester, the very request the Archive button sends
// for a memory of the tester's own is sent again with the neighbour's id, for Archive and for Keep; each has to leave
// the neighbour's memory as it was, with nothing in their audit log. The first send, for the tester's own memory, goes
// through: so the request is the real action, and only the person it's about differs.
test("the memories page's Keep and Archive, sent with another person's memory id, change nothing of theirs", {
  tag: "@access",
}, async ({ browser, request }) => {
  const tester = await browser.newContext({ storageState: stateFile("tester") });
  const neighbour = await browser.newContext({ storageState: stateFile("member2") });
  const a = await tester.newPage();
  const b = await neighbour.newPage();
  const KEY_A = "Access test (tester, status)";
  const KEY_B = "Access test (neighbour, status)";
  const text = `Archived by the harness at ${Date.now().toString(36)}: the status action stays with its person.`;
  let apiA: MemoryApi | null = null;
  try {
    apiA = new MemoryApi(request, await makeKey(a, KEY_A));
    const apiB = new MemoryApi(request, await makeKey(b, KEY_B));

    // B's record, by the id B's own key gives it, and how B's page shows it: active, with Archive on offer.
    const before = await frozenOf(apiB, PROJECT);
    expect(before.length).toBeGreaterThan(0);
    const target = before[0]!;
    await b.goto("/memories");
    await expect(memoryRow(b, target.text).getByText("Active", { exact: true })).toBeVisible();

    // A archives a memory of A's own, as a person does, and the request the button sent is kept.
    await addMemory(a, { text, kind: "convention", project: PROJECT });
    const ownId = (await frozenOf(apiA, PROJECT)).find((m) => m.text === text)?._id;
    expect(ownId).toBeTruthy();
    const sent = a.waitForRequest((r: Request) => r.method() === "POST" && r.headers()["next-action"] !== undefined);
    await memoryRow(a, text).getByRole("button", { name: "Archive" }).click();
    const action = await sent;
    await expect(memoryRow(a, text)).toHaveCount(0);
    const body = action.postData() ?? "";
    expect(body).toContain(ownId);

    // The same action, with B's id in place of A's: Archive, then Keep (which would also restart B's expiry).
    const headers = Object.fromEntries(
      Object.entries(action.headers()).filter(([k]) => k.startsWith("next-") || k === "content-type" || k === "accept"),
    );
    for (const status of ["archived", "active"]) {
      const data = body.replaceAll(ownId as string, target._id).replace(/"(archived|active)"/, `"${status}"`);
      expect(data).toContain(target._id);
      expect(data).toContain(`"${status}"`);
      const response = await a.request.post(action.url(), { headers, data });
      expect(response.status(), await response.text()).toBe(200);
      // After each: B's record is as it was for B's client (an Archive that went through would take it out of the
      // frozen block; a Keep after it would put it back, so the look comes between them).
      expect(await frozenOf(apiB, PROJECT)).toContainEqual(target);
    }

    // And on B's page, where B's audit log has no Keep or Archive in it either.
    await b.goto("/memories");
    const row = memoryRow(b, target.text);
    await expect(row.getByText("Active", { exact: true })).toBeVisible();
    await expect(row.getByRole("button", { name: "Archive" })).toBeVisible();
    await b.goto("/audit");
    await expect(b.getByRole("heading", { name: "What changed, and who did it" })).toBeVisible();
    await expect(b.getByText(/^(Archived|Kept|Restored) /)).toHaveCount(0);
  } finally {
    // What this test made, gone: A's memory (archived, so not on the page; forgotten by its exact text through A's
    // key) and the keys.
    if (apiA) await forgetExactly(apiA, { project: PROJECT }, [text]);
    await revokeKeys(a, KEY_A);
    await revokeKeys(b, KEY_B);
    await tester.close();
    await neighbour.close();
  }
});
