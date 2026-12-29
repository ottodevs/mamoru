// otto/mamoru#623, level b of `lab:parity`: every field the Lab's observation is known to have otherwise than the operator's
// at the same block, and why. Each entry names exact fields: what is under one, or beside it, is not covered, and neither is
// a field or an item that only one side has, unless the entry says which side and which item. One that is not here fails the
// level. So does one here without a `cost` that changes a decision, one further off than its bound, and one with a cost that
// changes more decisions than it did when it was written.
import { grantKey } from '../../../packages/policy/src/index.ts'
import type { Diff } from './compare.ts'
import type { Review } from './record.ts'

export type Known = {
  /** The fields, as `merge` names them. */
  paths: readonly string[]
  why: string
  /** Which differences of those fields. Absent: any between two values, never one that a side does not have. */
  when?: (d: Diff, r: Review) => boolean
  /** Largest difference, in parts per million of the recorded number. */
  withinPpm?: bigint
  /** What it costs: decisions can differ because of it, and are counted. Absent: none may. */
  cost?: string
  /** The decisions and amounts it changes in the record of 23 to 29 Dec 2026. One more is a failure. */
  atMost?: { decisions: number; amounts: number }
  /** Where what costs it is followed up. A span that parts there stays failed until that is done and in the record. */
  ticket?: string
}

const NO_CHAIN = 'no session, nonce or gas balance is simulated: a run holds every grant and keeps its reserve'
const SHADOW = 'read by the shadow risk score only'
const HISTORY = 'read 24 h back from a sample every 10 minutes; the operator reads that very second'
const PRICE = 'one share price for all accounts, between two readings'

const onlyLive = (d: Diff) => d.lab === undefined && d.live !== undefined
const onlyLab = (d: Diff) => d.live === undefined && d.lab !== undefined
const poolsOf = (r: Review) => new Set<string>([...r.policy.buckets.flatMap((b) => b.pools), ...(r.policy.hold ? [r.policy.hold.pool] : [])])
/** The operator's answer while a held token's purchase has not opened: nothing to spend, and no amount fixed. */
const unopened = (h: Review['obs']['hold']) => h?.due === null && h.left.window === 0n && h.left.total === 0n

export const KNOWN: readonly Known[] = [
  { paths: ['safeBlock.number', 'safeBlock.hash'], why: 'the Lab takes the reviewed block as final' },
  { paths: ['account.nonceKey', 'account.nonce', 'native', 'sessions[].permissionId', 'sessions[].validUntil'], why: NO_CHAIN },
  { paths: ['sessions[].usesLeft', 'sessions[].bridgeLimit'], why: NO_CHAIN, when: onlyLive },
  { paths: ['sessions[]'], why: 'a grant of the policy, or of a position, that the account does not hold', when: (d, r) => onlyLab(d) && (r.policy.session.grants.some((g) => grantKey(g) === d.name) || r.obs.positions.some((p) => `manage:${p.tokenId}` === d.name)) },
  { paths: ['positions[].managed'], why: 'the Lab marks its positions; a policy with a session for any position reads it as true', when: (d) => d.live === false && d.lab === true },
  { paths: ['pools[].twapLiquidity'], why: 'the lowest liquidity of the window stands for its harmonic mean, which no sample keeps' },
  { paths: ['guard.pools.*.twap24hAgoTick', 'guard.pools.*.realizedVol24hBps', 'guard.pools.*.feeGrowth24h.growth0X128', 'guard.pools.*.feeGrowth24h.growth1X128', 'guard.pools.*.feeGrowth24h.seconds'], why: HISTORY },
  { paths: ['guard.pools.*'], why: 'the Lab fills it for every pool of the registry, the operator for those of the policy', when: (d, r) => onlyLab(d) && !poolsOf(r).has(d.name!) },
  { paths: ['poolStats', 'poolDepth'], why: SHADOW, when: onlyLive },
  { paths: ['recentReranges[].block'], why: 'the operator keeps the block of each as well', when: onlyLive },
  { paths: ['deposits'], why: 'the operator lists a deposit until it is final, and so what the action policy gives back of a mint; in the Lab both count at once', when: (d) => Array.isArray(d.live) && Array.isArray(d.lab) && d.lab.length === 0 },
  { paths: ['vaults'], why: 'the operator reads the vaults of the registry for an account whose policy names none', when: (d, r) => onlyLive(d) && !r.policy.buckets.some((b) => b.vaults?.length) && !r.obs.vaults!.some((v) => v.shares > 0n) },
  { paths: ['vaults[].assets', 'vaults[].maxWithdraw'], why: PRICE, withinPpm: 10n },
  { paths: ['vaults[].maxRedeem'], why: 'the vault rounds the shares it lets go down', withinPpm: 10n },
  { paths: ['hold'], why: 'the operator had not taken the choice of the strategy as the account\'s yet: neither side buys', when: (d, r) => onlyLab(d) && !!r.policy.hold && unopened(d.lab as Review['obs']['hold']) },
  { paths: ['peerPositions'], why: 'one account runs at a time', when: onlyLive, cost: 'less room in a pool that other accounts are in', atMost: { decisions: 0, amounts: 0 }, ticket: 'otto/mamoru#628' },
  { paths: ['peerEntering'], why: 'one account runs at a time', when: onlyLive, cost: 'the operator waits while another account enters the same pool', atMost: { decisions: 7, amounts: 0 }, ticket: 'otto/mamoru#628' },
  { paths: ['cap.reinvestUsdc'], why: 'the Lab does not track what a re-range freed', cost: 'an account at its cap puts less back in', atMost: { decisions: 0, amounts: 0 } },
  { paths: ['slot'], why: 'an operation lands in the review that sends it', when: (d) => d.live !== null && d.lab === null, cost: 'the operator waits for one that is still on its way', atMost: { decisions: 2, amounts: 0 } },
  { paths: ['remote'], why: 'the sleeve on another chain is not simulated', when: onlyLive, cost: 'an account with one is not run by level c', atMost: { decisions: 68, amounts: 4 } },
  { paths: ['hold.due', 'hold.left.window', 'hold.left.total', 'hold.reserve'], why: 'the purchase of the account on v9 never opens', when: (d, r) => unopened(r.obs.hold) && (d.path === 'hold.reserve' ? onlyLab(d) : typeof d.lab === 'bigint'), cost: 'the Lab buys, the operator does not', atMost: { decisions: 5, amounts: 0 }, ticket: 'otto/mamoru#624' },
]

/** The entry that covers a difference, if one does. */
export function knownOf(d: Diff, r: Review, known: readonly Known[] = KNOWN): Known | undefined {
  return known.find((k) => k.paths.includes(d.path) && (k.when ? k.when(d, r) : d.live !== undefined && d.lab !== undefined))
}

/** Further off than the entry's bound. */
export function far(d: Diff, k: Known): boolean {
  if (k.withinPpm === undefined) return false
  if (typeof d.live !== 'bigint' || typeof d.lab !== 'bigint') return true
  const abs = (x: bigint) => (x < 0n ? -x : x)
  return abs(d.lab - d.live) * 1_000_000n > abs(d.live) * k.withinPpm
}
