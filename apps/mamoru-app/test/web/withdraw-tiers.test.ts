import { describe, expect, test } from 'bun:test'
import type { FundingView, OpView } from '@mamoru/domain'
import { historyRows } from '../../src/web/lib/history.ts'
import { maxOptions, pickTier, savingsMax, savingsShortMessage, WITHDRAW_NOTE_MS, withdrawInFlight, withdrawNoteLine, withdrawRequest, withdrawSteps, withdrawTiersFor } from '../../src/web/lib/withdraw-tiers.ts'

// otto/mamoru#202 (withdraw_tiers): the savings figure, the path a typed amount takes at its boundaries, the steps of a
// withdrawal and where they show (the notice area while it settles, one History row after).

const VAULT = 'vault:gtUSDCp'
const POOL = 'pool:WETH/USDC/3000'
const TO = `0x${'c'.repeat(40)}` as `0x${string}`
const TX = `0x${'1'.repeat(64)}` as `0x${string}`

const vaultRow = (assets: bigint, withdrawable: bigint): FundingView['positions'][number] => ({
  tokenId: VAULT,
  pool: VAULT,
  liquidity: '1',
  inRange: true,
  amountUsdc: assets.toString(),
  amountCbbtc: '0',
  valueUsdc: assets.toString(),
  vault: { name: VAULT, label: 'Morpho', shares: '1', withdrawableUsdc: withdrawable.toString() },
})
const lpRow: FundingView['positions'][number] = { tokenId: '7', pool: POOL, liquidity: '1', inRange: true, amountUsdc: '50000000', amountCbbtc: '0', valueUsdc: '100000000' }

describe('savingsMax', () => {
  test('idle USDC plus a vault that can pay all of it; positions do not count', () => {
    expect(savingsMax({ usdc: '10000000', positions: [vaultRow(40_000_000n, 40_000_000n), lpRow] })).toBe(50_000_000n)
  })
  test('a vault short of liquidity counts 99 % of what it can pay, less a cent', () => {
    expect(savingsMax({ usdc: '0', positions: [vaultRow(40_000_000n, 20_000_000n)] })).toBe(19_790_000n)
  })
  test('floored to the cent', () => {
    expect(savingsMax({ usdc: '1234567', positions: [] })).toBe(1_230_000n)
  })
})

describe('pickTier at the boundaries', () => {
  const savings = 50_000_000n
  const total = 150_000_000n
  test('exactly the savings figure: savings', () => expect(pickTier(savings, savings)).toBe('savings'))
  test('savings + 1 unit: everything', () => expect(pickTier(savings + 1n, savings)).toBe('all'))
  test('the total: everything', () => expect(pickTier(total, savings)).toBe('all'))
  test('above the total: everything (the operator refuses it, as today)', () => expect(pickTier(total + 1n, savings)).toBe('all'))
  test('zero savings: everything', () => expect(pickTier(1n, 0n)).toBe('all'))
})

describe('maxOptions', () => {
  test('two chips when savings pay less than everything', () => {
    expect(maxOptions(50_000_000n, 148_500_000n).map((m) => [m.tier, m.label, m.amount])).toEqual([
      ['savings', 'Max from savings', 50_000_000n],
      ['all', 'Max from everything', 148_500_000n],
    ])
  })
  test('one chip when savings pay it all, never above today\'s Max', () => {
    expect(maxOptions(100_000_000n, 99_000_000n).map((m) => [m.tier, m.label, m.amount])).toEqual([['savings', 'Max', 99_000_000n]])
    expect(maxOptions(99_000_000n, 99_000_000n).map((m) => m.amount)).toEqual([99_000_000n])
    // Whatever the figures, no chip offers more than today's Max, and each chip's amount takes its own path.
    for (const [sv, ev] of [[1n, 2n], [5n, 5n], [7n, 3n], [0n, 4n]] as const)
      for (const m of maxOptions(sv, ev)) {
        expect(m.amount <= ev).toBe(true)
        expect(pickTier(m.amount, sv)).toBe(m.tier)
      }
  })
})

test('SAVINGS_SHORT becomes the owner line with the figure', () => {
  expect(savingsShortMessage('savings can pay about 3.00 USDC right now, less than 3.000001; nothing is unwound on this path')).toBe('Savings can pay $3.00 right now. Take this amount from everything (Mamoru unwinds part of your positions), or enter a smaller amount.')
  expect(savingsShortMessage('the Safe can free about 1 USDC')).toBeNull()
})

const at = (min: number) => new Date(Date.parse('2026-12-04T12:00:00.000Z') + min * 60_000).toISOString()
const withdrawal = (p: Partial<OpView> = {}): OpView => ({
  opId: 'own-3-transfer',
  kind: 'transfer',
  state: 'submitted',
  updatedAt: at(0),
  amountUsdc: '120000000',
  to: TO,
  tier: 'all',
  vaultOut: [{ vault: VAULT, amountUsdc: '40000000' }],
  unwind: [{ pool: POOL, tokenId: '7', bps: 3500 }],
  swapBack: [{ token: 'WETH', pool: POOL }],
  feeUsdc: '880000',
  ...p,
})

describe('withdrawSteps', () => {
  test('in the order the transaction runs them, all in flight together', () => {
    const steps = withdrawSteps(withdrawal())
    expect(steps.map((s) => s.text)).toEqual([
      'Take 40.00 USDC out of Morpho vault',
      'Unwind 35% of your USDC / WETH position',
      'Swap WETH back to USDC',
      'Send 120.00 USDC to 0xcccc…cccc',
      "Pay Mamoru's fee, 0.88 USDC",
    ])
    expect(new Set(steps.map((s) => s.state))).toEqual(new Set(['active']))
    // otto/mamoru#326: network fees paid back are the last step.
    expect(withdrawSteps(withdrawal({ gasPaybackUsdc: '700000' })).slice(-2).map((s) => s.text)).toEqual(["Pay Mamoru's fee, 0.88 USDC", 'Pay back network fees, 0.70 USDC'])
  })
  test('confirmed: past tense, all done', () => {
    const steps = withdrawSteps(withdrawal({ state: 'confirmed', txHash: TX }))
    expect(steps[1]!.text).toBe('Unwound 35% of your USDC / WETH position')
    expect(steps.every((s) => s.state === 'done')).toBe(true)
  })
})

describe('the notice area', () => {
  const now = Date.parse(at(0))
  test('shows a tiered withdrawal while it settles', () => {
    expect(withdrawInFlight([withdrawal()], now)?.opId).toBe('own-3-transfer')
    expect(withdrawNoteLine(withdrawal())).toBe('Withdrawing 120.00 USDC to 0xcccc…cccc · 5 steps, one transaction · waiting for the network')
  })
  test('keeps it for two minutes after it confirms, then leaves it to History', () => {
    const done = withdrawal({ state: 'confirmed', txHash: TX })
    expect(withdrawInFlight([done], now + WITHDRAW_NOTE_MS - 1)).not.toBeNull()
    expect(withdrawInFlight([done], now + WITHDRAW_NOTE_MS)).toBeNull()
  })
  test('never a failed one (the retry note has it) nor one without a tier (flag off)', () => {
    expect(withdrawInFlight([withdrawal({ state: 'failed' })], now)).toBeNull()
    expect(withdrawInFlight([withdrawal({ tier: undefined })], now)).toBeNull()
  })
})

describe('History: one Withdraw row', () => {
  const rows = (ops: OpView[]) => historyRows(ops, { chainName: 'Base', now: Date.parse(at(60)) })
  test('with unwinds: one row, "5 steps", the steps listed', () => {
    const r = rows([withdrawal({ state: 'confirmed', txHash: TX })])
    expect(r).toHaveLength(1)
    expect(r[0]!.detail).toBe('5 steps')
    expect(r[0]!.steps?.[0]).toBe('1 of 5 · Took 40.00 USDC out of Morpho vault')
    expect(r[0]!.txHash).toBe(TX)
    expect(r[0]!.usdc).toEqual({ amount: '120000000', sign: '-' })
  })
  test('savings path or no tier: the row as today', () => {
    const plain = rows([withdrawal({ state: 'confirmed', txHash: TX, tier: undefined, unwind: undefined, swapBack: undefined })])
    const savings = rows([withdrawal({ state: 'confirmed', txHash: TX, tier: 'savings', unwind: undefined, swapBack: undefined })])
    expect(savings[0]!.steps).toBeUndefined()
    expect(savings[0]!.detail).toBe(plain[0]!.detail)
  })
})

describe('after SAVINGS_SHORT and on other sleeves', () => {
  const ok = (address: `0x${string}`) => ({ state: 'ok' as const, input: address, address })
  test('the retry is built from what is on screen now: an edited recipient, amount or asset is what goes', () => {
    const now = withdrawRequest({ raw: '4000000', dest: ok(`0x${'d'.repeat(40)}`), asset: 'EURC', available: true }, 'all')
    expect(now).toEqual({ body: { to: `0x${'d'.repeat(40)}`, amountUsdc: '4000000', asset: 'EURC', tier: 'all' } })
  })
  test('the retry runs the form\'s checks: no amount, an unresolved or invalid recipient, an unavailable asset', () => {
    expect(withdrawRequest({ raw: null, dest: ok(TO), asset: 'USDC', available: true }, 'all')).toEqual({ invalid: 'Enter an amount above zero.' })
    expect(withdrawRequest({ raw: '1', dest: { state: 'resolving', input: 'a.eth' }, asset: 'USDC', available: true }, 'all')).toEqual({ invalid: 'Enter where the USDC should go.' })
    expect(withdrawRequest({ raw: '1', dest: { state: 'invalid', input: '0x1', message: 'Not a valid address.' }, asset: 'USDC', available: true }, 'all')).toEqual({ invalid: 'Not a valid address.' })
    expect(withdrawRequest({ raw: '1', dest: ok(TO), asset: 'ETH', available: false }, 'all')).toEqual({ invalid: 'ETH is not available right now.' })
  })
  test('submit: the path by the amount; flag off: no tier at all', () => {
    const f = { raw: '50000001', dest: ok(TO), asset: 'USDC' as const, available: true }
    expect(withdrawRequest(f, (raw) => pickTier(raw, 50_000_000n))).toEqual({ body: { to: TO, amountUsdc: '50000001', tier: 'all' } })
    expect(withdrawRequest(f, null)).toEqual({ body: { to: TO, amountUsdc: '50000001' } })
  })
  test('the two Max options are for the Base sleeve with the flag only', () => {
    expect(withdrawTiersFor(true, 8453, 8453)).toBe(true)
    expect(withdrawTiersFor(true, 143, 8453)).toBe(false)
    expect(withdrawTiersFor(undefined, 8453, 8453)).toBe(false)
    expect(withdrawTiersFor(false, 8453, 8453)).toBe(false)
  })
})

describe('a late prepare reply (RequestGate)', () => {
  test('a reset after a prepare began drops its reply; the newest prepare is the one that may set state', async () => {
    const { RequestGate } = await import('../../src/web/lib/owner-flow.ts')
    const g = new RequestGate()
    const first = g.begin()
    expect(g.current(first)).toBe(true)
    g.cancel() // the owner edited the form
    expect(g.current(first)).toBe(false)
    const second = g.begin()
    expect(g.current(first)).toBe(false)
    expect(g.current(second)).toBe(true)
  })
})
