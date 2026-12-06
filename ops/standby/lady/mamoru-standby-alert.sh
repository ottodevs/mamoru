#!/usr/bin/env bash
# OnFailure of mamoru-standby-push / -fence (otto/mamoru#237): say so in ops-mamoru as mamorusan, since a push or a
# fence watch that keeps failing goes unnoticed otherwise. The token goes to curl through a descriptor, never on its
# command line; no log text is posted.
#
# Repeats (otto/mamoru#525): the same failure of the same unit is posted at most once per 6 h. "Same" = the same
# signature of the last lines its own process wrote (digits blanked); no such lines = never the same. A different failure always posts, and a run of the unit that
# succeeds removes the stamp (ExecStartPost in its .service), so a failure after a fix always posts too.
set -euo pipefail
export PATH="$HOME/.nix-profile/bin:/etc/profiles/per-user/$USER/bin:/run/current-system/sw/bin:$PATH"
unit="${1:?unit}"
[[ $unit =~ ^mamoru-standby-(push|fence)$ ]] || exit 2
state="$HOME/.local/state/mamoru-standby"
mkdir -p "$state"
stamp="$state/alert-$unit.last"
window=$((6 * 3600))
now="$(date +%s)"
# Signature of this failure: the last lines the unit's own process wrote (not the manager's "Failed with result…",
# which is the same for every failure), digits blanked (times, pids, sizes). This script must fail open: no step of the
# signature may abort it, and without any line of the unit's own there is nothing to compare, so it always posts.
own="$( { journalctl --user _SYSTEMD_USER_UNIT="$unit.service" -n 5 -o cat --no-pager 2>/dev/null || true; } | { grep -v -e '^[[:space:]]*$' -e '^-- No entries --$' || true; } )"
if [[ -n $own ]]; then
  sig="$(printf '%s\n' "$own" | tr -d '0-9' | sha256sum | cut -c1-16)"
else
  sig="nolog-$now"
fi
read -r last last_sig <"$stamp" 2>/dev/null || { last=0; last_sig=""; }
[[ ${last:-} =~ ^[0-9]+$ ]] || last=0
if [[ ${last_sig:-} == "$sig" ]] && (( now - last < window )); then
  echo "mamoru-standby-alert: $unit failed again with the same failure; posted $(( (now - last) / 60 )) min ago" >&2
  exit 0
fi
f="$HOME/.config/mamoru-app/mattermost.env"
url="$(sed -n 's/^MATTERMOST_URL=//p' "$f")"
chan="$(cat "$HOME/.config/mamoru-standby/alert-channel")"
host="$(hostname)"
case "$unit" in
  mamoru-standby-push)
    msg="$(printf '%s\n' \
      "#### 🔴 Standby sin actualizar · $unit" \
      "El VPS de standby se queda con un estado antiguo de los operadores mientras el envío falle en $host." \
      "**Qué necesito de ti:** @otto, en lady: \`journalctl --user -u $unit -n 20\`")" ;;
  mamoru-standby-fence)
    msg="$(printf '%s\n' \
      "#### 🔴 Vigilancia del fence fallando · $unit" \
      "$host no puede comprobar el fence del VPS: si el VPS toma el control, los operadores de lady podrían no pararse, y uno que no arrancó por VPS inalcanzable no vuelve solo." \
      "**Qué necesito de ti:** @otto, en lady: \`journalctl --user -u $unit -n 20\`")" ;;
esac
jq -n --arg c "$chan" --arg m "$msg" '{channel_id: $c, message: $m}' \
  | curl -fsS --max-time 10 -X POST -H @<(printf 'Authorization: Bearer %s\n' "$(sed -n 's/^MATTERMOST_BOT_TOKEN=//p' "$f")") \
      -H 'content-type: application/json' "$url/api/v4/posts" -d @- >/dev/null
# Only a post that went out starts the window: a failed one is tried again on the next failure.
printf '%s %s\n' "$now" "$sig" >"$stamp"
