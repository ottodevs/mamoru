// otto/mamoru#649 (spec 023 SP-06): the operator's own book of the automatic stop as the reader of a Lab run (`SimConfig.stopRead`).
// The Lab tells `stopStep` what moved; this one knows the engine's operations, as the operator does, and nothing of the money, so
// where the two runs end the same the book worked it out.
import { stopPricesOf, stopValueOf, type Observation, type StopState } from '@mamoru/decide'
import type { PolicyVersion } from '@mamoru/policy'
import type { OpEntry } from '../../../packages/backtest/src/types.ts'
import type { StoredOp } from '../src/state.ts'
import { engineOps, flowSince, gainSlackOf, nextStop, NOTHING, pricedSince, type StopAccount } from '../src/stop-book.ts'

/** Parts of the account, in bps; the slack is the one of each read. */
export type LabStop = {
  /** All that went out in reads with no deposit nor withdrawal: what swaps cost, and the spot price of a swap against the TWAP. */
  out: number
  /** What swaps cost that was inside the move of the prices, so it counted as a loss. */
  lost: number
  /** The most a read gained beside the prices (fees, interest), of the account and of its slack. Reads over it: money that came in. */
  gain: number
  ofSlack: number
  over: number
}

/** `moves`: when the run itself moves money (unix s), so what is measured leaves those reads out. The book is not told. */
export function operatorStop(policy: PolicyVersion, moves: ReadonlySet<number> = new Set()) {
  let kept: StopAccount | undefined
  const seen: LabStop = { out: 0, lost: 0, gain: 0, ofSlack: 0, over: 0 }
  const measure = (obs: Observation, ops: readonly StoredOp[]) => {
    const last = kept?.book?.last
    if (!last || moves.has(Number(obs.block.timestamp))) return
    const prices = stopPricesOf(obs, last.prices)
    const { value } = stopValueOf(obs, policy)!
    const was = Number(last.value)
    const bps = (x: bigint) => (Number(x) / was) * 10_000
    const { still, atOnce } = pricedSince(last, obs, prices, NOTHING, policy)
    const flow = flowSince(last, obs, value, prices, NOTHING, { owner: false, engine: engineOps(ops, last, Number(obs.block.number)).length > 0, unsure: false }, policy)
    if (flow < 0n) seen.out -= bps(flow)
    else if (flow > 0n) seen.over++
    // The Lab trades at the prices of the last read, so what is under `atOnce` is what the trade cost.
    else if (value < atOnce) seen.lost += bps(atOnce - value)
    const more = value - (still > atOnce ? still : atOnce)
    if (more > 0n) Object.assign(seen, { gain: Math.max(seen.gain, bps(more)), ofSlack: Math.max(seen.ofSlack, Number(more) / Number(gainSlackOf(BigInt(last.value)))) })
  }
  const read = (obs: Observation, run: readonly OpEntry[]): StopState | null => {
    // An operation of the run lands in the block it was decided on: the next one here, as on the chain.
    const ops = run.filter((o) => o.ok && o.block >= (kept?.book?.last.block ?? 0)).map((o) => ({ opId: `eng-1-1-${o.i}-${o.kind}`, kind: 'enter', state: 'confirmed', block: o.block + 1, updatedAt: '' }) as StoredOp)
    measure(obs, ops)
    const r = nextStop(kept, { obs, safe: obs.account.address, saved: 0n, ops }, policy, policy.stop!, '2026-12-30T00:00:00Z')
    kept = r.next
    if (!r.stop) return null
    const { high, since, share, last, averages, under, over, zeros } = r.next.book!
    return { high: BigInt(high), since, seen: BigInt(last.value), share: share.bps, ...(averages ? { averages } : {}), ...(under ? { under } : {}), ...(over ? { over } : {}), ...(zeros ? { zeros } : {}), ...(r.next.book!.selling ? { selling: true as const } : {}), ...(r.stop.only ? { waits: true as const } : {}) }
  }
  return { read, seen }
}
