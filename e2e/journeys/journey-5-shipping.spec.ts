// Journey 5: the operator can run Strata outside this Mac. The Dockerfile and CI aren't written yet; this file holds
// their specs as they're written. What's here is what the container and the host will poll: the health check, which
// says the app and its database are up and never caches.
import { expect, test } from "../fixtures/test.ts";

test("the health check answers that the app and its database are up", { tag: "@journey-5" }, async ({ request }) => {
  const response = await request.get("/api/health");
  expect(response.status()).toBe(200);
  expect(response.headers()["cache-control"]).toBe("no-store");
  expect(await response.json()).toMatchObject({ ok: true, service: "strata", db: "up", search: expect.any(String) });
});
