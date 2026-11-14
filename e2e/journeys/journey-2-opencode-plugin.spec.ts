// Journey 2: the OpenCode plugin captures, injects and recalls without breaking the cache. The plugin isn't built yet;
// this file holds its specs as they're written (a test task each). What's here is the contract every client already
// depends on: the API answers a client without a key with 401, in the one envelope, before reading anything.
import { MemoryApi } from "../fixtures/app.ts";
import { PROJECT } from "../fixtures/namespace.ts";
import { expect, test } from "../fixtures/test.ts";

test("the memory API refuses a client without a key, or with a wrong one, before reading anything", {
  tag: "@journey-2",
}, async ({ request }) => {
  for (const api of [new MemoryApi(request, null), new MemoryApi(request, "am_not-a-key-at-all")]) {
    const responses = await Promise.all([
      api.get("frozen", { sessionID: "e2e-session", project: PROJECT }),
      api.post("recall", { sessionID: "e2e-session", scope: { project: PROJECT }, query: "anything" }),
      api.post("events", { batch: [] }),
      api.post("compress", { sessionID: "e2e-session", scope: { project: PROJECT }, messages: [] }),
    ]);
    for (const response of responses) {
      expect(response.status()).toBe(401);
      expect(await response.json()).toMatchObject({ error: { code: "unauthorized", message: expect.any(String) } });
    }
  }
});
