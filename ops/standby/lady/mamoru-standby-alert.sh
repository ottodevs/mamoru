#!/usr/bin/env bash
# OnFailure of mamoru-standby-push / -fence (otto/mamoru#237): say so in ops-mamoru as mamorusan, since a push that
# keeps failing leaves the VPS with an old state and nothing else would notice. A fixed message (no log text), and
# the token goes to curl through a descriptor, never on its command line. At most one post per unit per 6 h
# (otto/mamoru#525): a timestamp file under ~/.local/state/mamoru-standby/ says when the last one went out.
set -euo pipefail
export PATH="$HOME/.nix-profile/bin:/etc/profiles/per-user/$USER/bin:/run/current-system/sw/bin:$PATH"
unit="${1:?unit}"
[[ $unit =~ ^mamoru-standby-(push|fence)$ ]] || exit 2
state="$HOME/.local/state/mamoru-standby"
mkdir -p "$state"
stamp="$state/alert-$unit.last"
window=$((6 * 3600))
now="$(date +%s)"
last="$(cat "$stamp" 2>/dev/null || echo 0)"
[[ $last =~ ^[0-9]+$ ]] || last=0
(( now - last >= window )) || exit 0
f="$HOME/.config/mamoru-app/mattermost.env"
url="$(sed -n 's/^MATTERMOST_URL=//p' "$f")"
chan="$(cat "$HOME/.config/mamoru-standby/alert-channel")"
msg="$(printf '%s\n' \
  "#### 🔴 Standby sin actualizar · $unit" \
  "El standby del VPS conserva un estado antiguo mientras \`$unit\` falle en $(hostname)." \
  "**Qué necesito de ti:** Ot, en lady: \`journalctl --user -u $unit -n 20\`")"
jq -n --arg c "$chan" --arg m "$msg" '{channel_id: $c, message: $m}' \
  | curl -fsS --max-time 10 -X POST -H @<(printf 'Authorization: Bearer %s\n' "$(sed -n 's/^MATTERMOST_BOT_TOKEN=//p' "$f")") \
      -H 'content-type: application/json' "$url/api/v4/posts" -d @- >/dev/null
# Only a post that went out starts the window: a failed one is tried again on the next failure.
printf '%s\n' "$now" >"$stamp"
