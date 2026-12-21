#!/usr/bin/env bash
# Expands path and port placeholders in checked-in LaunchAgent templates.
# Used by mac/install.sh and services/services.sh (not loaded by launchd directly).
set -euo pipefail

template="${1:?template path}"
HOME_DIR="${HOME:?}"
if [ -z "${NODE_BIN:-}" ]; then
    NODE_BIN="$(command -v node)" || { echo "ERROR: node not found in PATH" >&2; exit 1; }
fi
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

require_port() {
    require_digits "$1" "$2"
    if [ "$2" -lt 1 ] || [ "$2" -gt 65535 ]; then
        echo "ERROR: $1 must be between 1 and 65535 (got $2)" >&2
        exit 1
    fi
}

require_port STREMIO_PORT "$STREMIO_PORT"
require_port SUBSYNC_PORT "$SUBSYNC_PORT"
require_port AI_PORT "$AI_PORT"
require_port GATEWAY_PORT "$GATEWAY_PORT"
require_port DISCOVERY_PORT "$DISCOVERY_PORT"
case "$OLLAMA_MODEL" in
    ''|-*) echo "ERROR: OLLAMA_MODEL has invalid characters" >&2; exit 1 ;;
    *..*) echo "ERROR: OLLAMA_MODEL has invalid characters" >&2; exit 1 ;;
    *[!A-Za-z0-9._/:-]*) echo "ERROR: OLLAMA_MODEL has invalid characters" >&2; exit 1 ;;
esac

GATEWAY_PORTS="${STREMIO_PORT},${SUBSYNC_PORT},${AI_PORT}"
DEST="$HOME_DIR/Library/Application Support/stremio-lan-server"
VENV_FFS="$HOME_DIR/.local/share/stremio-subsync/venv/bin/ffs"
VENV_BIN="$(dirname "$VENV_FFS")"
# Deduplicate venv, ffmpeg, Homebrew, and system dirs; BREW_PREFIX already covers Intel vs Apple Silicon
SUBSYNC_PATH=""
OLD_IFS=$IFS
IFS=:
for part in $VENV_BIN:$FFMPEG_DIR:$BREW_PREFIX/bin:/usr/bin:/bin; do
    [ -n "$part" ] || continue
    case ":$SUBSYNC_PATH:" in
        *":$part:"*) continue ;;
    esac
    if [ -z "$SUBSYNC_PATH" ]; then SUBSYNC_PATH="$part"; else SUBSYNC_PATH="$SUBSYNC_PATH:$part"; fi
done
IFS=$OLD_IFS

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
  -e "s|__SUBSYNC_PATH__|$(plist_subst "$SUBSYNC_PATH")|g" \
  "$template"
)"

if grep -qE '__[A-Za-z0-9_]+__' <<<"$rendered"; then
    echo "ERROR: unsubstituted placeholder in $template" >&2
    grep -nE '__[A-Za-z0-9_]+__' <<<"$rendered" >&2 || true
    exit 1
fi

printf '%s\n' "$rendered"