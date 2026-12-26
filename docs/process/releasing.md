# Releasing Mamoru

Where a change is, who moves it next and with which command. Roles and the rules for one unit of work are in
[`AGENTS.md`](../../AGENTS.md); this file is the path after the merge. Mamoru holds real funds: every step
below exists so that what reaches production is exactly what was reviewed and watched on beta.

## The path of a change

```
ticket ─► branch + worktree ─► pull request ─► CI + independent review ─► main ─► beta ─► production
          author               author           CI, another model        coordinator, each arrow
```

| Stage | What it is | Who moves it | How | Ticket status |
|---|---|---|---|---|
| Pull request | One unit of work on `<type>/<ticket>-<slug>` | Author | `gh pr create -R ottodevs/mamoru --base main` | `review` (the author sets it) |
| Review | CI green and an `APTO` verdict from a model that did not write the code | Reviewer | Verdict as a pull request comment | `review` |
| `main` | Reviewed and merged. **Not yet released** | Coordinator | "Rebase and merge" | `merged` |
| `beta` | The sha of `main` now running on https://beta.mamoru.lol | Coordinator | `git push origin <sha>:beta`, then `bun run deploy:beta` | `beta` |
| Production | Thursday's frozen sha, on https://app.mamoru.lol | The release train in Friday's window; a coordinator only when the train asks | `bun run train --apply` / `bun run deploy:prod <sha>` | `done`, closed |

### Ticket status follows the code

Every ticket's status says where its code is, so nobody has to remember to move it. After the author sets `review`
(pull request open), `tk ship sync` moves it: `merged` when the pull request is on `main`, `beta` when the release log
says beta runs a sha that contains it, `done` with a closing comment (where and when it went live, the release tag)
when everything the pull request touches runs it. What "runs it" means depends on the files: the app
(`apps/mamoru-app/`, `packages/`, `bun.lock`) when production runs it and that release has stood 60 minutes without
a rollback (`~/.local/state/mamoru-app/releases.jsonl`, rollbacks included: a beta rollback moves tickets back to
`merged`); the operator (`apps/mamoru-operator/`, `packages/`, `bun.lock`) after `operator:deploy`
(`~/.local/state/mamoru-operator/deploys.jsonl`); release scripts, docs and tests at merge, since they run from
`main`. The engine and the lab runner have no deploy record: their tickets stay `merged` and are listed for a person
to close. It moves the tickets named on the pull request's `Ticket:`, `Closes` or `Fixes` line. `merge-pr.sh` and
`deploy:beta` ask it to run right away; it also runs every 15 minutes and once a day on the release machine. It never
moves a ticket in `doing`, `open` or `blocked` (work may remain) and never reopens a closed one; those it lists for a
person. A production rollback after a ticket closed is listed too: reopen it by hand, with a comment.

## Branches

- **`main`** is the trunk. Linear history, no merge commits, never force-pushed. A commit on `main` has
  passed CI and an independent review. It says nothing about what is deployed.
- **`beta`** is a pointer, not a place to work. It only ever moves forward to a commit that is already on
  `main`, and only the coordinator moves it. Nobody commits to it or opens a pull request against it.
- **Work branches** live for one pull request and are deleted at merge, with their worktree.

## Environments

| | Beta | Production |
|---|---|---|
| URL | https://beta.mamoru.lol | https://app.mamoru.lol |
| Worker | `mamoru-app-beta` | `mamoru-app` |
| Deploys | the tip of `origin/beta` | the sha that soaked on beta |
| D1 and operator | **shared with production: real funds** | |
| Accounts | its own: cookies and the passkey RP ID are scoped to the hostname | |

Beta is a canary, not a sandbox. A change that can lose or misstate money is proven on a fork and in tests
before it reaches beta, not on beta.

The operator and the engine Worker are not part of this path. They have one owner and their own procedure
(`AGENTS.md`, "Releases"; `ops/systemd/README.md`).

## Cutting a beta

When: after a merge that changes what a user sees or what the API answers, or a batch of them. Not on a
schedule, and not for a change that only touches the operator.

1. `git fetch origin` and choose the sha of `main` to release. Read the deploy notes of every pull request
   between `origin/beta` and that sha (`git log --oneline origin/beta..<sha>`).
2. Do what those notes ask first, in their order: D1 migration, secret, operator.
3. `git push origin <sha>:beta`. Git refuses this unless it is a fast-forward of `beta`. Once `beta` is
   protected, GitHub also refuses it until CI has finished green on that sha: after a merge, wait for the CI
   run on `main` (`gh run list -R ottodevs/mamoru --branch main --limit 1`).
4. `bun run deploy:beta`. It fetches `beta` and `main`, refuses a tip that is not a commit of `main`, builds
   from a clean snapshot of the tip, runs typecheck and tests, deploys and runs the smoke test. It writes
   the deploy to the release log and prints the rollback command. The soak is counted from that record.
5. Check that the sha it printed is the one you pushed.
6. Announce it in `#rep-partes` (team `captains`) as `@mamorusan`: the sha, the version id before and after, what changes for a
   user, what to try, what is known to be broken.

## Soak

For a release by hand, a sha is ready for production when all of this is true and written in the tracking thread
(the train's own rules are in "The release train"):

- It has been on beta for at least **2 hours** (Ot's decision, 22-oct-2026, to keep the pace to the Mumbai
  hackathon). A fix for an incident in production may go sooner, on Otto's word, and says so. For a risky
  release (funds, contract changes) the coordinator may ask for longer: `--min-soak-hours=24` stays available.
- Someone used the changed path on beta with a real passkey, and says what they did.
- No new error in the Worker logs of `mamoru-app-beta` that the change could explain.
- The deploy notes that apply to production (secrets, migrations) are done.

## The release train (since 3 Dec 2026, otto/mamoru#515)

The week (Otto's decision, 3 Dec 2026, after that day's rollback; noema `2026-12-03-ciclo-de-release-semanal`):

| Day | What happens |
|---|---|
| Monday | Sprint planning. Work starts. |
| Monday–Thursday | Merges to `main` go to beta continuously. Otto, Rowan and agents try beta and object to a piece that fails or regresses: `bun run train object <pr> --note "<what fails, where, who saw it>"`. |
| Thursday | **Freeze.** Objected or unapproved pieces are reverted on `main`, beta is cut, and the coordinator freezes what beta runs: `bun run train freeze <sha> --note "<who, what was reverted>"`, holding the lease (`bun run coord claim`) from the reverts to the freeze so the train does not cut newer merges in between. That sha is Friday's candidate; beta holds it, so what merges later waits for next week unless a new freeze takes it. UI needs Otto's and Rowan's OK on beta before the freeze. |
| Friday | **Production**, automatic: the train ships the candidate between 10:00 and 17:00 (Europe/Madrid; a deploy starts by 16:45) by the rules below, with no GO per version. Right before deploying it reads the freeze, the objections and the clock again. |

Nothing else reaches production. No freeze, no release that week (`bun run train freeze --cancel --note "…"` drops a
candidate). A GO for one change never ships the whole beta: a change that cannot wait for Friday is a hotfix (a bug
that hurts users), on its own branch from what production runs, by hand (below).

`bun run train` decides from these written rules and `--apply` does it. `mamoru-release-tick.timer` (`ops/systemd/`) runs `bun run queue --apply`
and then `bun run train --apply` every 10 minutes on the release machine; each claims the lease only when it is free,
under a per-run name, and every action is written on #83. A freeze, its cancellation and a withdrawal need the coordinator lease (`--as` or `MAMORU_COORD_AS`); anyone may object. An objection stops the candidate when its pull request is anywhere in what beta runs, production's part included. Freezes, objections and GOs are recorded on the release
machine (`~/.local/state/mamoru-app/{freeze,objections,go}.jsonl`) and each one is noted on #83.

- **Promote** the candidate, inside Friday's window, when:
  - beta runs the frozen sha, and no pull request in it has an open objection (withdraw one after its revert:
    `bun run train object <pr> --withdraw --note "reverted in #…"`);
  - it has soaked without interruption (the release log, as below): **2 h** when every file since production is T1,
    **6 h** otherwise. No person tries it on beta any more, so the soak is longer;
  - the beta smoke test passes right before, and the beta Worker's failed invocations during the soak are no worse
    than the 24 h before (Cloudflare analytics: requests seen, and at most 3 errors or a ratio within
    max(1%, 2× the earlier one); 500s the app returns itself are the smoke test's to catch);
  - it never failed in production;
  - Cloudflare runs the versions the release log says, on beta and on production (a release or rollback made
    elsewhere stops the train until a coordinator looks);
  - every commit since production belongs to a pull request merged into main;
  - nothing in it needs a GO (below).
  It runs `deploy:prod <sha> --auto-rollback`: a failed smoke test rolls the Worker back at once. Then it watches for
  10 minutes (three smoke tests, then the production Worker's errors since the deploy; an unreadable answer is a
  failure). On a failure it writes first in the release log that the release is not good, then rolls back and checks
  the live version, then closes the queue and says so on #83. A run that stops between the deploy and the end of the
  watch leaves a marker (`~/.local/state/mamoru-app/train-watch.json`) that stops the train until a coordinator has
  checked production and removed it. Last it tags and publishes the release.
- **GO needed** (`bun run train go <sha> --note "<what Otto said, where>" [--soak-hours=H]`, only when he said it), for a step no rule decides; it never moves the release out of the window:
  a change under `contracts/`, the Worker config (`apps/mamoru-app/wrangler.*`), or a pull request labelled
  `needs-go` (its author knows of a step someone does in production itself). A GO may ask a longer soak, never a
  shorter one. D1 is shared by beta and production, so a migration is already live when its
  beta is cut (by a coordinator) and needs no GO of its own. A GO is recorded on the release machine; anyone with a
  shell there can write one, so `train go` is run only on Otto's word, quoted in the note.
- **Cut beta** at main's tip when no candidate is waiting, main has app changes (the app, packages,
  dependencies; not tests or docs), CI finished green on that sha, every commit belongs to a pull request merged into
  main, there is no D1 migration in it (D1 is shared, so a coordinator applies it), and every pull request has deploy
  notes that ask for nothing: `None`, or `None` followed only by the template's clauses (`no migration, no secret, no
  operator restart. App only.`) and, last, `Soak on beta: yes` or `no`. Anything else, what to try on beta included, is
  read by a person: the train asks for a coordinator on #83 and the coordinator cuts that beta by hand, as below.
- **Stops** while the queue is closed (`bun run queue close`), and whenever the release log of the machine has no good
  production release to start from.

`bun run train` without `--apply` prints the state and what it would do. The sections below are the same steps by hand.

## Delivery metrics (since 3 Dec 2026, otto/mamoru#522)

`bun run metrics [--days=14] [--json]` measures each stage of every pull request merged in the window: opened → first verdict, first verdict → last APTO, last APTO → merge, merge → beta, merge → production, merge → the operator running it, and opened → live. It prints p50, p90 and max per stage with the three slowest pull requests, then lists what is merged but not live yet and what it waits for. The sources are GitHub (pull requests and their verdict comments), the release log and the operator deploy log on the release host.

A stage is measured only when its record exists. A review that is not posted as a verdict comment is a review the metrics cannot see; `bun run verdict` posts one in the format they read. Whether a change needs production or an operator redeploy comes from the files it touches and the workspace packages each deployable depends on.

## Operator replay (otto/mamoru#523)

`bun run operator:replay <40-char sha> [--unit mamoru-operator|mamoru-operator-monad] [--hours N]` (N: 24) gives the
candidate build's `decide` the very inputs the live operator decided on and compares the decisions. The live operator
writes, for each review that reached a decision, the observation, the policy (by hash, in `replay-policies.log`) and
the decision to `replay.log` in its state dir (`apps/mamoru-operator/src/replay-log.ts`; 64 MB with one older file,
`.log`, so the standby push and the shadow's copy leave it out; failed writes are counted on /metrics
`replayLogErrors` and never break a review). The runner checks out the sha in its own detached worktree and runs only
its `decide` in a separate process (`scripts/release/replay-worker.ts`); the live state dir is only read.

`decide` is pure, so the comparison needs no pairing in time and no exclusion after live ops: kind, reason, code and
proposal key must be the same for every recorded input (the premise hash is not compared).
- **agree**: at least 30 recorded inputs in the window, all decided the same.
- **diverge**: any input decided otherwise, or one the candidate's `decide` threw on; up to 20 are listed. A build that
  means to change decisions diverges by design: the list is what a reviewer reads.
- **insufficient**: under 30 inputs.

The verdict is kept in `~/.local/state/mamoru-operator/replay/<unit>-<sha>.json`, with one line on #83. A unit whose
live build is from before the replay log has no `replay.log` and is refused. The replay tests the decisions only; the
shadow below still shows whether the build boots, observes and reviews without errors. The shadow's own comparison
pairs reviews made at different moments: the 4 Dec 2026 Base runs came out 94 % the same with every difference a
review minutes apart around a live op, and the shadow's engines keep the account they started with (the live state it
follows reaches only what reads the state file afresh).

## Operator shadow runs (phase 1, otto/mamoru#523)

Most merged pull requests need an operator redeploy, and only a coordinator may do one. A shadow run measures, before
that, whether a build of `main` decides what the running operator decides:

```sh
bun run operator:shadow <40-char sha> [--unit mamoru-operator|mamoru-operator-monad] [--minutes N] [--dry-run]
```

The sha must be a commit of `origin/main` signed by an allowed key, as for `operator:deploy`, and carry this shadow mode
(`apps/mamoru-operator/src/shadow.ts` and `SHADOW_BOOT_MARKER` v2 in `boot.ts`): an older build would ignore
`MAMORU_OPERATOR_SHADOW`. The run takes no lease:
it moves nothing live. It checks the sha out in its own detached worktree (`~/.local/share/mamoru-operator-shadow/<sha>`),
copies the live unit's state dir into `~/.local/state/mamoru-operator-shadow/<unit>-<sha12>/` (only reading the live one,
only a copy no write changed while it was taken, and never `relayer.key`), and starts the build as the transient unit
`mamoru-operator-shadow-<unit>-<sha7>` with `MAMORU_OPERATOR_SHADOW=1`, on port 18797 (Base) or 18798 (Monad), checked free before it starts, loopback
only, with `RuntimeMaxSec` so systemd stops it even if the runner dies. The process gets `MAMORU_LIVE=0` and an empty
`MAMORU_CHAIN_WRITES`; the live unit's values travel as `MAMORU_SHADOW_LIVE` and `MAMORU_SHADOW_CHAIN_WRITES`, which only a
shadow build reads, and the live relayer's address (from its `/health`, never its key) as
`MAMORU_SHADOW_RELAYER_ADDRESS`, whose balance the shadow's engines read. The shadow makes its own relayer key, never
funded. One shadow per unit at a time. `--dry-run`
prints the plan and stops. The run lasts 45 min on Base and 90 min on Monad by default: Monad reviews every 5 min, so
45 min gives each engine about 8 pairs (about 40 with the 5 engines of 3 Dec 2026, under 30 with three engines or a
few reviews left out after live ops).

What a shadow does: it reads the chain, the engine settings and the peer operators, and its engines observe and decide
on every review as the live ones do. What it never does: send or sign a transaction or a userOp (every relayer, the
Ethereum bundler client and every RPC proxy refuse each on their own, and boot exits if a relayer lacks the refusal),
fire or settle an owner op or an armed approval, run the bridge, return-home, reserve refill, remote provisioning or
snapshot loops, answer a POST route, write the env file, or page anyone (`[alert]` becomes `[shadow-alert]`). It refuses
to boot unless `MAMORU_OPERATOR_STATE_DIR` is set to a real directory under `~/.local/state/mamoru-operator-shadow/`
with no symlink and no `relayer.key` in it, `MAMORU_LIVE=0`, `MAMORU_CHAIN_WRITES` empty, and a port other than
8787/8788. The live operator only reads and writes what it
always did, plus its decision log.

Every operator, live or shadow, appends one JSON line per review that reached a decision to `decisions.log` in its
state dir (`decisions.1.log` past 20 MB): the decision (kind, reason, the proposal's kind and pool), the block, the review
period and `inputHash`, a hash of decide's input (the observation without its block number and hash, plus the policy
hash; the block timestamp stays in because decide reads it, so two reviews share an input hash only at the same moment
of the chain). The runner compares both logs over the window the shadow ran and writes the verdict to
`~/.local/state/mamoru-operator/shadow/<unit>-<sha>.json` and one line on #83:

- Each live review is paired with the nearest shadow review of the same account and chain within 30 s, or within one
  review period when that is longer (15 min per account on Base, 5 min on Monad), one to one, as many pairs as possible
  in time order and then the least total distance (each shadow review pairs once), and the
  pair compares kind, reason and proposal. Pairs that differ
  are listed with both lines. Reviews at the very same block are counted too, as information only.
- A live and a shadow review with the same `inputHash` and another decision is a divergence on its own, counted over the
  whole window (reviews left out after a live op included): decide is pure.
- The shadow (boot v3) takes the live `accounts.json` as its whole state every 5 s (read only; it refuses to boot when it
  cannot read it), so it decides on what the live operator has done since the copy. What the new build itself writes
  into its state lasts one tick and is not compared: the run checks decisions on the live state, not the build's state
  writes. Other live files (guard reads, pool stats, engine settings) stay on the copy. Before v3 the shadow ran on a
  one-time copy and the first Base run (3 Dec 2026) came out insufficient on it.
- Reviews of an account after the live log shows a proposal that opened an op are left out on both sides and counted
  apart (`excludedAfterLiveOp`): 2 min on Base (the op in flight reaches the shadow within seconds; the 2 min cover the
  send landing while the two read blocks apart), 6 min on Monad (each side reads whether an op landed from its own 5 min
  snapshot loop).
- The verdict keeps `follow` (/metrics `shadowFollow`). A live state file the new build read and could not parse is
  **diverge** (that build would not load its own state on a restart). A shadow that did not say how it followed, could
  not read the live state at the end, last took it more than 30 s before the end, or went more than 60 s without a good
  take anywhere in the run cannot say **agree**: insufficient.
- **agree**: at least 30 pairs covering at least 80 % of the live reviews not left out, at least 97 % of the pairs the
  same, no same-input divergence, shadow engine errors (reviews that threw or failed to observe) at most 10 % of its
  reviews, and every proposal that would have opened an op matched by one of the same kind and pool on the other side
  within 90 s, or just under one review period when that is longer (each side reviews an account on its own phase),
  one to one. The period is the live log's, capped at 15 min: the build under test never sets its own tolerance. The shadow's
  decision log is kept beside the verdict (`<unit>-<sha>.decisions.log`).
- **diverge**: a same-input divergence or shadow errors over 10 % of its reviews (either one whatever else is seen),
  under 97 % the same, or a proposal on one side only.
- **insufficient**: under 30 pairs, or under 80 % of the live reviews paired. The live operator must run a build with
  the decision log (from #523 on) for any review to pair.

The shadow's worktree and its state copy (which holds the accounts' session keys) are removed at the end, on SIGINT or
SIGTERM of the runner, by the unit's own `ExecStopPost` (its literal path), and by the sweep at the start of the next
run, which deletes every shadow state dir whose unit no longer runs. Phase 2, a redeploy decided by the verdict, is not built:
today a verdict informs the coordinator and nothing else.

## Releasing to production by hand

When the train asks for a coordinator, or in an incident.

Only the frozen candidate, inside the week's rules, or a hotfix (a bug that hurts users, Otto told). `deploy:prod` checks its own rules below, not the freeze, the objections or the window: the coordinator does. The train's
rules above hold for a release by hand too. Write it in the tracking thread.

A hotfix goes on its own branch from what production runs, never as all of beta. `deploy:prod` only ships the tip of
beta on `main` today, so until it can ship a hotfix branch a coordinator does it with Otto, step by step in the thread.

1. `bun run deploy:prod <sha>`. The script holds the rules, and refuses if any is not met:
   - the sha is written in full, all 40 characters; a branch, a tag, `HEAD` or a short sha is refused,
     and so is any second word on the command line;
   - it must be the tip of `origin/beta`, so it is what is running on beta;
   - it must be a commit of `origin/main`;
   - it must carry every hotfix production runs (the hotfix records of the release log since the last release
     that was not one): each hotfix pull request's merge commit is in the sha, or it would undo the fix. A
     hotfix it cannot check on GitHub or in git is a refusal too (otto/mamoru#538). There is no flag past it: a
     hotfix is merged into main before it ships, so beta is cut again at a main that has it;
   - by the release log, beta must have been running it without interruption for at least 2 hours: the
     latest beta deploy is this sha with a passing smoke test, and no other commit and no failed smoke
     test since the run began. Putting another commit on beta and coming back starts the soak again.
   `main` may be ahead: commits merged after the beta was cut are not in the release, and the script says so.
2. Longer soak, at the coordinator's judgement: `--min-soak-hours=24`. Under two hours is a hotfix and needs
   the reason, which goes into the release log: `--min-soak-hours=0.5 --hotfix="withdrawals answer 500"`.
3. The script ends by printing the two commands that tag and publish the release (`app-YYYY.MM.DD.N`, the
   next free `N` of the day). Run them, writing the one line that says what changes for a user. Check the
   tag push succeeded before `gh release create`: `--verify-tag` refuses to invent a missing tag.
4. Announce in `#rep-partes` with the link to the release.
5. Nothing to do for the tickets: they close on their own once the release has stood an hour ("Ticket status follows
   the code"). A rollback in that hour keeps them open.

The soak is read from the release log of the machine that ran `deploy:beta`
(`~/.local/state/mamoru-app/releases.jsonl`). Releases are cut from one machine; a beta deployed from
another one does not count here, and the script will say there is no record.
A rollback of beta done by hand with `wrangler rollback` is not in the log. After one, deploy the sha
again with `bun run deploy:beta` so the log says what beta runs; the soak starts from there.

## Rolling back

A Worker rollback takes seconds. It puts back the previous Worker code and nothing else: D1, secrets and
the operator stay as they are.

```sh
cd apps/mamoru-app
bunx wrangler deployments list --env beta        # or without --env for production
bunx wrangler rollback --env beta <version id>   # production: no --env
```

When a deploy script printed a rollback command, use that one as printed: it is the same call with the
path and the environment filled in.

Where the version id comes from: each `deploy:beta` and `deploy:prod` that reaches the deploy step appends a
line to `~/.local/state/mamoru-app/releases.jsonl` on the machine that ran it, with `env`, `sha`,
`versionId`, `previousVersionId` and `smokeOk`. `previousVersionId` is what to roll back to, and the script
prints the full command. A run that fails before or during `wrangler deploy` writes nothing and prints what
wrangler said: check `wrangler deployments list` to see whether a new version went live.

Rules:

- Roll back first, find the cause after. Say so in the tracking thread.
- A D1 migration is additive only, which is what lets the previous Worker run against the new schema. It is
  a reason to expect that, not a proof: the deploy notes of a pull request with a migration say that the
  previous Worker was run against the new schema.
- After a rollback `beta` or the last tag no longer says what is deployed. Fix forward with a new pull
  request; do not move a branch backwards.

## Hotfix

The same path, shorter: a pull request against `main`, CI, one independent review, merge, beta, production.
What changes is the soak, which Otto can cut to the time it takes to try the fix on beta. There is no
branch that skips `main` and no deploy from a working tree.

## What CI checks, and what it does not

`.github/workflows/ci.yml` runs `bun run release:check` on each pull request and on each push to `main`
and `beta`: typecheck, the tests under `packages`, `apps` and `scripts/release` that need nothing but the
checkout, and the production build of the app.

CI also runs `e2e-monad-fork` offline on anvil from the committed Monad prestate, and a unit test checks that
prestate has code for every registry contract it needs. It does not run what needs a live chain or a browser:
the fork scenarios (`bun run scenarios`), the other operator end-to-end scripts, Playwright, and the suites
that skip themselves without `RPC_URL` and Anvil (the live owner path in `packages/account/live`). A pull
request that touches the operator, the account packages or the policy says in its body which of those were
run by hand.

### The operator e2e (since 4 Nov 2026)

On 4 Nov, 13 of the 15 `apps/mamoru-operator/test/e2e-*.ts` were found broken on main, some for 12 days:
the auth cutoff (#140), the v1 policy removal (#251) and the convert finality (#285/#309) were each reviewed
and each broke e2e nobody ran. Two things keep that from happening again:

- **Nightly.** `mamoru-e2e-nightly.timer` on lady (repo `mamoru-ops-report`, `src/e2e-nightly.ts`) runs
  `bun run e2e:all` on origin/main at 03:30 with the operator's keyed RPCs. It posts to #mamoru-ops when the
  set of failing scripts changes and when main is green again; `mamoru-e2e-stale.timer` posts once a day
  while no green run exists for 48 h. Runs are in `~/.local/state/mamoru-ops-report/e2e-nightly.jsonl`.
- **Merge rule (smoke set since 30 Nov, otto/mamoru#477).** A pull request that changes operator auth, policy ids,
  finality or a public route runs `cd apps/mamoru-operator && bun run e2e:smoke` on its branch (`--policy` added
  when it touches policy ids or the registry) and pastes the table, down to the `smoke N/M passed` line, in its
  body, with every script passing (a plain `N/M passed` from `e2e:all` does not count). `scripts/merge-pr.sh` refuses it otherwise (`scripts/release/lib/e2e-rule.ts`
  says which files and lines count and which set). The smoke set (`apps/mamoru-operator/test/e2e-sets.ts`) is the
  scripts green on main night after night: about 10 minutes, two at a time on their own forks, instead of the 2 h of
  the full suite that one PR at a time held. Scripts failing on main for an outside reason are quarantined there,
  each with its ticket: they keep running in the nightly and leave quarantine after three green nights.
  `MAMORU_E2E_WAIVED="<pr>: <why>"` merges that one pull request anyway and posts the reason on it first; a smoke
  script that already fails on main is a reason, a slow run is not.

### Merge queue and automerge (since 3 Dec 2026, otto/mamoru#506, #514)

In November the p90 wait between the last APTO and the merge was 20 h: a reviewed pull request waited for a session
holding the lease. Every pull request with an APTO on its current head is in one queue; `bun run queue` prints it in
merge order:

- **Order:** priority label (`hotfix` > `p0` > `p1` > `p2`, the default > `p3`), then the oldest APTO, then the lowest
  number. Reordering is a label on GitHub; a hotfix goes to the front. A push after the APTO takes a pull request out
  until `review:pr` runs again on the new head. Labels only order: every session acts as the same GitHub account, so a
  label never lets anything through.
- **Tiers** (`scripts/release/lib/risk-tier.ts`): T1 is prose (Markdown in `docs/`, `specs/`, `evidence/`, no AGENTS,
  CLAUDE, GEMINI or SKILL file) and operator unit tests; T3 is everything else, and any path no rule names. A read-only
  tier for the app API was tried and dropped: a route file gets the Worker's bindings and secrets whatever it imports,
  ENS and pool answers can feed what a user signs, and it would have covered none of the last 120 pull requests.
- **AUTO:** T1, deploy notes exactly `None`, not a draft, no `WIP` title, no `hold` label, the APTO posted by the
  repository owner on the full head sha. `bun run queue --apply` claims the lease under a per-run name
  (`timer-automerge-…`) only when it is free and merges those from the front of the queue through `scripts/merge-pr.sh`
  (rebase, overlap check, signatures, e2e rule, CI). It stops at a `hotfix` or `p0` that waits for a coordinator, so
  nothing lands on main under it. At most 8 in 24 hours, counted on GitHub (label `automerged`), so every machine shares
  the cap. Each pull request is read again right before its merge and once more right before main is pushed, so a
  `hold` label, a push or a closed queue stops it.
- **Coordinator:** everything else. The listing names the next one (`next for a coordinator: #N`); the coordinator
  merges in queue order unless the deploy notes order it otherwise.
- **Closing the queue** (an incident, a release that must go alone): `bun run queue close --reason "<why>"`; nothing
  merges on its own and the release train stops. `bun run queue open` reopens it. It is the repository variable
  `MAMORU_TREE_CLOSED`, so every machine reads the same state, each change is written on #83, and only a 404 for the variable,
  after the variables endpoint answered, reads as open: any other failure stops the run.

Of the 120 pull requests merged before 3 Dec, 2 were T1; 57 asked for an operator redeploy. Widening the tiers is a
decision recorded on #83 in `scripts/release/lib/risk-tier.ts`.

## Repository settings

Applied by the coordinator; the rules above assume them.

- `main` and `beta` protected: the CI check required, linear history required, no force push, no deletion.
- Merges: `scripts/merge-pr.sh <pr>`, never the GitHub button. The button's "Rebase and merge" rewrites each
  commit and cannot sign it, so main showed unverified commits. The script rebases locally (commit.gpgsign
  re-signs), waits for CI on that sha and fast-forwards main; GitHub marks the pull request merged.
- Signed commits required on `main` and `beta` (`required_signatures`), so an unsigned push or the button is refused.
- Branches are deleted automatically when their pull request merges.

```sh
gh api -X PATCH repos/ottodevs/mamoru -F allow_squash_merge=false -F allow_merge_commit=false \
  -F allow_rebase_merge=true -F delete_branch_on_merge=true
for b in main beta; do
  gh api -X PUT repos/ottodevs/mamoru/branches/$b/protection --input - <<'JSON'
{ "required_status_checks": { "strict": false, "contexts": ["check"] },
  "enforce_admins": false, "required_pull_request_reviews": null, "restrictions": null,
  "required_linear_history": true, "allow_force_pushes": false, "allow_deletions": false }
JSON
  gh api -X POST repos/ottodevs/mamoru/branches/$b/protection/required_signatures
done
```

What these settings do and do not do:

- `enforce_admins` is off, so an administrator can still act in an incident; the tracking thread is where
  that is accounted for. A coordinator who is not an administrator can push a sha to `beta` only once CI
  has passed on it, which every sha of `main` has.
- They do not enforce who the coordinator is or that an independent review happened. Those stay rules of
  `AGENTS.md`, checked by people.
