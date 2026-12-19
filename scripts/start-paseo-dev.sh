#!/usr/bin/env bash
set -euo pipefail

# Prefer the recommended Node.js LTS install (~/.local/node/current) and ~/.local/bin if present,
# and ensure common macOS Node/Homebrew paths are available even in non-login shells.
if [ -d "$HOME/.local/bin" ]; then
  export PATH="$HOME/.local/bin:$PATH"
fi
if [ -d "$HOME/.local/node/current/bin" ]; then
  export PATH="$HOME/.local/node/current/bin:$PATH"
fi
if ! command -v node >/dev/null 2>&1; then
  export PATH="/opt/homebrew/bin:/usr/local/bin:$HOME/.local/share/mise/shims:$PATH"
fi

if ! command -v node >/dev/null 2>&1 || ! command -v npm >/dev/null 2>&1; then
  echo "ERROR: node and npm are required on PATH to launch Paseo from source." >&2
  exit 1
fi

PASEO_HOME_TARGET="${PASEO_HOME:-$HOME/.paseo}"
PASEO_PORT_TARGET="${PASEO_DEV_DAEMON_PORT:-6767}"
PASEO_LISTEN_TARGET="${PASEO_LISTEN:-127.0.0.1:${PASEO_PORT_TARGET}}"

echo ""
echo "==============================================="
echo "  Paseo Desktop Dev - Source Mode (macOS)"
echo "==============================================="
echo "  Home   : ${PASEO_HOME_TARGET}"
echo "  Daemon : ${PASEO_LISTEN_TARGET}"
echo "  Metro  : auto (8082-8089, or \$EXPO_PORT)"
echo "==============================================="
echo ""

resolve_script_path() {
  local target="$1"
  while [ -L "$target" ]; do
    local dir
    dir="$(cd -P "$(dirname "$target")" && pwd)"
    target="$(readlink "$target")"
    [[ "$target" != /* ]] && target="$dir/$target"
  done
  local dir
  dir="$(cd -P "$(dirname "$target")" && pwd)"
  echo "$dir/$(basename "$target")"
}

find_repo_upward() {
  local cursor="$1"
  while [ -n "$cursor" ]; do
    if [ -f "$cursor/package.json" ] && [ -f "$cursor/packages/server/package.json" ]; then
      echo "$cursor"
      return 0
    fi
    local parent
    parent="$(dirname "$cursor")"
    if [ "$parent" = "$cursor" ]; then
      break
    fi
    cursor="$parent"
  done
  return 1
}

# Locate the repo root robustly:
#   1. $PASEO_ROOT explicit override
#   2. Walk up from the real (symlink-resolved) script path
#   3. Walk up from the invoked link path
#   4. Sibling fallbacks (<dir>/paseo or <dir>/Paseo/paseo)
PASEO_ROOT_RESOLVED=""
if [ -n "${PASEO_ROOT:-}" ] && [ -f "${PASEO_ROOT}/packages/server/package.json" ]; then
  PASEO_ROOT_RESOLVED="$(cd "$PASEO_ROOT" && pwd)"
fi

REAL_SCRIPT_PATH="$(resolve_script_path "${BASH_SOURCE[0]}")"
REAL_SCRIPT_DIR="$(dirname "$REAL_SCRIPT_PATH")"
INVOKED_SCRIPT_DIR="$(cd -P "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

if [ -z "$PASEO_ROOT_RESOLVED" ]; then
  PASEO_ROOT_RESOLVED="$(find_repo_upward "$REAL_SCRIPT_DIR" || true)"
fi
if [ -z "$PASEO_ROOT_RESOLVED" ]; then
  PASEO_ROOT_RESOLVED="$(find_repo_upward "$INVOKED_SCRIPT_DIR" || true)"
fi
if [ -z "$PASEO_ROOT_RESOLVED" ]; then
  for candidate in "$INVOKED_SCRIPT_DIR/paseo" "$INVOKED_SCRIPT_DIR/Paseo/paseo"; do
    if [ -f "$candidate/package.json" ] && [ -f "$candidate/packages/server/package.json" ]; then
      PASEO_ROOT_RESOLVED="$(cd "$candidate" && pwd)"
      break
    fi
  done
fi

if [ -z "$PASEO_ROOT_RESOLVED" ]; then
  echo "ERROR: Could not locate the Paseo repo root." >&2
  echo "Set PASEO_ROOT=/path/to/paseo and re-run this script." >&2
  exit 1
fi

SUPERVISOR_ENTRY="${PASEO_ROOT_RESOLVED}/packages/server/dist/scripts/supervisor-entrypoint.js"

stop_paseo_repo_dev_processes() {
  local pids=()
  while IFS= read -r line; do
    local pid cmd
    pid="${line%% *}"
    cmd="${line#* }"
    [ -z "$pid" ] && continue
    [ "$pid" = "$$" ] && continue
    [ "$pid" = "$PPID" ] && continue
    if [[ "$cmd" == *"$PASEO_ROOT_RESOLVED"* ]] && (
      [[ "$cmd" == *"supervisor-entrypoint.js"* ]] ||
      [[ "$cmd" == *"/packages/desktop"* ]] ||
      [[ "$cmd" == *"expo start"* ]] ||
      [[ "$cmd" == *"Electron.app/Contents/MacOS/Electron"* ]]
    ); then
      pids+=("$pid")
    fi
  done < <(ps -eo pid=,command= | sed 's/^[[:space:]]*//')

  if [ "${#pids[@]}" -eq 0 ]; then
    return 0
  fi

  for pid in "${pids[@]}"; do
    echo "Stopping stale Paseo process ${pid}..."
    kill -TERM "$pid" 2>/dev/null || true
  done
  sleep 1
  for pid in "${pids[@]}"; do
    if kill -0 "$pid" 2>/dev/null; then
      kill -KILL "$pid" 2>/dev/null || true
    fi
  done
}

# Check staleness with node for consistent mtime/hash behavior on macOS.
node_check_node_modules() {
  node -e '
const fs = require("fs");
const path = require("path");
const root = process.argv[1];
const tsc = path.join(root, "node_modules", ".bin", "tsc");
if (!fs.existsSync(tsc)) { console.log("missing node_modules/.bin/tsc"); process.exit(0); }
const rootLock = path.join(root, "package-lock.json");
const nmLock = path.join(root, "node_modules", ".package-lock.json");
if (fs.existsSync(rootLock)) {
  if (!fs.existsSync(nmLock)) { console.log("missing node_modules/.package-lock.json"); process.exit(0); }
  if (fs.statSync(rootLock).mtimeMs > fs.statSync(nmLock).mtimeMs) {
    console.log("package-lock.json is newer than node_modules/.package-lock.json");
  }
}
' "$PASEO_ROOT_RESOLVED"
}

node_is_newer() {
  # Args: <probe_file> <src_root_1> [src_root_2 ...]
  node -e '
const fs = require("fs");
const path = require("path");
const [probe, ...roots] = process.argv.slice(1);
if (!fs.existsSync(probe)) { console.log("missing"); process.exit(0); }
const probeMtime = fs.statSync(probe).mtimeMs;
const ignoreRe = /^(node_modules|test)$|\.(test|spec)\.[cm]?[jt]sx?$|\.tsbuildinfo$/;
let newest = 0;
function walk(p) {
  let st;
  try { st = fs.lstatSync(p); } catch { return; }
  if (st.isSymbolicLink()) return;
  if (st.isDirectory()) {
    for (const entry of fs.readdirSync(p)) {
      if (ignoreRe.test(entry)) continue;
      walk(path.join(p, entry));
    }
  } else if (st.mtimeMs > newest) {
    newest = st.mtimeMs;
  }
}
for (const r of roots) walk(r);
if (newest > probeMtime) console.log("stale");
' "$@"
}

node_check_server_dist() {
  node -e '
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const root = process.argv[1];
const serverRoot = path.join(root, "packages", "server");
const pluginsRoot = path.join(root, "plugins");
const skillsRoot = path.join(root, "skills");
const stamps = [
  path.join(serverRoot, "dist", "scripts", "supervisor-entrypoint.js"),
  path.join(serverRoot, "dist", "server", "server", "exports.js"),
];
for (const s of stamps) {
  if (!fs.existsSync(s)) { console.log("missing " + s); process.exit(0); }
}
const ignoreRe = /^(node_modules|test)$|\.(test|spec)\.[cm]?[jt]sx?$|\.tsbuildinfo$/;
function listTree(base, excludeIgnored) {
  const out = new Map();
  function walk(dir, rel) {
    for (const name of fs.readdirSync(dir)) {
      if (excludeIgnored && ignoreRe.test(name)) continue;
      const full = path.join(dir, name);
      const r = rel ? rel + "/" + name : name;
      const st = fs.lstatSync(full);
      if (st.isSymbolicLink()) continue;
      out.set(r, { full, isDir: st.isDirectory(), size: st.size });
      if (st.isDirectory()) walk(full, r);
    }
  }
  if (!fs.existsSync(base)) return null;
  walk(base, "");
  return out;
}
function hashFile(p) {
  return crypto.createHash("sha256").update(fs.readFileSync(p)).digest("hex");
}
function treesMatch(src, dst, excludeIgnored) {
  const a = listTree(src, excludeIgnored);
  const b = listTree(dst, false);
  if (!a || !b || a.size !== b.size) return false;
  for (const [k, av] of a) {
    const bv = b.get(k);
    if (!bv || av.isDir !== bv.isDir) return false;
    if (!av.isDir && (av.size !== bv.size || hashFile(av.full) !== hashFile(bv.full))) return false;
  }
  return true;
}
if (!treesMatch(pluginsRoot, path.join(serverRoot, "dist", "server", "builtin-plugins"), true)) {
  console.log("builtin-plugins dist is out of sync with plugins/");
  process.exit(0);
}
if (!treesMatch(skillsRoot, path.join(serverRoot, "dist", "server", "skills"), false)) {
  console.log("skills dist is out of sync with skills/");
  process.exit(0);
}
let oldestStamp = Infinity;
let oldestName = "";
for (const s of stamps) {
  const m = fs.statSync(s).mtimeMs;
  if (m < oldestStamp) { oldestStamp = m; oldestName = path.basename(s); }
}
let newest = 0;
function walkNewest(p) {
  let st;
  try { st = fs.lstatSync(p); } catch { return; }
  if (st.isSymbolicLink()) return;
  if (st.isDirectory()) {
    for (const name of fs.readdirSync(p)) {
      if (ignoreRe.test(name)) continue;
      walkNewest(path.join(p, name));
    }
  } else if (st.mtimeMs > newest) {
    newest = st.mtimeMs;
  }
}
for (const r of [
  path.join(serverRoot, "src"),
  path.join(serverRoot, "scripts"),
  path.join(serverRoot, "package.json"),
  path.join(serverRoot, "tsconfig.server.json"),
  path.join(serverRoot, "tsconfig.scripts.json"),
  pluginsRoot,
  skillsRoot,
]) walkNewest(r);
if (newest > oldestStamp) {
  console.log("server source is newer than " + oldestName);
}
' "$PASEO_ROOT_RESOLVED"
}

node_check_cli_dist() {
  node -e '
const fs = require("fs");
const path = require("path");
const root = process.argv[1];
const stamps = [
  path.join(root, "packages", "cli", "dist", "run.js"),
  path.join(root, "packages", "cli", "dist", "index.js"),
];
for (const s of stamps) {
  if (!fs.existsSync(s)) { console.log("missing " + s); process.exit(0); }
}
let oldest = Infinity;
let oldestName = "";
for (const s of stamps) {
  const m = fs.statSync(s).mtimeMs;
  if (m < oldest) { oldest = m; oldestName = path.basename(s); }
}
const ignoreRe = /^(node_modules|test)$|\.(test|spec)\.[cm]?[jt]sx?$|\.tsbuildinfo$/;
function newestIn(p) {
  let best = 0;
  function walk(cur) {
    let st;
    try { st = fs.lstatSync(cur); } catch { return; }
    if (st.isSymbolicLink()) return;
    if (st.isDirectory()) {
      for (const name of fs.readdirSync(cur)) {
        if (ignoreRe.test(name)) continue;
        walk(path.join(cur, name));
      }
    } else if (st.mtimeMs > best) best = st.mtimeMs;
  }
  walk(p);
  return best;
}
const inputs = [
  "packages/cli/src",
  "packages/cli/scripts",
  "packages/cli/package.json",
  "packages/protocol/dist",
  "packages/client/dist",
  "packages/server/dist/server/server/daemon-files.js",
];
const newer = inputs.filter((rel) => newestIn(path.join(root, rel)) > oldest);
if (newer.length > 0) {
  console.log("CLI inputs newer than " + oldestName + ": " + newer.join(", "));
}
' "$PASEO_ROOT_RESOLVED"
}

# --- Step 1: ensure deps + internal workspace dists are present ------------
echo "[1/4] Ensuring deps + internal packages are ready..."
REPO_DEV_PROCESSES_STOPPED=0
INTERNAL_REBUILT=0
DEPS_REINSTALLED=0

pushd "$PASEO_ROOT_RESOLVED" >/dev/null

NODE_MODULES_REASON="$(node_check_node_modules)"
if [ -n "$NODE_MODULES_REASON" ]; then
  echo "  node_modules needs sync (${NODE_MODULES_REASON})"
  stop_paseo_repo_dev_processes
  REPO_DEV_PROCESSES_STOPPED=1
  sleep 1
  if [ -f "${PASEO_ROOT_RESOLVED}/package-lock.json" ]; then
    echo "  running npm ci..."
    npm ci
  else
    echo "  running npm install..."
    npm install
  fi
  DEPS_REINSTALLED=1
else
  echo "  node_modules OK"
fi

INTERNAL_SPECS=(
  "packages/protocol:dist/messages.d.ts:build:protocol"
  "packages/client:dist/index.d.ts:build:client"
  "packages/highlight:dist/index.d.ts:build:highlight"
  "packages/plugin:dist/index.d.ts:build:plugin"
  "packages/relay:dist/index.d.ts:build:relay"
)

MISSING_INTERNAL=()
for spec in "${INTERNAL_SPECS[@]}"; do
  IFS=':' read -r pkg probe _build_a _build_b <<< "$spec"
  if [ ! -f "${PASEO_ROOT_RESOLVED}/${pkg}/${probe}" ]; then
    MISSING_INTERNAL+=("$pkg")
  fi
done

if [ "${#MISSING_INTERNAL[@]}" -gt 0 ]; then
  echo "  missing internal dist for: ${MISSING_INTERNAL[*]}"
  echo "  rebuilding server deps (@getpaseo/protocol client highlight plugin relay)..."
  npm run build:server-deps
  INTERNAL_REBUILT=1
else
  echo "  internal dists OK"
fi

for spec in "${INTERNAL_SPECS[@]}"; do
  pkg="${spec%%:*}"
  rest="${spec#*:}"
  probe="${rest%%:*}"
  build_script="${rest#*:}"
  probe_path="${PASEO_ROOT_RESOLVED}/${pkg}/${probe}"
  src_path="${PASEO_ROOT_RESOLVED}/${pkg}/src"
  if [ -f "$probe_path" ] && [ -d "$src_path" ]; then
    if [ "$(node_is_newer "$probe_path" "$src_path")" = "stale" ]; then
      echo "  ${pkg} src is newer than dist -> npm run ${build_script}"
      npm run "$build_script"
      INTERNAL_REBUILT=1
    fi
  fi
done

# --- Step 2: rebuild stale server, CLI, and desktop main dists -------------
echo "[2/4] Checking @getpaseo/server, @getpaseo/cli & @getpaseo/desktop dist..."
if [ "$DEPS_REINSTALLED" -eq 1 ]; then
  SERVER_STALE_REASON="dependencies were reinstalled"
else
  SERVER_STALE_REASON="$(node_check_server_dist)"
fi

DESKTOP_MAIN_PROBE="${PASEO_ROOT_RESOLVED}/packages/desktop/dist/main.js"
DESKTOP_SRC_ROOT="${PASEO_ROOT_RESOLVED}/packages/desktop/src"
DESKTOP_STALE_REASON=""
if [ "$DEPS_REINSTALLED" -eq 1 ]; then
  DESKTOP_STALE_REASON="dependencies were reinstalled"
elif [ ! -f "$DESKTOP_MAIN_PROBE" ]; then
  DESKTOP_STALE_REASON="missing ${DESKTOP_MAIN_PROBE}"
elif [ -d "$DESKTOP_SRC_ROOT" ] && [ "$(node_is_newer "$DESKTOP_MAIN_PROBE" "$DESKTOP_SRC_ROOT")" = "stale" ]; then
  DESKTOP_STALE_REASON="desktop source is newer than main.js"
fi

if { [ -n "$SERVER_STALE_REASON" ] || [ -n "$DESKTOP_STALE_REASON" ]; } && [ "$REPO_DEV_PROCESSES_STOPPED" -eq 0 ]; then
  stop_paseo_repo_dev_processes
  REPO_DEV_PROCESSES_STOPPED=1
  sleep 1
fi

if [ -n "$SERVER_STALE_REASON" ]; then
  echo "  server stale: ${SERVER_STALE_REASON}"
  if [ "$DEPS_REINSTALLED" -eq 1 ]; then
    echo "  rebuilding (npm run build:server:clean)..."
    npm run build:server:clean
  else
    echo "  rebuilding (npm run build:clean --workspace=@getpaseo/server)..."
    npm run build:clean --workspace=@getpaseo/server
  fi
else
  echo "  server dist up to date (${SUPERVISOR_ENTRY})"
fi

if [ "$DEPS_REINSTALLED" -eq 0 ]; then
  CLI_STALE_REASON=""
  if [ -n "$SERVER_STALE_REASON" ]; then
    CLI_STALE_REASON="server was rebuilt"
  elif [ "$INTERNAL_REBUILT" -eq 1 ]; then
    CLI_STALE_REASON="internal workspace packages were rebuilt"
  else
    CLI_STALE_REASON="$(node_check_cli_dist)"
  fi

  if [ -n "$CLI_STALE_REASON" ]; then
    echo "  CLI stale: ${CLI_STALE_REASON}"
    if [ "$REPO_DEV_PROCESSES_STOPPED" -eq 0 ]; then
      stop_paseo_repo_dev_processes
      REPO_DEV_PROCESSES_STOPPED=1
      sleep 1
    fi
    npm run build:clean --workspace=@getpaseo/cli
  else
    echo "  CLI dist up to date"
  fi
fi

if [ -n "$DESKTOP_STALE_REASON" ]; then
  echo "  desktop stale: ${DESKTOP_STALE_REASON}"
  echo "  rebuilding (npm run build:main --workspace=@getpaseo/desktop)..."
  npm run build:main --workspace=@getpaseo/desktop
else
  echo "  desktop dist up to date (${DESKTOP_MAIN_PROBE})"
fi

popd >/dev/null

# --- Step 3: free daemon port if packaged or stale source daemon owns it ---
echo "[3/4] Checking port ${PASEO_PORT_TARGET}..."
OWNER_PID="$(lsof -nP -iTCP:"${PASEO_PORT_TARGET}" -sTCP:LISTEN -t 2>/dev/null | head -n 1 || true)"
if [ -n "$OWNER_PID" ]; then
  OWNER_CMD="$(ps -o command= -p "$OWNER_PID" 2>/dev/null || true)"
  OWNER_LSTART="$(ps -o lstart= -p "$OWNER_PID" 2>/dev/null || true)"
  IS_PACKAGED_PASEO=0
  IS_SOURCE_DAEMON=0
  if [[ "$OWNER_CMD" == *"/Paseo.app/"* ]]; then
    IS_PACKAGED_PASEO=1
  elif [[ "$OWNER_CMD" == *"$PASEO_ROOT_RESOLVED"* ]]; then
    IS_SOURCE_DAEMON=1
  fi

  DAEMON_OLDER_THAN_DIST=0
  if [ "$IS_SOURCE_DAEMON" -eq 1 ] && [ -n "$OWNER_LSTART" ]; then
    if [ "$(node -e '
const fs = require("fs");
const path = require("path");
const [lstart, root] = process.argv.slice(1);
const startMs = Date.parse(lstart);
if (!Number.isFinite(startMs)) process.exit(0);
const serverDist = path.join(root, "packages", "server", "dist");
const targets = [
  path.join(serverDist, "scripts", "supervisor-entrypoint.js"),
  path.join(serverDist, "server", "server", "exports.js"),
  path.join(serverDist, "server", "server", "daemon-worker.js"),
  path.join(serverDist, "server", "builtin-plugins"),
  path.join(serverDist, "server", "skills"),
];
let newest = 0;
function walk(p) {
  let st;
  try { st = fs.lstatSync(p); } catch { return; }
  if (st.mtimeMs > newest) newest = st.mtimeMs;
  if (st.isDirectory() && !st.isSymbolicLink()) {
    for (const e of fs.readdirSync(p)) walk(path.join(p, e));
  }
}
for (const t of targets) walk(t);
if (newest > startMs) console.log("older");
' "$OWNER_LSTART" "$PASEO_ROOT_RESOLVED")" = "older" ]; then
      DAEMON_OLDER_THAN_DIST=1
    fi
  fi

  if [ "$IS_PACKAGED_PASEO" -eq 1 ]; then
    echo "Packaged Paseo owns port ${PASEO_PORT_TARGET} (PID ${OWNER_PID}). Stopping it so the dev daemon can take over..."
    kill -TERM "$OWNER_PID" 2>/dev/null || true
    sleep 2
  elif [ "$IS_SOURCE_DAEMON" -eq 1 ] && [ "$DAEMON_OLDER_THAN_DIST" -eq 1 ]; then
    echo "Source daemon on ${PASEO_PORT_TARGET} (PID ${OWNER_PID}) started before the current dist. Restarting it..."
    stop_paseo_repo_dev_processes
    sleep 2
  elif [ "$IS_SOURCE_DAEMON" -eq 1 ]; then
    echo "  source daemon on ${PASEO_PORT_TARGET} (PID ${OWNER_PID}) already matches current dist."
  else
    echo "WARNING: port ${PASEO_PORT_TARGET} is already in use by PID ${OWNER_PID} (${OWNER_CMD})." >&2
    if [ -t 0 ]; then
      read -r -p "Continue anyway? (y/N) " answer
      if [[ ! "$answer" =~ ^[yY] ]]; then
        echo "Aborted."
        exit 1
      fi
    else
      echo "Non-interactive shell; aborting because port ${PASEO_PORT_TARGET} is busy." >&2
      exit 1
    fi
  fi

  if [ "$IS_PACKAGED_PASEO" -eq 1 ] || { [ "$IS_SOURCE_DAEMON" -eq 1 ] && [ "$DAEMON_OLDER_THAN_DIST" -eq 1 ]; }; then
    STILL_PID="$(lsof -nP -iTCP:"${PASEO_PORT_TARGET}" -sTCP:LISTEN -t 2>/dev/null | head -n 1 || true)"
    if [ -n "$STILL_PID" ]; then
      echo "ERROR: port ${PASEO_PORT_TARGET} is still in use (PID ${STILL_PID}) after stopping the previous daemon. Aborting." >&2
      exit 1
    fi
  fi
else
  echo "  free"
fi

# --- Step 4: launch desktop dev (loads real user data) ---------------------
echo "[4/4] Starting Paseo Desktop (Electron + Metro + daemon)..."
echo ""

export PASEO_HOME="$PASEO_HOME_TARGET"
export PASEO_LISTEN="$PASEO_LISTEN_TARGET"
export PASEO_DEV_DAEMON_PORT="$PASEO_PORT_TARGET"
export PASEO_DEV_ROOT="$PASEO_ROOT_RESOLVED"
unset PASEO_DEV_MANAGED_HOME

cd "${PASEO_ROOT_RESOLVED}/packages/desktop"
exec "${PASEO_ROOT_RESOLVED}/packages/desktop/scripts/dev.sh" "$@"
