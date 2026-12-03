// Posts a review verdict on a pull request in the one format the delivery metrics read (lib/metrics.ts, #522), for
// reviews that do not go through `bun run review:pr` (the peer gate, a single merge gate). `--sha` is the commit the
// reviewers saw; the verdict is refused when the pull request's head is another one, so an APTO never lands on a commit
// pushed after the review. It never makes a pull request eligible for the automerge: that reads only review:pr's own
// format, and `--via` cannot reproduce it (no backticks, no "review:pr").
// Usage: bun run verdict <pr> APTO|NO-GO --sha <40-char reviewed sha> --via "<who reviewed>" [--round N] [--note "<one line>"]
const repo = 'ottodevs/mamoru'
const [prArg, verdict] = process.argv.slice(2)
const flag = (name: string) => {
  const i = process.argv.indexOf(`--${name}`)
  return i > 0 ? process.argv[i + 1] : undefined
}
const via = flag('via')
const reviewed = flag('sha')
const round = flag('round')
const note = flag('note')
if (!prArg || !/^\d+$/.test(prArg) || (verdict !== 'APTO' && verdict !== 'NO-GO') || !via || !reviewed) {
  console.error('usage: bun run verdict <pr> APTO|NO-GO --sha <40-char reviewed sha> --via "<who reviewed>" [--round N] [--note "<one line>"]')
  process.exit(2)
}
if (!/^[0-9a-f]{40}$/.test(reviewed)) throw new Error(`--sha wants the full 40-character sha the reviewers saw, got ${reviewed}`)
if (!/^[\w .,+:/()-]{1,120}$/.test(via) || /review:pr/i.test(via)) throw new Error('--via is plain text (letters, digits, spaces, . , + : / ( ) -), at most 120 characters, and never names review:pr')
if (note !== undefined && /[\r\n]/.test(note)) throw new Error('--note is one line')
if (round !== undefined && !/^\d+$/.test(round)) throw new Error(`--round wants a number, got ${round}`)
const view = Bun.spawnSync(['gh', 'pr', 'view', prArg, '-R', repo, '--json', 'headRefOid,state', '-q', '"\\(.headRefOid) \\(.state)"'], { stdout: 'pipe', stderr: 'pipe' })
if (view.exitCode !== 0) throw new Error(`gh pr view failed: ${view.stderr.toString().trim()}`)
const [sha, state] = view.stdout.toString().trim().split(' ')
if (!sha || !/^[0-9a-f]{40}$/.test(sha)) throw new Error(`unexpected head sha: ${sha}`)
if (state !== 'OPEN') throw new Error(`#${prArg} is ${state}`)
if (sha !== reviewed) throw new Error(`#${prArg} head is ${sha.slice(0, 12)}, the review saw ${reviewed.slice(0, 12)}: review the new head, then post`)
const body = `**Independent review: ${verdict}** (${via}) at \`${sha}\`${round ? `, round ${round}` : ''}.${note ? `\n\n${note}` : ''}`
const post = Bun.spawnSync(['gh', 'pr', 'comment', prArg, '-R', repo, '--body', body], { stdout: 'pipe', stderr: 'pipe' })
if (post.exitCode !== 0) throw new Error(`gh pr comment failed: ${post.stderr.toString().trim()}`)
console.log(post.stdout.toString().trim())
