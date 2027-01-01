// otto/mamoru#413 (spec 012 savings-layer.md): the savings books of an account. Harvested USDC is savings: `pending` in
// the Safe until a savings deposit puts it into the Stable vault, then vault shares tagged savings, each vault with its
// own cost basis. Derived at every review from the account's stored ops (as harvested.ts does), never kept as a
// separate counter: a restart replays the same history to the same books.
//
// Walking the confirmed ops and the stored cuts in block order:
// - a harvest stored with `savingsIn` adds the USDC side of every fee its receipt collected;
// - a harvest sale stored with `savingsIn` adds the USDC its receipt says the Safe received (`facts.usdcNet`);
// - a savings deposit (`savings`) moves its assets from pending to its vault: the shares its Deposit minted, at a basis
//   of the assets. Before its receipt is read, its shares are counted at the vault rate of the read (`rates`), so the
//   bucket never sees them as its own money in the meantime;
// - a withdrawal stored with `savingsOut` (computed at prepare, savings first) takes that off, never more than held; one
//   with `savingsUnsplit` is split here, by the same rule;
// - a Stop (owner `exit`) empties the books and starts a new epoch;
// - a cap (a read that held less than the books, `clampSavings`) holds them to what that read held, at its block.
// Ops stored before this code carry none of these flags and count for nothing: no backfill. Every subtraction lowers a
// vault's basis pro rata. The books are a part of what the Safe holds, never an addition to it.

import type { Observation } from '@mamoru/decide'
import type { AccountSavings } from '@mamoru/domain'
import type { Registry } from '@mamoru/registry'
import { anyBetween, unreadHarvests } from './harvested.ts'
import type { StoredOp } from './state.ts'

/** The savings asset the books count (fee sides, `usdcNet`, the clamp). An account keeps books only when its policy's is this. */
export const SAVINGS_ASSET = 'USDC'

export type SavingsBooks = {
  /** The opId of the Stop that last emptied the books; '' before any. */
  epoch: string
  /** Raw USDC in the Safe tagged savings, not deposited yet. */
  pending: bigint
  /** Per vault: the shares tagged savings and their basis (raw USDC). */
  vaults: Record<string, { shares: bigint; basis: bigint }>
  /** A savings op is confirmed whose receipt is not read yet: a figure may be short until it is. */
  partial: boolean
  /** A savings deposit not read yet could not be priced (its vault unread, no earlier rate): its assets are still pending. */
  unpriced?: true
  /** A withdrawal was split here with a harvest of before it unread: once that is read it takes less from the vaults, so what they hold of savings is not known. */
  unsplit?: true
}

/** Stored on a withdrawal at prepare (SAV-R5): what it takes from the books when it confirms. Raw units. */
export type SavingsOut = { pending: string; shares: Record<string, string> }
/** Stored instead when the books could not be made then (otto/mamoru#626): the amount, and what was held, to split it with once they can. Raw units. */
export type SavingsUnsplit = { amount: string; usdc: string; vaults: { name: string; shares: string; assets: string }[] }

/**
 * A read that held less than the books (review of #395): what it held, at its block. Applied as a cap after every op of
 * that block (`pending = min(pending, usdc)`, `shares = min(shares, held)`), so it is idempotent and holds whatever
 * history lands late: an op that lowers the books makes it a no-op (nothing counted twice), an op that does not touch
 * them leaves it in force, an inflow at or before the block was already in what the read held. A Stop leaves nothing for
 * those before it to hold. `epoch` is read only by an operator from before otto/mamoru#626.
 */
export type SavingsCut = { block: number; usdc?: string; shares?: Record<string, string> }
export type SavingsCuts = { epoch: string; cuts: SavingsCut[] }

/** A vault as read: its shares held and what they are worth. */
export type VaultRead = { name: string; shares: bigint; assets: bigint }

/**
 * Same-block order (review of #395): money in before money out, a Stop last, so a deposit never runs before the harvest
 * that funded it (which would leave its amount both in pending and in the vault).
 */
function rankOf(op: StoredOp): number {
  if (op.opId.startsWith('own-')) return op.kind === 'exit' ? 3 : 2
  return op.savings ? 1 : 0
}

const empty = (epoch: string): SavingsBooks => ({ epoch, pending: 0n, vaults: {}, partial: false })

/** Takes up to `shares` off a vault's savings, its basis pro rata (rounded up, so the basis left is never overstated). */
function takeShares(b: SavingsBooks, vault: string, shares: bigint): void {
  const v = b.vaults[vault]
  if (!v || shares <= 0n) return
  const out = shares < v.shares ? shares : v.shares
  const basisOut = out === v.shares ? v.basis : (v.basis * out + v.shares - 1n) / v.shares
  const left = { shares: v.shares - out, basis: v.basis - basisOut }
  if (left.shares === 0n) delete b.vaults[vault]
  else b.vaults[vault] = left
}

function takePending(b: SavingsBooks, amount: bigint): void {
  if (amount <= 0n) return
  b.pending = amount < b.pending ? b.pending - amount : 0n
}

/**
 * The books at `atBlock` (ops at or before it, so a read never loses an op it predates). `registry` names each fee's
 * pool tokens; `rates` prices a savings deposit whose receipt is not read yet; `cuts` the stored cuts. `splits` is given what
 * each withdrawal with `savingsUnsplit` takes, by opId.
 */
export function savingsOf(ops: readonly StoredOp[], registry: Registry, opts: { atBlock?: number; rates?: readonly VaultRead[]; cuts?: SavingsCuts; splits?: Map<string, SavingsOut | undefined> } = {}): SavingsBooks {
  const tokensOf = (pool: string | undefined): [string | undefined, string | undefined] => {
    const e = pool ? registry.entries.find((x) => x.name === pool) : undefined
    return [e?.token0, e?.token1]
  }
  type Ev = { block: number; rank: number; seq: number; op?: StoredOp; cut?: SavingsCut }
  const events: Ev[] = []
  let seq = 0
  for (const op of ops) {
    if (op.state !== 'confirmed' || op.block === undefined) continue
    if (opts.atBlock !== undefined && op.block > opts.atBlock) continue
    const stop = op.opId.startsWith('own-') && op.kind === 'exit'
    const relevant = stop || (op.opId.startsWith('own-') && !!(op.savingsOut ?? op.savingsUnsplit)) || (op.opId.startsWith('eng-') && (op.savingsIn || op.savings))
    if (relevant) events.push({ block: op.block, rank: rankOf(op), seq: seq++, op })
  }
  // A cut is taken at a read, after every op of its block. One of a later block says nothing of this one (otto/mamoru#626).
  for (const cut of opts.cuts?.cuts ?? []) if (opts.atBlock === undefined || cut.block <= opts.atBlock) events.push({ block: cut.block, rank: 4, seq: seq++, cut })
  events.sort((a, b) => a.block - b.block || a.rank - b.rank || a.seq - b.seq)
  let books = empty('')
  let partial = false
  let unpriced = false
  let unsplit = false
  let stopped = -1
  // The last rate each vault's own receipts showed: prices a deposit not read yet when the read has no rate for it.
  const lastRate = new Map<string, { shares: bigint; assets: bigint }>()
  for (const e of events) {
    if (e.cut) {
      if (e.cut.usdc !== undefined && books.pending > BigInt(e.cut.usdc)) books.pending = BigInt(e.cut.usdc)
      for (const [vault, held] of Object.entries(e.cut.shares ?? {})) {
        const v = books.vaults[vault]
        if (v && v.shares > BigInt(held)) takeShares(books, vault, v.shares - BigInt(held))
      }
      continue
    }
    const op = e.op!
    if (op.opId.startsWith('own-')) {
      if (op.kind === 'exit') {
        books = empty(op.opId)
        partial = false
        unpriced = false
        unsplit = false
        stopped = op.block!
        continue
      }
      let out = op.savingsOut
      if (!out) {
        const { amount, usdc, vaults } = op.savingsUnsplit!
        const read = vaults.map((v) => ({ name: v.name, shares: BigInt(v.shares), assets: BigInt(v.assets) }))
        out = savingsOutOf(clipBooks(books, BigInt(usdc), read), BigInt(amount), read)
        opts.splits?.set(op.opId, out)
        // What came before the last Stop went with it.
        if (anyBetween(unreadHarvests(ops, op.block!), stopped, op.block!, (h) => h.savingsIn === true)) unsplit = true
      }
      takePending(books, BigInt(out?.pending ?? 0))
      for (const [vault, s] of Object.entries(out?.shares ?? {})) takeShares(books, vault, BigInt(s))
      continue
    }
    if (op.savingsIn && op.step === 'harvest') {
      if (!op.facts) {
        partial = true
        continue
      }
      for (const f of op.facts.fees) {
        const [t0, t1] = tokensOf(f.pool)
        if (t0 === SAVINGS_ASSET) books.pending += BigInt(f.fee0)
        if (t1 === SAVINGS_ASSET) books.pending += BigInt(f.fee1)
      }
      continue
    }
    if (op.savingsIn) {
      // A harvest sale: the USDC its swap paid the Safe. Only from facts scoped to its own userOp (review of #395): a
      // whole transaction's USDC could include another op's.
      if (!op.facts || !op.userOpHash) {
        partial = true
        continue
      }
      const net = BigInt(op.facts.usdcNet ?? '0')
      if (net > 0n) books.pending += net
      continue
    }
    if (op.savings) {
      const flows = op.facts?.vaultFlows?.filter((f) => f.kind === 'deposit') ?? []
      if (op.facts && flows.length) {
        for (const f of flows) {
          const cur = books.vaults[f.vault] ?? { shares: 0n, basis: 0n }
          books.vaults[f.vault] = { shares: cur.shares + BigInt(f.shares), basis: cur.basis + BigInt(f.assets) }
          takePending(books, BigInt(f.assets))
          if (BigInt(f.assets) > 0n) lastRate.set(f.vault, { shares: BigInt(f.shares), assets: BigInt(f.assets) })
        }
        continue
      }
      partial = true
      // Read without a Deposit (review of #395): the op deposited nothing (a Safe deposit always emits one with the Safe
      // as owner); pending stays, and a read holding less caps it.
      if (op.facts) continue
      // Not read yet: the intent's assets at the vault rate of the read, or its last receipt's. An over-estimate by a few
      // share units is harmless: a cap holds what the read held, and the receipt replaces the estimate.
      const assets = BigInt(op.amountIn ?? '0')
      const vault = op.tokenOut
      const r = vault ? opts.rates?.find((v) => v.name === vault) : undefined
      const rate = r && r.assets > 0n ? r : vault ? lastRate.get(vault) : undefined
      if (!vault || !rate || assets === 0n) {
        // No rate at all (review of #395): the assets stay pending rather than vanish. Caps still apply: when the receipt
        // is read, its deposit runs before any cap of a later block, which then bounds the result.
        unpriced = true
        continue
      }
      takePending(books, assets)
      const cur = books.vaults[vault] ?? { shares: 0n, basis: 0n }
      books.vaults[vault] = { shares: cur.shares + (assets * rate.shares) / rate.assets, basis: cur.basis + assets }
    }
  }
  return { ...books, partial, ...(unpriced ? { unpriced: true as const } : {}), ...(unsplit ? { unsplit: true as const } : {}) }
}

/** The caps to keep (as keptCuts, harvested.ts): one goes only when a Stop emptied the books after it, by `old`. */
export const keptCaps = (ops: readonly StoredOp[], old: number, stored: readonly SavingsCut[]): SavingsCut[] =>
  stored.filter((c) => !anyBetween(ops, c.block, old, (o) => o.block !== undefined && o.opId.startsWith('own-') && o.kind === 'exit'))

/**
 * The spec's clamp made persistent: the books never above what the Safe holds (`usdc`, the vaults' shares). A read that
 * holds less is stored as a cap at its block, so the books stay down when the balance comes back (a later deposit is
 * never tagged savings). Returns the books after it and the caps to store (the caller saves them when changed).
 * otto/mamoru#626: while a harvest or its sale is unread the books may be more than they say, and what the Safe holds is
 * stored whatever they say, but where it says nothing (as clampHarvested): no lower than a cap before it, with no op that can
 * lie between them and add to that part. One cap a block, the lowest of each part.
 */
export function clampSavings(ops: readonly StoredOp[], registry: Registry, read: { block: number; usdc: bigint | undefined; vaults: readonly VaultRead[] }, stored?: SavingsCuts): { books: SavingsBooks; cuts: SavingsCuts } {
  const unsure = unreadHarvests(ops, read.block).length > 0
  const kept = stored?.cuts ?? []
  // The last Stop there is, whatever this review reads: an operator from before otto/mamoru#626 skips the caps of any other.
  const { epoch } = savingsOf(ops, registry)
  const made = (cuts: SavingsCut[]) => ({ books: savingsOf(ops, registry, { atBlock: read.block, rates: read.vaults, cuts: { epoch, cuts } }), cuts: { epoch, cuts } })
  const first = made(kept)
  const same = kept.find((c) => c.block === read.block)
  const cut: SavingsCut = { block: read.block }
  const caps = (tagged: bigint, held: bigint, of: (c: SavingsCut) => string | undefined, adds: (o: StoredOp) => boolean) =>
    tagged > held || (unsure && !kept.some((c) => c.block <= read.block && of(c) !== undefined && BigInt(of(c)!) <= held && (c === same || !anyBetween(ops, c.block, read.block, adds))))
  // A balance the read did not return is no sign the USDC left (review of #395), nor is a vault it did not that its shares did.
  if (read.usdc !== undefined && caps(first.books.pending, read.usdc, (c) => c.usdc, (o) => o.savingsIn === true)) cut.usdc = read.usdc.toString()
  for (const { name, shares } of read.vaults) {
    if (caps(first.books.vaults[name]?.shares ?? 0n, shares, (c) => c.shares?.[name], (o) => o.savings === true)) (cut.shares ??= {})[name] = shares.toString()
  }
  if (cut.usdc === undefined && !cut.shares) return first
  return made([...kept.filter((c) => c !== same), { ...same, ...cut, ...(cut.shares ? { shares: { ...same?.shares, ...cut.shares } } : {}) }])
}

/**
 * The books within what a read holds, without storing anything (review of #395): for figures and splits computed
 * between reviews, so they never show more savings than the Safe holds. A missing balance or vault clips nothing.
 */
export function clipBooks(books: SavingsBooks, usdc: bigint | undefined, vaults: readonly VaultRead[]): SavingsBooks {
  const out: SavingsBooks = { ...books, vaults: { ...books.vaults } }
  if (usdc !== undefined && out.pending > usdc) out.pending = usdc
  for (const [vault, v] of Object.entries(out.vaults)) {
    const r = vaults.find((x) => x.name === vault)
    if (r && v.shares > r.shares) takeShares(out, vault, v.shares - r.shares)
  }
  return out
}

/** The books as the engine observes them (`Observation.savings`); empty books: absent, and the observation hashes as before. Null: not known. */
export function savingsObs(books: SavingsBooks): Observation['savings'] | null | undefined {
  if (books.unsplit) return null
  const shares = Object.fromEntries(Object.entries(books.vaults).filter(([, v]) => v.shares > 0n).map(([k, v]) => [k, v.shares]))
  if (books.pending === 0n && Object.keys(shares).length === 0) return undefined
  return { pending: books.pending, shares }
}

/** The per-account figure the app and the fee read (`AccountSavings`), each vault's shares at the rate of `vaults`. */
export function savingsView(books: SavingsBooks, vaults: readonly VaultRead[]): AccountSavings {
  let usdc = books.pending
  let basis = books.pending
  const rows: AccountSavings['vaults'] = []
  for (const [vault, v] of Object.entries(books.vaults).sort(([a], [b]) => (a < b ? -1 : 1))) {
    const r = vaults.find((x) => x.name === vault)
    const value = r && r.shares > 0n ? (r.assets * v.shares) / r.shares : 0n
    usdc += value
    basis += v.basis
    rows.push({ vault, shares: v.shares.toString(), usdc: value.toString(), basisUsdc: v.basis.toString() })
  }
  return { usdc: usdc.toString(), basisUsdc: basis.toString(), pendingUsdc: books.pending.toString(), vaults: rows, status: books.partial ? 'partial' : 'counted' }
}

/**
 * SAV-R5: what a withdrawal of `amount` (what leaves the Safe: the payout plus any fee) takes from the books, savings
 * first: pending, then each vault's savings shares at the rate of the read (rounded up, never above the shares
 * tagged). The rest is bucket money and is not in the books. Absent when it takes nothing.
 */
export function savingsOutOf(books: SavingsBooks, amount: bigint, vaults: readonly VaultRead[]): SavingsOut | undefined {
  let left = amount
  const pending = books.pending < left ? books.pending : left
  left -= pending
  const shares: Record<string, string> = {}
  for (const [vault, v] of Object.entries(books.vaults).sort(([a], [b]) => (a < b ? -1 : 1))) {
    if (left <= 0n) break
    const r = vaults.find((x) => x.name === vault)
    if (!r || r.shares === 0n || r.assets === 0n) continue
    const value = (r.assets * v.shares) / r.shares
    if (value <= left) {
      shares[vault] = v.shares.toString()
      left -= value
      continue
    }
    const s = (left * r.shares + r.assets - 1n) / r.assets
    shares[vault] = (s < v.shares ? s : v.shares).toString()
    left = 0n
  }
  if (pending === 0n && Object.keys(shares).length === 0) return undefined
  return { pending: pending.toString(), shares }
}
