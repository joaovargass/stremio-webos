#!/bin/zsh
# On-demand control of the background services used by this project.
# Nothing here starts at login: the plists live in this folder, not in ~/Library/LaunchAgents.
#
# Usage: services.sh on|off|status [stremio|webos|amp|all]
#   stremio  LAN server, discovery and subtitle sync (ports 11480, 11479, 11481)
#   webos    daily webOS Dev Mode keepalive (04:00)
#   amp      amp-watch: keeps Amphetamine in sync while Cursor or Claude is in view
set -eu

DIR="${0:A:h}"
UIDN="$(id -u)"

labels_for() {
  case "$1" in
    stremio) echo "com.joaovargass.stremio-lan-server com.joaovargass.stremio-discovery com.joaovargass.stremio-subsync com.joaovargass.stremio-gateway" ;;
    webos) echo "com.joaovargass.webos-devmode-keepalive" ;;
    amp) echo "com.indicium.amp-watch" ;;
    all) echo "$(labels_for stremio) $(labels_for webos) $(labels_for amp)" ;;
    *) echo "unknown group: $1 (use stremio, webos, amp or all)" >&2; exit 2 ;;
  esac
}

action="${1:-status}"
group="${2:-all}"

for label in $(labels_for "$group"); do
  plist="$DIR/$label.plist"
  case "$action" in
    on)
      if launchctl print "gui/$UIDN/$label" >/dev/null 2>&1; then
        echo "already on  $label"
      else
        launchctl bootstrap "gui/$UIDN" "$plist" && echo "on          $label"
      fi ;;
    off)
      if launchctl print "gui/$UIDN/$label" >/dev/null 2>&1; then
        launchctl bootout "gui/$UIDN/$label" && echo "off         $label"
      else
        echo "already off $label"
      fi ;;
    status)
      if launchctl print "gui/$UIDN/$label" >/dev/null 2>&1; then echo "ON          $label"; else echo "off         $label"; fi ;;
    *) echo "usage: services.sh on|off|status [stremio|webos|amp|all]" >&2; exit 2 ;;
  esac
done
