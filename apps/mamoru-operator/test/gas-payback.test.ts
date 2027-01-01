// otto/mamoru#326: what the relayer advances to a Safe's gas reserve is paid back in the owner's next withdrawal.
import { describe, expect, test } from 'bun:test'
import type { Observation } from '@mamoru/decide'
import { POLICIES } from '@mamoru/policy'
import { baseRegistry } from '@mamoru/registry'
import { sqrtRatioAtTick } from '@mamoru/uniswap-v3/quote'
import { inUsdc } from '../src/chain.ts'
import { GAS_PAYBACK_MIN, advanceUsdc, gasPaybackOwed, type GasAdvance } from '../src/gas-payback.ts'
import type { Operator } from '../src/operator.ts'
import type { AccountState, StoredOp } from '../src/state.ts'
import { RELAYER, SAFE, TO, ctx, quiet, sign, world } from './owner-world.ts'

const POOL = 'pool:WETH/USDC/3000'
const TICK = -202_500
const ETH = 10n ** 18n
const advance = (usdc: string, n = 1): GasAdvance => ({ at: '2027-01-02T00:00:00.000Z', wei: '1', usdc, txHash: `0x${n}` })
const paid = (state: StoredOp['state'], gasPaybackUsdc?: string): StoredOp =>
  ({ opId: `own-${state}-${gasPaybackUsdc}`, kind: 'transfer', state, updatedAt: '2027-01-02T00:00:00Z', amountUsdc: '1000000', ...(gasPaybackUsdc === undefined ? {} : { gasPaybackUsdc }) }) as StoredOp
const prices = (spot: number, twap: number | null) =>
  ({ ethPrice: { pool: POOL, sqrtPriceX96: sqrtRatioAtTick(spot), token0: 'WETH' }, pools: [{ name: POOL, twapTick: twap }] }) as unknown as Observation

describe('gasPaybackOwed', () => {
  test('every advance less what withdrawals paid; a failed one paid nothing, one being sent counts', () => {
    expect(gasPaybackOwed(undefined, [])).toBe(0n)
    expect(gasPaybackOwed([advance('700000'), advance('300000', 2)], [])).toBe(1_000_000n)
    expect(gasPaybackOwed([advance('700000')], [paid('failed', '700000')])).toBe(700_000n)
    for (const s of ['proposed', 'submitted', 'confirmed'] as const) expect(gasPaybackOwed([advance('700000')], [paid(s, '700000')])).toBe(0n)
    expect(gasPaybackOwed([advance('700000'), advance('300000', 2)], [paid('confirmed', '700000'), paid('confirmed')])).toBe(300_000n)
  })
  test('never below zero, and nothing under the minimum', () => {
    expect(gasPaybackOwed([advance('1')], [paid('confirmed', '700000')])).toBe(0n)
    expect(gasPaybackOwed([advance((GAS_PAYBACK_MIN - 1n).toString())], [])).toBe(0n)
    expect(gasPaybackOwed([advance(GAS_PAYBACK_MIN.toString())], [])).toBe(GAS_PAYBACK_MIN)
  })
  test('an advance that cannot be read is left out; a payment that cannot be read stops the charge', () => {
    expect(gasPaybackOwed([advance('x'), null as never, advance('700000', 2)], [])).toBe(700_000n)
    expect(gasPaybackOwed([advance('700000')], [paid('confirmed', 'x')])).toBe(0n)
  })
})

describe('advanceUsdc', () => {
  const at = (tick: number) => inUsdc(POOL, 'WETH', ETH, sqrtRatioAtTick(tick), baseRegistry)
  test('the lower of spot and TWAP, and the spot when there is no TWAP', () => {
    expect(at(TICK)).toBeGreaterThan(1_000_000_000n)
    expect(advanceUsdc(ETH, prices(TICK + 500, TICK), 'WETH', baseRegistry)).toBe(at(TICK))
    expect(advanceUsdc(ETH, prices(TICK - 500, TICK), 'WETH', baseRegistry)).toBe(at(TICK - 500))
    expect(advanceUsdc(ETH, prices(TICK, null), 'WETH', baseRegistry)).toBe(at(TICK))
  })
  test('no price: null', () => {
    expect(advanceUsdc(ETH, { ethPrice: { pool: POOL, sqrtPriceX96: 0n, token0: 'WETH' }, pools: [] } as unknown as Observation, 'WETH', baseRegistry)).toBeNull()
  })
})

const flags = (...on: string[]) => ({ opsFlags: () => Object.fromEntries(on.map((f) => [f, true])), opsScopedFlags: () => Object.fromEntries(on.map((f) => [f, null])) })

/** The ERC-20 transfers (recipient, amount) inside the Safe transaction the relayer sent, alone or in its MultiSend payload. */
const transfers = (data: string) => [...data.matchAll(/a9059cbb([0-9a-f]{64})([0-9a-f]{64})/gi)].map((m) => ({ to: `0x${m[1]!.slice(24)}`.toLowerCase(), amount: BigInt(`0x${m[2]}`) }))

async function withdraw(usdc: bigint, amount: string, on: string[], owes = '700000', acc0: Partial<AccountState> = {}) {
  const w = world(usdc, flags(...on))
  w.chain.deployed = true
  const { acc } = (w.op as unknown as { account: (c: typeof ctx) => { acc: AccountState } }).account(ctx)
  Object.assign(acc, { gasAdvances: [advance(owes)] }, acc0)
  const plan = (await quiet(() => w.op.prepareTransfer(ctx, { to: TO, amountUsdc: amount }))).out
  await quiet(() => w.op.submit(ctx, 'transfer', sign(plan.ownerTx)))
  return { w, acc, plan, sent: transfers(String(w.sent.at(-1)?.data ?? '')), op: acc.ops.find((o) => o.kind === 'transfer')! }
}

describe('a withdrawal pays back the gas advanced (#326)', () => {
  test('in scope: on top of the amount, on its own line, recorded, and not asked again', async () => {
    const { w, plan, sent, op } = await withdraw(5_000_000n, '1000000', ['gas_payback'])
    expect(sent).toEqual([{ to: TO.toLowerCase(), amount: 1_000_000n }, { to: RELAYER, amount: 700_000n }])
    expect(plan.ownerTx.summary.filter((l: string) => l.startsWith('Pay back network fees: 0.70 USDC'))).toHaveLength(1)
    expect(plan.gasPayback).toEqual({ usdc: '700000', requestedUsdc: '1000000', sentUsdc: '1000000' })
    expect(plan.fee).toBeUndefined()
    expect(op).toMatchObject({ amountUsdc: '1000000', gasPaybackUsdc: '700000' })
    const again = (await quiet(() => w.op.prepareTransfer(ctx, { to: TO, amountUsdc: '1000000' }))).out
    expect(again.gasPayback).toBeUndefined()
  })
  test('out of scope: nothing is charged', async () => {
    const { plan, sent, op } = await withdraw(5_000_000n, '1000000', [])
    expect(sent).toEqual([{ to: TO.toLowerCase(), amount: 1_000_000n }])
    expect(plan.gasPayback).toBeUndefined()
    expect(op.gasPaybackUsdc).toBeUndefined()
  })
  test('the Safe cannot free both: it comes out of the amount, and the owner is told', async () => {
    const { plan, sent } = await withdraw(1_000_000n, '1000000', ['gas_payback'])
    expect(sent).toEqual([{ to: TO.toLowerCase(), amount: 300_000n }, { to: RELAYER, amount: 700_000n }])
    expect(plan.ownerTx.summary.some((l: string) => l.startsWith('It comes out of this withdrawal: your Safe cannot free 1.70 USDC, so 0.30 USDC is sent'))).toBe(true)
  })
  test('a withdrawal no larger than what is owed goes in full and pays nothing', async () => {
    for (const amount of ['700000', '500000']) {
      const { plan, sent } = await withdraw(5_000_000n, amount, ['gas_payback'])
      expect(sent).toEqual([{ to: TO.toLowerCase(), amount: BigInt(amount) }])
      expect(plan.gasPayback).toBeUndefined()
    }
  })
  test('books that cannot be read never stop a withdrawal', async () => {
    for (const gasAdvances of [5, 'x', [{}], {}] as never[]) {
      const { sent } = await withdraw(5_000_000n, '1000000', ['gas_payback'], '0', { gasAdvances })
      expect(sent).toEqual([{ to: TO.toLowerCase(), amount: 1_000_000n }])
    }
  })
  test('beside the yield fee: two lines, two transfers; short of both, one sentence with the total', async () => {
    const ops = () => [{ opId: 'eng-h1', kind: 'reduce', state: 'confirmed', updatedAt: '2026-11-05T10:00:00Z', txHash: '0xaa', facts: { at: '2026-11-05T10:00:00.000Z', gasWei: '1', fees: [{ tokenId: '1', pool: POOL, fee0: '1', fee1: '1', usdc: '2000000' }], feeable: true } }] as unknown as StoredOp[]
    const both = await withdraw(5_000_000n, '1000000', ['gas_payback', 'yield_fee'], '700000', { ops: ops() })
    expect(both.sent).toEqual([{ to: TO.toLowerCase(), amount: 1_000_000n }, { to: RELAYER, amount: 200_000n }, { to: RELAYER, amount: 700_000n }])
    const short = await withdraw(1_000_000n, '1000000', ['gas_payback', 'yield_fee'], '700000', { ops: ops() })
    expect(short.sent).toEqual([{ to: TO.toLowerCase(), amount: 100_000n }, { to: RELAYER, amount: 200_000n }, { to: RELAYER, amount: 700_000n }])
    expect(short.plan.ownerTx.summary.filter((l: string) => l.includes('of this withdrawal'))).toEqual([expect.stringMatching(/^Both come out of this withdrawal: your Safe cannot free 1\.90 USDC, so 0\.10 USDC is sent/)])
    // Larger than the fee, not than both: the fee is charged as always and the gas waits.
    const fee = await withdraw(5_000_000n, '800000', ['gas_payback', 'yield_fee'], '700000', { ops: ops() })
    expect(fee.sent).toEqual([{ to: TO.toLowerCase(), amount: 800_000n }, { to: RELAYER, amount: 200_000n }])
  })
})

describe('a refill is kept as an advance (#326)', () => {
  async function refill(on: string[], over: Partial<Observation> = {}) {
    const w = world(0n, flags(...on))
    w.chain.safeEth = 1n
    const acc = { accountKey: 'k', ctx, active: true, policyId: POLICIES['conservador-live-v2']!.policyId, grants: [], ops: [] } as unknown as AccountState
    w.state.accounts.k = acc
    const obs = { ...prices(TICK, TICK), account: { address: SAFE }, native: 1n, gas: { maxFeePerGas: 1_000_000n, opGasUnits: 5_100_000n }, positions: [{ tokenId: 1n, liquidity: 10n }], balances: {}, ...over } as unknown as Observation
    await quiet(() => (w.op as unknown as { refillReserve(a: AccountState, o: Observation): Promise<void> }).refillReserve(acc, obs))
    return { acc, sent: w.sent.filter((t) => t.to.toLowerCase() === SAFE.toLowerCase() && !t.data) }
  }
  test('in scope: the ETH sent plus the gas of sending it, in USDC', async () => {
    const { acc, sent } = await refill(['gas_payback'])
    expect(sent).toHaveLength(1)
    const wei = sent[0]!.value! + 200_000n * 10_000_000n
    expect(acc.gasAdvances).toMatchObject([{ wei: wei.toString(), usdc: inUsdc(POOL, 'WETH', wei, sqrtRatioAtTick(TICK), baseRegistry).toString() }])
    expect(gasPaybackOwed(acc.gasAdvances, [])).toBeGreaterThan(GAS_PAYBACK_MIN)
  })
  test('out of scope, or with no price: the refill goes and nothing is kept', async () => {
    for (const r of [await refill([]), await refill(['gas_payback'], { ethPrice: undefined as never }), await refill(['gas_payback'], { ethPrice: { pool: POOL, sqrtPriceX96: 0n, token0: 'WETH' } })]) {
      expect(r.sent).toHaveLength(1)
      expect(r.acc.gasAdvances).toBeUndefined()
    }
  })
})
