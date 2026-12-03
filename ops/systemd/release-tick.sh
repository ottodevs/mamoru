#!/usr/bin/env bash
# One tick of the merge queue and the release train (otto/mamoru#514, #515), from a dedicated clone that only this
# timer uses, pinned to a reviewed commit: never the live checkout of a session. Each step claims the coordinator lease only when it is free.
set -euo pipefail
STATE="${MAMORU_TICK_STATE:-$HOME/.local/state/mamoru-release-tick}"
WT="$STATE/checkout"
mkdir -p "$STATE"
# bash reads a script as it goes, and a person may move the checkout while this runs: run from a copy.
if [ -z "${MAMORU_TICK_COPY:-}" ]; then
  cp "$0" "$STATE/run.sh"
  MAMORU_TICK_COPY=1 exec bash "$STATE/run.sh"
fi
exec 9>"$STATE/tick.lock"
flock -n 9 || { echo "a tick is already running"; exit 0; }
# The release tooling is pinned: the checkout stays on the commit the coordinator chose (README, "Release tick"), so a
# change to scripts/release reaches the tick only when a person moves it, never by a merge to main ten minutes earlier.
[ -d "$WT/.git" ] || { echo "no checkout at $WT: see ops/systemd/README.md" >&2; exit 1; }
git -C "$WT" fetch -q origin main beta
pinned=$(git -C "$WT" rev-parse HEAD)
behind=$(git -C "$WT" rev-list --count "$pinned..origin/main" -- scripts/release scripts/merge-pr.sh ops/systemd package.json)
[ "$behind" = 0 ] || echo "note: $behind commits on main change the release tooling after the pinned ${pinned:0:7}"
# merge-pr.sh runs main as it is and refuses a checkout that is not a clean `main` at origin/main, which the pinned clone
# never is: merges run in a second clone kept on main (#524). merge-pr.sh fast-forwards it itself.
MERGE="$STATE/main"
[ -d "$MERGE/.git" ] || { echo "no merge checkout at $MERGE: see ops/systemd/README.md" >&2; exit 1; }
export MAMORU_MERGE_CHECKOUT="$MERGE"
# Its dependencies follow main: merge-pr.sh's checks run there. Brought to origin/main here (it is only ever a clean main,
# so a fast-forward), and installed after it.
git -C "$MERGE" fetch -q origin main
git -C "$MERGE" merge -q --ff-only origin/main
(cd "$MERGE" && bun install --frozen-lockfile >/dev/null)
cd "$WT"
bun install --frozen-lockfile >/dev/null
rc=0
bun run queue --apply || rc=$?
bun run train --apply || rc=$?
exit $rc
