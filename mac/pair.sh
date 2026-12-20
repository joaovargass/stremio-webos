#!/bin/sh
# Opens a 5-minute window for the TV to pair with this computer. Usage: pair.sh <6-digit code shown on the TV>
set -eu
CODE="${1:-}"
case "$CODE" in [0-9][0-9][0-9][0-9][0-9][0-9]) ;; *) echo "usage: pair.sh <6-digit code shown on the TV>" >&2; exit 2 ;; esac
DEST="${GATEWAY_DIR:-$HOME/Library/Application Support/stremio-lan-server}"
umask 077
mkdir -p "$DEST"
tmp="$DEST/.pairing.json.$$.$RANDOM.tmp"
printf '{"code":"%s","expiresAt":%s,"attempts":0}\n' "$CODE" "$(( ($(date +%s) + 300) * 1000 ))" > "$tmp"
mv "$tmp" "$DEST/pairing.json"
echo "Pairing open for 5 minutes. Confirm on the TV."
