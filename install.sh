#!/bin/sh
# One-command installer & updater for agy-statusline (macOS & major Linux distros).
#
# Remote install / update:
#   curl -fsSL https://s.lesir.cc/agy-statusline | sh
#   wget -qO- https://s.lesir.cc/agy-statusline | sh
#
# Local repo install:
#   ./install.sh

set -eu

REPO="${AGY_STATUSLINE_REPO:-lesir831/agy-statusline}"
REF="${AGY_STATUSLINE_REF:-main}"
DEFAULT_INSTALL_DIR="${XDG_DATA_HOME:-$HOME/.local/share}/agy-statusline"
CUSTOM_DIR="${AGY_STATUSLINE_DIR:-}"
INIT_CONFIG=0
MIN_NODE_MAJOR=18

say() {
  printf '%s\n' "$*"
}

warn() {
  printf 'Warning: %s\n' "$*" >&2
}

die() {
  printf 'Error: %s\n' "$*" >&2
  exit 1
}

usage() {
  cat <<'EOF'
agy-statusline installer (macOS & Linux)

Usage:
  install.sh [options]

Options:
  --dir <path>      Install directory (default: ~/.local/share/agy-statusline,
                    or in-place when run from a local checkout)
  --ref <ref>       Git branch or tag to install (default: main)
  --repo <o/r>      GitHub repository owner/name (default: lesir831/agy-statusline)
  --init-config     Also create optional ~/.gemini/antigravity-cli/agy-statusline.json
  -h, --help        Show this help message

Environment variables:
  AGY_HOME              Override Antigravity CLI directory (default: ~/.gemini/antigravity-cli)
  AGY_STATUSLINE_DIR    Override install directory
  AGY_STATUSLINE_REF    Override git branch/tag
  AGY_STATUSLINE_REPO   Override GitHub owner/repo
EOF
}

while [ "$#" -gt 0 ]; do
  case "$1" in
    --dir)
      [ "$#" -ge 2 ] || die "--dir requires a path argument"
      CUSTOM_DIR="$2"
      shift 2
      ;;
    --dir=*)
      CUSTOM_DIR="${1#--dir=}"
      shift
      ;;
    --ref)
      [ "$#" -ge 2 ] || die "--ref requires a branch or tag argument"
      REF="$2"
      shift 2
      ;;
    --ref=*)
      REF="${1#--ref=}"
      shift
      ;;
    --repo)
      [ "$#" -ge 2 ] || die "--repo requires an owner/repo argument"
      REPO="$2"
      shift 2
      ;;
    --repo=*)
      REPO="${1#--repo=}"
      shift
      ;;
    --init-config)
      INIT_CONFIG=1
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

detect_platform() {
  OS_NAME=$(uname -s 2>/dev/null || printf 'unknown')
  DISTRO_ID=""
  DISTRO_LIKE=""
  if [ "$OS_NAME" = "Linux" ] && [ -r /etc/os-release ]; then
    # Parse ID and ID_LIKE safely without sourcing untrusted files
    DISTRO_ID=$(sed -n 's/^ID=//p' /etc/os-release | head -n 1 | tr -d '"' | tr '[:upper:]' '[:lower:]')
    DISTRO_LIKE=$(sed -n 's/^ID_LIKE=//p' /etc/os-release | head -n 1 | tr -d '"' | tr '[:upper:]' '[:lower:]')
  fi
}

print_node_install_hint() {
  detect_platform
  printf '\nNode.js >= %s is required. Install it for your platform and re-run:\n' "$MIN_NODE_MAJOR" >&2
  case "$OS_NAME" in
    Darwin)
      printf '  macOS (Homebrew):  brew install node\n' >&2
      ;;
    Linux)
      case " $DISTRO_ID $DISTRO_LIKE " in
        *" ubuntu "*|*" debian "*)
          printf '  Ubuntu/Debian:     curl -fsSL https://deb.nodesource.com/setup_lts.x | sudo -E bash - && sudo apt-get install -y nodejs\n' >&2
          ;;
        *" fedora "*|*" rhel "*|*" centos "*|*" rocky "*|*" alma "*)
          printf '  Fedora/RHEL:       sudo dnf install -y nodejs\n' >&2
          ;;
        *" arch "*|*" manjaro "*)
          printf '  Arch/Manjaro:      sudo pacman -S --needed nodejs\n' >&2
          ;;
        *" alpine "*)
          printf '  Alpine Linux:      sudo apk add --no-cache nodejs\n' >&2
          ;;
        *" opensuse "*|*" suse "*)
          printf '  openSUSE:          sudo zypper install -y nodejs22\n' >&2
          ;;
        *" void "*)
          printf '  Void Linux:        sudo xbps-install -Sy nodejs\n' >&2
          ;;
        *" nixos "*)
          printf '  NixOS:             nix-env -iA nixpkgs.nodejs_22\n' >&2
          ;;
        *)
          printf '  Linux (fnm/nvm):   https://nodejs.org/en/download\n' >&2
          ;;
      esac
      ;;
    *)
      printf '  Download Node.js:  https://nodejs.org/en/download\n' >&2
      ;;
  esac
}

node_meets_min_version() {
  cand="$1"
  [ -x "$cand" ] || return 1
  "$cand" -e "process.exit(parseInt(process.versions.node.split('.')[0], 10) >= $MIN_NODE_MAJOR ? 0 : 1)" >/dev/null 2>&1
}

find_node() {
  if command -v node >/dev/null 2>&1; then
    c=$(command -v node)
    if node_meets_min_version "$c"; then
      printf '%s\n' "$c"
      return 0
    fi
  fi

  for candidate in \
    /opt/homebrew/bin/node \
    /usr/local/bin/node \
    /usr/bin/node \
    /snap/bin/node \
    "$HOME/.volta/bin/node" \
    "$HOME/.asdf/shims/node" \
    "$HOME/.local/share/mise/shims/node" \
    "$HOME/.local/share/rtx/shims/node" \
    "$HOME/.local/share/fnm/aliases/default/bin/node" \
    "$HOME/.fnm/aliases/default/bin/node"
  do
    if node_meets_min_version "$candidate"; then
      printf '%s\n' "$candidate"
      return 0
    fi
  done

  if [ -d "$HOME/.nvm/versions/node" ]; then
    best_nvm=""
    for nvm_node in "$HOME"/.nvm/versions/node/*/bin/node; do
      if node_meets_min_version "$nvm_node"; then
        best_nvm="$nvm_node"
      fi
    done
    if [ -n "$best_nvm" ]; then
      printf '%s\n' "$best_nvm"
      return 0
    fi
  fi

  return 1
}

download_file() {
  url="$1"
  dest="$2"
  if command -v curl >/dev/null 2>&1; then
    curl -fsSL --retry 2 --connect-timeout 15 "$url" -o "$dest"
  elif command -v wget >/dev/null 2>&1; then
    wget -qO "$dest" "$url"
  else
    die "Neither curl nor wget is available to download $url"
  fi
}

install_from_tarball() {
  target="$1"
  command -v tar >/dev/null 2>&1 || die "tar is required for tarball installation (or install git)"

  tmp_dir=$(mktemp -d 2>/dev/null || mktemp -d -t agy-statusline)
  trap 'rm -rf "$tmp_dir"' EXIT HUP INT TERM

  archive="$tmp_dir/src.tar.gz"
  branch_url="https://github.com/$REPO/archive/refs/heads/$REF.tar.gz"
  tag_url="https://github.com/$REPO/archive/refs/tags/$REF.tar.gz"

  say "Downloading $REPO ($REF) tarball..."
  if ! download_file "$branch_url" "$archive" 2>/dev/null; then
    download_file "$tag_url" "$archive" || die "Failed to download $REPO ref '$REF'"
  fi

  extract_dir="$tmp_dir/extract"
  mkdir -p "$extract_dir"
  tar -xzf "$archive" -C "$extract_dir"

  extracted=""
  for d in "$extract_dir"/*; do
    if [ -d "$d" ] && [ -f "$d/bin/agy-statusline.js" ] && [ -f "$d/scripts/install.mjs" ]; then
      extracted="$d"
      break
    fi
  done
  [ -n "$extracted" ] || die "Downloaded archive does not contain a valid agy-statusline tree"

  parent_dir=$(dirname "$target")
  mkdir -p "$parent_dir"

  backup=""
  if [ -e "$target" ]; then
    backup="${target}.bak.$$"
    mv "$target" "$backup"
  fi

  if mv "$extracted" "$target"; then
    if [ -n "$backup" ]; then
      rm -rf "$backup"
    fi
  else
    if [ -n "$backup" ]; then
      mv "$backup" "$target" || true
    fi
    die "Failed to place agy-statusline into $target"
  fi

  rm -rf "$tmp_dir"
  trap - EXIT HUP INT TERM
}

sync_remote_repo() {
  target="$1"
  case "$REPO" in
    file://*|http://*|https://*|ssh://*|git@*|/*|./*|../*)
      repo_url="$REPO"
      ;;
    *)
      repo_url="https://github.com/$REPO.git"
      ;;
  esac

  if command -v git >/dev/null 2>&1; then
    if [ -d "$target/.git" ]; then
      if [ -n "$(git -C "$target" status --porcelain 2>/dev/null || true)" ]; then
        warn "Local modifications detected in $target; skipping git update and using existing checkout."
      else
        say "Updating existing checkout in $target..."
        old_rev=$(git -C "$target" rev-parse --short HEAD 2>/dev/null || printf 'unknown')
        git -C "$target" remote set-url origin "$repo_url" >/dev/null 2>&1 || true
        if git -C "$target" fetch --depth 1 origin "+refs/heads/$REF:refs/remotes/origin/$REF" >/dev/null 2>&1; then
          git -C "$target" checkout -f -B "$REF" "refs/remotes/origin/$REF" >/dev/null 2>&1 \
            || die "Failed to update checkout in $target to branch '$REF'"
          new_rev=$(git -C "$target" rev-parse --short HEAD 2>/dev/null || printf 'unknown')
          if [ "$old_rev" = "$new_rev" ]; then
            say "Already up to date ($new_rev)."
          else
            say "Updated $target ($old_rev -> $new_rev)."
          fi
        elif git -C "$target" fetch --depth 1 origin "$REF" >/dev/null 2>&1; then
          git -C "$target" checkout -f --detach FETCH_HEAD >/dev/null 2>&1 \
            || die "Failed to update checkout in $target to ref '$REF'"
          new_rev=$(git -C "$target" rev-parse --short HEAD 2>/dev/null || printf 'unknown')
          if [ "$old_rev" = "$new_rev" ]; then
            say "Already up to date at ref '$REF' ($new_rev)."
          else
            say "Updated $target to ref '$REF' ($old_rev -> $new_rev)."
          fi
        else
          warn "Failed to fetch $REPO ($REF); using current checkout ($old_rev)."
        fi
      fi
      return 0
    fi

    if [ ! -e "$target" ] || [ -z "$(ls -A "$target" 2>/dev/null || true)" ]; then
      mkdir -p "$(dirname "$target")"
      say "Cloning $repo_url ($REF) into $target..."
      if git clone --depth 1 --branch "$REF" "$repo_url" "$target"; then
        return 0
      fi
      warn "git clone failed; falling back to tarball download..."
      rm -rf "$target" 2>/dev/null || true
    fi
  fi

  install_from_tarball "$target"
}

# Detect if invoked from a local checkout (and no explicit --dir override)
LOCAL_ROOT=""
case "$0" in
  sh|-sh|bash|-bash|zsh|-zsh|dash|-dash|ash|-ash)
    ;;
  *)
    if [ -f "$0" ]; then
      cand_dir=$(CDPATH= cd -- "$(dirname -- "$0")" 2>/dev/null && pwd || true)
      if [ -n "$cand_dir" ] && [ -f "$cand_dir/bin/agy-statusline.js" ] && [ -f "$cand_dir/scripts/install.mjs" ]; then
        LOCAL_ROOT="$cand_dir"
      fi
    fi
    ;;
esac

NODE_BIN=$(find_node) || {
  print_node_install_hint
  exit 1
}

if [ -n "$LOCAL_ROOT" ] && [ -z "$CUSTOM_DIR" ]; then
  TARGET_DIR="$LOCAL_ROOT"
  say "Installing agy-statusline from local checkout: $TARGET_DIR"
else
  TARGET_DIR="${CUSTOM_DIR:-$DEFAULT_INSTALL_DIR}"
  case "$TARGET_DIR" in
    "~"|"~/"*) TARGET_DIR="$HOME${TARGET_DIR#\~}" ;;
  esac
  if [ -n "$LOCAL_ROOT" ] && [ "$TARGET_DIR" = "$LOCAL_ROOT" ]; then
    say "Installing agy-statusline from local checkout: $TARGET_DIR"
  else
    sync_remote_repo "$TARGET_DIR"
  fi
fi

chmod +x "$TARGET_DIR/run" "$TARGET_DIR/bin/agy-statusline.js" 2>/dev/null || true
[ -f "$TARGET_DIR/install.sh" ] && chmod +x "$TARGET_DIR/install.sh" 2>/dev/null || true
[ -f "$TARGET_DIR/uninstall.sh" ] && chmod +x "$TARGET_DIR/uninstall.sh" 2>/dev/null || true

if [ "$INIT_CONFIG" -eq 1 ]; then
  "$NODE_BIN" "$TARGET_DIR/scripts/install.mjs" --init-config
else
  "$NODE_BIN" "$TARGET_DIR/scripts/install.mjs"
fi
