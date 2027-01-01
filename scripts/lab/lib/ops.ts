// otto/mamoru#623, level c of `lab:parity`: when two operations are the same one. What an operation did is what the account
// holds after it against what it held before, on both sides: the record keeps no more of one than its kind and pool.
import type { Observation, Proposal } from '../../../packages/decide/src/index.ts'

const abs = (x: bigint) => (x < 0n ? -x : x)
/** `lab` no further from `live` than `bps` of it, to the unit: nothing is rounded, and of a zero only a zero is near. */
export const within = (live: bigint, lab: bigint, bps: number): boolean => abs(lab - live) * 10_000n <= abs(live) * BigInt(bps)

/** Amounts by what they are of: a token, the shares of a vault, the liquidity of a pool between two ticks. Signed: out of the account is negative. */
export type Amounts = Record<string, bigint>
const rangeOf = (p: { pool: string | null; tickLower: number; tickUpper: number }) => `${p.pool} [${p.tickLower}, ${p.tickUpper})`

function heldIn(o: Observation): Amounts {
  const out: Amounts = {}
  const add = (k: string, n: bigint) => void (out[k] = (out[k] ?? 0n) + n)
  for (const [token, n] of Object.entries(o.balances)) add(token, n)
  for (const v of o.vaults ?? []) add(v.name, v.shares)
  for (const p of o.positions) add(rangeOf(p), p.liquidity)
  return out
}

/** What moved between two reviews, less what the owner put in. */
export function movedBetween(before: Observation, after: Observation, deposit: { token: string; amount: bigint }): Amounts {
  const [a, b] = [heldIn(before), heldIn(after)]
  const out: Amounts = {}
  for (const k of new Set([...Object.keys(a), ...Object.keys(b)])) {
    const n = (b[k] ?? 0n) - (a[k] ?? 0n) - (k === deposit.token ? deposit.amount : 0n)
    if (n !== 0n) out[k] = n
  }
  return out
}

/**
 * A proposal as what it has to share with another to be the same one, and its amounts. A position goes by its range: a run
 * numbers its own. `grant` follows from the rest, and `why` is for the owner's history.
 */
export function termsOf(p: Proposal, o: Observation): { exact: Record<string, unknown>; amounts: Amounts } {
  const exact: Record<string, unknown> = {}
  const amounts: Amounts = {}
  for (const [k, v] of Object.entries(p)) {
    if (k === 'grant' || k === 'why' || v === undefined) continue
    if (k === 'tokenId') exact.position = rangeOf(o.positions.find((x) => x.tokenId === v)!)
    else if (typeof v === 'bigint') amounts[k] = v
    else if (k === 'convert' && v) {
      exact.convert = (v as { token: string }).token
      amounts.convert = (v as { amount: bigint }).amount
    } else exact[k] = v
  }
  return { exact, amounts }
}

/**
 * The amounts of an operation on both sides that are not the same one, with how far off. The same: within `bps` of the live
 * one, or one raw unit. The caller gives the policy's own slippage, which is how far from its quote the chain lets an
 * operation land. Chosen before the first run that compared amounts.
 */
export function offBy(live: Amounts, lab: Amounts, bps: number): Record<string, string> {
  const out: Record<string, string> = {}
  for (const k of new Set([...Object.keys(live), ...Object.keys(lab)])) {
    const [x, y] = [live[k] ?? 0n, lab[k] ?? 0n]
    if (within(x, y, bps) || abs(y - x) <= 1n) continue
    out[k] = x === 0n ? 'only in the Lab' : y === 0n ? 'not in the Lab' : `${Number(((y - x) * 1_000_000n) / abs(x)) / 100} bps`
  }
  return out
}

/** The same between two proposals: what has to be equal is named, and the amounts say how far off. */
export function proposalsOff(live: { p: Proposal; o: Observation }, lab: { p: Proposal | null; o: Observation }, bps: number): Record<string, string> {
  if (!lab.p) return { proposal: 'none in the Lab' }
  const [a, b] = [termsOf(live.p, live.o), termsOf(lab.p, lab.o)]
  const other = [...new Set([...Object.keys(a.exact), ...Object.keys(b.exact)])].filter((k) => a.exact[k] !== b.exact[k])
  return other.length ? Object.fromEntries(other.map((k) => [k, 'another'])) : offBy(a.amounts, b.amounts, bps)
}
