#!/usr/bin/env bash
# Expands path and port placeholders in checked-in LaunchAgent templates.
# Used by mac/install.sh and services/services.sh (not loaded by launchd directly).
set -euo pipefail

template="${1:?template path}"
HOME_DIR="${HOME:?}"
NODE_BIN="${NODE_BIN:-$(command -v node)}"
BREW_PREFIX="${HOMEBREW_PREFIX:-$(brew --prefix 2>/dev/null || echo /opt/homebrew)}"
FFMPEG_DIR="${FFMPEG_DIR:-$BREW_PREFIX/bin}"
STREMIO_PORT="${STREMIO_PORT:-11480}"
SUBSYNC_PORT="${SUBSYNC_PORT:-11481}"
AI_PORT="${AI_PORT:-11482}"
GATEWAY_PORT="${GATEWAY_PORT:-11483}"
DISCOVERY_PORT="${DISCOVERY_PORT:-11479}"
OLLAMA_MODEL="${OLLAMA_MODEL:-gemma4:12b}"

require_digits() {
    case "$2" in
        ''|*[!0-9]*) echo "ERROR: $1 must be a non-negative integer" >&2; exit 1 ;;
    esac
}

require_digits STREMIO_PORT "$STREMIO_PORT"
require_digits SUBSYNC_PORT "$SUBSYNC_PORT"
require_digits AI_PORT "$AI_PORT"
require_digits GATEWAY_PORT "$GATEWAY_PORT"
require_digits DISCOVERY_PORT "$DISCOVERY_PORT"
case "$OLLAMA_MODEL" in
    *[!A-Za-z0-9._:-]*|'') echo "ERROR: OLLAMA_MODEL has invalid characters" >&2; exit 1 ;;
esac

GATEWAY_PORTS="${STREMIO_PORT},${SUBSYNC_PORT},${AI_PORT}"
DEST="$HOME_DIR/Library/Application Support/stremio-lan-server"
VENV_FFS="$HOME_DIR/.local/share/stremio-subsync/venv/bin/ffs"

xml_escape() {
    local s=$1
    s=${s//&/&amp;}
    s=${s//</&lt;}
    s=${s//>/&gt;}
    s=${s//\"/&quot;}
    printf '%s' "$s"
}

sed_repl() {
    local s=$1
    s=${s//\\/\\\\}
    s=${s//|/\\|}
    s=${s//&/\\&}
    printf '%s' "$s"
}

plist_subst() {
    sed_repl "$(xml_escape "$1")"
}

rendered="$(
sed \
  -e "s|__HOME__|$(plist_subst "$HOME_DIR")|g" \
  -e "s|__NODE_BIN__|$(plist_subst "$NODE_BIN")|g" \
  -e "s|__FFMPEG_BIN__|$(plist_subst "$FFMPEG_DIR/ffmpeg")|g" \
  -e "s|__FFPROBE_BIN__|$(plist_subst "$FFMPEG_DIR/ffprobe")|g" \
  -e "s|__FFMPEG_DIR__|$(plist_subst "$FFMPEG_DIR")|g" \
  -e "s|__FFS_BIN__|$(plist_subst "$VENV_FFS")|g" \
  -e "s|__DEST__|$(plist_subst "$DEST")|g" \
  -e "s|__STREMIO_PORT__|$(plist_subst "$STREMIO_PORT")|g" \
  -e "s|__SUBSYNC_PORT__|$(plist_subst "$SUBSYNC_PORT")|g" \
  -e "s|__AI_PORT__|$(plist_subst "$AI_PORT")|g" \
  -e "s|__GATEWAY_PORT__|$(plist_subst "$GATEWAY_PORT")|g" \
  -e "s|__DISCOVERY_PORT__|$(plist_subst "$DISCOVERY_PORT")|g" \
  -e "s|__GATEWAY_PORTS__|$(plist_subst "$GATEWAY_PORTS")|g" \
  -e "s|__OLLAMA_MODEL__|$(plist_subst "$OLLAMA_MODEL")|g" \
  "$template"
)"

if grep -qE '__[A-Za-z0-9_]+__' <<<"$rendered"; then
    echo "ERROR: unsubstituted placeholder in $template" >&2
    grep -nE '__[A-Za-z0-9_]+__' <<<"$rendered" >&2 || true
    exit 1
fi

printf '%s\n' "$rendered"