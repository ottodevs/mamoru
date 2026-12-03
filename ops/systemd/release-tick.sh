#!/usr/bin/env bash
# One tick of the merge queue and the release train (otto/mamoru#514, #515), from a dedicated clone that only this
# timer uses: never the live checkout of a session. Each step claims the coordinator lease only when it is free.
set -euo pipefail
STATE="${MAMORU_TICK_STATE:-$HOME/.local/state/mamoru-release-tick}"
WT="$STATE/checkout"
mkdir -p "$STATE"
# The checkout below moves to origin/main while this runs, and bash reads a script as it goes: run from a copy.
if [ -z "${MAMORU_TICK_COPY:-}" ]; then
  cp "$0" "$STATE/run.sh"
  MAMORU_TICK_COPY=1 exec bash "$STATE/run.sh"
fi
exec 9>"$STATE/tick.lock"
flock -n 9 || { echo "a tick is already running"; exit 0; }
if [ ! -d "$WT/.git" ]; then git clone -q git@github.com:ottodevs/mamoru.git "$WT"; fi
git -C "$WT" fetch -q origin main beta
git -C "$WT" checkout -q --detach origin/main
cd "$WT"
bun install --frozen-lockfile >/dev/null
rc=0
bun run queue --apply || rc=$?
bun run train --apply || rc=$?
exit $rc
