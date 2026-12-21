#!/bin/zsh
# On-demand control of the background services used by this project.
# Nothing here starts at login: the plists live in this folder, not in ~/Library/LaunchAgents.
#
# Usage: services.sh on|off|status [stremio|webos|amp|all]
#   stremio  LAN server, discovery, subtitle sync, AI and gateway (ports 11480, 11479, 11481, 11482, 11483)
#   webos    daily webOS Dev Mode keepalive (04:00)
#   amp      amp-watch: keeps Amphetamine in sync while Cursor or Claude is in view
set -u

DIR="${0:A:h}"
UIDN="$(id -u)"
RENDER="$DIR/render-plist.sh"
DEST="$HOME/Library/Application Support/stremio-lan-server"
if [ -z "${NODE_BIN:-}" ] || [ ! -x "${NODE_BIN:-}" ]; then
  NODE_BIN="$(command -v node)"
fi
export NODE_BIN
load_install_env() {
  local file="$1" line key
  [[ -f "$file" ]] || return 0
  while IFS= read -r line || [[ -n "$line" ]]; do
    line="${line%%#*}"
    line="${line#"${line%%[![:space:]]*}"}"
    [[ -z "$line" ]] && continue
    case "$line" in
      NODE_BIN=*|FFMPEG_DIR=*|STREMIO_PORT=*|SUBSYNC_PORT=*|AI_PORT=*|GATEWAY_PORT=*|DISCOVERY_PORT=*|OLLAMA_MODEL=*)
        export "${(Q)line}"
        ;;
      *)
        key="${line%%=*}"
        echo "install.env ignored key: $key" >&2
        ;;
    esac
  done <"$file"
}
load_install_env "$DEST/install.env"
if [ -z "${NODE_BIN:-}" ] || [ ! -x "${NODE_BIN:-}" ]; then
  NODE_BIN="$(command -v node)"
fi
export NODE_BIN FFMPEG_DIR STREMIO_PORT SUBSYNC_PORT AI_PORT GATEWAY_PORT DISCOVERY_PORT OLLAMA_MODEL
FAILURES=0

labels_for() {
  case "$1" in
    stremio) echo "com.joaovargass.stremio-lan-server com.joaovargass.stremio-discovery com.joaovargass.stremio-subsync com.joaovargass.stremio-ai com.joaovargass.stremio-gateway" ;;
    webos) echo "com.joaovargass.webos-devmode-keepalive" ;;
    amp) echo "com.indicium.amp-watch" ;;
    all) echo "$(labels_for stremio) $(labels_for webos) $(labels_for amp)" ;;
  esac
}

resolved_plist() {
  local label="$1"
  local template="$DIR/$label.plist"
  local rendered
  # macOS mktemp only replaces trailing Xs: a private folder keeps the .plist name
  local dir="$(
    mktemp -d "${TMPDIR:-/tmp}/stremio-services.XXXXXX"
  )"
  rendered="$dir/$label.plist"
  "$RENDER" "$template" > "$rendered" || { rm -rf "$dir"; return 1; }
  print -r -- "$rendered"
}

remove_render_tree() {
  local plist="$1"
  rm -rf "$(dirname "$plist")"
}

action="${1:-status}"
group="${2:-all}"

case "$group" in
  stremio|webos|amp|all) ;;
  *) echo "unknown group: $group (use stremio, webos, amp or all)" >&2; exit 2 ;;
esac

if [[ "$action" == on ]]; then
  if [[ "$group" == stremio || "$group" == all ]]; then
    [ -n "$NODE_BIN" ] && [ -x "$NODE_BIN" ] || { echo "ERROR: node not found (set NODE_BIN)" >&2; exit 1; }
  fi
  mkdir -p "$DEST" || { echo "failed mkdir $DEST" >&2; exit 1; }
  chmod 700 "$DEST" || { echo "failed chmod $DEST" >&2; exit 1; }
fi

for label in $(labels_for "$group"); do
  template="$DIR/$label.plist"
  case "$action" in
    on)
      if launchctl print "gui/$UIDN/$label" >/dev/null 2>&1; then
        echo "already on  $label"
      else
        if [ ! -f "$template" ]; then
          echo "missing $template" >&2
          FAILURES=$((FAILURES + 1))
          continue
        fi
        plist="$(resolved_plist "$label")" || { FAILURES=$((FAILURES + 1)); continue; }
        if launchctl bootstrap "gui/$UIDN" "$plist"; then
          echo "on          $label"
        else
          echo "failed      $label" >&2
          FAILURES=$((FAILURES + 1))
        fi
        remove_render_tree "$plist"
      fi ;;
    off)
      if launchctl print "gui/$UIDN/$label" >/dev/null 2>&1; then
        if launchctl bootout "gui/$UIDN/$label"; then
          echo "off         $label"
        else
          echo "failed      $label" >&2
          FAILURES=$((FAILURES + 1))
        fi
      else
        echo "already off $label"
      fi ;;
    status)
      if launchctl print "gui/$UIDN/$label" >/dev/null 2>&1; then echo "ON          $label"; else echo "off         $label"; fi ;;
    *) echo "usage: services.sh on|off|status [stremio|webos|amp|all]" >&2; exit 2 ;;
  esac
done

[ "$FAILURES" -gt 0 ] && exit 1
exit 0