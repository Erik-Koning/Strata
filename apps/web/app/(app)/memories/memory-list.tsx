"use client";
import type { MemoryStatus } from "@strata/contracts";
import { Archive, CheckCircle2, Info, LoaderCircle, RotateCcw, Trash2, X } from "lucide-react";
// The memories, with what each one is and where it came from in view, and forgetting done deliberately: what goes
// (the memories, quoted, the summaries made from them, and their words in the captured events) is shown and counted
// before anything changes, and the person confirms once.
import Link from "next/link";
import { type ReactNode, useEffect, useLayoutEffect, useRef, useState, useTransition } from "react";
import { KindChip, projectLabel, StatusChip } from "../../../components/chips.tsx";
import { plural } from "../../../components/plural.ts";
import { ScrollRegion } from "../../../components/scroll-region.tsx";
import { SessionId } from "../../../components/session.tsx";
import { Ago } from "../../../components/time.tsx";
import { changeStatus, confirmForget, previewForget } from "./actions.ts";
import { landingOrder } from "./focus.ts";
import { keepLabel, quotedTexts } from "./forget-quote.ts";
import { type StatusChange, statusNote } from "./status-note.ts";

export interface MemoryRow {
  id: string;
  text: string;
  kind: string;
  status: MemoryStatus;
  trust: string;
  confidence: number;
  project: string;
  source: string;
  sessionID: string | null;
  createdAt: string;
}

type Counts = { memories: number; summaries: number; events: number };
type Preview = Counts & { confirm: string | null };
// What the status line says: what a forget removed, or which status change happened (and whether it did).
type Done = ({ kind: "forgot" } & Counts) | { kind: StatusChange; ok: boolean };

// Where focus goes when an action finishes: the row acted on if it's still listed (its status button), else the first
// of `next` still listed, else the row now at `index`, else the status line, else the empty state.
type Landing = { row: string | null; next: string[]; index: number };

// `empty` is what shows when there are no rows. It renders here, not in the page, so the list keeps its state (the
// status line, where focus goes) when the last row leaves it. `showing` is the status the list is filtered to.
export function MemoryList({
  rows,
  empty,
  showing = "all",
}: {
  rows: MemoryRow[];
  empty: ReactNode;
  showing?: MemoryStatus | "all";
}) {
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [targets, setTargets] = useState<string[]>([]);
  // The texts the dialog quotes, taken when the person asks. A single one is clamped until they show all of it; several
  // are a scrolling list, each clamped to a few lines so a long one doesn't hide the rest.
  const [quoted, setQuoted] = useState<{ id: string; text: string }[]>([]);
  const [showAll, setShowAll] = useState(false);
  const [clamped, setClamped] = useState(false);
  const [counts, setCounts] = useState<Preview | null>(null);
  // Set when a confirm had lapsed (or was spent) and the dialog counted again: the person checks the new counts.
  const [recounted, setRecounted] = useState(false);
  const [done, setDone] = useState<Done | null>(null);
  const [pending, start] = useTransition();
  const dialog = useRef<HTMLDialogElement>(null);
  const keep = useRef<HTMLButtonElement>(null);
  const list = useRef<HTMLUListElement>(null);
  const status = useRef<HTMLDivElement>(null);
  const emptied = useRef<HTMLDivElement>(null);
  const landing = useRef<Landing | null>(null);
  const quote = useRef<HTMLParagraphElement>(null);

  // Whether the single quote is cut by its clamp, measured once the dialog is open, so "Show all" appears only when
  // there's more to show.
  const single = quoted.length === 1 ? (quoted[0]?.text ?? null) : null;
  useLayoutEffect(() => {
    const el = quote.current;
    if (!el || showAll || single === null) return;
    setClamped(el.scrollHeight > el.clientHeight + 1);
  }, [single, showAll]);

  const planLanding = (row: string | null, removed: string[]) => {
    const ids = rows.map((r) => r.id);
    landing.current = { row, next: landingOrder(ids, removed), index: Math.max(0, ids.indexOf(removed[0] ?? "")) };
  };

  // The action's transition ends once the page has the new rows, so this runs with them in the DOM. The control that
  // was used has usually gone (with its row, or disabled while it ran), which would leave focus on the page's body.
  useEffect(() => {
    const plan = landing.current;
    if (pending || !plan) return;
    landing.current = null;
    const rowEl = (id: string) => list.current?.querySelector<HTMLLIElement>(`li[data-memory="${id}"]`) ?? null;
    if (plan.row) {
      const own = rowEl(plan.row);
      if (own?.contains(document.activeElement)) return;
      const action = own?.querySelector<HTMLButtonElement>("button[data-status-action]");
      if (action) return action.focus();
    }
    for (const id of plan.next) {
      const control = rowEl(id)?.querySelector<HTMLElement>("input, button");
      if (control) return control.focus();
    }
    const items = list.current?.querySelectorAll("li[data-memory]");
    const fallback = items?.[Math.min(plan.index, items.length - 1)]?.querySelector<HTMLElement>("input, button");
    if (fallback) return fallback.focus();
    (status.current ?? emptied.current)?.focus();
  }, [pending]);

  const toggle = (id: string) =>
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });

  const askForget = (ids: string[]) => {
    setTargets(ids);
    setQuoted(quotedTexts(rows, ids));
    setShowAll(false);
    setCounts(null);
    setRecounted(false);
    dialog.current?.showModal();
    keep.current?.focus();
    start(async () => setCounts(await previewForget(ids)));
  };

  // Forgets what the dialog counted, by the preview's token; if it lapsed, counts again instead of removing anything.
  // Focus stays in the dialog throughout: Forget keeps it while the request runs (aria-disabled, not disabled, which
  // would drop it to the page), and a recount hands it to Keep, so the person reads the new counts before going on.
  const doForget = () => {
    if (pending || !counts?.confirm) return;
    const confirm = counts.confirm;
    planLanding(null, targets);
    start(async () => {
      const result = await confirmForget(confirm);
      if (!result.ok) {
        landing.current = null;
        keep.current?.focus();
        setCounts(null);
        setRecounted(true);
        setCounts(await previewForget(targets));
        return;
      }
      dialog.current?.close();
      setSelected(new Set());
      setDone({ kind: "forgot", ...result });
    });
  };
  // The preview found nothing of these in the person's scope (forgotten already, say): Forget stays off, and says why.
  const nothing = counts !== null && !counts.confirm;

  // The line is cleared as the change starts, so a second "Archived 1 memory" is announced again rather than left as
  // unchanged text; focus still lands on the row acted on or the next one, and the line is announced, not focused.
  const setStatusOf = (id: string, to: "active" | "archived", change: StatusChange) => {
    planLanding(id, [id]);
    setDone(null);
    start(async () => {
      const ok = await changeStatus(id, to);
      setDone({ kind: change, ok });
    });
  };

  const note = done && done.kind !== "forgot" ? statusNote(done.kind, done.ok, showing) : null;
  // A change that didn't happen is said plainly, without the success check and colour.
  const unchanged = done !== null && done.kind !== "forgot" && !done.ok;

  // Dismiss takes the status line, and the button with it, out of the page: focus goes on to the list's first
  // control (select all), or to the empty state when nothing is listed, not to the page's body.
  const dismiss = () => {
    (list.current?.parentElement?.querySelector<HTMLElement>("input, button") ?? emptied.current)?.focus();
    setDone(null);
  };

  const all = rows.length > 0 && rows.every((r) => selected.has(r.id));

  return (
    <>
      {/* The live region stays in the page, so a line put into it is announced without taking focus from the rows. */}
      <div role="status">
        {done ? (
          <div
            ref={status}
            tabIndex={-1}
            className={`mb-4 flex items-center gap-3 rounded-[12px] px-4 py-3 text-[14px] ${unchanged ? "bg-surface-2 text-ink-2" : "bg-accent-soft text-accent-text"}`}
          >
            {unchanged ? (
              <Info size={17} aria-hidden className="shrink-0 text-ink-3" />
            ) : (
              <CheckCircle2 size={17} aria-hidden className="shrink-0" />
            )}
            <span className="flex-1">
              {done.kind === "forgot" ? (
                <>
                  Forgot {plural(done.memories, "memory", "memories")}, {plural(done.summaries, "summary", "summaries")}{" "}
                  and {plural(done.events, "captured event")}. It's in the{" "}
                  <Link href="/audit?show=forgets" className="font-semibold underline underline-offset-2">
                    audit log
                  </Link>
                  .
                </>
              ) : note ? (
                <>
                  {note.before}
                  {note.link ? (
                    <Link href={note.link.href} className="font-semibold underline underline-offset-2">
                      {note.link.label}
                    </Link>
                  ) : null}
                  {note.after}
                </>
              ) : null}
            </span>
            <button type="button" className="btn btn-quiet btn-sm" onClick={dismiss} aria-label="Dismiss">
              <X size={15} aria-hidden />
            </button>
          </div>
        ) : null}
      </div>

      {rows.length ? (
        <div className="card overflow-hidden">
          <div className="flex min-h-12 items-center gap-3 border-line border-b bg-surface-2/60 px-4 py-2">
            <label className="flex min-h-11 items-center gap-2.5 text-[13.5px] text-ink-2">
              <input
                type="checkbox"
                className="size-4 accent-[var(--accent)]"
                checked={all}
                onChange={() => setSelected(all ? new Set() : new Set(rows.map((r) => r.id)))}
              />
              {selected.size ? `${selected.size} selected` : "Select all on this page"}
            </label>
            {selected.size ? (
              <button type="button" className="btn btn-sm ml-auto text-danger" onClick={() => askForget([...selected])}>
                <Trash2 size={14} aria-hidden /> Forget {selected.size}…
              </button>
            ) : null}
          </div>
          <ul ref={list} className="divide-y divide-line">
            {rows.map((m) => (
              <li
                key={m.id}
                data-memory={m.id}
                className={`grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-2 px-4 py-4 sm:grid-cols-[auto_minmax(0,1fr)_auto] ${m.status === "candidate" ? "bg-amber-soft/40" : ""}`}
              >
                <label className="check-hit mt-[-10px]">
                  <input
                    type="checkbox"
                    className="size-4 accent-[var(--accent)]"
                    checked={selected.has(m.id)}
                    onChange={() => toggle(m.id)}
                    aria-label={`Select: ${m.text.slice(0, 60)}`}
                  />
                </label>
                <div className="min-w-0 flex-1">
                  <p className="whitespace-pre-wrap text-[15px] leading-relaxed">{m.text}</p>
                  <div className="mt-2.5 flex flex-wrap items-center gap-1.5">
                    <StatusChip status={m.status} />
                    <KindChip kind={m.kind} />
                    <span className="chip" title="How far it's trusted, by where it came from">
                      {m.trust} · {Math.round(m.confidence * 100)}%
                    </span>
                    <span className="chip chip-mono" title="Project">
                      {projectLabel(m.project)}
                    </span>
                    <span className="chip chip-mono" title="Where it came from">
                      {m.source}
                      {m.sessionID ? (
                        <>
                          {" · "}
                          <SessionId id={m.sessionID} />
                        </>
                      ) : null}
                    </span>
                    <Ago at={m.createdAt} className="text-[12.5px] text-ink-3 sm:ml-auto" />
                  </div>
                </div>
                <div className="col-start-2 flex flex-wrap gap-1 sm:col-start-auto sm:flex-nowrap sm:items-start">
                  {m.status === "candidate" ? (
                    <button
                      type="button"
                      className="btn btn-sm"
                      data-status-action
                      disabled={pending}
                      onClick={() => setStatusOf(m.id, "active", "kept")}
                    >
                      <CheckCircle2 size={14} aria-hidden /> Keep
                    </button>
                  ) : m.status === "archived" ? (
                    <button
                      type="button"
                      className="btn btn-quiet btn-sm"
                      data-status-action
                      disabled={pending}
                      onClick={() => setStatusOf(m.id, "active", "restored")}
                    >
                      <RotateCcw size={14} aria-hidden /> Restore
                    </button>
                  ) : m.status === "active" ? (
                    <button
                      type="button"
                      className="btn btn-quiet btn-sm"
                      data-status-action
                      disabled={pending}
                      onClick={() => setStatusOf(m.id, "archived", "archived")}
                    >
                      <Archive size={14} aria-hidden /> Archive
                    </button>
                  ) : null}
                  <button type="button" className="btn btn-quiet btn-sm text-danger" onClick={() => askForget([m.id])}>
                    <Trash2 size={14} aria-hidden /> Forget
                  </button>
                </div>
              </li>
            ))}
          </ul>
        </div>
      ) : (
        <div ref={emptied} tabIndex={-1} className="rounded-[14px]">
          {empty}
        </div>
      )}

      <dialog
        ref={dialog}
        aria-labelledby="forget-title"
        className="m-auto max-h-[calc(100dvh-32px)] w-[min(460px,calc(100vw-32px))] overflow-y-auto rounded-[16px] border border-line bg-surface p-0 text-ink shadow-2xl backdrop:bg-black/40"
      >
        <div className="p-6">
          <h2 id="forget-title" className="font-semibold text-[18px]">
            Forget {targets.length === 1 ? "this memory" : `${targets.length} memories`}?
          </h2>
          {quoted.length === 1 ? (
            <figure className="mt-3">
              <blockquote className="rounded-[8px] border-line border-l-[3px] bg-surface-2 px-3 py-2 text-[14.5px] leading-relaxed">
                <p
                  ref={quote}
                  id="forget-quote"
                  className={`whitespace-pre-wrap break-words ${showAll ? "" : "line-clamp-4"}`}
                >
                  {single}
                </p>
              </blockquote>
              {clamped || showAll ? (
                <button
                  type="button"
                  className="btn btn-quiet btn-sm mt-1"
                  aria-expanded={showAll}
                  aria-controls="forget-quote"
                  onClick={() => setShowAll((v) => !v)}
                >
                  {showAll ? "Show less" : "Show all"}
                </button>
              ) : null}
            </figure>
          ) : quoted.length > 1 ? (
            <ScrollRegion
              label="Memories to forget"
              className="mt-3 max-h-[min(208px,30dvh)] overflow-y-auto rounded-[8px] border border-line"
            >
              <ul className="divide-y divide-line text-[14px] leading-relaxed">
                {quoted.map((q) => (
                  <li key={q.id} className="px-3 py-2">
                    <p className="line-clamp-3 whitespace-pre-wrap break-words">{q.text}</p>
                  </li>
                ))}
              </ul>
            </ScrollRegion>
          ) : null}
          {counts ? (
            <>
              <p className="mt-2 text-[14.5px] text-ink-2">
                {nothing ? "Nothing would be removed:" : "This can't be undone:"}
              </p>
              <ul className="mt-3 grid gap-1.5 text-[14.5px]">
                <li className="flex justify-between rounded-[8px] bg-surface-2 px-3 py-2">
                  <span>Memories removed</span> <span className="font-mono tabular-nums">{counts.memories}</span>
                </li>
                <li className="flex justify-between rounded-[8px] bg-surface-2 px-3 py-2">
                  <span>Summaries made from them, removed</span>{" "}
                  <span className="font-mono tabular-nums">{counts.summaries}</span>
                </li>
                <li className="flex justify-between rounded-[8px] bg-surface-2 px-3 py-2">
                  <span>Captured events their words are taken from</span>{" "}
                  <span className="font-mono tabular-nums">{counts.events}</span>
                </li>
              </ul>
              {recounted ? (
                <p role="status" className="mt-3 text-[13.5px] text-ink-2">
                  That count had expired, so nothing was forgotten yet. These are the counts now.
                </p>
              ) : null}
              {nothing ? null : (
                <p className="mt-3 text-[13.5px] text-ink-3">
                  Sessions already running keep their frozen block until they compact. The audit log records this.
                </p>
              )}
            </>
          ) : (
            <p className="mt-3 flex items-center gap-2 text-[14px] text-ink-3">
              <LoaderCircle size={15} className="animate-spin" aria-hidden /> Counting what would go…
            </p>
          )}
          {nothing ? (
            <p id="forget-nothing" className="mt-4 text-[13.5px] text-ink-2">
              Nothing matches in your scope: {targets.length === 1 ? "this memory is" : "these memories are"} already
              gone, so there's nothing to forget.
            </p>
          ) : null}
          <div className="mt-6 flex justify-end gap-2">
            <button ref={keep} type="button" className="btn" onClick={() => dialog.current?.close()}>
              {keepLabel(targets.length)}
            </button>
            <button
              type="button"
              className="btn btn-danger"
              disabled={!counts?.confirm}
              aria-disabled={pending || undefined}
              aria-describedby={nothing ? "forget-nothing" : undefined}
              onClick={doForget}
            >
              {pending && counts ? (
                <LoaderCircle size={15} className="animate-spin" aria-hidden />
              ) : (
                <Trash2 size={15} aria-hidden />
              )}
              Forget
            </button>
          </div>
        </div>
      </dialog>
    </>
  );
}
