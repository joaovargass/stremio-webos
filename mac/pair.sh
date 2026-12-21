#!/bin/sh
# Opens a 5-minute window for the TV to pair with this computer.
# Digit count is PAIR_CODE_DIGITS in securechannel.js (copied next to this script on install).
set -eu
HERE="$(CDPATH= cd -- "$(dirname "$0")" && pwd)"
if [ -f "$HERE/securechannel.js" ]; then
    CHANNEL="$HERE/securechannel.js"
else
    CHANNEL="$HERE/../service/securechannel.js"
fi
NODE_BIN="${NODE_BIN:-node}"
DIGITS="$("$NODE_BIN" -e 'process.stdout.write(String(require(process.argv[1]).PAIR_CODE_DIGITS))' "$CHANNEL")"
CODE="${1:-}"
ok=0
if [ "${#CODE}" -eq "$DIGITS" ]; then
    case "$CODE" in
        *[!0-9]*) ;;
        *) ok=1 ;;
    esac
fi
if [ "$ok" -ne 1 ]; then
    echo "usage: pair.sh <${DIGITS}-digit code shown on the TV>" >&2
    exit 2
fi
DEST="${GATEWAY_DIR:-$HOME/Library/Application Support/stremio-lan-server}"
umask 077
mkdir -p "$DEST"
LOCK="$DEST/.pairing.lock.d"
tmp=""
# A live run holds the lock for under a second, so an older one was left by a killed run
if [ -n "$(find "$LOCK" -maxdepth 0 -mmin +1 2>/dev/null)" ]; then rmdir "$LOCK" 2>/dev/null || true; fi
tries=0
while ! mkdir "$LOCK" 2>/dev/null; do
    tries=$((tries + 1))
    if [ "$tries" -ge 50 ]; then
        echo "ERROR: another pairing command is running (lock: $LOCK)" >&2
        exit 1
    fi
    sleep 0.1
done
trap 'rmdir "$LOCK" 2>/dev/null; [ -z "$tmp" ] || rm -f "$tmp"' EXIT
if [ -f "$DEST/pairing.json" ]; then
    set +e
    "$NODE_BIN" -e 'try{const j=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")); process.exit(Date.now()<j.expiresAt?3:0)}catch(e){process.exit(0)}' "$DEST/pairing.json"
    st=$?
    set -e
    if [ "$st" -eq 3 ]; then
        echo "ERROR: a pairing window is already open" >&2
        exit 1
    fi
fi
tmp="$(mktemp "$DEST/.pairing.XXXXXX")"
printf '{"code":"%s","expiresAt":%s,"attempts":0}\n' "$CODE" "$(( ($(date +%s) + 300) * 1000 ))" > "$tmp"
mv "$tmp" "$DEST/pairing.json"
trap 'rmdir "$LOCK" 2>/dev/null' EXIT
echo "Pairing open for 5 minutes. Confirm on the TV."
