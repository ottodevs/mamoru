#!/usr/bin/env bun
// `bun packages/scenarios/driver/backoff-replay.ts <state dir> [--every N]` — otto/mamoru#569, spec 016 T-REPLAY. Reads a live
// operator's replay log (the observation and policy each review gave `decide`, replay-log.ts) and, for each line (or
// every Nth), checks on real states what the backoff inside the choice promises:
//   I7  with nothing blocked, the decision is the one the live operator logged (when its build decided the same way);
//   I3  blocking the chosen key and deciding again gives another candidate, never a blocked one, until a hold; no key
//       comes back in that chain;
//   OBK-G3 an exclusive mode (release, chain exit) never offers a candidate of another origin.
// Prints a summary per origin and class. Accounts are never named: only counts leave this script.
import { createReadStream, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { classOf, decide, releaseOf, type Decision, type Observation, type Origin } from '@mamoru/decide'
import type { PolicyVersion } from '@mamoru/policy'

/** apps/mamoru-operator/src/replay-log.ts: one review's input, bigints as `{"$big": "…"}`. */
type ReplayLine = { account: string; policyHash: string; decision: { premiseHash: string }; obs: Observation }
type ReplayPolicyLine = { policyHash: string; policy: PolicyVersion }
function replayReviver(_k: string, v: unknown): unknown {
  if (v && typeof v === 'object' && !Array.isArray(v)) {
    const o = v as Record<string, unknown>
    if (typeof o.$big === 'string' && Object.keys(o).length === 1) return BigInt(o.$big)
  }
  return v
}

/**
 * The exclusive mode of an observation, read from the observation and the policy, not from a decision: an open release
 * (beyond the dust a release ignores), or a chain being left. A depeg exit outranks both (the existing rule of #278,
 * #427); a release whose missing amount is dust and nothing free is no release in effect (release/index.ts).
 */
function modeOf(obs: Observation, policy: PolicyVersion): Origin | null {
  if (obs.release && obs.release.amount > 0n) return 'release'
  if (policy.chainExit) return 'chain-exit'
  return null
}

export type ChainReport = { origins: Origin[]; end: string; problems: string[] }

/** I3 / OBK-G3 on one observation: the chain of candidates the choice offers as each chosen key is blocked in turn. */
export function candidateChain(obs: Observation, policy: PolicyVersion, max = 40): ChainReport {
  const blocked = new Set<string>()
  const origins: Origin[] = []
  const problems: string[] = []
  const mode = modeOf(obs, policy)
  // A release that is dust with nothing free is no release in effect: the release planner itself says so (null), read
  // from the observation, never from a decision (a depeg exit may come first).
  const pools = new Set(policy.buckets.flatMap((b) => b.pools as readonly string[]))
  const inMode = mode === 'release' ? releaseOf(obs, policy, pools) !== null : mode !== null
  for (let i = 0; i < max; i++) {
    const d: Decision = decide(obs, policy, { blocked })
    if (!d.proposal) return { origins, end: d.reason, problems }
    if (!d.candidateKey || !d.origin) {
      problems.push(`proposal ${d.proposal.kind} without a candidate key`)
      return { origins, end: 'no-key', problems }
    }
    if (blocked.has(d.candidateKey)) problems.push(`blocked key offered again: ${d.candidateKey}`)
    if (inMode && mode && d.origin !== mode && d.origin !== 'depeg-exit') problems.push(`${mode} mode offered ${d.origin}`)
    origins.push(d.origin)
    blocked.add(d.candidateKey)
  }
  problems.push(`chain longer than ${max}`)
  return { origins, end: 'max', problems }
}

if (import.meta.main) {
  const dir = process.argv[2]
  if (!dir) {
    console.error('usage: bun packages/scenarios/driver/backoff-replay.ts <operator state dir> [--every N]')
    process.exit(1)
  }
  const i = process.argv.indexOf('--every')
  const every = i > 0 ? Number(process.argv[i + 1]) : 1
  const policies = new Map<string, PolicyVersion>()
  for (const line of readFileSync(join(dir, 'replay-policies.log'), 'utf8').split('\n')) {
    if (!line.trim()) continue
    const p = JSON.parse(line, replayReviver) as ReplayPolicyLine
    policies.set(p.policyHash, p.policy)
  }
  let n = 0
  let checked = 0
  let same = 0
  let differs = 0
  let noPolicy = 0
  const byOrigin = new Map<string, number>()
  const ends = new Map<string, number>()
  const lengths = new Map<number, number>()
  const problems = new Map<string, number>()
  const accounts = new Set<string>()
  const rl = createInterface({ input: createReadStream(join(dir, 'replay.log')) })
  for await (const raw of rl) {
    if (!raw.trim() || n++ % every !== 0) continue
    const line = JSON.parse(raw, replayReviver) as ReplayLine
    const policy = policies.get(line.policyHash)
    if (!policy) {
      noPolicy++
      continue
    }
    checked++
    accounts.add(line.account)
    // The keys the live review stepped over (absent before spec 016): the same input gives the same decision.
    const logged = (line as { blocked?: unknown }).blocked
    const plain = decide(line.obs, policy, Array.isArray(logged) && logged.length ? { blocked: new Set(logged.filter((k): k is string => typeof k === 'string')) } : undefined)
    if (plain.premiseHash === line.decision.premiseHash) same++
    else differs++
    const c = candidateChain(line.obs, policy)
    for (const o of c.origins) byOrigin.set(`${o} (${classOf(o)})`, (byOrigin.get(`${o} (${classOf(o)})`) ?? 0) + 1)
    if (c.origins.length > 0) ends.set(c.end, (ends.get(c.end) ?? 0) + 1)
    lengths.set(c.origins.length, (lengths.get(c.origins.length) ?? 0) + 1)
    for (const p of c.problems) problems.set(p.replace(/\|.*$/, ''), (problems.get(p.replace(/\|.*$/, '')) ?? 0) + 1)
  }
  const sorted = (m: Map<string | number, number>) => [...m.entries()].sort((a, b) => (a[0] < b[0] ? -1 : 1))
  console.log(`reviews read ${n}, checked ${checked} (every ${every}), accounts ${accounts.size}, policy missing ${noPolicy}`)
  console.log(`I7 empty blocked: premise equal to the logged one ${same}, different ${differs} (a build change since the line was logged)`)
  console.log(`chain length: ${sorted(lengths).map(([k, v]) => `${k}:${v}`).join(' ')}`)
  console.log(`end of chains with a candidate: ${sorted(ends).map(([k, v]) => `${k}:${v}`).join(' ')}`)
  console.log(`candidates offered by origin: ${sorted(byOrigin).map(([k, v]) => `${k} ${v}`).join(', ')}`)
  console.log(`problems: ${problems.size === 0 ? 'none' : sorted(problems).map(([k, v]) => `${k} x${v}`).join('; ')}`)
  // A decision that differs from the logged one fails the check unless the build is known to differ (--allow-drift).
  const drift = differs > 0 && !process.argv.includes('--allow-drift')
  if (drift) console.log(`premise differs on ${differs} review(s): a change of the decision, or a build other than the one that logged them (--allow-drift)`)
  process.exit(problems.size === 0 && !drift ? 0 : 1)
}
