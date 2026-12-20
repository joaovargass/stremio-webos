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
tmp="$DEST/.pairing.json.$$.$RANDOM.tmp"
printf '{"code":"%s","expiresAt":%s,"attempts":0}\n' "$CODE" "$(( ($(date +%s) + 300) * 1000 ))" > "$tmp"
mv "$tmp" "$DEST/pairing.json"
echo "Pairing open for 5 minutes. Confirm on the TV."
