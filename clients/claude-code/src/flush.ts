// The background flusher (dist/flush.mjs): started detached by the hooks, it sends the outbox until it's empty, the
// API fails (the outbox then backs off), or another flusher holds the lock. Exits 0 whatever happened.
import { makeApi } from "./api.ts";
import { loadConfig } from "./config.ts";
import { flush } from "./outbox.ts";
import { openStore } from "./store.ts";

async function main(): Promise<void> {
  const config = loadConfig();
  if (!config) return;
  const result = await flush(openStore(config.home), makeApi(config), {
    home: config.home,
    force: process.argv.includes("--force"),
  });
  // Seen only when it's run by hand: the hooks start it with no output.
  if (result.unreadable)
    process.stderr.write(`strata: passed over ${result.unreadable} outbox entr(ies) that can't be read\n`);
}

main()
  .catch(() => undefined)
  .finally(() => {
    process.exitCode = 0;
  });
