// How a spec does what a person does on Strata: sign up, sign in, add a memory, make a key, and talk to the memory
// API as a client would. Everything is found by role, label and visible text, as a person finds it. Records are made
// through the app, never written to the database.
import { type APIRequestContext, type APIResponse, expect, type Locator, type Page } from "@playwright/test";
import type { SeedUser } from "./users.ts";

export async function signUp(page: Page, user: SeedUser): Promise<void> {
  await page.goto("/sign-up");
  await page.getByLabel("Your name").fill(user.name);
  await page.getByLabel("Email").fill(user.email);
  await page.getByLabel("Password", { exact: true }).fill(user.password);
  await page.getByRole("button", { name: "Create account" }).click();
  await expect(page).toHaveURL(/\/connect$/);
}

export async function signIn(page: Page, user: SeedUser): Promise<void> {
  await page.goto("/sign-in");
  await page.getByLabel("Email").fill(user.email);
  await page.getByLabel("Password", { exact: true }).fill(user.password);
  await page.getByRole("button", { name: "Sign in" }).click();
  await expect(page.getByRole("heading", { level: 1 })).toContainText("memory");
}

// Watches a page for the navigations it makes on its own. The team's app is a Next dev server, and after a MongoDB
// reset its Turbopack HMR can wedge into reloading every page it serves each second ("HMR hash mismatch";
// .a6g/lessons.md). A page in that state never settles, so every wait on it runs out; this names the cause instead.
export function watchReloads(page: Page): { explain: (error: unknown) => Error } {
  const loads = new Map<string, number>();
  page.on("framenavigated", (frame) => {
    if (frame !== page.mainFrame()) return;
    loads.set(frame.url(), (loads.get(frame.url()) ?? 0) + 1);
  });
  return {
    explain(error: unknown): Error {
      const [url, times] = [...loads.entries()].sort((a, b) => b[1] - a[1])[0] ?? ["", 0];
      // A page a spec visits loads once, and once more after a form's redirect; a handful more is the loop.
      if (times < 5) return error instanceof Error ? error : new Error(String(error));
      return new Error(
        `${new URL(url).pathname} loaded ${times} times on its own: the app's dev server is wedged in its HMR reload loop ` +
          `(.a6g/lessons.md). Only a restart of the team's app clears it (a6g env restart, the planner's); nothing in the ` +
          `harness or the product is at fault.\n\nFirst: ${error instanceof Error ? error.message : String(error)}`,
      );
    },
  };
}

// What a form's alert says, when it shows one: the app's own account of why it refused, for a failure's message.
const said = async (alert: Locator): Promise<string | null> =>
  (await alert.isVisible()) ? ((await alert.textContent()) ?? "").trim() : null;

// Signed in as the user, whether or not an earlier run with the same namespace made the account already.
export async function ensureAccount(page: Page, user: SeedUser): Promise<void> {
  const reloads = watchReloads(page);
  await page.goto("/sign-up");
  await page.getByLabel("Your name").fill(user.name);
  await page.getByLabel("Email").fill(user.email);
  await page.getByLabel("Password", { exact: true }).fill(user.password);
  await page.getByRole("button", { name: "Create account" }).click();
  // The form's own alert (Next's route announcer is an alert too), or the Connect page the new account lands on.
  const alert = page.locator("form").getByRole("alert");
  const landed = page.getByRole("heading", { name: "Connect Claude Code" });
  try {
    await expect(alert.or(landed)).toBeVisible();
  } catch (error) {
    throw reloads.explain(error);
  }
  const refused = await said(alert);
  if (refused === null) {
    await expect(page).toHaveURL(/\/connect$/);
    return;
  }
  // Any other answer is the app refusing the sign-up for a reason of its own ("Couldn't create the account just now"
  // is what it says when its database doesn't answer: check a6g env status), and the state can't be made.
  if (!/already an account/.test(refused)) throw new Error(`sign-up as ${user.state} was refused: "${refused}"`);
  await signIn(page, user);
}

export interface NewMemory {
  text: string;
  kind: "preference" | "convention" | "decision" | "fact";
  project: string;
}

// "Add a memory" on /memories; the memory is active at once and listed. The same text twice is kept once.
export async function addMemory(page: Page, memory: NewMemory): Promise<void> {
  await page.goto("/memories");
  await page.getByText("Add a memory", { exact: true }).click();
  const form = page.locator("details form");
  await form.getByLabel("What should your agents remember?").fill(memory.text);
  await form.getByLabel("Kind").selectOption(memory.kind);
  await form.getByLabel("Project").fill(memory.project);
  await form.getByRole("button", { name: "Save memory" }).click();
  const row = memoryRow(page, memory.text);
  await expect(row.or(form.getByRole("alert"))).toBeVisible();
  const refused = await said(form.getByRole("alert"));
  if (refused !== null) throw new Error(`the memory ${JSON.stringify(memory.text)} wasn't saved: "${refused}"`);
  await expect(row).toBeVisible();
}

// The row on /memories that shows a memory, by its text.
export const memoryRow = (page: Page, text: string) => page.getByRole("listitem").filter({ hasText: text });

// Forgets a memory the way a person does (Forget on its row, then Forget in the dialog), when it's still shown: what a
// spec made goes whether or not the spec got as far as removing it itself.
export async function forgetMemoryIfShown(page: Page, text: string): Promise<void> {
  await page.goto("/memories");
  const row = memoryRow(page, text);
  if ((await row.count()) === 0) return;
  await row.getByRole("button", { name: "Forget" }).click();
  const dialog = page.getByRole("dialog");
  await expect(dialog).toBeVisible();
  await dialog.getByRole("button", { name: "Forget", exact: true }).click();
  await expect(row).toHaveCount(0);
}

// Whether the person has any API key yet (the list on /connect).
export async function hasKey(page: Page): Promise<boolean> {
  await page.goto("/connect");
  await expect(page.getByRole("heading", { name: "Your keys" })).toBeVisible();
  return !(await page.getByText("No keys yet").isVisible());
}

// Makes an API key on /connect and returns it: the one time the app shows it.
export async function makeKey(page: Page, name: string): Promise<string> {
  await page.goto("/connect");
  await page.getByLabel("Name it after the machine or the client").fill(name);
  await page.getByRole("button", { name: "Make a key" }).click();
  const shown = page.locator("code", { hasText: /^am_/ });
  await expect(shown).toBeVisible();
  return ((await shown.textContent()) ?? "").trim();
}

// Revokes every live key with that name, the way a person does: Revoke, then Revoke now.
export async function revokeKeys(page: Page, name: string): Promise<void> {
  await page.goto("/connect");
  const live = () =>
    page
      .getByRole("listitem")
      .filter({ hasText: name })
      .filter({ has: page.getByRole("button", { name: "Revoke", exact: true }) });
  for (let left = await live().count(); left > 0; left = await live().count()) {
    await live().first().getByRole("button", { name: "Revoke", exact: true }).click();
    await page
      .getByRole("button", { name: `Revoke ${name} now` })
      .first()
      .click();
    await expect(live()).toHaveCount(left - 1);
  }
}

// The signed-in person, as the app's own session endpoint tells it (Better Auth).
export async function whoAmI(page: Page): Promise<{ id: string; email: string }> {
  const response = await page.request.get("/api/auth/get-session");
  expect(response.ok()).toBe(true);
  const session = (await response.json()) as { user: { id: string; email: string } } | null;
  if (!session) throw new Error("no session: the page isn't signed in");
  return { id: session.user.id, email: session.user.email };
}

// The memory API as a client talks to it, with a key (or the service token) as the bearer.
export class MemoryApi {
  private readonly request: APIRequestContext;
  private readonly key: string | null;
  constructor(request: APIRequestContext, key: string | null) {
    this.request = request;
    this.key = key;
  }
  private headers(): Record<string, string> {
    return {
      ...(this.key ? { authorization: `Bearer ${this.key}` } : {}),
      "x-memory-client": "strata-e2e",
    };
  }
  post(route: string, body: unknown): Promise<APIResponse> {
    return this.request.post(`/api/memory/${route}`, { headers: this.headers(), data: body });
  }
  get(route: string, params: Record<string, string>): Promise<APIResponse> {
    return this.request.get(`/api/memory/${route}`, { headers: this.headers(), params });
  }
}

// Forgets the API's way, in two steps (#42): a dry run names what would go (by ids, or everything a query matches)
// and hands back `confirm`, a one-use token bound to the ids it listed; the forget sends that token with those ids and
// removes them and no others. Returns the second step's response, or the dry run's when it listed nothing (then there's
// nothing to confirm, and no token). Before #42 the token isn't there and the forget goes by the ids alone.
export async function forgetListed(
  api: MemoryApi,
  scope: { project: string },
  by: { ids: string[] } | { query: string },
): Promise<APIResponse> {
  const preview = await api.post("forget", { scope, ...by, dryRun: true });
  expect(preview.status(), await preview.text()).toBe(200);
  const listed = (await preview.json()) as { ids: string[]; confirm?: string | null };
  if (!listed.ids.length) return preview;
  return api.post("forget", { scope, ids: listed.ids, ...(listed.confirm ? { confirm: listed.confirm } : {}) });
}

// Forgets exactly the memories whose text is one of `texts`, and nothing else. A query to `forget` is a MongoDB text
// search, which splits at hyphens and ORs the words: a run's name like `b12-j3-x` would match every memory sharing the
// namespace word. A quoted phrase matches the whole text instead, so each text's dry run lists its own memory alone; the
// ids it lists are then forgotten in one confirmed step. Fails if a phrase listed more than one memory, since the
// cleanup would then take something the spec didn't make. Returns the forget's response, or null when nothing was listed.
export async function forgetExactly(
  api: MemoryApi,
  scope: { project: string },
  texts: string[],
): Promise<APIResponse | null> {
  const ids: string[] = [];
  for (const text of texts) {
    const preview = await api.post("forget", { scope, query: `"${text.replace(/"/g, "")}"`, dryRun: true });
    expect(preview.status(), await preview.text()).toBe(200);
    const listed = (await preview.json()) as { ids: string[] };
    expect(
      listed.ids.length,
      `the phrase ${JSON.stringify(text)} matched ${listed.ids.length} memories`,
    ).toBeLessThanOrEqual(1);
    ids.push(...listed.ids);
  }
  if (!ids.length) return null;
  return forgetListed(api, scope, { ids });
}

export interface Hit {
  _id: string;
  kind: string;
  text: string;
}

// The frozen block's memories for a project, as the client receives them.
export async function frozenOf(api: MemoryApi, project: string): Promise<Hit[]> {
  const response = await api.get("frozen", { sessionID: "e2e-session", project });
  expect(response.ok()).toBe(true);
  return ((await response.json()) as { memories: Hit[] }).memories;
}
