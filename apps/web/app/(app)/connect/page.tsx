import type { Metadata } from "next";
import { headers } from "next/headers";
import { CodeLine } from "../../../components/copy.tsx";
import { Ago } from "../../../components/time.tsx";
import { config } from "../../../server/config.ts";
import { listKeys } from "../../../server/keys.ts";
import { requireViewer } from "../../../server/viewer.ts";
import { PageHeader } from "../page-header.tsx";
import { KeyMaker } from "./key-maker.tsx";
import { RefreshWhileWaiting } from "./refresh.tsx";
import { RevokeButton } from "./revoke-button.tsx";

export const metadata: Metadata = { title: "Connect" };

const LIVE_MS = 5 * 60 * 1000;

// A git URL can be a marketplace, but --plugin-dir needs a folder on the person's machine.
const isPath = (source: string) => /^(\/|~|\.|[A-Za-z]:\\)/.test(source);

// Below 360px the step's content leaves the number column and takes the card's whole width (the rail goes with it),
// so code lines aren't squeezed beside it; the number and title stay side by side above.
function Step({ n, title, children }: { n: number; title: string; children: React.ReactNode }) {
  return (
    <li className="group relative grid grid-cols-[36px_minmax(0,1fr)] gap-x-4 gap-y-1 pb-9 last:pb-0">
      <span className="z-[1] grid size-9 place-items-center rounded-full border border-line-strong bg-surface font-mono font-medium text-[13px]">
        {n}
      </span>
      <span
        aria-hidden
        className="absolute top-9 bottom-0 left-[17.5px] w-px bg-line-strong group-last:hidden max-[359px]:hidden"
      />
      <h2 className="min-w-0 self-center font-semibold text-[16px]">{title}</h2>
      <div className="col-start-2 min-w-0 max-[359px]:col-span-2 max-[359px]:col-start-1 max-[359px]:mt-2">
        {children}
      </div>
    </li>
  );
}

export default async function ConnectPage() {
  const viewer = await requireViewer();
  const keys = await listKeys(viewer.userId);
  const h = await headers();
  const origin = `${h.get("x-forwarded-proto") ?? "http"}://${h.get("x-forwarded-host") ?? h.get("host") ?? "localhost:9316"}`;
  const live = keys.filter((k) => !k.revokedAt);
  const seen = live.some((k) => k.lastUsedAt);
  const repo = config().pluginSource;

  return (
    <>
      <RefreshWhileWaiting waiting={live.length > 0 && !seen} />
      <PageHeader
        eyebrow="Connect"
        title="Connect Claude Code"
        lede="Four steps, about a minute. The plugin captures what matters from your sessions, gives Claude what it should remember, and never changes bytes it already sent, so the prompt cache holds."
      />
      {/* minmax(0,1fr) below lg too, not the implicit auto column: a long key name truncates in its card instead of
          widening the page. */}
      <div className="grid grid-cols-[minmax(0,1fr)] gap-6 lg:grid-cols-[minmax(0,1.4fr)_minmax(0,1fr)]">
        <ol className="card p-6 sm:p-8">
          <Step n={1} title="Make an API key">
            <KeyMaker origin={origin} />
          </Step>
          <Step n={2} title="Install the plugin">
            {repo ? (
              <>
                <p className="mb-3 text-[14px] text-ink-2">
                  In Claude Code, add this repository as a plugin marketplace and install from it:
                </p>
                <div className="grid min-w-0 grid-cols-[minmax(0,1fr)] gap-2">
                  <CodeLine code={`/plugin marketplace add ${repo}`} />
                  <CodeLine code="/plugin install strata@strata" />
                </div>
                {/* A CodeLine, not inline code: the path can outrun the column, and it scrolls rather than
                    breaking mid-word (rubric 2). */}
                <p className="mt-3 mb-2 text-[13.5px] text-ink-3">Or for one session:</p>
                <CodeLine
                  code={`claude --plugin-dir ${isPath(repo) ? repo : "<your copy of it>"}/clients/claude-code`}
                />
              </>
            ) : (
              <p className="text-[14px] text-ink-2">
                This app doesn't say where to get the plugin yet. Ask whoever runs it for the Strata repository, then in
                Claude Code add it as a plugin marketplace and run{" "}
                <span className="kbd break-normal">/plugin install strata@strata</span>.
              </p>
            )}
          </Step>
          <Step n={3} title="Point it at this app">
            <p className="mb-3 text-[14px] text-ink-2">
              Set these two in <span className="kbd break-normal">~/.claude/settings.json</span> under{" "}
              <span className="kbd whitespace-nowrap">env</span>, or in your shell. Step 1 gives you the snippet with
              your key filled in.
            </p>
            <div className="grid min-w-0 grid-cols-[minmax(0,1fr)] gap-2">
              <CodeLine code={`MEMORY_API_URL=${origin}`} />
              <CodeLine code="MEMORY_API_TOKEN=<your key>" />
            </div>
          </Step>
          <Step n={4} title="Start a session">
            <p className="text-[14px] text-ink-2">
              Open Claude Code in any project and send a message. Its key shows as connected here within seconds
              {live.length && !seen ? " (this page checks every 5 seconds)" : ""}.
            </p>
          </Step>
        </ol>

        <section className="card self-start" aria-labelledby="keys-title">
          <header className="border-line border-b px-5 py-3.5">
            <h2 id="keys-title" className="font-semibold text-[15px]">
              Your keys
            </h2>
            <p className="text-[13px] text-ink-3">
              Each client that talks to the API. Revoking one cuts it off at once.
            </p>
          </header>
          {keys.length ? (
            <ul className="divide-y divide-line">
              {keys.map((k) => {
                const isLive = !k.revokedAt && k.lastUsedAt && Date.now() - k.lastUsedAt.getTime() < LIVE_MS;
                const state = k.revokedAt
                  ? "Revoked"
                  : isLive
                    ? "Connected"
                    : k.lastUsedAt
                      ? "Idle"
                      : "Waiting for first use";
                return (
                  <li key={k._id.toHexString()} className="px-5 py-4">
                    <div className="flex flex-wrap items-center gap-2">
                      <span
                        className={`min-w-0 flex-1 truncate font-medium text-[14.5px] ${k.revokedAt ? "text-ink-3 line-through decoration-1" : ""}`}
                      >
                        {k.name}
                      </span>
                      <span
                        className={`chip ${isLive ? "status-active" : k.revokedAt ? "status-archived" : "status-candidate"}`}
                      >
                        <span className={`dot ${isLive ? "" : "dot-hollow"}`} aria-hidden /> {state}
                      </span>
                    </div>
                    <div className="mt-2 flex flex-wrap items-center gap-x-3 gap-y-1 text-[12.5px] text-ink-3">
                      <span className="font-mono">{k.prefix}…</span>
                      {k.lastClient ? <span className="font-mono">{k.lastClient}</span> : null}
                      <span>
                        {k.lastUsedAt ? (
                          <>
                            last used <Ago at={k.lastUsedAt.toISOString()} />
                          </>
                        ) : (
                          <>
                            made <Ago at={k.createdAt.toISOString()} />
                          </>
                        )}
                      </span>
                      {!k.revokedAt ? (
                        <span className="ml-auto">
                          <RevokeButton id={k._id.toHexString()} name={k.name} />
                        </span>
                      ) : null}
                    </div>
                  </li>
                );
              })}
            </ul>
          ) : (
            <p className="px-5 py-6 text-[14px] text-ink-3">No keys yet. Make one in step 1.</p>
          )}
        </section>
      </div>
    </>
  );
}
