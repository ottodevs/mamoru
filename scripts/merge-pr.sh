#!/usr/bin/env bash
# Merge a pull request into main keeping every commit signed (GitHub shows "Verified").
#
# GitHub's "Rebase and merge" button rewrites each commit and cannot sign it, so main ended up with
# unverified commits even though every branch commit was signed. This does the same rebase locally,
# where commit.gpgsign re-signs each commit, waits for the required CI check on that exact sha, and then
# fast-forwards main to it. GitHub marks the pull request as merged when its head lands on main.
#
# Usage: scripts/merge-pr.sh <pr-number> [--keep-branch]
# Needs: gh authenticated as a maintainer, git with commit.gpgsign=true and a signing key GitHub knows.
set -euo pipefail

repo="ottodevs/mamoru"
pr="${1:?usage: scripts/merge-pr.sh <pr-number> [--keep-branch]}"
keep_branch="${2:-}"
root="$(git rev-parse --show-toplevel)"
# Coordinator only, and one coordinator operation at a time: the whole merge (CI wait included) holds the
# operation lock, so the lease cannot be taken from under it (scripts/release/lib/lease.ts).
op_lock="$HOME/.local/state/mamoru-coord/op.lock"
case ":${MAMORU_FLOCK_HELD:-}:" in
  *":$op_lock:"*) ;;
  *)
    mkdir -p "$(dirname "$op_lock")"
    set +e
    MAMORU_FLOCK_HELD="${MAMORU_FLOCK_HELD:+$MAMORU_FLOCK_HELD:}$op_lock" flock -n -E 75 "$op_lock" "$0" "$@"
    rc=$?
    set -e
    [ "$rc" = 75 ] && echo "refusing: another coordinator operation (a release, merge or operator redeploy) is running" >&2 && exit 1
    exit "$rc"
    ;;
esac
work_lock="$HOME/.local/state/mamoru-coord/op-work.lock"
if ! flock -n "$work_lock" true; then echo "refusing: a command of an earlier coordinator operation is still running (op-work.lock)" >&2; exit 1; fi
bun "$root/scripts/release/coord.ts" assert || exit 1
# Run main as it is, not whatever this checkout last pulled: a checkout 109 commits behind ran an old copy of this
# script (#312). A clean main checkout is fast-forwarded once and the script starts again; anything else refuses.
git -C "$root" fetch -q origin main || { echo "refusing: cannot fetch origin main" >&2; exit 1; }
if [ "$(git -C "$root" rev-parse HEAD)" != "$(git -C "$root" rev-parse origin/main)" ]; then
  if [ -z "${MAMORU_MERGE_UPDATED:-}" ] && [ "$(git -C "$root" branch --show-current)" = main ] \
    && [ -z "$(git -C "$root" status --porcelain)" ] && git -C "$root" merge -q --ff-only origin/main \
    && [ "$(git -C "$root" rev-parse HEAD)" = "$(git -C "$root" rev-parse origin/main)" ]; then
    echo "updated $root to origin/main $(git -C "$root" rev-parse --short HEAD); running it"
    MAMORU_MERGE_UPDATED=1 exec "$root/scripts/merge-pr.sh" "$@"
  fi
  echo "refusing: $root is not a clean main checkout at origin/main; update it (git pull --ff-only) and run again" >&2
  exit 1
fi

state="$(gh pr view "$pr" -R "$repo" --json state,baseRefName,headRefName,isCrossRepository \
  -q '[.state,.baseRefName,.headRefName,.isCrossRepository]|@tsv')"
read -r pr_state base head cross <<<"$state"
[ "$pr_state" = "OPEN" ] || { echo "PR #$pr is $pr_state" >&2; exit 1; }
[ "$base" = "main" ] || { echo "PR #$pr targets $base, not main" >&2; exit 1; }
[ "$cross" = "false" ] || { echo "PR #$pr comes from a fork; merge it by hand" >&2; exit 1; }
[ "$(git config --get commit.gpgsign)" = "true" ] || { echo "commit.gpgsign is not true: the rebase would drop signatures" >&2; exit 1; }
# Ot's OK (mamorusan-bridge#12): a pull request whose ticket is a proposal someone other than Ot asked for (needs-ot)
# merges only once Ot has added ot-approved to that ticket. Coordinator and merge queue alike.
bun "$root/scripts/release/ot-gate.ts" "$pr" || { echo "refusing: PR #$pr waits for Ot's OK (bun run ot-gate $pr)" >&2; exit 1; }

# One merge at a time on this machine: two sessions merging at once each rebase onto a main the other is moving.
# Never a shared /tmp: anyone could hold or plant the lock there.
lockdir="${XDG_RUNTIME_DIR:-$HOME/.cache}"
mkdir -p "$lockdir"
lock="$lockdir/mamoru-merge.lock"
exec 9>"$lock"
flock -n 9 || { echo "another merge is running (lock $lock): wait for it, then run this again" >&2; exit 1; }

git -C "$root" fetch -q origin main "$head"
old_head="$(git -C "$root" rev-parse "origin/$head")"
# automerge (#506) passes the head its APTO was given on: a push after that check is not what was reviewed.
if [ -n "${MAMORU_EXPECT_HEAD:-}" ] && [ "$old_head" != "$MAMORU_EXPECT_HEAD" ]; then
  echo "refusing: PR #$pr head is $old_head, not the reviewed $MAMORU_EXPECT_HEAD" >&2
  exit 1
fi

# A PR reviewed on an older main must not be rebased here onto a main that changed the same files since: the result
# is code nobody reviewed (two reviewed PRs can still break each other). Rebase the branch yourself, get that rebase
# reviewed (for funds, grants, signing or auth code: a GPT-6 APTO), push, and merge it then (nothing left to rebase).
base="$(git -C "$root" merge-base origin/main "origin/$head")"
if [ "$base" != "$(git -C "$root" rev-parse origin/main)" ]; then
  overlap="$(comm -12 <(git -C "$root" diff --name-only "$base" origin/main | sort) <(git -C "$root" diff --name-only "$base" "origin/$head" | sort))"
  if [ -n "$overlap" ]; then
    echo "PR #$pr was built on ${base:0:7}; main has since changed files it also changes:" >&2
    echo "$overlap" | sed 's/^/  /' >&2
    echo "rebase $head onto origin/main, get the rebase reviewed, push it, then run this again" >&2
    exit 1
  fi
fi
tmp="$(mktemp -d)"
cleanup() { git -C "$root" worktree remove --force "$tmp" >/dev/null 2>&1 || true; rm -f "$tmp.diff"; }
trap cleanup EXIT
git -C "$root" worktree add -q --detach "$tmp" "origin/$head"

if ! git -C "$tmp" rebase -q origin/main; then
  git -C "$tmp" rebase --abort || true
  echo "PR #$pr does not rebase cleanly onto main: rebase the branch first" >&2
  exit 1
fi
new_head="$(git -C "$tmp" rev-parse HEAD)"

# Every commit that lands on main must carry a good signature.
bad="$(git -C "$tmp" log --format='%h %G?' origin/main..HEAD | awk '$2 != "G"')"
[ -z "$bad" ] || { echo "unsigned or badly signed commits:"; echo "$bad"; exit 1; } >&2
[ -n "$(git -C "$tmp" log --format=%h origin/main..HEAD)" ] || { echo "PR #$pr has nothing to merge" >&2; exit 1; }

# A change to operator auth, policy ids, finality or a public route carries the e2e smoke table (#366, #477): three reviewed
# changes broke e2e nobody ran (docs/process/releasing.md).
# Plumbing-stable format whatever the local git config (noprefix, color, external diff): the rule parses it.
git -C "$tmp" -c core.quotePath=false diff --no-color --no-ext-diff --src-prefix=a/ --dst-prefix=b/ origin/main HEAD >"$tmp.diff"
bun "$root/scripts/release/e2e-rule.ts" "$pr" "$tmp.diff" || exit 1

if [ "$new_head" != "$old_head" ]; then
  echo "rebased $head: $old_head -> $new_head; pushing and waiting for CI"
  git -C "$tmp" push -q --force-with-lease="$head:$old_head" origin "HEAD:$head"
fi

# The required check must have passed on exactly this sha, or main refuses the push anyway.
for _ in $(seq 1 90); do
  conclusion="$(gh api "repos/$repo/commits/$new_head/check-runs?check_name=check" \
    -q '[.check_runs[] | .conclusion // .status] | first // "none"')"
  case "$conclusion" in
    success) break ;;
    failure|cancelled|timed_out|action_required) echo "CI on $new_head: $conclusion" >&2; exit 1 ;;
  esac
  sleep 10
done
[ "$conclusion" = "success" ] || { echo "CI on $new_head did not finish in 15 minutes ($conclusion)" >&2; exit 1; }

# No real user identifiers (AGENTS.md "No user data in the repo", otto/mamoru#582): the maintainer host checks every PR
# head and posts the commit status "pii". The newest one on exactly this sha must be a success from the maintainer
# account; a failure or error refuses, and a missing one is waited for (the host runs every 5 minutes).
for _ in $(seq 1 60); do
  pii="$(gh api "repos/$repo/commits/$new_head/statuses?per_page=100" \
    -q '[.[] | select(.context == "pii")][0] | "\(.state // "none") \(.creator.login // "")"')"
  case "$pii" in
    "success ottodevs") break ;;
    failure*|error*) echo "refusing: pii on $new_head is $pii (real user identifiers or check not run)" >&2; exit 1 ;;
  esac
  sleep 10
done
[ "$pii" = "success ottodevs" ] || { echo "refusing: no pii success on $new_head after 10 minutes ($pii)" >&2; exit 1; }

# Pull requests stacked on this branch, read before main moves (GitHub retargets them to main when it deletes the branch).
children="$(gh pr list -R "$repo" --base "$head" --state open --json number -q '.[].number')"

# automerge (#506): read the pull request once more right before main moves; a hold label or a NO-GO posted while CI
# ran stops it here.
if [ -n "${MAMORU_PREPUSH_CHECK:-}" ]; then
  bun "$root/scripts/release/automerge.ts" --recheck "$pr" "${MAMORU_EXPECT_HEAD:?MAMORU_PREPUSH_CHECK needs MAMORU_EXPECT_HEAD}" "$new_head" "$tmp.diff" \
    || { echo "refusing: PR #$pr is no longer eligible for automerge" >&2; exit 1; }
fi

# Ot's OK again right before main moves (mamorusan-bridge#12): an approval removed or a needs-ot added while CI ran stops it.
bun "$root/scripts/release/ot-gate.ts" "$pr" || { echo "refusing: PR #$pr waits for Ot's OK (bun run ot-gate $pr)" >&2; exit 1; }

# Not forced: if main moved since the fetch above (another machine merged), this push is not a fast-forward and git
# refuses it, so nothing lands on a main the overlap check did not see.
git -C "$tmp" push -q origin "$new_head:refs/heads/main"
echo "main is now $new_head"

for _ in $(seq 1 12); do
  [ "$(gh pr view "$pr" -R "$repo" --json state -q .state)" = "MERGED" ] && break
  sleep 5
done
echo "PR #$pr: $(gh pr view "$pr" -R "$repo" --json state -q .state)"

# The ticket named on the pull request's Ticket: line moves from review to merged (lib/tickets.ts says how). Detached
# and best-effort: the merge is done whatever happens here.
if [ "${MAMORU_TICKET_SYNC:-}" != off ] && command -v tk >/dev/null 2>&1; then
  (TK_CLOCK=off setsid tk ship sync mamoru --days 14 </dev/null >/dev/null 2>&1 &) && echo "tickets: status sync started"
fi

# The rebase re-signed every commit, so a stacked pull request still carries the old ones and conflicts with main.
# A plain rebase onto main drops them (same patches) and keeps the author's own. Main is merged by now: a failed
# comment is reported, not fatal.
fix="git fetch origin && git rebase origin/main && git push --force-with-lease"
for child in $children; do
  echo "stacked PR #$child: in its worktree, $fix"
  gh pr comment "$child" -R "$repo" --body "Its base #$pr was merged into main as \`${new_head:0:7}\` with re-signed commits, so this branch still carries #$pr's old commits. In your worktree: \`$fix\`. The rebase drops only those; if the range-diff of your own commits is identical, the review stands." </dev/null >/dev/null \
    || echo "could not comment on #$child: tell its author by hand" >&2
done

# The repository deletes merged branches itself (delete_branch_on_merge), usually within seconds. Delete it here only
# if it is still there, so GitHub's delete is not reported as an error and a real failure is.
# remote_branch prints present, absent or unknown (ls-remote failed: network, auth).
remote_branch() {
  local rc=0
  git -C "$root" ls-remote --exit-code --heads origin "refs/heads/$head" >/dev/null 2>&1 || rc=$?
  case "$rc" in 0) echo present ;; 2) echo absent ;; *) echo unknown ;; esac
}
if [ "$keep_branch" = "--keep-branch" ]; then
  echo "kept $head (GitHub may still delete it: delete_branch_on_merge is on)"
  exit 0
fi
for _ in $(seq 1 6); do [ "$(remote_branch)" = absent ] && break; sleep 5; done
[ "$(remote_branch)" = present ] && { git -C "$root" push -q origin --delete "$head" 2>/dev/null || true; }
case "$(remote_branch)" in
  absent) echo "branch $head deleted" ;;
  *) echo "main is merged, but branch $head may still exist on origin: check and delete it by hand" >&2; exit 1 ;;
esac
