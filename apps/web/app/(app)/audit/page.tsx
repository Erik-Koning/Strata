import { Archive, KeyRound, Layers, ScrollText, Sparkles, Trash2, Wand2 } from "lucide-react";
import type { Metadata } from "next";
import Link from "next/link";
import { projectLabel } from "../../../components/chips.tsx";
import { Ago } from "../../../components/time.tsx";
import type { AuditDoc } from "../../../server/collections.ts";
import {
  AUDIT_FILTERS,
  AUDIT_PAGE_SIZE,
  type AuditFilter,
  type AuditSubject,
  auditTrail,
} from "../../../server/stats.ts";
import { requireViewer } from "../../../server/viewer.ts";
import { PageHeader } from "../page-header.tsx";

export const metadata: Metadata = { title: "Audit log" };

const n = (count: number, one: string, many = `${one}s`) => `${count} ${count === 1 ? one : many}`;

function describe(entry: AuditDoc): { icon: typeof Trash2; text: string; tone: string } {
  const d = entry.detail as Record<string, unknown>;
  switch (entry.action) {
    case "memory.forget":
      return {
        icon: Trash2,
        tone: "text-danger",
        text: `Forgot ${n(entry.targetIds.length, "memory", "memories")}, with ${n(Number(d.summaries ?? 0), "summary", "summaries")} and ${n(Number(d.events ?? 0), "event")}`,
      };
    case "memory.save":
      return {
        icon: Sparkles,
        tone: "text-accent-text",
        text: `Saved a ${String(d.kind ?? "memory")} (${d.source === "manual" ? "added here" : "by a tool"})`,
      };
    case "memory.compress":
      return {
        icon: Wand2,
        tone: "text-ink-2",
        text: `Summarized a session at compaction (${Number(d.messages ?? 0)} messages)`,
      };
    case "memory.promote":
      return {
        icon: Sparkles,
        tone: "text-accent-text",
        text:
          d.from === "candidate"
            ? `Kept a candidate ${String(d.kind ?? "memory")}, so it's recalled now`
            : d.from === "archived"
              ? `Restored an archived ${String(d.kind ?? "memory")}`
              : d.from === "active"
                ? `Kept a ${String(d.kind ?? "memory")}, starting its expiry over`
                : "Changed a memory's status",
      };
    case "memory.supersede":
      return {
        icon: Layers,
        tone: "text-ink-2",
        text: `Superseded a near-duplicate of another memory (${Math.round(Number(d.similarity ?? 0) * 100)}% alike)`,
      };
    case "memory.summarize":
      return {
        icon: Wand2,
        tone: "text-ink-2",
        text: `Summarized a session (${n(Number(d.events ?? 0), "message")})`,
      };
    case "memory.archive":
      return {
        icon: Archive,
        tone: "text-ink-2",
        text:
          d.reason === "manual"
            ? `Archived ${d.from === "candidate" ? "a candidate" : `a ${String(d.kind ?? "memory")}`}`
            : d.reason === "superseded"
              ? "Archived a near-duplicate a month after it was superseded"
              : `Archived ${d.was === "candidate" ? "a candidate nobody kept" : "a memory"} that reached its expiry`,
      };
    case "key.create":
      return { icon: KeyRound, tone: "text-accent-text", text: `Made the API key “${String(d.name ?? "")}”` };
    case "key.revoke":
      return { icon: KeyRound, tone: "text-danger", text: "Revoked an API key" };
    default:
      return { icon: ScrollText, tone: "text-ink-2", text: entry.action };
  }
}

// "A fact", "An …": a forgotten memory named by its kind alone.
const aKind = (kind: unknown) => {
  const word = typeof kind === "string" && kind ? kind : "memory";
  return `${/^[aeiou]/i.test(word) ? "An" : "A"} ${word}`;
};

// Which memory an entry is about. While the memory is still the person's, a short excerpt of its words that opens it
// on /memories (by its id: nothing from a memory goes in a URL); once forgotten, that its words aren't kept. A forget
// names only what is safe about what went: its kind, project and when it was made.
function Subjects({ entry, subjects }: { entry: AuditDoc; subjects: Record<string, AuditSubject> }) {
  const d = entry.detail as Record<string, unknown>;
  if (entry.action === "memory.forget") {
    const gone = Array.isArray(d.forgotten)
      ? (d.forgotten as { kind?: unknown; project?: unknown; createdAt?: unknown }[]).slice(0, 3)
      : [];
    const more = entry.targetIds.length - gone.length;
    return (
      <div className="mt-1 text-[13px] text-ink-3">
        {gone.length ? (
          <ul className="grid gap-0.5">
            {gone.map((m, i) => (
              <li key={i}>
                {aKind(m.kind)}
                {typeof m.project === "string" && m.project ? ` in ${m.project}` : ""}
                {typeof m.createdAt === "string" ? (
                  <>
                    , made <Ago at={m.createdAt} />
                  </>
                ) : null}
              </li>
            ))}
            {gone.length && more > 0 ? <li>and {n(more, "more memory", "more memories")}</li> : null}
          </ul>
        ) : null}
        <p className={gone.length ? "mt-0.5" : undefined}>The forgotten text isn&rsquo;t kept.</p>
      </div>
    );
  }
  if (!["memory.save", "memory.promote", "memory.archive", "memory.supersede"].includes(entry.action)) return null;
  const label = (id: string) =>
    entry.action !== "memory.supersede" ? "" : id === d.superseded ? "Superseded: " : id === d.kept ? "Kept: " : "";
  return (
    <ul className="mt-2 grid gap-1.5">
      {entry.targetIds.map((id) => {
        const subject = subjects[id];
        return (
          <li key={id}>
            {subject ? (
              <Link
                href={`/memories?id=${id}`}
                className="block rounded-[8px] border border-line px-3 py-2 text-[13.5px] text-ink-2 transition-colors hover:border-line-strong hover:bg-sunk max-sm:min-h-11"
              >
                <span className="sr-only">Open the memory: </span>
                {label(id) ? <span className="text-ink-3">{label(id)}</span> : null}
                <span className="break-words">“{subject.excerpt}”</span>
              </Link>
            ) : (
              <p className="text-[13px] text-ink-3">
                {label(id)}
                {label(id) ? "since forgotten" : "Since forgotten"}, so its text isn&rsquo;t kept.
              </p>
            )}
          </li>
        );
      })}
    </ul>
  );
}

const FILTERS: { value: AuditFilter; label: string; empty: string }[] = [
  { value: "all", label: "Everything", empty: "Nothing recorded yet" },
  { value: "forgets", label: "Forgets", empty: "Nothing forgotten yet" },
  { value: "memories", label: "Memory changes", empty: "No memory changes yet" },
  { value: "keys", label: "Keys", empty: "No keys made or revoked yet" },
];

const one = (v: string | string[] | undefined): string | undefined => (Array.isArray(v) ? v[0] : v);

export default async function AuditPage({ searchParams }: PageProps<"/audit">) {
  const viewer = await requireViewer();
  const params = await searchParams;
  const asked = one(params.show) ?? "all";
  const filter: AuditFilter = Object.hasOwn(AUDIT_FILTERS, asked) ? (asked as AuditFilter) : "all";
  const {
    rows: entries,
    total,
    page,
    pages,
    subjects,
  } = await auditTrail(viewer.userId, { page: Number(one(params.page) ?? 1) || 1, filter });
  const href = (change: { show?: AuditFilter; page?: number }) => {
    const next = new URLSearchParams();
    const show = change.show ?? filter;
    const to = change.page ?? page;
    if (show !== "all") next.set("show", show);
    if (to > 1) next.set("page", String(to));
    const s = next.toString();
    return s ? `/audit?${s}` : "/audit";
  };
  const first = (page - 1) * AUDIT_PAGE_SIZE + 1;
  const shown =
    pages > 1 && entries.length ? `${first.toLocaleString()}–${(first + entries.length - 1).toLocaleString()} of ` : "";
  return (
    <>
      <PageHeader
        eyebrow="Audit log"
        title="What changed, and who did it"
        lede="Every memory saved, kept, archived or forgotten, every summary made at a compaction, every key made or revoked."
      />
      <nav aria-label="Show" className="mb-5 flex flex-wrap gap-1.5">
        {FILTERS.map((f) => (
          <Link
            key={f.value}
            href={href({ show: f.value, page: 1 })}
            aria-current={filter === f.value ? "page" : undefined}
            className={`chip chip-link ${filter === f.value ? "bg-ink text-bg" : "hover:bg-sunk"}`}
          >
            {f.label}
          </Link>
        ))}
        <span className="ml-auto self-center text-[13px] text-ink-3">
          {shown}
          {n(total, "entry", "entries")}, newest first
        </span>
      </nav>
      {entries.length ? (
        <ol className="card divide-y divide-line">
          {entries.map((e) => {
            const { icon: Icon, text, tone } = describe(e);
            return (
              <li key={e._id?.toHexString()} className="flex gap-4 px-5 py-4">
                <span className={`mt-0.5 grid size-8 flex-none place-items-center rounded-[9px] bg-surface-2 ${tone}`}>
                  <Icon size={15} aria-hidden />
                </span>
                <div className="min-w-0 flex-1">
                  <p className="text-[14.5px]">{text}</p>
                  <p className="mt-0.5 text-[12.5px] text-ink-3">
                    by{" "}
                    {e.actor.kind === "user"
                      ? "you"
                      : e.actor.kind === "key"
                        ? `key “${e.actor.label}”`
                        : e.actor.label}
                    {e.scope && "project" in e.scope && e.scope.project ? ` · ${projectLabel(e.scope.project)}` : ""}
                  </p>
                  <Subjects entry={e} subjects={subjects} />
                </div>
                <Ago at={e.ts.toISOString()} className="flex-none text-[12.5px] text-ink-3" />
              </li>
            );
          })}
        </ol>
      ) : (
        <div className="card px-6 py-12 text-center">
          <p className="font-semibold text-[16px]">{FILTERS.find((f) => f.value === filter)?.empty}</p>
          <p className="mx-auto mt-1.5 max-w-md text-[14px] text-ink-3">
            Saving, forgetting and key changes appear here as they happen.
          </p>
          {filter !== "all" ? (
            <Link href="/audit" className="btn btn-sm mt-4">
              Show everything
            </Link>
          ) : null}
        </div>
      )}

      {pages > 1 ? (
        <nav aria-label="Pages" className="mt-5 flex items-center justify-between gap-3">
          {page > 1 ? (
            <Link className="btn btn-sm min-h-11" href={href({ page: page - 1 })}>
              Newer
            </Link>
          ) : (
            <span />
          )}
          <span className="text-[13px] text-ink-3">
            Page {page} of {pages}
          </span>
          {page < pages ? (
            <Link className="btn btn-sm min-h-11" href={href({ page: page + 1 })}>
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
