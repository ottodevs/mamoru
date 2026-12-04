#!/usr/bin/env bun
// `bun run review:pr <number> [--model auto|gpt-6-sol|gpt-6-astra] [--focus "<what to look at>"]`
// The independent review of a pull request on the Codex seat, one at a time across every session on lady. Waits its
// turn on a lock (and for any other `codex exec` already running), takes the diff from GitHub (`gh pr diff`, so it is
// the PR and nothing else, whatever the local refs say), checks out the PR head read-only for the reviewer, picks the
// model by the seat's quota (model-plane) alternating Sol and Astra, posts the verdict on the PR and exits 0 on APTO,
// 2 on NO-GO, 1 when no review ran. Any session may run it: it needs no coordinator lease.
import { $ } from 'bun'
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
// Files this script writes go to a private directory of its own (mkdtemp, mode 0700), created exclusively: never
// inside the PR checkout, whose contents the PR author controls, and never at a guessable /tmp path.
const EXCL = { flag: 'wx', mode: 0o600 } as const
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { finalMessage, parseVerdict, pickModel, readSettledPr, reviewPrompt } from './lib/review.ts'
import { REVIEW_LOCK, underFlock } from './lib/lease.ts'

const HOME = process.env.HOME!
const root = new URL('../../', import.meta.url).pathname
const REPO = 'ottodevs/mamoru'
const state = `${HOME}/.local/state/mamoru-review`
const argv = process.argv.slice(2)
const number = Number(argv.find((a) => /^\d+$/.test(a)))
const opt = (name: string, dflt: string) => {
  const i = argv.indexOf(`--${name}`)
  return i >= 0 ? (argv[i + 1] ?? dflt) : dflt
}
function stop(why: string): never {
  // On both streams: `git push && bun run review:pr <n>` in one terminal line may show only one of them.
  console.log(`review:pr: ${why}`)
  console.error(`review:pr: ${why}`)
  process.exit(1)
}
if (!Number.isInteger(number) || number <= 0) stop('usage: bun run review:pr <number> [--model auto|gpt-6-sol|gpt-6-astra] [--focus "..."]')
mkdirSync(state, { recursive: true })

async function codexRunning(): Promise<boolean> {
  return (await $`pgrep -f ${'^(timeout [0-9]+ )?codex exec'}`.quiet().nothrow()).exitCode === 0
}

/** A `codex exec` started outside this tool (by hand, or another flow) also has the seat: wait it out. */
async function waitForOtherCodex(): Promise<void> {
  for (let announced = false; await codexRunning(); announced = true) {
    if (!announced) console.log('waiting for a codex exec started outside review:pr…')
    await Bun.sleep(20_000)
  }
}

async function seatRemaining(): Promise<number | null> {
  try {
    const r = await fetch('http://127.0.0.1:3500/v1/quotas', { signal: AbortSignal.timeout(5_000) })
    const rows = (await r.json()) as { connectionName?: string; latestQuota?: { remaining?: number } }[]
    const seat = rows.find((x) => x.connectionName === (process.env.MAMORU_CODEX_CONNECTION ?? 'chatgpt-ottodevs'))
    return typeof seat?.latestQuota?.remaining === 'number' ? seat.latestQuota.remaining : null
  } catch {
    return null
  }
}

// One review at a time across every session: queued on a kernel lock, released when this process ends.
underFlock(REVIEW_LOCK, { wait: true, busy: 'review queue busy' })
await waitForOtherCodex()
const lastFile = `${state}/last-model`
const last = (() => {
  try {
    return readFileSync(lastFile, 'utf8').trim()
  } catch {
    return null
  }
})()
const picked = pickModel(opt('model', 'auto'), last, await seatRemaining())
if ('error' in picked) stop(picked.error)
const model = picked.model

type Pr = { title: string; body: string; headRefOid: string; baseRefName: string; state: string; comments: { body: string }[] }
// The diff and the checkout must be the same revision: a push in between would review one against the other. Right
// after a push GitHub's head lags a few seconds, so a moved head is read again before it is an error (otto/mamoru#509).
const settled = await readSettledPr<Pr>({
  view: async () => JSON.parse(await $`gh pr view ${number} -R ${REPO} --json title,body,headRefOid,baseRefName,state,comments`.quiet().text()) as Pr,
  // The diff of that exact head (what `gh pr diff` shows: base...head from their merge base), asked for by sha so it
  // cannot be another revision than the one checked out below, whatever GitHub's PR views lag.
  diff: (p) => $`gh api ${`repos/${REPO}/compare/${p.baseRefName}...${p.headRefOid}`} -H ${'Accept: application/vnd.github.diff'}`.quiet().text(),
  head: () => $`gh pr view ${number} -R ${REPO} --json headRefOid -q .headRefOid`.quiet().text(),
  sleep: (ms) => Bun.sleep(ms),
  log: (line) => console.log(`review:pr #${number}: ${line}`),
})
if ('error' in settled) stop(`PR #${number}: ${settled.error}`)
const { pr, diff } = settled
if (pr.state !== 'OPEN') stop(`PR #${number} is ${pr.state}`)
const previous = pr.comments.map((c) => c.body).filter((b) => /independent review|VERDICT|APTO|NO-GO/i.test(b)).slice(-2).map((b) => b.slice(0, 12_000))

const work = mkdtempSync(join(tmpdir(), `review-${number}-`))
const dir = join(work, 'checkout')
await $`git -C ${root} fetch -q origin ${pr.headRefOid}`.quiet().nothrow()
await $`git -C ${root} worktree add -q --detach ${dir} ${pr.headRefOid}`
const promptFile = join(work, 'prompt.txt')
writeFileSync(promptFile, reviewPrompt({ number, title: pr.title, body: pr.body, diff, focus: opt('focus', ''), previous }), EXCL)
writeFileSync(lastFile, model)

console.log(`== review:pr #${number} at ${pr.headRefOid.slice(0, 7)} with ${model} ==`)
const run = await $`timeout 1800 codex exec -m ${model} -c model_reasoning_effort=high -s read-only -C ${dir} - < ${promptFile}`.quiet().nothrow()
const out = `${run.stdout.toString()}\n${run.stderr.toString()}`
await $`git -C ${root} worktree remove --force ${dir}`.quiet().nothrow()

const message = finalMessage(run.stdout.toString() || out)
const verdict = parseVerdict(message)
writeFileSync(join(work, 'codex-output.txt'), out, EXCL)
if (!verdict) stop(`no verdict line from ${model} (exit ${run.exitCode}): nothing posted; output kept in ${join(work, 'codex-output.txt')}`)

const comment = `**Independent review: ${verdict}** (Codex \`${model}\`, at \`${pr.headRefOid}\`, via \`bun run review:pr\`). Advisory: the coordinator reads the findings and decides the merge.\n\n${message.slice(0, 60_000)}`
const file = join(work, 'comment.md')
writeFileSync(file, comment, EXCL)
await $`gh pr comment ${number} -R ${REPO} -F ${file}`.quiet()
console.log(`${verdict}: posted on #${number}`)
process.exit(verdict === 'APTO' ? 0 : 2)
