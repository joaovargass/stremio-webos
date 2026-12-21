#!/usr/bin/env bash
#
# Resets the webOS Dev Mode session timer back to 1000 hours so the TV never
# uninstalls sideloaded apps. Adapted from n0n3333/stremio-webos26.
#
# Usage: ./devmode-keepalive.sh   (token read from ~/.config/webos/devmode_token)
# Get the token once: ares-novacom --device tv --run "cat /var/luna/preferences/devmode_enabled"
#
set -euo pipefail

TOKEN_FILE="${DEVMODE_TOKEN_FILE:-$HOME/.config/webos/devmode_token}"
API="https://developer.lge.com/secure"

[ -f "$TOKEN_FILE" ] || { echo "ERROR: token file $TOKEN_FILE missing" >&2; exit 1; }
perm="$(stat -f %Lp "$TOKEN_FILE")"
[ "$perm" = "600" ] || { echo "ERROR: $TOKEN_FILE must be mode 600 (is $perm)" >&2; exit 1; }
TOKEN="$(tr -d '\r\n ' < "$TOKEN_FILE")"
case "$TOKEN" in
    ''|*[!A-Za-z0-9._-]*) echo "ERROR: token file $TOKEN_FILE is empty or not a session token" >&2; exit 1 ;;
esac

curl_token() {
    # Token stays in the config stream, never in curl's argv (ps)
    printf 'url = "%s/%s?sessionToken=%s"\n' "$API" "$1" "$TOKEN" | curl -fsS --max-time 30 -K -
}

if ! reset=$(curl_token ResetDevModeSession.dev); then
    echo "$(date '+%F %T') reset request failed (network or HTTP error)" >&2
    exit 1
fi
if ! remaining=$(curl_token CheckDevModeSession.dev); then
    echo "$(date '+%F %T') session check failed (network or HTTP error)" >&2
    exit 1
fi
left=$(printf '%s' "$remaining" | sed -n 's/.*"errorMsg":"\([^"]*\)".*/\1/p')

case "$reset" in
    *'"result":"success"'*) echo "$(date '+%F %T') dev mode session reset, ${left:-unknown} left" ;;
    *) echo "$(date '+%F %T') reset FAILED: ${reset:0:200}" >&2; exit 1 ;;
esac
