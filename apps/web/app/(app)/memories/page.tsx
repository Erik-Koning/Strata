import { MEMORY_KINDS, type MemoryKind, type MemoryStatus } from "@strata/contracts";
import { Search } from "lucide-react";
import type { Metadata } from "next";
import Link from "next/link";
import { listMemories, overview } from "../../../server/stats.ts";
import { requireViewer } from "../../../server/viewer.ts";
import { PageHeader } from "../page-header.tsx";
import { AddMemory } from "./add-memory.tsx";
import { emptyCopy } from "./empty.ts";
import { MemoryList, type MemoryRow } from "./memory-list.tsx";
import { StatusLineProvider } from "./status-line.tsx";

export const metadata: Metadata = { title: "Memories" };

const STATUSES: { value: MemoryStatus | "all"; label: string }[] = [
  { value: "all", label: "Active and candidates" },
  { value: "active", label: "Active" },
  { value: "candidate", label: "Candidates" },
  { value: "archived", label: "Archived" },
];

const one = (v: string | string[] | undefined): string | undefined => (Array.isArray(v) ? v[0] : v);

export default async function MemoriesPage({ searchParams }: PageProps<"/memories">) {
  const viewer = await requireViewer();
  const params = await searchParams;
  const q = one(params.q) ?? "";
  const status = (one(params.status) ?? "all") as MemoryStatus | "all";
  const kind = (one(params.kind) ?? "all") as MemoryKind | "all";
  const project = one(params.project) ?? "";
  const page = Number(one(params.page) ?? 1) || 1;
  // One memory, from a link on /audit: an id, never any of its words.
  const id = one(params.id);
  const [{ rows, total, pages, page: current }, stats] = await Promise.all([
    listMemories(viewer.userId, { q, status, kind, project: project || undefined, page, id }),
    overview(viewer.userId),
  ]);
  const href = (change: Record<string, string | number>) => {
    const next = new URLSearchParams({
      q,
      status,
      kind,
      project,
      page: String(current),
      ...Object.fromEntries(Object.entries(change).map(([k, v]) => [k, String(v)])),
    });
    for (const [k, v] of [...next.entries()]) if (!v || v === "all" || (k === "page" && v === "1")) next.delete(k);
    const s = next.toString();
    return s ? `/memories?${s}` : "/memories";
  };
  const memoryRows: MemoryRow[] = rows.map((m) => ({
    id: m._id.toHexString(),
    text: m.text,
    kind: m.kind,
    status: m.status,
    trust: m.trust,
    confidence: m.confidence,
    project: m.scope.project,
    source: m.provenance?.source ?? "unknown",
    sessionID: m.provenance?.sessionID ?? null,
    createdAt: m.createdAt.toISOString(),
  }));
  const empty = emptyCopy({ q, kind, project, status });

  return (
    <>
      <PageHeader
        eyebrow="Memories"
        title="What's remembered"
        lede="Active memories are given to new sessions. Candidates came from somewhere other than your own words, and wait for you to keep them."
      />
      <StatusLineProvider>
        <AddMemory projects={stats.projects} />

        <form
          action="/memories"
          className="mb-4 grid gap-3 sm:grid-cols-[minmax(0,1fr)_180px_200px_auto]"
          aria-label="Search and filter memories"
        >
          <label className="relative">
            <span className="sr-only">Search memories</span>
            <Search
              size={16}
              aria-hidden
              className="pointer-events-none absolute top-1/2 left-3 -translate-y-1/2 text-ink-3"
            />
            <input name="q" defaultValue={q} className="input pl-9" placeholder="Search what's remembered" />
          </label>
          <label>
            <span className="sr-only">Kind</span>
            <select name="kind" defaultValue={kind} className="input">
              <option value="all">Every kind</option>
              {MEMORY_KINDS.map((k) => (
                <option key={k} value={k}>
                  {k[0]?.toUpperCase()}
                  {k.slice(1)}
                </option>
              ))}
            </select>
          </label>
          <label>
            <span className="sr-only">Project</span>
            <select name="project" defaultValue={project} className="input">
              <option value="">Every project</option>
              {stats.projects.map((p) => (
                <option key={p} value={p}>
                  {p}
                </option>
              ))}
            </select>
          </label>
          {status !== "all" ? <input type="hidden" name="status" value={status} /> : null}
          <button type="submit" className="btn btn-field">
            Apply
          </button>
        </form>

        <nav aria-label="Status" className="mb-5 flex flex-wrap gap-1.5">
          {STATUSES.map((s) => (
            <Link
              key={s.value}
              href={href({ status: s.value, page: 1 })}
              aria-current={id === undefined && status === s.value ? "page" : undefined}
              className={`chip chip-link ${id === undefined && status === s.value ? "bg-ink text-bg" : "hover:bg-sunk"}`}
            >
              {s.label}
            </Link>
          ))}
          <span className="ml-auto self-center text-[13px] text-ink-3">{total.toLocaleString()} found</span>
        </nav>

        {id !== undefined && rows.length ? (
          <div className="card mb-4 flex flex-wrap items-center gap-x-4 gap-y-2 px-5 py-3">
            <p className="min-w-0 flex-1 text-[14px] text-ink-2">
              Showing the one memory an audit entry is about, whatever its status.
            </p>
            <Link href="/memories" className="btn btn-sm">
              Show every memory
            </Link>
          </div>
        ) : null}

        <MemoryList
          rows={memoryRows}
          showing={id === undefined ? status : "all"}
          empty={
            <div className="card px-6 py-12 text-center">
              <p className="font-semibold text-[16px]">
                {id !== undefined ? "That memory isn't kept any more" : empty.title}
              </p>
              <p className="mx-auto mt-1.5 max-w-md text-[14px] text-ink-3">
                {id !== undefined
                  ? "It was forgotten after that entry was written, so its text is gone. The audit log still says what happened to it."
                  : empty.body}
              </p>
              {id !== undefined || empty.clear ? (
                <Link href="/memories" className="btn btn-sm mt-4">
                  {id !== undefined ? "Show every memory" : "Clear filters"}
                </Link>
              ) : null}
            </div>
          }
        />
      </StatusLineProvider>

      {pages > 1 ? (
        <nav aria-label="Pages" className="mt-5 flex items-center justify-between gap-3">
          {current > 1 ? (
            <Link className="btn btn-sm min-h-11" href={href({ page: current - 1 })}>
              Newer
            </Link>
          ) : (
            <span />
          )}
          <span className="text-[13px] text-ink-3">
            Page {current} of {pages}
          </span>
          {current < pages ? (
            <Link className="btn btn-sm min-h-11" href={href({ page: current + 1 })}>
              Older
            </Link>
          ) : (
            <span />
          )}
        </nav>
      ) : null}
    </>
  );
}
