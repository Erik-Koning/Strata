"use server";
import { MEMORY_KINDS, type MemoryKind } from "@strata/contracts";
import { revalidatePath } from "next/cache";
import { DEFAULT_ORG } from "../../../server/api-auth.ts";
import { userActor } from "../../../server/audit.ts";
import { ApiError } from "../../../server/http.ts";
import { indexesReady } from "../../../server/indexes.ts";
import { forgetConfirmed, forgetDryRun } from "../../../server/memory/forget.ts";
import { saveMemory } from "../../../server/memory/save.ts";
import { ALL_PROJECTS } from "../../../server/memory/scope.ts";
import { setStatus } from "../../../server/stats.ts";
import { requireViewer } from "../../../server/viewer.ts";

const validIds = (ids: string[]): string[] => ids.filter((id) => /^[a-f0-9]{24}$/.test(id)).slice(0, 500);

// Forgetting is two steps, as on the API: the preview counts what would go and returns the token that forgets exactly
// those memories; the confirm spends it. A lapsed or spent token removes nothing, and the dialog counts again.
export async function previewForget(ids: string[]) {
  const viewer = await requireViewer();
  const result = await forgetDryRun({
    actor: userActor(viewer.userId),
    owner: { org: DEFAULT_ORG, user: viewer.userId },
    ids: validIds(ids),
  });
  return {
    memories: result.memories,
    summaries: result.summaries,
    events: result.events,
    confirm: result.confirm ?? null,
  };
}

export async function confirmForget(confirm: string) {
  const viewer = await requireViewer();
  try {
    const result = await forgetConfirmed({
      actor: userActor(viewer.userId),
      owner: { org: DEFAULT_ORG, user: viewer.userId },
      confirm: String(confirm),
    });
    revalidatePath("/memories");
    revalidatePath("/");
    return { ok: true as const, memories: result.memories, summaries: result.summaries, events: result.events };
  } catch (error) {
    if (error instanceof ApiError && error.status === 409) return { ok: false as const };
    throw error;
  }
}

export async function changeStatus(id: string, status: "active" | "archived") {
  const viewer = await requireViewer();
  // A server action takes whatever a crafted call sends: only the two statuses the page offers get through.
  if (status !== "active" && status !== "archived") return false;
  const ok = await setStatus(viewer.userId, id, status, userActor(viewer.userId));
  revalidatePath("/memories");
  revalidatePath("/");
  return ok;
}

export interface AddState {
  error: string | null;
  saved: number;
  // What was typed, when the save was refused: React resets the form after its action, so the form shows this again.
  draft?: { text: string; kind: string; project: string };
}

export async function addMemory(prev: AddState, form: FormData): Promise<AddState> {
  const viewer = await requireViewer();
  const text = String(form.get("text") ?? "").trim();
  const kindRaw = String(form.get("kind") ?? "fact");
  const project = String(form.get("project") ?? "").trim() || ALL_PROJECTS;
  const draft = { text: String(form.get("text") ?? ""), kind: kindRaw, project: String(form.get("project") ?? "") };
  if (text.length < 3)
    return { error: "Write the memory first: a sentence your agents should keep.", saved: prev.saved, draft };
  if (text.length > 4000) return { error: "Keep it under 4,000 characters.", saved: prev.saved, draft };
  const kind: MemoryKind = (MEMORY_KINDS as readonly string[]).includes(kindRaw) ? (kindRaw as MemoryKind) : "fact";
  await indexesReady();
  await saveMemory({
    actor: userActor(viewer.userId),
    scope: { org: DEFAULT_ORG, user: viewer.userId, project: project.slice(0, 200) },
    text,
    kind,
    sessionID: null,
    source: "manual",
  });
  revalidatePath("/memories");
  revalidatePath("/");
  return { error: null, saved: prev.saved + 1 };
}
