import type { FundingView, OpView, TransferRequest, WithdrawAsset, WithdrawTier } from '@mamoru/domain'
import type { Destination } from './ens.ts'
import { shortHex } from './format.ts'
import { usd } from './money.ts'
import { pairLabel, vaultName } from './positions.ts'

// otto/mamoru#202 (withdraw_tiers): Withdraw offers two Max figures. "Max from savings" is what the Safe can pay without
// unwinding a position (its USDC and what its Stable vaults can pay now): one vault withdraw, instant. "Max from
// everything" is today's Max: Mamoru also unwinds positions, only as far as the withdrawal needs, and swaps back to USDC.
// Either way it is one Safe transaction and one passkey signature; the path only says which calls it may hold.

export const tierCopy = {
  savings: 'Max from savings',
  everything: 'Max from everything',
  max: 'Max',
  savingsSub: (amount: string) => `$${amount} · instant, from your USDC`,
  everythingSub: (amount: string) => `$${amount} · Mamoru also unwinds positions`,
  pathSavings: 'From savings, instant.',
  pathEverything: 'Mamoru unwinds part of your positions for this. A few seconds more, same one signature.',
  savingsShort: (amount: string) => `Savings can pay $${amount} right now. Take this amount from everything (Mamoru unwinds part of your positions), or enter a smaller amount.`,
  takeFromEverything: 'Take it from everything',
  unexpectedUnwind: 'This withdrawal would unwind positions, so it is not the savings path. Nothing was signed. Close and try again.',
  noteKicker: (done: boolean) => (done ? 'Done' : 'In progress'),
  oneTx: 'All steps run in one transaction: they land together, or nothing moves.',
  waiting: 'waiting for the network',
  done: 'done',
}

/** One cent, the smallest step an amount is shown in. */
const CENT = 10_000n

/**
 * What the Base Safe can pay without unwinding anything: its idle USDC, plus each Stable vault in full when the vault can
 * pay all of it now, else 99 % of what it can pay less a cent (the liquidity-capped redeem the operator plans,
 * apps/mamoru-operator/src/unwind.ts planVaultExit). Floored to the cent. The operator checks it again at prepare; a
 * figure that moved is refused (SAVINGS_SHORT), never paid by unwinding.
 */
export function savingsMax(f: Pick<FundingView, 'usdc' | 'positions'>): bigint {
  let total = BigInt(f.usdc)
  for (const p of f.positions) {
    if (!p.vault) continue
    const assets = BigInt(p.valueUsdc ?? p.amountUsdc)
    const can = BigInt(p.vault.withdrawableUsdc)
    const pays = can >= assets ? assets : (can * 99n) / 100n - CENT
    if (pays > 0n) total += pays
  }
  return (total / CENT) * CENT
}

/**
 * The path a typed amount takes: up to the savings figure, savings; above it, everything (also above the total: the
 * operator reads the chain and refuses what the Safe cannot free, otto/mamoru#135).
 */
export function pickTier(amount: bigint, savings: bigint): WithdrawTier {
  return amount <= savings ? 'savings' : 'all'
}

/**
 * The two Max chips, or one when savings already pay everything (they would be the same withdrawal). `everything` is
 * today's Max (Split.maxWithdraw): no chip ever offers more than it, so the flag never fills an amount today's Max would not.
 */
export function maxOptions(savings: bigint, everything: bigint): { tier: WithdrawTier; label: string; sub: string; amount: bigint }[] {
  if (savings >= everything) return [{ tier: 'savings', label: tierCopy.max, sub: tierCopy.savingsSub(usd(everything)), amount: everything }]
  return [
    { tier: 'savings', label: tierCopy.savings, sub: tierCopy.savingsSub(usd(savings)), amount: savings },
    { tier: 'all', label: tierCopy.everything, sub: tierCopy.everythingSub(usd(everything)), amount: everything },
  ]
}

/** The operator's SAVINGS_SHORT text names what savings can pay ("about 12.34 USDC"); the owner's line, or null. */
export function savingsShortMessage(error: string | null): string | null {
  if (!error || !/savings can pay/i.test(error)) return null
  const m = /about ([\d,]+(?:\.\d+)?) USDC/.exec(error)
  return m ? tierCopy.savingsShort(m[1]!) : tierCopy.savingsShort('less')
}

/**
 * otto/mamoru#202: whether this sleeve gets the two Max options. The flag, and the Base sleeve only: the savings figure
 * reads Base's Stable vaults, and only Base's prepare is tested with a path (as deposit_first_empty).
 */
export function withdrawTiersFor(flag: boolean | undefined, chainId: number, baseChainId: number): boolean {
  return flag === true && chainId === baseChainId
}

/**
 * otto/mamoru#202: the prepare request from what is on screen now, through the checks the form makes (an amount above
 * zero, a resolved recipient, an asset that is available), or why it cannot be sent. `tier` null: no path (flag off).
 * Both the form's submit and the explicit "Take it from everything" (tier 'all', after SAVINGS_SHORT) build it here, so
 * a retry never sends an earlier recipient, amount or asset.
 */
export function withdrawRequest(f: { raw: string | null; dest: Destination; asset: WithdrawAsset; available: boolean }, tier: WithdrawTier | ((raw: bigint) => WithdrawTier) | null): { body: TransferRequest } | { invalid: string } {
  if (f.raw === null) return { invalid: 'Enter an amount above zero.' }
  if (f.dest.state !== 'ok') return { invalid: f.dest.state === 'invalid' ? f.dest.message : `Enter where the ${f.asset} should go.` }
  if (!f.available) return { invalid: `${f.asset} is not available right now.` }
  const path = typeof tier === 'function' ? tier(BigInt(f.raw)) : tier
  return { body: { to: f.dest.address, amountUsdc: f.raw, ...(f.asset === 'USDC' ? {} : { asset: f.asset }), ...(path ? { tier: path } : {}) } }
}

export type WithdrawStep = { text: string; state: 'done' | 'active' | 'pending' }

const ASSET: Record<string, string> = { JPYC: 'JPY*' }

/**
 * The steps of a withdrawal that named a tier, in the order its one transaction runs them: each vault exit, each pool
 * unwound, each swap back to USDC, the payout, Mamoru's fee. All share the transaction, so they share its state.
 */
export function withdrawSteps(op: OpView): WithdrawStep[] {
  const state: WithdrawStep['state'] = op.state === 'confirmed' ? 'done' : op.state === 'failed' ? 'pending' : 'active'
  const done = op.state === 'confirmed'
  const texts: string[] = []
  for (const v of op.vaultOut ?? []) texts.push(`${done ? 'Took' : 'Take'} ${usd(v.amountUsdc)} USDC out of ${vaultName(v.vault)}`)
  // One line per pool: its positions are unwound by the same share.
  const pools = new Map<string, number>()
  for (const u of op.unwind ?? []) pools.set(u.pool, Math.max(pools.get(u.pool) ?? 0, u.bps))
  for (const [pool, bps] of pools) texts.push(`${done ? 'Unwound' : 'Unwind'} ${bps >= 10_000 ? 'all' : `${(bps / 100).toFixed(bps % 100 ? 2 : 0)}%`} of your ${pairLabel(pool)} position`)
  for (const s of op.swapBack ?? []) texts.push(`${done ? 'Swapped' : 'Swap'} ${s.token} back to USDC`)
  const to = op.to ? shortHex(op.to) : 'your address'
  const amount = op.amountUsdc ? `${usd(op.amountUsdc)} USDC` : 'USDC'
  if (op.asset && op.asset !== 'USDC') texts.push(`${done ? 'Swapped' : 'Swap'} ${amount} to ${ASSET[op.asset] ?? op.asset} and ${done ? 'sent' : 'send'} it to ${to}`)
  else texts.push(`${done ? 'Sent' : 'Send'} ${amount} to ${to}`)
  if (op.feeUsdc && BigInt(op.feeUsdc) > 0n) texts.push(`${done ? 'Paid' : 'Pay'} Mamoru's fee, ${usd(op.feeUsdc)} USDC`)
  if (op.gasPaybackUsdc && BigInt(op.gasPaybackUsdc) > 0n) texts.push(`${done ? 'Paid' : 'Pay'} back network fees, ${usd(op.gasPaybackUsdc)} USDC`)
  return texts.map((text) => ({ text, state }))
}

/** How long a settled withdrawal stays in the notice area before it lives only in History. */
export const WITHDRAW_NOTE_MS = 2 * 60_000

/**
 * The withdrawal the notice area shows: the newest owner withdrawal that named a tier, while it is in flight or for
 * WITHDRAW_NOTE_MS after it confirmed. A failed one is the retry note's (today's), not this one's.
 */
export function withdrawInFlight(ops: readonly OpView[], now: number = Date.now()): OpView | null {
  const mine = ops.filter((o) => o.kind === 'transfer' && o.opId.startsWith('own-') && o.tier !== undefined)
  const seq = (o: OpView) => Number(/^own-(\d+)-/.exec(o.opId)?.[1] ?? -1)
  const last = mine.reduce<OpView | null>((a, o) => (!a || seq(o) > seq(a) ? o : a), null)
  if (!last || last.state === 'failed') return null
  if (last.state === 'confirmed') return now - Date.parse(last.updatedAt) < WITHDRAW_NOTE_MS ? last : null
  return last
}

/** The note's closed line: "Withdrawing 120.00 USDC to 0x12…ab · 4 steps, one transaction · waiting for the network". */
export function withdrawNoteLine(op: OpView): string {
  const n = withdrawSteps(op).length
  const amount = op.amountUsdc ? `${usd(op.amountUsdc)} USDC` : 'USDC'
  const verb = op.state === 'confirmed' ? 'Withdrew' : 'Withdrawing'
  return `${verb} ${amount} to ${op.to ? shortHex(op.to) : 'your address'} · ${n} step${n === 1 ? '' : 's'}, one transaction · ${op.state === 'confirmed' ? tierCopy.done : tierCopy.waiting}`
}
