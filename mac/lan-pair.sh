#!/bin/sh
# Opens a 5-minute window for a LAN client to claim a /__tweaks device token.
# Digit count is PAIR_CODE_DIGITS in securechannel.js (copied next to this script on install).
# Writes lan-pairing.json, never pairing.json (streaming gateway).
set -eu
HERE="$(CDPATH='' cd -- "$(dirname "$0")" && pwd)"
if [ -f "$HERE/securechannel.js" ]; then
    CHANNEL="$HERE/securechannel.js"
else
    CHANNEL="$HERE/../service/securechannel.js"
fi
NODE_BIN="${NODE_BIN:-node}"
DIGITS="$("$NODE_BIN" -e 'process.stdout.write(String(require(process.argv[1]).PAIR_CODE_DIGITS))' "$CHANNEL")"
CODE="${1:-}"
if [ -z "$CODE" ]; then
    CODE="$("$NODE_BIN" -e '
var secure = require(process.argv[1]);
var n = secure.PAIR_CODE_DIGITS;
var out = "";
while (out.length < n) {
    var byte = require("crypto").randomBytes(1)[0];
    if (byte >= 250) continue;
    out += String(byte % 10);
}
if (out.charAt(0) === "0") out = "1" + out.slice(1);
process.stdout.write(out);
' "$CHANNEL")"
fi
ok=0
if [ "${#CODE}" -eq "$DIGITS" ]; then
    case "$CODE" in
        *[!0-9]*) ;;
        *) ok=1 ;;
    esac
fi
if [ "$ok" -ne 1 ]; then
    echo "usage: lan-pair.sh [${DIGITS}-digit code]" >&2
    exit 2
fi
DEST="${GATEWAY_DIR:-$HOME/Library/Application Support/stremio-lan-server}"
umask 077
mkdir -p "$DEST"
LOCK="$DEST/.lan-pairing.lock.d"
PIDFILE="$LOCK/pid"
tmp=""
# A live run holds the lock; a leftover whose pid is gone was left by a killed run.
# The pid alone is not enough: it can be reused by another process, and kill -0
# fails with EPERM for another user's process. ps sees every process, and the
# recorded start time tells the holder from a reused pid. ps -o lstart= is
# locale and timezone dependent, so both write and read use LC_ALL=C TZ=UTC.
if [ -d "$LOCK" ]; then
    oldpid=""; oldstart=""
    if [ -f "$PIDFILE" ]; then
        read -r oldpid oldstart < "$PIDFILE" || true
    fi
    # A lock with no pid yet may belong to a run that is just starting, so only an old one is stale
    stale=""
    if [ -z "$oldpid" ]; then
        stale="$(find "$LOCK" -maxdepth 0 -mmin +1 2>/dev/null)"
    else
        nowstart="$(LC_ALL=C TZ=UTC ps -p "$oldpid" -o lstart= 2>/dev/null | sed 's/[[:space:]]*$//')"
        if [ -z "$nowstart" ] || [ "$nowstart" != "$oldstart" ]; then
            stale=1
        fi
    fi
    if [ -n "$stale" ]; then
        rm -f "$PIDFILE"
        rmdir "$LOCK" 2>/dev/null || true
    fi
fi
tries=0
while ! mkdir "$LOCK" 2>/dev/null; do
    tries=$((tries + 1))
    if [ "$tries" -ge 50 ]; then
        echo "ERROR: another pairing command is running (lock: $LOCK)" >&2
        exit 1
    fi
    sleep 0.1
done
echo "$$ $(LC_ALL=C TZ=UTC ps -p $$ -o lstart= | sed 's/[[:space:]]*$//')" > "$PIDFILE"
trap 'rm -f "$PIDFILE"; rmdir "$LOCK" 2>/dev/null; [ -z "$tmp" ] || rm -f "$tmp"' EXIT
if [ -f "$DEST/lan-pairing.json" ]; then
    set +e
    "$NODE_BIN" -e 'try{const j=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")); process.exit(Date.now()<j.expiresAt?3:0)}catch(e){process.exit(0)}' "$DEST/lan-pairing.json"
    st=$?
    set -e
    if [ "$st" -eq 3 ]; then
        echo "ERROR: a LAN pairing window is already open" >&2
        exit 1
    fi
fi
tmp="$(mktemp "$DEST/.lan-pairing.XXXXXX")"
printf '{"code":"%s","expiresAt":%s,"attempts":0}\n' "$CODE" "$(( ($(date +%s) + 300) * 1000 ))" > "$tmp"
chmod 600 "$tmp"
mv "$tmp" "$DEST/lan-pairing.json"
trap 'rm -f "$PIDFILE"; rmdir "$LOCK" 2>/dev/null' EXIT
echo "LAN pairing open for 5 minutes. Enter the ${DIGITS}-digit code on the client."
echo "$CODE"
