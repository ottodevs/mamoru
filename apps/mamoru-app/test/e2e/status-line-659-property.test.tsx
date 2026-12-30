import { expect, test } from 'bun:test'
import type { FundingView } from '@mamoru/domain'
import { statusLineAccount } from '../../src/web/fixtures/money.ts'
import { split } from '../../src/web/lib/money.ts'
import { engineStatus, idleFacts } from '../../src/web/routes/home.tsx'

// otto/mamoru#659: over random views with money on Base AND on Monad, no amount the page names (the waits, the renewals, the
// minimum, the fees, the limit) is negative, and together they never add up to more than the idle money there is.
let seed = 20261230
const rnd = () => ((seed = (seed * 1664525 + 1013904223) >>> 0) / 2 ** 32)
const pick = <T,>(xs: readonly T[]): T => xs[Math.floor(rnd() * xs.length)]!
const int = (a: number, b: number) => a + Math.floor(rnd() * (b - a + 1))
const cents = (n: number) => BigInt(n) * 10_000n
const CODES = ['DECIDE_WAIT_GAS', 'DECIDE_WAIT_DEPTH', 'DECIDE_ENTRY_PAUSED_FALL', 'DECIDE_ENTRY_PAUSED_SCHEDULED', 'DECIDE_WAIT_BRIDGE', 'DECIDE_WAIT_BUDGET', 'DECIDE_WAIT_VAULT_LIQUIDITY', 'DECIDE_WAIT_RENEWAL', 'DECIDE_SOMETHING_NEW', 'REMOTE_DEPTH_BELOW_BUDGET'] as const
const POOLS = [null, 'pool:USDC/USDT/100', 'pool:USDC/cbBTC/500', 'pool:WMON/USDC/3000']
type W = { bucket: string; pool: string | null; code: string; amountUsdc: string; hold?: 'buy' | 'sell'; keptUsdc?: string }
const waits = (withHold: boolean): W[] =>
  Array.from({ length: int(0, 4) }, () => ({
    bucket: pick(['stables', 'weth', 'btc']),
    pool: pick(POOLS),
    code: pick(CODES),
    amountUsdc: cents(int(1, 6000)).toString(),
    ...(withHold && rnd() < 0.15 ? { hold: pick(['buy', 'sell'] as const), ...(rnd() < 0.5 ? { keptUsdc: cents(int(0, 6000)).toString() } : {}) } : {}),
  }))
const peerEngine = () => ({
  ...(rnd() < 0.8 ? { waiting: waits(false) } : {}),
  ...(rnd() < 0.4 ? { savingsWait: { pendingUsdc: cents(int(1, 900)).toString(), floorUsdc: pick(['0', '1000000', '5000000']) } } : {}),
  ...(rnd() < 0.6 ? { vaultMinUsdc: pick(['0', '1000000', '5000000']) } : {}),
  asOf: '2026-12-30T11:40:00.000Z',
})

function view(): { f: FundingView; rejoin: string | null } {
  const a = statusLineAccount('a', 0)
  const baseChain = a.money!.chains[0]!
  const usdcBase = rnd() < 0.2 ? 0n : cents(int(1, 8000))
  const usdcMonad = rnd() < 0.2 ? 0n : cents(int(1, 8000))
  const weth = rnd() < 0.2 ? cents(int(5, 400)) : 0n
  const idleOf = (usdc: bigint, w = 0n) => [...(usdc > 0n ? [{ token: 'USDC', amount: usdc.toString(), decimals: 6, valueUsdc: usdc.toString() }] : []), ...(w > 0n ? [{ token: 'WETH', amount: '1', decimals: 18, valueUsdc: w.toString() }] : [])]
  const placed = cents(pick([0, 500, 5000, 100000]))
  const engine = {
    placing: false,
    nextReviewAt: '2026-12-30T11:53:00.000Z',
    ...(rnd() < 0.8 ? { waiting: waits(true) } : {}),
    ...(rnd() < 0.7 ? { vaultMinUsdc: pick(['0', '1000000', '5000000']) } : {}),
    ...(rnd() < 0.3 ? { savingsWait: { pendingUsdc: cents(int(1, 900)).toString(), floorUsdc: pick(['0', '1000000', '5000000']) } } : {}),
  }
  const idle = [...idleOf(usdcBase, weth), ...idleOf(usdcMonad)]
  const base = { ...baseChain, idle: idleOf(usdcBase, weth), positions: [], totalUsdc: (placed + usdcBase + weth).toString() }
  const monad = { ...baseChain, chainId: 143, positions: [], idle: idleOf(usdcMonad), totalUsdc: usdcMonad.toString(), ...(rnd() < 0.8 ? { engine: peerEngine() } : {}) }
  const f = {
    ...a, active: true, usdc: (usdcBase + usdcMonad).toString(), idle, positions: [], cbbtc: '0', engine,
    money: { totalUsdc: (placed + usdcBase + weth + usdcMonad).toString(), complete: true, chains: [base, monad], inFlight: [] },
    ...(rnd() < 0.3 ? { exposure: { totalUsdc: '1', capUsdc: '90000000', overUsdc: cents(int(0, 9000)).toString(), ...(rnd() < 0.1 ? { peerUnavailable: true } : {}) } } : {}),
  } as unknown as FundingView
  return { f, rejoin: rnd() < 0.2 ? pick(POOLS.slice(1) as string[]) : null }
}

test('money on Base and on Monad: nothing negative, nothing named beyond the idle money', () => {
  const N = 3000
  const bad: string[] = []
  for (let i = 0; i < N; i++) {
    const { f, rejoin } = view()
    const facts = idleFacts(f, rejoin)
    const parts = [facts.floorAmt, facts.feesAmt, facts.overAmt, facts.waitsAmt, facts.renewalTaken, ...facts.floors.map((x) => x.amount), ...facts.fees.map((x) => x.amount)]
    const idle = split(f, null).idle
    const named = facts.floorAmt + facts.feesAmt + facts.overAmt + facts.waitsAmt + facts.renewalTaken
    if (parts.some((p) => p < 0n) || named > idle || facts.floorAmt + facts.feesAmt + facts.overAmt > idle) bad.push(`${i}: named ${named} of idle ${idle}`)
    // The line never fails on any of it.
    expect(() => engineStatus(f, rejoin)).not.toThrow()
  }
  expect(bad.slice(0, 5)).toEqual([])
})
