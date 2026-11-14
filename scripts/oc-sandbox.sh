#!/usr/bin/env bash
# The OpenCode sandbox: runs a real `opencode` with this repository's plugin, against the team's app and a stub
# model provider, with every OpenCode file under .a6g/run/opencode/ in the current worktree. It never reads or writes
# the operator's own OpenCode data, config, sessions or provider keys (notes.md's never-rule names those directories).
#
#   scripts/oc-sandbox.sh run "hello"            answers "stub: hello" from the stub provider
#   scripts/oc-sandbox.sh run --format json "…"  OpenCode's raw events
#   scripts/oc-sandbox.sh <any opencode args>    passed through
#   scripts/oc-sandbox.sh stub                   only starts the stub provider (foreground), for a test that needs it
#
# What it sets up, once:
#   .a6g/run/opencode/tool/            opencode-ai, pinned to the plugin's @opencode-ai/plugin version, from npm
#   .a6g/run/opencode/{data,config,state,cache}/   XDG_DATA_HOME, XDG_CONFIG_HOME, XDG_STATE_HOME, XDG_CACHE_HOME
#   .a6g/run/opencode/home/            HOME and OPENCODE_TEST_HOME: opencode's home-relative reads (~/.opencode,
#                                      ~/.claude/CLAUDE.md, ~/.claude/skills, ~/.agents/skills, ~/.gitconfig) land here
#   .a6g/run/opencode/managed/         OPENCODE_TEST_MANAGED_CONFIG_DIR, in place of /Library/Application Support/opencode
#   .a6g/run/opencode/tmp/             TMPDIR
#   .a6g/run/opencode/config/opencode/opencode.json  the only provider: "stub" at 127.0.0.1:9318, model stub/stub-1
#   .a6g/run/opencode/stub/requests.jsonl           every request the stub provider received (its record)
#
# opencode starts from an EMPTY environment (bash's `exec -c`) and gets exactly an allowlist: PATH, the terminal's
# settings, the directories above, the OPENCODE_DISABLE_* flags, and MEMORY_*, handed over a pipe, never on a command
# line (`env -i NAME=value` would put every value there). Nothing else from the caller's shell reaches it: no provider
# key, no OPENCODE_* setting that could point it at other directories, no exported function, no SHELLOPTS.
#
# The plugin reads MEMORY_API_URL and MEMORY_API_TOKEN from the environment. Both come from the team's app.env
# (.a6g/run/env/app.env in the team's checkout; A6G_APP_ENV names another file), unless already set in the caller's
# environment. The token is never printed, logged or passed on a command line: it goes to opencode in its environment.
# MEMORY_PROJECT defaults to A6G_NAMESPACE when that's set, so a run's memory stays in its own project.
#
# Settings: STUB_PORT (9318), OC_SANDBOX_KEEP_STUB=1 leaves a stub this script started running, OPENCODE_LOG_LEVEL and
# OPENCODE_PRINT_LOGS pass through for debugging. OC_SANDBOX_BIN names another opencode binary and skips the install
# (the script's own test runs a fake one that prints its environment). OC_SANDBOX_RUN moves the whole .a6g/run/opencode
# folder: an absolute path inside this checkout or the system temp folder, anything else is refused.
set -euo pipefail
set +x # a trace would print the environment, token included
umask 077

say() { echo "oc-sandbox: $*" >&2; }
die() {
  say "$*"
  exit 2
}

ROOT="$(git rev-parse --show-toplevel 2>/dev/null)" || die "run it inside the repository"
# The app's settings file: named by A6G_APP_ENV, else this checkout's own, else where `a6g env status` says the team
# keeps it, else the main worktree's (a member's worktree hangs off the team's checkout).
find_env_file() {
  if [ -n "${A6G_APP_ENV:-}" ]; then
    echo "$A6G_APP_ENV"
    return
  fi
  if [ -r "$ROOT/.a6g/run/env/app.env" ]; then
    echo "$ROOT/.a6g/run/env/app.env"
    return
  fi
  local from_status=""
  if command -v a6g >/dev/null 2>&1; then
    from_status="$(a6g env status 2>/dev/null | sed -n 's/^env: settings in //p' | head -n 1)"
  fi
  if [ -n "$from_status" ]; then
    echo "$from_status"
    return
  fi
  local common
  common="$(git rev-parse --git-common-dir)"
  case "$common" in /*) ;; *) common="$ROOT/$common" ;; esac
  echo "$(cd "$(dirname "$common")" && pwd)/.a6g/run/env/app.env"
}
ENV_FILE="$(find_env_file)"

# The real path of a directory that may not exist yet: its nearest existing ancestor resolved (symlinks included),
# plus the rest. `..` and `.` components are refused before this is called, so the rest can't climb back out.
real_dir() {
  local path="$1" rest=""
  while [ ! -d "$path" ]; do
    rest="/$(basename "$path")$rest"
    path="$(dirname "$path")"
  done
  printf '%s%s\n' "$(cd "$path" && pwd -P)" "$rest"
}
# A proper subfolder of the base: the base itself (the checkout, /tmp) is never the run folder.
under() { case "$1" in "$2"/*) return 0 ;; esac; return 1; }

# Where the sandbox keeps everything: .a6g/run/opencode under the checkout, or OC_SANDBOX_RUN (the script's test sets
# it to a temporary folder). Every XDG home follows it, so it may only be an absolute path inside this checkout or the
# system's temp folder (/tmp, or macOS's per-user one): never anywhere the operator's own OpenCode keeps its files.
RUN="${OC_SANDBOX_RUN:-$ROOT/.a6g/run/opencode}"
[ "$RUN" != / ] || die "OC_SANDBOX_RUN must not be the filesystem root"
RUN="${RUN%/}"
case "$RUN" in
/?*) ;;
*) die "OC_SANDBOX_RUN must be an absolute path (got '$RUN')" ;;
esac
case "/$RUN/" in
*/../* | */./*) die "OC_SANDBOX_RUN must not contain . or .. components (got '$RUN')" ;;
esac
RUN="$(real_dir "$RUN")"
run_allowed=0
for base in "$ROOT" /tmp "$(getconf DARWIN_USER_TEMP_DIR 2>/dev/null || true)"; do
  [ -n "$base" ] && [ -d "$base" ] || continue
  under "$RUN" "$(real_dir "${base%/}")" && run_allowed=1 && break
done
[ "$run_allowed" = 1 ] || die "OC_SANDBOX_RUN must be inside the checkout ($ROOT) or the system temp folder, not that folder itself (got '$RUN')"
TOOL="$RUN/tool"
STUB_PORT="${STUB_PORT:-9318}"
STUB_URL="http://127.0.0.1:$STUB_PORT"
mkdir -p "$RUN/data" "$RUN/config/opencode" "$RUN/state" "$RUN/cache" "$RUN/stub" "$RUN/home" "$RUN/managed" \
  "$RUN/tmp" "$TOOL"

# node and npm, where the gate finds them.
if ! command -v node >/dev/null 2>&1; then
  for dir in "$HOME"/.nvm/versions/node/*/bin /opt/homebrew/bin /usr/local/bin; do
    [ -x "$dir/node" ] && export PATH="$dir:$PATH" && break
  done
fi
command -v node >/dev/null 2>&1 || die "node isn't on PATH"

# --- the stub provider -------------------------------------------------------------------------------------------
listening() { (exec 3<>"/dev/tcp/127.0.0.1/$1") 2>/dev/null; }
# True only when what listens on the port is this repository's stub provider: anything else there (another server
# that happened to take 9318) must not be handed the plugin's prompts.
stub_healthy() {
  node -e '
    const t = setTimeout(() => process.exit(1), 2000);
    fetch(process.argv[1] + "/_stub/health").then((r) => r.json()).then((b) => {
      clearTimeout(t); process.exit(b && b.ok === true && b.model === "stub-1" ? 0 : 1);
    }).catch(() => process.exit(1));
  ' "$1" 2>/dev/null
}

STUB_PID=""
start_stub() {
  if listening "$STUB_PORT"; then
    stub_healthy "$STUB_URL" || die "something that isn't the stub provider listens on $STUB_URL; stop it or set STUB_PORT"
    say "stub provider already listening on $STUB_URL"
    return
  fi
  STUB_RECORD_FILE="$RUN/stub/requests.jsonl" STUB_PORT="$STUB_PORT" node "$ROOT/scripts/stub-provider.ts" \
    >>"$RUN/stub/stub.log" 2>&1 &
  STUB_PID=$!
  for _ in $(seq 1 50); do
    listening "$STUB_PORT" && break
    sleep 0.1
  done
  listening "$STUB_PORT" || die "the stub provider didn't start; see $RUN/stub/stub.log"
  stub_healthy "$STUB_URL" || die "what started on $STUB_URL doesn't answer as the stub provider; see $RUN/stub/stub.log"
  say "stub provider started on $STUB_URL (record: $RUN/stub/requests.jsonl)"
}
stop_stub() {
  if [ -n "$STUB_PID" ] && [ "${OC_SANDBOX_KEEP_STUB:-0}" != "1" ]; then
    kill "$STUB_PID" 2>/dev/null || true
  fi
}

if [ "${1:-}" = "stub" ]; then
  exec env STUB_RECORD_FILE="$RUN/stub/requests.jsonl" STUB_PORT="$STUB_PORT" node "$ROOT/scripts/stub-provider.ts"
fi
[ $# -gt 0 ] || die 'usage: scripts/oc-sandbox.sh run "hello"   (or any opencode arguments, or "stub")'

# --- the opencode binary, pinned to the plugin's API version --------------------------------------------------------
PLUGIN_PKG="$ROOT/.opencode/plugins/memory/package.json"
OPENCODE_VERSION="${OPENCODE_VERSION:-$(node -e 'const p=require(process.argv[1]);console.log((p.dependencies||{})["@opencode-ai/plugin"]||"")' "$PLUGIN_PKG")}"
[ -n "$OPENCODE_VERSION" ] || die "can't read the @opencode-ai/plugin version from $PLUGIN_PKG"
case "$(uname -s)-$(uname -m)" in
Darwin-arm64) PLATFORM=opencode-darwin-arm64 ;;
Darwin-x86_64) PLATFORM=opencode-darwin-x64 ;;
Linux-aarch64 | Linux-arm64) PLATFORM=opencode-linux-arm64 ;;
Linux-x86_64) PLATFORM=opencode-linux-x64 ;;
*) die "no opencode build for $(uname -s)-$(uname -m)" ;;
esac
BIN="$TOOL/node_modules/$PLATFORM/bin/opencode"
installed_version() { node -e 'try{console.log(require(process.argv[1]).version)}catch{console.log("")}' "$TOOL/node_modules/opencode-ai/package.json" 2>/dev/null; }
if [ -n "${OC_SANDBOX_BIN:-}" ]; then
  [ -x "$OC_SANDBOX_BIN" ] || die "OC_SANDBOX_BIN=$OC_SANDBOX_BIN isn't executable"
  BIN="$OC_SANDBOX_BIN"
elif [ ! -x "$BIN" ] || [ "$(installed_version)" != "$OPENCODE_VERSION" ]; then
  say "installing opencode-ai@$OPENCODE_VERSION into $TOOL (once)"
  [ -f "$TOOL/package.json" ] || echo '{"name":"strata-opencode-sandbox-tool","private":true}' >"$TOOL/package.json"
  (cd "$TOOL" && npm install --no-audit --no-fund --no-package-lock --ignore-scripts --save-exact "opencode-ai@$OPENCODE_VERSION" >>"$RUN/install.log" 2>&1) ||
    die "npm install failed; see $RUN/install.log"
  [ -x "$BIN" ] || die "opencode-ai@$OPENCODE_VERSION didn't bring $PLATFORM"
fi

# --- the sandbox's own OpenCode config: one provider, the stub -----------------------------------------------------
cat >"$RUN/config/opencode/opencode.json" <<JSON
{
  "\$schema": "https://opencode.ai/config.json",
  "share": "disabled",
  "autoupdate": false,
  "model": "stub/stub-1",
  "small_model": "stub/stub-1",
  "enabled_providers": ["stub"],
  "provider": {
    "stub": {
      "npm": "@ai-sdk/openai-compatible",
      "name": "Strata stub",
      "options": { "baseURL": "$STUB_URL/v1", "apiKey": "stub" },
      "models": {
        "stub-1": {
          "name": "Strata stub",
          "tool_call": true,
          "attachment": false,
          "reasoning": false,
          "temperature": true,
          "limit": { "context": 128000, "output": 8192 },
          "cost": { "input": 0, "output": 0 }
        }
      }
    }
  }
}
JSON

# --- the plugin's settings: the token from app.env, never shown ---------------------------------------------------
# Only the two names the plugin reads are taken from the file, line by line; nothing is sourced or echoed.
if [ -z "${MEMORY_API_TOKEN:-}" ] || [ -z "${MEMORY_API_URL:-}" ]; then
  if [ -r "$ENV_FILE" ]; then
    while IFS= read -r line || [ -n "$line" ]; do
      case "$line" in
      MEMORY_API_TOKEN=*) [ -n "${MEMORY_API_TOKEN:-}" ] || MEMORY_API_TOKEN="${line#MEMORY_API_TOKEN=}" ;;
      MEMORY_API_URL=*) [ -n "${MEMORY_API_URL:-}" ] || MEMORY_API_URL="${line#MEMORY_API_URL=}" ;;
      esac
    done <"$ENV_FILE"
  else
    say "no app.env at $ENV_FILE (is the team's environment up?)"
  fi
fi
MEMORY_API_URL="${MEMORY_API_URL:-http://localhost:${A6G_APP_PORT:-9316}}"
if [ -n "${MEMORY_API_TOKEN:-}" ]; then
  export MEMORY_API_TOKEN MEMORY_API_URL
  say "plugin on: MEMORY_API_URL=$MEMORY_API_URL (the token comes from the environment, not shown)"
else
  unset MEMORY_API_TOKEN
  say "no MEMORY_API_TOKEN: the plugin registers nothing; opencode still runs against the stub"
fi
if [ -z "${MEMORY_PROJECT:-}" ] && [ -n "${A6G_NAMESPACE:-}" ]; then
  export MEMORY_PROJECT="$A6G_NAMESPACE"
fi

start_stub
trap stop_stub EXIT INT TERM

# Everything OpenCode keeps or reads goes under $RUN. opencode starts from an empty environment: the four XDG homes, a
# HOME of its own (opencode also reads ~/.opencode as a config directory, ~/.claude/CLAUDE.md into every system
# prompt, ~/.claude/skills and ~/.agents/skills; OPENCODE_TEST_HOME is checked before HOME), a managed-config
# directory of its own (in place of /Library/Application Support/opencode), and TMPDIR. The Claude Code reads and
# external skills are switched off as well, so the sandbox is the same on a machine where those flags change.
# Nothing else from the caller's shell gets through: no provider key, no OPENCODE_* setting that could point it
# elsewhere. No auto-update, no default plugins (they'd be fetched from npm and want accounts), no models.dev fetch
# (the binary carries its snapshot), no LSP downloads.
# How the allowlist is applied: a subshell exports the sandbox's own values, writes each allowlisted name that is
# exported as NAME=value, NUL-separated, down a pipe, and runs a bash with an EMPTY environment (`exec -c`) that reads
# the pipe, exports what it holds and execs opencode. Starting empty is what makes the allowlist exact: an `unset` loop
# can't reach an exported function (BASH_FUNC_*), an entry whose name isn't a shell identifier, or a readonly export
# such as SHELLOPTS (which would carry this script's strict mode into opencode); an empty environment has none of them.
# Nothing goes through `env`, so no value (the token above all) is ever on a command line, where any account on this
# machine could read it with ps: the inner bash's command line is code and opencode's arguments, the values are on the
# pipe. What opencode still gets beyond the allowlist is what a shell sets on start: PWD, SHLVL and OLDPWD.
allow=(
  PATH HOME TMPDIR XDG_DATA_HOME XDG_CONFIG_HOME XDG_STATE_HOME XDG_CACHE_HOME
  OPENCODE_TEST_HOME OPENCODE_TEST_MANAGED_CONFIG_DIR
  OPENCODE_DISABLE_CLAUDE_CODE OPENCODE_DISABLE_EXTERNAL_SKILLS OPENCODE_DISABLE_AUTOUPDATE
  OPENCODE_DISABLE_DEFAULT_PLUGINS OPENCODE_DISABLE_MODELS_FETCH OPENCODE_DISABLE_LSP_DOWNLOAD
  OPENCODE_DISABLE_TERMINAL_TITLE DO_NOT_TRACK
  # The terminal's own settings, the plugin's settings, and two debugging flags: passed only when the caller set them.
  TERM COLORTERM LANG LC_ALL LC_CTYPE NO_COLOR FORCE_COLOR CI USER LOGNAME SHELL
  MEMORY_API_URL MEMORY_API_TOKEN MEMORY_PROJECT MEMORY_HOME OPENCODE_LOG_LEVEL OPENCODE_PRINT_LOGS
)
# Each allowlisted name that is exported, as NAME=value followed by NUL (a value may hold newlines, never NUL).
allowed_entries() {
  local name
  for name in $(compgen -e); do
    case " ${allow[*]} " in
    *" $name "*) printf '%s=%s\0' "$name" "${!name}" ;;
    esac
  done
}
set +e
(
  export HOME="$RUN/home" TMPDIR="$RUN/tmp"
  export XDG_DATA_HOME="$RUN/data" XDG_CONFIG_HOME="$RUN/config" XDG_STATE_HOME="$RUN/state" XDG_CACHE_HOME="$RUN/cache"
  export OPENCODE_TEST_HOME="$RUN/home" OPENCODE_TEST_MANAGED_CONFIG_DIR="$RUN/managed"
  export OPENCODE_DISABLE_CLAUDE_CODE=1 OPENCODE_DISABLE_EXTERNAL_SKILLS=1
  export OPENCODE_DISABLE_AUTOUPDATE=1 OPENCODE_DISABLE_DEFAULT_PLUGINS=1 OPENCODE_DISABLE_MODELS_FETCH=1
  export OPENCODE_DISABLE_LSP_DOWNLOAD=1 OPENCODE_DISABLE_TERMINAL_TITLE=1 DO_NOT_TRACK=1
  exec 3< <(allowed_entries)
  exec -c "$BASH" -c 'while IFS= read -r -d "" entry; do export "$entry"; done <&3; exec 3<&-; exec "$@"' \
    oc-sandbox "$BIN" "$@"
)
status=$?
set -e
exit $status
