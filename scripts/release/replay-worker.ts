#!/usr/bin/env bun
// otto/mamoru#523, replay: run by operator-replay.ts with the candidate build's worktree as cwd, never by hand.
// `bun scripts/release/replay-worker.ts <candidate root> <live state dir> <from ms> <to ms>`: reads the live operator's
// replay log (only reads it), gives each recorded input in [from, to] to the candidate's `decide`, and prints the
// comparison as one JSON object on stdout. `decide` and `proposalKey` come from the candidate's own sources, so they run
// on the candidate's dependencies; this file and lib/replay.ts come from the runner.
import { readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { compareReplay, parseReplayLog, parseReplayPolicies, type Replayed } from './lib/replay.ts'

const [candidate, stateDir, fromArg, toArg] = process.argv.slice(2)
if (!candidate || !stateDir || !fromArg || !toArg) {
  console.error('usage: replay-worker.ts <candidate root> <live state dir> <from ms> <to ms>')
  process.exit(2)
}
const from = Number(fromArg)
const to = Number(toArg)
const read = (f: string) => {
  try {
    return readFileSync(join(stateDir, f), 'utf8')
  } catch {
    return null
  }
}
type DecideMod = { decide: (obs: unknown, policy: unknown, backoff?: { blocked: ReadonlySet<string> }) => { kind: string; reason: string; code: string; proposal?: unknown } }
type KeyMod = { proposalKey: (p: unknown) => string }
const { decide } = (await import(join(candidate, 'packages/decide/src/index.ts'))) as DecideMod
const { proposalKey } = (await import(join(candidate, 'packages/scenarios/driver/engine.ts'))) as KeyMod

// The two log files as one snapshot: their inodes, sizes and mtimes the same before and after reading both, so a
// rotation in between (current renamed over the older one) is seen and the read taken again.
const sig = () =>
  ['replay.1.log', 'replay.log']
    .map((f) => {
      try {
        const st = statSync(join(stateDir, f))
        return `${f}:${st.ino}:${st.size}:${st.mtimeMs}`
      } catch {
        return `${f}:none`
      }
    })
    .join(' ')
let texts: (string | null)[] | null = null
for (let attempt = 0; attempt < 10 && texts === null; attempt++) {
  const before = sig()
  const got = ['replay.1.log', 'replay.log'].map(read)
  if (sig() === before) texts = got
}
if (texts === null) {
  console.error('the replay log kept changing while it was read (10 tries)')
  process.exit(3)
}
// Policies after the logs: each policy is written before the first line that names it, so every line read has its policy.
const policies = new Map([...parseReplayPolicies(read('replay-policies.1.log') ?? ''), ...parseReplayPolicies(read('replay-policies.log') ?? '')])
let bad = 0
let found = false
const records = []
for (const text of texts) {
  if (text === null) continue
  found = true
  const p = parseReplayLog(text)
  bad += p.bad
  records.push(...p.records.filter((r) => Date.parse(r.at) >= from && Date.parse(r.at) <= to))
}
let noPolicy = 0
const results: Replayed[] = []
for (const record of records) {
  const policy = policies.get(record.policyHash)
  if (!policy) {
    noPolicy++
    continue
  }
  try {
    // otto/mamoru#569 (spec 016): the keys the live review stepped over, so the same choice is asked of the candidate.
    const d = decide(record.obs, policy, Array.isArray(record.blocked) && record.blocked.length ? { blocked: new Set(record.blocked.filter((k) => typeof k === 'string')) } : undefined)
    results.push({ record, got: { kind: d.kind, reason: d.reason, code: d.code, proposal: d.proposal ? proposalKey(d.proposal) : null } })
  } catch (e) {
    results.push({ record, got: { error: String(e instanceof Error ? e.message : e).slice(0, 300) } })
  }
}
const cmp = compareReplay(results, { from, to, noPolicy, bad })
process.stdout.write(`${JSON.stringify({ found, ...cmp }, (_k, v) => (typeof v === 'bigint' ? v.toString() : v))}\n`)
