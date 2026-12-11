#!/bin/sh
# Clean uninstaller for agy-statusline (macOS & Linux).
#
# Usage:
#   ./uninstall.sh [--purge] [--dir <path>]
#   curl -fsSL https://raw.githubusercontent.com/lesir831/agy-statusline/main/uninstall.sh | sh

set -eu

DEFAULT_INSTALL_DIR="${XDG_DATA_HOME:-$HOME/.local/share}/agy-statusline"
TARGET_DIR="${AGY_STATUSLINE_DIR:-$DEFAULT_INSTALL_DIR}"
AGY_DIR="${AGY_HOME:-$HOME/.gemini/antigravity-cli}"
PURGE=0

die() {
  printf 'Error: %s\n' "$*" >&2
  exit 1
}

usage() {
  cat <<'EOF'
agy-statusline uninstaller (macOS & Linux)

Usage:
  uninstall.sh [options]

Options:
  --purge          Also remove installed files (~/.local/share/agy-statusline) and statusline-cache
  --dir <path>     Override installed directory to remove when --purge is set
  -h, --help       Show this help message
EOF
}

while [ "$#" -gt 0 ]; do
  case "$1" in
    --purge)
      PURGE=1
      shift
      ;;
    --dir)
      [ "$#" -ge 2 ] || die "--dir requires a path argument"
      TARGET_DIR="$2"
      shift 2
      ;;
    --dir=*)
      TARGET_DIR="${1#--dir=}"
      shift
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    *)
      die "Unknown option: $1 (run with --help for usage)"
      ;;
  esac
done

case "$TARGET_DIR" in
  "~"|"~/"*) TARGET_DIR="$HOME${TARGET_DIR#\~}" ;;
esac

find_node() {
  if command -v node >/dev/null 2>&1; then
    command -v node
    return 0
  fi
  for candidate in \
    /opt/homebrew/bin/node \
    /usr/local/bin/node \
    /usr/bin/node \
    /snap/bin/node \
    "$HOME/.volta/bin/node" \
    "$HOME/.asdf/shims/node" \
    "$HOME/.local/share/mise/shims/node" \
    "$HOME/.local/share/fnm/aliases/default/bin/node"
  do
    if [ -x "$candidate" ]; then
      printf '%s\n' "$candidate"
      return 0
    fi
  done
  return 1
}

NODE_BIN=$(find_node) || die "Node.js is required to safely update $AGY_DIR/settings.json"

LOCAL_UNINSTALL=""
case "$0" in
  sh|-sh|bash|-bash|zsh|-zsh|dash|-dash|ash|-ash)
    ;;
  *)
    if [ -f "$0" ]; then
      cand=$(CDPATH= cd -- "$(dirname -- "$0")" 2>/dev/null && pwd || true)
      if [ -n "$cand" ] && [ -f "$cand/scripts/uninstall.mjs" ]; then
        LOCAL_UNINSTALL="$cand/scripts/uninstall.mjs"
      fi
    fi
    ;;
esac

if [ -n "$LOCAL_UNINSTALL" ]; then
  "$NODE_BIN" "$LOCAL_UNINSTALL"
elif [ -f "$TARGET_DIR/scripts/uninstall.mjs" ]; then
  "$NODE_BIN" "$TARGET_DIR/scripts/uninstall.mjs"
else
  # Inline fallback so remote `curl ... | sh` works even if files were already removed
  SETTINGS_PATH="$AGY_DIR/settings.json" "$NODE_BIN" -e '
    const fs = require("node:fs");
    const p = process.env.SETTINGS_PATH;
    if (!fs.existsSync(p)) {
      console.log(`settings.json not found at ${p}; nothing to remove.`);
      process.exit(0);
    }
    const data = JSON.parse(fs.readFileSync(p, "utf8"));
    if (!Object.prototype.hasOwnProperty.call(data, "statusLine")) {
      console.log(`No statusLine entry found in ${p}.`);
      process.exit(0);
    }
    delete data.statusLine;
    const tmp = `${p}.${process.pid}.${Date.now()}.tmp`;
    fs.writeFileSync(tmp, `${JSON.stringify(data, null, 2)}\n`, { mode: 0o600 });
    fs.chmodSync(tmp, 0o600);
    fs.renameSync(tmp, p);
    console.log(`Removed statusLine from ${p}.`);
    console.log("Run `/statusline delete` in an active Antigravity CLI session to revert immediately.");
  '
fi

if [ "$PURGE" -eq 1 ]; then
  if [ -n "$TARGET_DIR" ] && [ "$TARGET_DIR" != "/" ] && [ "$TARGET_DIR" != "$HOME" ] && [ -d "$TARGET_DIR" ]; then
    rm -rf "$TARGET_DIR"
    printf 'Removed directory: %s\n' "$TARGET_DIR"
  fi
  CACHE_DIR="$AGY_DIR/statusline-cache"
  if [ -d "$CACHE_DIR" ]; then
    rm -rf "$CACHE_DIR"
    printf 'Removed cache: %s\n' "$CACHE_DIR"
  fi
fi
