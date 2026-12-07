// otto/mamoru#520 (Ot, 3 and 7 Dec): the visitor's example account. A visitor sees, read-only, the same screens an
// account gets after its deposit, on a Lab replay frozen in sep2026-10530.json (scripts/example-account.ts): 10,530 USDC
// run by the production engine over a real month of Base (2026-09-01..10-01) on the policy a new account gets today
// (conservador-live-v8: Stable in the Morpho vault, WETH/USDC, USDC/cbBTC). Every figure
// here is that replay's, turned into the payloads the API returns for an account; nothing is drawn for the example.
//
// The month is moved so that it ends now: the replay's last sample is "now" and the account opened 30 days ago. The
// amounts, prices, ranges and the order of every operation stay what the replay recorded. Mamoru's fee (10 % of the
// income: fees collected and vault yield, as vs-idle.ts charges it) is taken off as for any account; the replay does not.
import type { ApyView, FundingView, Hex0x, OpView, YieldLedgerView } from '@mamoru/domain'
import { conservadorLiveV8 } from '@mamoru/policy'
import type { ValueSeriesView, VsIdleView } from '../api/client.ts'
import replay from './sep2026-10530.json'

type Replay = typeof replay
type Op = Replay['ops'][number]

/** The key the example's reads are cached under. Never an account's: real keys are hex. */
export const EXAMPLE_KEY = 'example'
/** Read-only: no Safe. The zero address names nothing anyone holds. */
const NO_SAFE = '0x0000000000000000000000000000000000000000' as Hex0x
/** apps/mamoru-app/src/api/accounts/vs-idle.ts MAMORU_FEE_BPS (test/web/example-account.test.ts checks they agree). */
export const EXAMPLE_FEE_BPS = 1_000n
/** The policy's buckets (packages/policy conservadorLiveV8), weights in basis points: the vault first, as Working capital orders them. */
const WEIGHTS: Record<string, number> = { [replay.vault.pool]: 5000, 'pool:WETH/USDC/3000': 2500, 'pool:USDC/cbBTC/500': 2500 }
const DAY_S = 86_400
const YEAR_S = 365 * DAY_S

/** The deposit, whole USDC. */
export const EXAMPLE_DEPOSIT = Number(replay.depositUsdc)

const usd = (raw: bigint | number) => Math.round(Number(raw) / 1e4) / 100
const dayOf = (ms: number) => new Date(ms).toISOString().slice(0, 10)
/** A harvest or a range move took the fees out of its position: income, collected. */
const collects = (o: Op) => o.kind === 'harvest' || o.kind === 'rerange'

/** Everything the screens read, at `now` (ms). */
export function exampleAccount(now: number = Date.now()) {
  const shift = now - replay.source.to * 1000
  const at = (t: number) => t * 1000 + shift
  const iso = (t: number) => new Date(at(t)).toISOString()
  const openedAt = at(replay.source.from)
  const deposit = BigInt(replay.depositUsdc) * 1_000_000n
  const fee = (collected: bigint) => (collected * EXAMPLE_FEE_BPS) / 10_000n

  // The fees each operation collected, and what Mamoru charges on them, up to a time.
  const collectedUntil = (t: number) => replay.ops.reduce((n, o) => (collects(o) && o.t <= t ? n + BigInt(o.fees) : n), 0n)
  const gasUntil = (t: number) => replay.ops.reduce((n, o) => (o.t <= t ? n + BigInt(o.gas) : n), 0n)
  // The vault's growth up to a time (its yield), and the income Mamoru's fee is charged on: fees collected and that yield.
  const vaultYieldAt = (t: number) => BigInt(replay.vault.yield.findLast((y) => y.t <= t)?.usdc ?? '0')
  const incomeUntil = (t: number) => collectedUntil(t) + vaultYieldAt(t)
  const end = replay.source.to
  const collected = collectedUntil(end)
  const income = incomeUntil(end)
  const feeOwed = fee(income)
  const endValue = BigInt(replay.metrics.end) - feeOwed

  // Positions at the last sample. What the value has beyond them is the fees not collected yet and the idle USDC.
  const positions: FundingView['positions'] = replay.positions.map((p, i) => {
    const value = p.amounts.reduce((n, a) => n + BigInt(a.valueUsdc), 0n)
    const usdc = p.amounts.find((a) => a.token === 'USDC')?.amount ?? '0'
    const cbbtc = p.amounts.find((a) => a.token === 'cbBTC')?.amount ?? '0'
    return { tokenId: `example-${i + 1}`, pool: p.pool, liquidity: p.liquidity, inRange: p.tick >= p.tickLower && p.tick < p.tickUpper, amountUsdc: usdc, amountCbbtc: cbbtc, valueUsdc: value.toString(), range: { lower: p.tickLower, upper: p.tickUpper, tick: p.tick }, amounts: p.amounts }
  })
  // The Stable half: the Morpho vault, worth its deposit grown by the vault's share price.
  const vaultValue = replay.vault.valueUsdc
  positions.unshift({ tokenId: replay.vault.pool, pool: replay.vault.pool, liquidity: (BigInt(replay.vault.depositUsdc) * 10n ** 12n).toString(), inRange: true, amountUsdc: vaultValue, amountCbbtc: '0', valueUsdc: vaultValue, amounts: [{ token: 'USDC', amount: vaultValue, decimals: 6, valueUsdc: vaultValue }], vault: { name: replay.vault.pool, label: 'Morpho · Gauntlet USDC Prime', shares: (BigInt(replay.vault.depositUsdc) * 10n ** 12n).toString(), withdrawableUsdc: vaultValue } })
  const placed = positions.reduce((n, p) => n + BigInt(p.valueUsdc!), 0n)
  const accrued = BigInt(replay.metrics.fees) - collected
  const idle = BigInt(replay.metrics.end) - placed - accrued
  const idleRows = idle > 0n ? [{ token: 'USDC', amount: idle.toString(), decimals: 6, valueUsdc: idle.toString() }] : []
  const total = placed + (idle > 0n ? idle : 0n)
  const readAt = new Date(now).toISOString()

  const funding: FundingView = {
    address: NO_SAFE,
    deployed: true,
    block: 0,
    usdc: (idle > 0n ? idle : 0n).toString(),
    // The gas reserve the policy keeps on the Safe (Mamoru tops it up), apart from the money.
    eth: conservadorLiveV8.gasReserveWei.toString(),
    capUsdc: (deposit * 10n).toString(),
    cbbtc: '0',
    gasReserveWei: conservadorLiveV8.gasReserveWei.toString(),
    active: true,
    idle: idleRows,
    positions,
    engine: { placing: false, nextReviewAt: new Date(now + 5 * 60_000).toISOString() },
    approval: { validUntil: Math.floor(now / 1000) + 300 * DAY_S, renewDue: false, expired: false, policyId: replay.source.policyId },
    money: {
      totalUsdc: total.toString(),
      complete: true,
      inFlight: [],
      chains: [{ chainId: 8453, safe: NO_SAFE, explorerUrl: '', read: { block: 0, at: readAt, stale: false }, idle: idleRows, positions: positions.map((p) => ({ ...p, chainId: 8453 })), gas: { symbol: 'ETH', amount: conservadorLiveV8.gasReserveWei.toString() }, totalUsdc: total.toString() }],
    },
  }

  // Total value at the close of each UTC day of the example's own month, the last day up to now.
  const closes = new Map<string, { t: number; value: number }>()
  for (const h of replay.hourly) closes.set(dayOf(at(h.t)), { t: h.t, value: h.value })
  const days = [...closes].map(([day, c]) => {
    const value = BigInt(Math.round(c.value * 100)) * 10_000n - fee(incomeUntil(c.t))
    return { day, t: c.t, value }
  })
  const since = days[0]!.day
  const netDeposited = { usd: EXAMPLE_DEPOSIT, status: 'complete' as const, since }
  const valueSeries: ValueSeriesView = { asOf: readAt, points: days.map((d) => ({ day: d.day, usd: usd(d.value), deposited: EXAMPLE_DEPOSIT })), chains: [8453], netDeposited }

  // Capital that worked per pool (USDC x seconds), over the month and the last 24 h, from the replay.
  const workedOf = (rows: { pool: string; usdSeconds: number }[]) => rows.reduce((n, r) => n + r.usdSeconds, 0) / 1e6
  const poolFees = (pool: string, from: number) =>
    pool === replay.vault.pool ? Number(vaultYieldAt(end) - vaultYieldAt(from)) / 1e6 : replay.ops.reduce((n, o) => (collects(o) && o.pool === pool && o.t > from ? n + Number(o.fees) : n), 0) / 1e6
  const aprOf = (fees: number, usdSeconds: number) => (usdSeconds > 0 ? Math.round((fees / usdSeconds) * YEAR_S * 1000) / 10 : null)
  const net = 1 - Number(EXAMPLE_FEE_BPS) / 10_000
  const pools = Object.keys(WEIGHTS).map((pool) => {
    const month = (replay.worked.month.find((r) => r.pool === pool)?.usdSeconds ?? 0) / 1e6
    const fees = poolFees(pool, 0)
    return { pool, earnedUsd: Math.round(fees * net * 100) / 100, aprPct: aprOf(fees * net, month) }
  })
  const apr30 = aprOf((Number(income) / 1e6) * net, workedOf(replay.worked.month))
  const last24 = Object.keys(WEIGHTS).reduce((n, pool) => n + poolFees(pool, end - DAY_S), 0)
  const apr24 = aprOf(last24 * net, workedOf(replay.worked.day))

  const gas = gasUntil(end)
  const netUsd = endValue - deposit
  const vsIdle: VsIdleView = {
    asOf: readAt,
    totalUsd: usd(endValue),
    valueUsd: usd(endValue),
    netDeposited,
    since,
    breakdown: { feesUsd: usd(BigInt(replay.metrics.fees) + vaultYieldAt(end)), priceMoveUsd: Math.round((usd(netUsd) - usd(BigInt(replay.metrics.fees) + vaultYieldAt(end)) + usd(feeOwed) + usd(gas)) * 100) / 100, costsUsd: -usd(gas), mamoruFeeUsd: -usd(feeOwed), netUsd: usd(netUsd) },
    pendingUsd: 0,
    pools,
    savingsUsd: 0,
    apr: { pct: apr30, reason: null },
    apr24h: { pct: apr24, reason: null },
    status: 'complete',
    notCounted: [],
    // The last day is the figure above it, as vs-idle.ts sets it.
    series: days.map((d, k) => ({ day: d.day, netUsd: k === days.length - 1 ? usd(netUsd) : usd(d.value - deposit), yieldUsd: usd(incomeUntil(d.t)), costsUsd: -usd(gasUntil(d.t)), feeUsd: -usd(fee(incomeUntil(d.t))) })),
    values: days.map((d) => ({ day: d.day, usd: usd(d.value) })),
  }

  const yieldLedger: YieldLedgerView = {
    asOf: readAt,
    accruedUsd: accrued.toString(),
    collectedUsd: income.toString(),
    earnedSoFarUsd: (income + accrued - feeOwed).toString(),
    gasPaidWei: null,
    // The value against holding the first entry mix, from the replay's own hold series.
    valueVsHoldUsd: (BigInt(Math.round(replay.hourly.at(-1)!.value * 100)) * 10_000n - BigInt(Math.round(replay.hourly.at(-1)!.hodl * 100)) * 10_000n).toString(),
    feeAccruedUsd: feeOwed.toString(),
    earnedDaily: days.map((d) => ({ day: d.day, earnedUsd: (incomeUntil(d.t) - fee(incomeUntil(d.t))).toString() })),
    lastBalance: { totalUsd: total.toString(), readAt },
    worked: { asOf: readAt, day: replay.worked.day, month: replay.worked.month },
    earnedStatus: 'complete',
  }

  // The pools' own fee rates over the month and its last day, gross (before Mamoru's fee), as the public APY read gives them.
  const apy: ApyView = {
    pool: replay.source.policyId,
    currentPct: aprOf(last24, workedOf(replay.worked.day)),
    currentWindow: '24h',
    currentSource: 'Example account: the fees its pools paid in the replay',
    monthlyPct: aprOf(Number(income) / 1e6, workedOf(replay.worked.month)),
    monthlySource: 'Example account: the fees its pools paid in the replay',
    asOf: readAt,
    byPool: Object.entries(WEIGHTS).map(([pool, weight]) => ({
      pool,
      weight,
      currentPct: aprOf(poolFees(pool, end - DAY_S), (replay.worked.day.find((r) => r.pool === pool)?.usdSeconds ?? 0) / 1e6),
      monthlyPct: aprOf(poolFees(pool, 0), (replay.worked.month.find((r) => r.pool === pool)?.usdSeconds ?? 0) / 1e6),
    })),
  }

  // History: the deposit and the start, then every operation the engine made, as the operator's journal names them.
  const engine: OpView[] = replay.ops.map((o, k) => {
    const id = `eng-example-${k}-${o.kind}`
    if (o.kind === 'vault_deposit') return { opId: id, kind: 'enter', state: 'confirmed', step: 'vault_deposit', pool: o.pool, tokenIn: 'USDC', tokenOut: o.pool, amountIn: o.spend?.[0]?.amount, block: o.block, updatedAt: iso(o.t), code: o.code }
    const base = { opId: id, kind: o.kind === 'enter_swap' || o.kind === 'enter_mint' || o.kind === 'increase_liquidity' ? ('enter' as const) : ('reduce' as const), state: 'confirmed' as const, step: o.kind as OpView['step'], pool: o.pool, block: o.block, updatedAt: iso(o.t), code: o.code }
    if (o.kind === 'harvest') return { ...base, facts: { at: iso(o.t), gasWei: '0', gasUsdc: o.gas, fees: [{ tokenId: '', pool: o.pool, fee0: '0', fee1: '0', usdc: o.fees }] } }
    if (o.kind === 'enter_swap' && 'spend' in o && o.spend?.[0]) {
      const [a, b] = o.pool.replace(/^pool:/, '').split('/') as [string, string]
      return { ...base, tokenIn: o.spend[0].token, tokenOut: o.spend[0].token === a ? b : a, amountIn: o.spend[0].amount }
    }
    return base
  })
  const first = replay.ops[0]!
  const owner: OpView[] = [
    { opId: `dep-example-${first.block}`, kind: 'deposit', state: 'confirmed', amountUsdc: deposit.toString(), block: first.block - 2, updatedAt: iso(replay.source.from) },
    { opId: 'own-1-activate', kind: 'activate', state: 'confirmed', block: first.block - 1, updatedAt: iso(replay.source.from) },
  ]
  const ops = [...owner, ...engine].reverse()

  return { openedAt, funding, valueSeries, vsIdle, yieldLedger, apy, ops, total, endValue }
}

export type ExampleAccount = ReturnType<typeof exampleAccount>
