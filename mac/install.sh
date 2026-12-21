#!/usr/bin/env bash
#
# Installs a dedicated Stremio streaming server on macOS for the webOS app:
# official server.js patched to listen on STREMIO_PORT, Homebrew ffmpeg for HLS,
# disk cache, the "Fast" torrent profile, kept alive by launchd and caffeinate.
# Also installs the subtitle sync service (ffsubsync in its own Python venv, on
# SUBSYNC_PORT), the AI recommendation service (a local Ollama model, on AI_PORT; optional, the TV keeps its
# own rows without it), the LAN discovery responder that lets the TV find this computer on any
# network (UDP DISCOVERY_PORT) and the daily Dev Mode keepalive. Safe to run again: an agent is
# restarted only when its files changed or it is not loaded, so a video being
# served is not interrupted.
#
# Requires: Homebrew node@22 and ffmpeg, curl, python3.
# Usage: ./mac/install.sh   (env: SERVER_VERSION, STREMIO_PORT, SUBSYNC_PORT, AI_PORT, GATEWAY_PORT, OLLAMA_MODEL, DISCOVERY_PORT, CACHE_BYTES, NODE_BIN, FFMPEG_DIR, PYTHON_BIN)
#
set -euo pipefail

SERVER_VERSION="${SERVER_VERSION:-4.20.17}"
STREMIO_PORT="${STREMIO_PORT:-11480}"
SUBSYNC_PORT="${SUBSYNC_PORT:-11481}"
AI_PORT="${AI_PORT:-11482}"
GATEWAY_PORT="${GATEWAY_PORT:-11483}"
OLLAMA_MODEL="${OLLAMA_MODEL:-gemma4:12b}"
DISCOVERY_PORT="${DISCOVERY_PORT:-11479}"
CACHE_BYTES="${CACHE_BYTES:-10737418240}"
NODE_BIN="${NODE_BIN:-/opt/homebrew/opt/node/bin/node}"
FFMPEG_DIR="${FFMPEG_DIR:-/opt/homebrew/bin}"
HERE="$(cd "$(dirname "$0")" && pwd)"
DEST="$HOME/Library/Application Support/stremio-lan-server"
AGENTS="$HOME/Library/LaunchAgents"
SERVER_LABEL="com.joaovargass.stremio-lan-server"
KEEPALIVE_LABEL="com.joaovargass.webos-devmode-keepalive"
SUBSYNC_LABEL="com.joaovargass.stremio-subsync"
DISCOVERY_LABEL="com.joaovargass.stremio-discovery"
AI_LABEL="com.joaovargass.stremio-ai"
GATEWAY_LABEL="com.joaovargass.stremio-gateway"
VENV="$HOME/.local/share/stremio-subsync/venv"

require_digits() {
    case "$2" in
        ''|*[!0-9]*) echo "ERROR: $1 must be a non-negative integer" >&2; exit 1 ;;
    esac
}
require_port() {
    require_digits "$1" "$2"
    if [ "$2" -lt 1 ] || [ "$2" -gt 65535 ]; then
        echo "ERROR: $1 must be 1-65535" >&2
        exit 1
    fi
}
require_path() {
    case "$2" in
        ''|*[[:space:]]*|*[\'\"\$\`\\]*) echo "ERROR: $1 has empty, space, or shell characters" >&2; exit 1 ;;
    esac
}
require_port STREMIO_PORT "$STREMIO_PORT"
require_port SUBSYNC_PORT "$SUBSYNC_PORT"
require_port AI_PORT "$AI_PORT"
require_port GATEWAY_PORT "$GATEWAY_PORT"
require_port DISCOVERY_PORT "$DISCOVERY_PORT"
require_digits CACHE_BYTES "$CACHE_BYTES"
require_path NODE_BIN "$NODE_BIN"
require_path FFMPEG_DIR "$FFMPEG_DIR"
case "$OLLAMA_MODEL" in
    ''|-*) echo "ERROR: OLLAMA_MODEL has invalid characters" >&2; exit 1 ;;
    *..*) echo "ERROR: OLLAMA_MODEL has invalid characters" >&2; exit 1 ;;
    *[!A-Za-z0-9._/:-]*) echo "ERROR: OLLAMA_MODEL has invalid characters" >&2; exit 1 ;;
esac

for bin in "$NODE_BIN" "$FFMPEG_DIR/ffmpeg" "$FFMPEG_DIR/ffprobe"; do
    [ -x "$bin" ] || { echo "ERROR: $bin not found"; exit 1; }
done
NODE_NUM="$("$NODE_BIN" -e 'const p=process.versions.node.split(".").map(Number); process.stdout.write(String(p[0]*10000+p[1]*100+(p[2]||0)));')"
if [ "$NODE_NUM" -lt 200300 ]; then
    echo "ERROR: Node >= 20.3 required (AbortSignal.any); got $("$NODE_BIN" -v)"
    exit 1
fi

mkdir -p "$DEST/data" "$AGENTS"
chmod 700 "$DEST"
STAGE="$(mktemp -d)"
trap 'rm -rf "$STAGE"' EXIT

# Copy a staged file into place and print 1 when its content changed, 0 when it was already there
install_file() {
    if cmp -s "$1" "$2"; then
        echo 0
    else
        cp "$1" "$2"
        echo 1
    fi
}

CHECKSUM_FILE="$HERE/server.js.sha256"
if [ ! -s "$CHECKSUM_FILE" ]; then
    echo "ERROR: missing checksum file $CHECKSUM_FILE"
    exit 1
fi
WANT="$(awk 'NF && $1 !~ /^#/ { print $1; exit }' "$CHECKSUM_FILE")"
if [ -z "$WANT" ]; then
    echo "ERROR: empty checksum file $CHECKSUM_FILE"
    exit 1
fi
INSTALLED_ID="$DEST/server.version"
SERVER_CHANGED=0
skip_server=0
if [ -s "$DEST/server.js" ] && [ -s "$INSTALLED_ID" ]; then
    inst_ver="$(awk 'NR==1 { print; exit }' "$INSTALLED_ID")"
    inst_hash="$(awk 'NR==2 { print; exit }' "$INSTALLED_ID")"
    now_hash="$(shasum -a 256 "$DEST/server.js" | awk '{ print $1 }')"
    if [ "$inst_ver" = "$SERVER_VERSION" ] && [ -n "$inst_hash" ] && [ "$inst_hash" = "$now_hash" ]; then
        skip_server=1
    fi
fi
if [ "$skip_server" = 1 ]; then
    echo "==> Stremio server v$SERVER_VERSION already installed, skipping download"
else
    echo "==> Downloading Stremio server v$SERVER_VERSION (desktop build)"
    curl -fsSL --proto '=https' --proto-redir '=https' --retry 3 --connect-timeout 15 --max-time 60 -o "$STAGE/server.js" "https://dl.strem.io/server/v$SERVER_VERSION/desktop/server.js"
    GOT="$(shasum -a 256 "$STAGE/server.js" | awk '{ print $1 }')"
    if [ "$GOT" != "$WANT" ]; then
        echo "ERROR: server.js checksum mismatch"
        exit 1
    fi
    python3 "$HERE/patch-server.py" "$STAGE/server.js"
    SERVER_CHANGED=$(install_file "$STAGE/server.js" "$DEST/server.js")
    {
        printf '%s\n' "$SERVER_VERSION"
        shasum -a 256 "$DEST/server.js" | awk '{ print $1 }'
    } > "$INSTALLED_ID"
fi
SUBSYNC_CHANGED=$(install_file "$HERE/subsync.js" "$DEST/subsync.js")
# The sync service loads its URL guard from the same folder, so a change there restarts it too
SUBSYNC_URLS_CHANGED=$(install_file "$HERE/subsync-urls.js" "$DEST/subsync-urls.js")
if [ "$SUBSYNC_URLS_CHANGED" = 1 ]; then
    SUBSYNC_CHANGED=1
fi
DISCOVERY_CHANGED=$(install_file "$HERE/discovery.js" "$DEST/discovery.js")
AI_CHANGED=$(install_file "$HERE/airecs.js" "$DEST/airecs.js")
# The AI service loads its reply checks from the same folder, so a change there restarts it too
AI_REPLY_CHANGED=$(install_file "$HERE/airecs-reply.js" "$DEST/airecs-reply.js")
if [ "$AI_REPLY_CHANGED" = 1 ]; then
    AI_CHANGED=1
fi
# The quantum-safe gateway runs the same channel code as the TV; the pairing keys stay in $DEST (paired.json, mode 600)
SECURECHANNEL_CHANGED=$(install_file "$HERE/../service/securechannel.js" "$DEST/securechannel.js")
MLKEM_CHANGED=$(install_file "$HERE/../service/mlkem.cjs" "$DEST/mlkem.cjs")
install_file "$HERE/pair.sh" "$DEST/pair.sh" >/dev/null
chmod +x "$DEST/pair.sh"
GATEWAY_CHANGED=$(install_file "$HERE/gateway.js" "$DEST/gateway.js")
if [ "$SECURECHANNEL_CHANGED" = 1 ] || [ "$MLKEM_CHANGED" = 1 ]; then
    GATEWAY_CHANGED=1
fi
install_file "$HERE/devmode-keepalive.sh" "$DEST/devmode-keepalive.sh" >/dev/null
chmod +x "$DEST/devmode-keepalive.sh"
install_file "$HERE/lan-pair.sh" "$DEST/lan-pair.sh" >/dev/null
chmod +x "$DEST/lan-pair.sh"

echo "==> Installing ffsubsync into $VENV"
REQ_FILE="$HERE/ffsubsync-requirements.txt"
[ -s "$REQ_FILE" ] || { echo "ERROR: missing $REQ_FILE"; exit 1; }
PYTHON_BIN="${PYTHON_BIN:-}"
if [ -z "$PYTHON_BIN" ]; then
    if command -v python3.14 >/dev/null 2>&1; then PYTHON_BIN="$(command -v python3.14)"
    else PYTHON_BIN="$(command -v python3)"
    fi
fi
require_path PYTHON_BIN "$PYTHON_BIN"
PY_MM="$("$PYTHON_BIN" -c 'import sys; print("%d.%d" % sys.version_info[:2])')"
if [ "$PY_MM" != "3.14" ]; then
    echo "ERROR: ffsubsync hashes are for CPython 3.14 (this is $PY_MM). Set PYTHON_BIN to python3.14 or regenerate mac/ffsubsync-requirements.txt" >&2
    exit 1
fi
if [ -x "$VENV/bin/python" ]; then
    VENV_MM="$("$VENV/bin/python" -c 'import sys; print("%d.%d" % sys.version_info[:2])' 2>/dev/null || true)"
    if [ "$VENV_MM" != "$PY_MM" ]; then
        echo "==> Existing venv uses Python ${VENV_MM:-unknown}, recreating with $PY_MM (old one goes to the Trash)"
        OLD_VENV_DIR="$(mktemp -d "$HOME/.Trash/stremio-subsync-venv.XXXXXX")"
        mv "$VENV" "$OLD_VENV_DIR/venv"
    fi
fi
[ -x "$VENV/bin/python" ] || "$PYTHON_BIN" -m venv "$VENV"
REQ_HASH="$(shasum -a 256 "$REQ_FILE" | awk '{ print $1 }')"
REQ_STAMP="$VENV/.req-$REQ_HASH"
if [ ! -f "$REQ_STAMP" ]; then
    "$VENV/bin/pip" install --quiet --require-hashes -r "$REQ_FILE"
    touch "$REQ_STAMP"
fi

{
    printf "STREMIO_PORT='%s'\n" "$STREMIO_PORT"
    printf "SUBSYNC_PORT='%s'\n" "$SUBSYNC_PORT"
    printf "AI_PORT='%s'\n" "$AI_PORT"
    printf "GATEWAY_PORT='%s'\n" "$GATEWAY_PORT"
    printf "DISCOVERY_PORT='%s'\n" "$DISCOVERY_PORT"
    printf "OLLAMA_MODEL='%s'\n" "$OLLAMA_MODEL"
    printf "NODE_BIN='%s'\n" "$NODE_BIN"
    printf "FFMPEG_DIR='%s'\n" "$FFMPEG_DIR"
} > "$DEST/install.env"

echo "==> Writing launchd agents (from services/*.plist templates)"
RENDER="$HERE/../services/render-plist.sh"
chmod +x "$RENDER"
export NODE_BIN FFMPEG_DIR STREMIO_PORT SUBSYNC_PORT AI_PORT GATEWAY_PORT DISCOVERY_PORT OLLAMA_MODEL
for label in "$SERVER_LABEL" "$SUBSYNC_LABEL" "$DISCOVERY_LABEL" "$GATEWAY_LABEL" "$AI_LABEL" "$KEEPALIVE_LABEL"; do
    "$RENDER" "$HERE/../services/$label.plist" > "$STAGE/$label.plist"
done

echo "==> (Re)loading agents whose files changed"
SERVER_RESTARTED=0
BOOTSTRAP_FAILED=0
for label in "$SERVER_LABEL" "$SUBSYNC_LABEL" "$AI_LABEL" "$DISCOVERY_LABEL" "$GATEWAY_LABEL" "$KEEPALIVE_LABEL"; do
    changed=$(install_file "$STAGE/$label.plist" "$AGENTS/$label.plist")
    if [ "$label" = "$SERVER_LABEL" ] && [ "$SERVER_CHANGED" = 1 ]; then changed=1; fi
    if [ "$label" = "$SUBSYNC_LABEL" ] && [ "$SUBSYNC_CHANGED" = 1 ]; then changed=1; fi
    if [ "$label" = "$DISCOVERY_LABEL" ] && [ "$DISCOVERY_CHANGED" = 1 ]; then changed=1; fi
    if [ "$label" = "$AI_LABEL" ] && [ "$AI_CHANGED" = 1 ]; then changed=1; fi
    if [ "$label" = "$GATEWAY_LABEL" ] && [ "$GATEWAY_CHANGED" = 1 ]; then changed=1; fi
    if [ "$changed" = 0 ] && launchctl print "gui/$(id -u)/$label" >/dev/null 2>&1; then
        echo "    $label unchanged, kept running"
        continue
    fi
    echo "    $label (re)starting"
    if [ "$label" = "$SERVER_LABEL" ]; then SERVER_RESTARTED=1; fi
    launchctl bootout "gui/$(id -u)/$label" 2>/dev/null || true
    # bootout is asynchronous; bootstrapping before the old job is gone fails with EIO
    for _ in $(seq 1 20); do
        launchctl print "gui/$(id -u)/$label" >/dev/null 2>&1 || break
        sleep 0.5
    done
    if ! launchctl bootstrap "gui/$(id -u)" "$AGENTS/$label.plist"; then
        echo "ERROR: $label failed to load" >&2
        BOOTSTRAP_FAILED=1
    fi
done

if [ "$SERVER_RESTARTED" = 1 ]; then
    echo "==> Waiting for the server on :$STREMIO_PORT"
    SERVER_READY=0
    for _ in $(seq 1 30); do
        if curl -fs --connect-timeout 2 --max-time 2 -o /dev/null "http://127.0.0.1:$STREMIO_PORT/settings"; then
            SERVER_READY=1
            break
        fi
        sleep 1
    done
    if [ "$SERVER_READY" = 0 ]; then
        echo "WARNING: server not ready on :$STREMIO_PORT after 30s; skipping torrent profile and cache settings" >&2
    else
        echo "==> Applying the Fast torrent profile (soft limit = hard limit, so the cache fills ahead) and disk cache"
        if curl -fsS --connect-timeout 2 --max-time 5 -X POST -H 'Content-Type: application/json' \
            -d "{\"btDownloadSpeedHardLimit\":39321600,\"btDownloadSpeedSoftLimit\":39321600,\"btHandshakeTimeout\":20000,\"btMaxConnections\":200,\"btMinPeersForStable\":10,\"btRequestTimeout\":4000,\"cacheSize\":$CACHE_BYTES}" \
            "http://127.0.0.1:$STREMIO_PORT/settings"; then
            echo
        else
            echo "WARNING: could not apply torrent profile and cache settings" >&2
        fi
    fi
fi
if [ "$BOOTSTRAP_FAILED" = 1 ]; then
    echo "ERROR: one or more launch agents failed to load" >&2
    exit 1
fi
echo "Done: http://$(ipconfig getifaddr en0 2>/dev/null || echo '<mac-ip>'):$STREMIO_PORT/ (the TV finds it on port $STREMIO_PORT by itself)"
