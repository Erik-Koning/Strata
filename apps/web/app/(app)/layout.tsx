import { LogOut } from "lucide-react";
import type { ReactNode } from "react";
import { Wordmark } from "../../components/logo.tsx";
import { Nav } from "../../components/nav.tsx";
import { requireViewer } from "../../server/viewer.ts";
import { signOut } from "../(auth)/actions.ts";

export default async function AppLayout({ children }: { children: ReactNode }) {
  const viewer = await requireViewer();
  const initials = viewer.name
    .split(/\s+/)
    .map((w) => w[0] ?? "")
    .join("")
    .slice(0, 2)
    .toUpperCase();
  return (
    <div className="md:grid md:min-h-dvh md:grid-cols-[248px_minmax(0,1fr)]">
      {/* On the phone the bar's widths are in px (here and in Nav) so a large browser font can't push it past the
          screen; its height is the rem token --topbar-h, so it still grows to hold the row. */}
      <aside className="sticky top-0 z-10 flex items-center max-md:h-(--topbar-h) justify-between gap-3 border-line border-b bg-bg/90 px-4 py-2.5 backdrop-blur max-md:gap-[8px] max-md:px-[16px] md:h-dvh md:flex-col md:items-stretch md:justify-start md:gap-8 md:border-r md:border-b-0 md:px-4 md:py-6">
        <div className="max-md:[&_span.text-\[16px\]]:hidden">
          <Wordmark />
        </div>
        <Nav />
        <div className="hidden md:mt-auto md:block">
          <div className="flex items-center gap-3 rounded-[12px] px-2 py-2">
            <span className="grid size-9 flex-none place-items-center rounded-full bg-accent-soft font-semibold text-[13px] text-accent-text">
              {initials || "?"}
            </span>
            <span className="min-w-0 flex-1">
              <span className="block truncate font-medium text-[14px]">{viewer.name}</span>
              <span className="block truncate text-[12.5px] text-ink-3">{viewer.email}</span>
            </span>
          </div>
          <form action={signOut}>
            <button type="submit" className="btn btn-quiet btn-sm mt-1 w-full justify-start">
              <LogOut size={15} aria-hidden /> Sign out
            </button>
          </form>
        </div>
        <form action={signOut} className="md:hidden">
          <button type="submit" className="btn btn-quiet btn-sm" aria-label="Sign out">
            <LogOut size={17} aria-hidden />
          </button>
        </form>
      </aside>
      <main className="min-w-0 px-4 pt-6 pb-16 sm:px-8 md:pt-10">
        <div className="mx-auto max-w-[1120px]">{children}</div>
      </main>
    </div>
  );
}
