// Where the plugin talks to, as whom, about which project, and where it keeps its state.
//
// The address and the token come from the environment only: MEMORY_API_URL and MEMORY_API_TOKEN. Neither comes from
// the plugin's options in opencode.json, so a project's committed file can't hold the token or choose where it goes.
// The address must be https, or plain http to this machine. Without both, the plugin registers nothing at all.
import { execFileSync } from "node:child_process";
import { homedir } from "node:os";
import { basename, join } from "node:path";
import pkg from "./package.json" with { type: "json" };

export const VERSION: string = pkg.version;
export const CLIENT = `opencode/${VERSION}`;

export interface Config {
  apiUrl: string;
  token: string;
  // The plugin's own folder: the outbox, each session's frozen block. OpenCode gives a plugin no storage of its own.
  home: string;
  // The project every request names; the API adds the org and the user from the token.
  project: string;
}

type Env = Record<string, string | undefined>;
type Options = Readonly<Record<string, unknown>>;

function setting(...values: unknown[]): string | null {
  for (const value of values) {
    if (typeof value !== "string") continue;
    const trimmed = value.trim();
    if (trimmed) return trimmed;
  }
  return null;
}

// Beside OpenCode's own data (XDG_DATA_HOME/opencode), never inside it: <data>/strata/opencode/<project>.
export function memoryHome(env: Env, project: string): string {
  const explicit = setting(env.MEMORY_HOME);
  if (explicit) return explicit;
  const data = setting(env.XDG_DATA_HOME) ?? join(homedir(), ".local", "share");
  return join(data, "strata", "opencode", folderName(project));
}

// One path segment, always inside <data>/strata/opencode. A name that would be the folder itself or its parent ("",
// ".", "..") has its dots encoded the way store.ts encodes keys; "%" never survives the sanitising, so no other
// project can land in the same folder.
function folderName(project: string): string {
  const safe = project.replace(/[^A-Za-z0-9._-]+/g, "_");
  if (safe === "") return "_";
  return safe === "." || safe === ".." ? safe.replace(/\./g, "%2e") : safe;
}

// `where` is the folder OpenCode was opened in (the plugin input's worktree, else its directory).
export function loadConfig(env: Env, where: string, options: Options = {}): Config | null {
  const apiUrl = setting(env.MEMORY_API_URL);
  const token = setting(env.MEMORY_API_TOKEN);
  if (!apiUrl || !token || !safeAddress(apiUrl)) return null;
  const project = setting(env.MEMORY_PROJECT, options.project) ?? projectOf(where);
  return { apiUrl: apiUrl.replace(/\/+$/, ""), token, home: memoryHome(env, project), project };
}

// https anywhere; plain http only to this machine (the token would cross the network in the clear otherwise).
export function safeAddress(address: string): boolean {
  let url: URL;
  try {
    url = new URL(address);
  } catch {
    return false;
  }
  if (url.protocol === "https:") return true;
  if (url.protocol !== "http:") return false;
  const host = url.hostname.replace(/^\[|\]$/g, "");
  return host === "localhost" || host === "::1" || /^127(\.\d{1,3}){3}$/.test(host);
}

// The same project name the Claude Code client gives (clients/claude-code/src/config.ts), so both clients share one
// project's memory: git@github.com:acme/app.git, https://user@github.com/acme/app.git and ssh://git@github.com/acme/app
// all give github.com/acme/app.
export function normalizeRemote(remote: string): string | null {
  const url = remote.trim();
  if (!url) return null;
  const scp = /^[^@\s/]+@([^:\s/]+):(.+)$/.exec(url);
  let host: string;
  let path: string;
  if (scp) {
    host = scp[1] ?? "";
    path = scp[2] ?? "";
  } else {
    try {
      const parsed = new URL(url);
      host = parsed.hostname;
      path = parsed.pathname;
    } catch {
      return null;
    }
  }
  path = path
    .replace(/^\/+/, "")
    .replace(/\/+$/, "")
    .replace(/\.git$/, "");
  if (!host || !path) return null;
  return `${host.toLowerCase()}/${path}`;
}

function git(cwd: string, args: string[]): string | null {
  try {
    return (
      execFileSync("git", ["-C", cwd, ...args], {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"],
        timeout: 1500,
      }).trim() || null
    );
  } catch {
    return null;
  }
}

// The git origin, else the repository's folder name, else the working folder's name.
export function projectOf(cwd: string): string {
  const remote = git(cwd, ["config", "--get", "remote.origin.url"]);
  const normalized = remote ? normalizeRemote(remote) : null;
  if (normalized) return normalized;
  const top = git(cwd, ["rev-parse", "--show-toplevel"]);
  return basename(top ?? cwd) || "default";
}
