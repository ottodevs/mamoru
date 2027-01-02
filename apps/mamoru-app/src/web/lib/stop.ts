import type { FundingView, OpView } from '@mamoru/domain'
import { opOnItsWay } from './empty-account.ts'

/** A Stop sent and not settled, or settled after the read on the page: that read still has what the Stop closed. */
export function stopOnItsWay(ops: readonly OpView[], block: number): boolean {
  return ops.some((o) => o.kind === 'exit' && (opOnItsWay(o) || (o.state === 'confirmed' && (o.block ?? 0) > block)))
}

/**
 * otto/mamoru#693: when Positions offers Stop. Where Mamoru may act or still holds a position, told by its own read (one
 * from the chain says nothing of Mamoru), to the person whose account it is, and not beside a Stop on its way.
 */
export function stopOffered(c: {
  /** The live read; undefined while there is none, as with a past reading. */
  f: Pick<FundingView, 'active' | 'positions' | 'block' | 'source'> | undefined
  /** Somebody who only looks at the account. */
  readOnly: boolean
  /** The account's history; null while its first read is on its way, so a Stop already sent is never missed. */
  ops: readonly OpView[] | null
}): boolean {
  const { f, ops } = c
  return !!f && !c.readOnly && f.source !== 'chain' && ops !== null && (f.active || f.positions.length > 0) && !stopOnItsWay(ops, f.block)
}
