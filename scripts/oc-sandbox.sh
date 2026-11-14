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
#   .a6g/run/opencode/config/opencode/opencode.json  the only provider: "stub" at 127.0.0.1:9318, model stub/stub-1
#   .a6g/run/opencode/stub/requests.jsonl           every request the stub provider received (its record)
#
# The plugin reads MEMORY_API_URL and MEMORY_API_TOKEN from the environment. Both come from the team's app.env
# (.a6g/run/env/app.env in the team's checkout; A6G_APP_ENV names another file), unless already set in the caller's
# environment. The token is never printed, logged or passed on a command line: it goes to opencode in its environment.
# MEMORY_PROJECT defaults to A6G_NAMESPACE when that's set, so a run's memory stays in its own project.
#
# Settings: STUB_PORT (9318), OC_SANDBOX_KEEP_STUB=1 leaves a stub this script started running.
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

RUN="$ROOT/.a6g/run/opencode"
TOOL="$RUN/tool"
STUB_PORT="${STUB_PORT:-9318}"
STUB_URL="http://127.0.0.1:$STUB_PORT"
mkdir -p "$RUN/data" "$RUN/config/opencode" "$RUN/state" "$RUN/cache" "$RUN/stub" "$TOOL"

# node and npm, where the gate finds them.
if ! command -v node >/dev/null 2>&1; then
  for dir in "$HOME"/.nvm/versions/node/*/bin /opt/homebrew/bin /usr/local/bin; do
    [ -x "$dir/node" ] && export PATH="$dir:$PATH" && break
  done
fi
command -v node >/dev/null 2>&1 || die "node isn't on PATH"

# --- the stub provider -------------------------------------------------------------------------------------------
listening() { (exec 3<>"/dev/tcp/127.0.0.1/$1") 2>/dev/null; }

STUB_PID=""
start_stub() {
  if listening "$STUB_PORT"; then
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
if [ ! -x "$BIN" ] || [ "$(installed_version)" != "$OPENCODE_VERSION" ]; then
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

# Everything OpenCode keeps goes under $RUN; the operator's OpenCode settings can't reach in, since any
# OPENCODE_CONFIG* in the caller's environment is dropped. No auto-update, no default plugins (they'd be fetched
# from npm and want accounts), no models.dev fetch (the binary carries its snapshot), no LSP downloads.
set +e
env -u OPENCODE_CONFIG -u OPENCODE_CONFIG_CONTENT -u OPENCODE_CONFIG_DIR -u OPENCODE_TUI_CONFIG -u OPENCODE_DB \
  -u OPENCODE_AUTH_CONTENT -u OPENCODE_API_KEY \
  XDG_DATA_HOME="$RUN/data" XDG_CONFIG_HOME="$RUN/config" XDG_STATE_HOME="$RUN/state" XDG_CACHE_HOME="$RUN/cache" \
  OPENCODE_DISABLE_AUTOUPDATE=1 OPENCODE_DISABLE_DEFAULT_PLUGINS=1 OPENCODE_DISABLE_MODELS_FETCH=1 \
  OPENCODE_DISABLE_LSP_DOWNLOAD=1 OPENCODE_DISABLE_TERMINAL_TITLE=1 DO_NOT_TRACK=1 \
  "$BIN" "$@"
status=$?
set -e
exit $status
