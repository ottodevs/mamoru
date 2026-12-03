// Posts a review verdict on a pull request in the one format the delivery metrics read (lib/metrics.ts, #522), for
// reviews that do not go through `bun run review:pr` (the peer gate, a single merge gate). The head sha is read from
// GitHub, never typed. It does not make a pull request eligible for the automerge: that reads review:pr's own format.
// Usage: bun run verdict <pr> APTO|NO-GO --via "<who reviewed>" [--round N] [--note "<one line>"]
const repo = 'ottodevs/mamoru'
const [prArg, verdict] = process.argv.slice(2)
const flag = (name: string) => {
  const i = process.argv.indexOf(`--${name}`)
  return i > 0 ? process.argv[i + 1] : undefined
}
const via = flag('via')
const round = flag('round')
const note = flag('note')
if (!prArg || !/^\d+$/.test(prArg) || (verdict !== 'APTO' && verdict !== 'NO-GO') || !via) {
  console.error('usage: bun run verdict <pr> APTO|NO-GO --via "<who reviewed>" [--round N] [--note "<one line>"]')
  process.exit(2)
}
if (round !== undefined && !/^\d+$/.test(round)) throw new Error(`--round wants a number, got ${round}`)
const view = Bun.spawnSync(['gh', 'pr', 'view', prArg, '-R', repo, '--json', 'headRefOid,state', '-q', '"\\(.headRefOid) \\(.state)"'], { stdout: 'pipe', stderr: 'pipe' })
if (view.exitCode !== 0) throw new Error(`gh pr view failed: ${view.stderr.toString().trim()}`)
const [sha, state] = view.stdout.toString().trim().split(' ')
if (!sha || !/^[0-9a-f]{40}$/.test(sha)) throw new Error(`unexpected head sha: ${sha}`)
if (state !== 'OPEN') throw new Error(`#${prArg} is ${state}`)
const body = `**Independent review: ${verdict}** (${via}) at \`${sha}\`${round ? `, round ${round}` : ''}.${note ? `\n\n${note}` : ''}`
const post = Bun.spawnSync(['gh', 'pr', 'comment', prArg, '-R', repo, '--body', body], { stdout: 'pipe', stderr: 'pipe' })
if (post.exitCode !== 0) throw new Error(`gh pr comment failed: ${post.stderr.toString().trim()}`)
console.log(post.stdout.toString().trim())
