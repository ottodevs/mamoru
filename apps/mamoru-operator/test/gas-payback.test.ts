// otto/mamoru#326: what the relayer advances to a Safe's gas reserve is paid back in the owner's next withdrawal.
import { describe, expect, test } from 'bun:test'
import type { Observation } from '@mamoru/decide'
import { POLICIES } from '@mamoru/policy'
import { address, baseRegistry } from '@mamoru/registry'
import { GAS_PAYBACK_MIN, gasPayback, type GasAdvance } from '../src/gas-payback.ts'
import type { Operator } from '../src/operator.ts'
import { usdcForWeiAtTick } from '../src/self-reserve.ts'
import type { AccountState, StoredOp } from '../src/state.ts'
import { RELAYER, SAFE, TO, ctx, quiet, sign, world } from './owner-world.ts'

const POOL = 'pool:WETH/USDC/3000'
const TICK = -202_500
const advance = (usdc: string, n = 1): GasAdvance => ({ at: '2027-01-02T00:00:00.000Z', wei: '1', usdc, txHash: `0x${n}` })
const paid = (state: StoredOp['state'], gasPaybackUsdc?: string): StoredOp =>
  ({ opId: `own-${state}-${gasPaybackUsdc}`, kind: 'transfer', state, updatedAt: '2027-01-02T00:00:00Z', amountUsdc: '1000000', ...(gasPaybackUsdc === undefined ? {} : { gasPaybackUsdc }) }) as StoredOp
/** What a withdrawal large enough not to meet the tenth pays. */
const owed = (a: GasAdvance[] | undefined, ops: StoredOp[]) => gasPayback(a, ops, 1_000_000_000n)?.pay ?? 0n

describe('gasPayback', () => {
  test('every advance less what withdrawals paid; a failed one paid nothing, one being sent counts', () => {
    expect(owed(undefined, [])).toBe(0n)
    expect(owed([advance('700000'), advance('300000', 2)], [])).toBe(1_000_000n)
    expect(owed([advance('700000')], [paid('failed', '700000')])).toBe(700_000n)
    for (const s of ['proposed', 'submitted', 'confirmed'] as const) expect(owed([advance('700000')], [paid(s, '700000')])).toBe(0n)
    expect(owed([advance('700000'), advance('300000', 2)], [paid('confirmed', '700000'), paid('confirmed')])).toBe(300_000n)
  })
  test('a withdrawal nobody knows the outcome of counts as paid, until a confirmed operation used its nonce', () => {
    for (const code of ['OWNER_TX_ERROR', 'OWNER_TX_UNTRACEABLE']) {
      const unread = { ...paid('failed', '700000'), code, safeNonce: '4' } as StoredOp
      const other = (safeNonce: string) => ({ ...paid('confirmed'), opId: 'own-other', safeNonce, block: 9 }) as StoredOp
      expect(owed([advance('700000')], [unread])).toBe(0n)
      expect(owed([advance('700000')], [unread, other('5')])).toBe(0n)
      expect(owed([advance('700000')], [unread, other('4')])).toBe(700_000n)
      // Found on chain later, or another that failed at that nonce: neither proves that it did not pay.
      expect(owed([advance('700000')], [{ ...unread, block: 9, lateIncluded: true }])).toBe(0n)
      expect(owed([advance('700000')], [unread, { ...other('4'), state: 'failed', code: 'OWNER_TX_FAILED', nonceSpent: true } as StoredOp])).toBe(0n)
      const { safeNonce: _, ...noNonce } = unread
      expect(owed([advance('700000')], [noNonce as StoredOp, other('4')])).toBe(0n)
    }
    expect(owed([advance('700000')], [{ ...paid('failed', '700000'), code: 'OWNER_TX_FAILED', safeNonce: '4' } as StoredOp])).toBe(700_000n)
  })
  test('never below zero, and nothing under the minimum', () => {
    expect(owed([advance('1')], [paid('confirmed', '700000')])).toBe(0n)
    expect(owed([advance((GAS_PAYBACK_MIN - 1n).toString())], [])).toBe(0n)
    expect(owed([advance(GAS_PAYBACK_MIN.toString())], [])).toBe(GAS_PAYBACK_MIN)
  })
  test('at most a tenth of the amount; the rest stays owed, and what it says adds up', () => {
    const a = [advance('700000'), { ...advance('300000', 2), at: '2027-02-01T00:00:00.000Z' }]
    expect(gasPayback(a, [], 4_000_000n)).toEqual({ pay: 400_000n, advanced: 1_000_000n, paid: 0n, left: 600_000n, refills: 2, since: '2027-01-02T00:00:00.000Z' })
    expect(gasPayback(a, [paid('confirmed', '400000')], 100_000_000n)).toMatchObject({ pay: 600_000n, paid: 400_000n, left: 0n })
    expect(gasPayback(a, [], GAS_PAYBACK_MIN * 10n)).toMatchObject({ pay: GAS_PAYBACK_MIN })
    expect(gasPayback(a, [], GAS_PAYBACK_MIN * 10n - 1n)).toBeNull()
  })
  test('an advance that cannot be read is left out; a payment that cannot be read stops the charge', () => {
    expect(owed([advance('x'), null as never, { usdc: '700000' } as never, advance('700000', 2)], [])).toBe(700_000n)
    expect(owed([advance('700000')], [paid('confirmed', 'x')])).toBe(0n)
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
  const to = (amount: bigint) => ({ to: TO.toLowerCase(), amount })
  const relayer = (amount: bigint) => ({ to: RELAYER, amount })
  const backLine = (plan: { ownerTx: { summary: string[] } }) => plan.ownerTx.summary.filter((l) => l.startsWith('Pay back network fees'))

  test('in scope: on top of the amount, on its own line, recorded, and not asked again', async () => {
    const { w, plan, sent, op } = await withdraw(20_000_000n, '10000000', ['gas_payback'])
    expect(sent).toEqual([to(10_000_000n), relayer(700_000n)])
    expect(backLine(plan)).toEqual([`Pay back network fees: 0.70 USDC to Mamoru's relayer ${RELAYER}. It advanced 0.70 USDC of gas to your Safe since 2027-01-02, in 1 top-up`])
    expect(plan.fee).toBeUndefined()
    expect(op).toMatchObject({ amountUsdc: '10000000', gasPaybackUsdc: '700000' })
    expect(backLine((await quiet(() => w.op.prepareTransfer(ctx, { to: TO, amountUsdc: '10000000' }))).out)).toEqual([])
  })
  test('out of scope: nothing is charged', async () => {
    const { plan, sent, op } = await withdraw(20_000_000n, '10000000', [])
    expect(sent).toEqual([to(10_000_000n)])
    expect(backLine(plan)).toEqual([])
    expect(op.gasPaybackUsdc).toBeUndefined()
  })
  test('a small one pays a tenth of itself, and the line says what is left and what was paid', async () => {
    const { w, acc, plan, sent } = await withdraw(20_000_000n, '4000000', ['gas_payback'])
    expect(sent).toEqual([to(4_000_000n), relayer(400_000n)])
    expect(backLine(plan)[0]).toEndWith('in 1 top-up; 0.30 USDC stays for your next withdrawal')
    acc.gasAdvances!.push(advance('100000', 2))
    const next = (await quiet(() => w.op.prepareTransfer(ctx, { to: TO, amountUsdc: '10000000' }))).out
    expect(backLine(next)[0]).toContain('Pay back network fees: 0.40 USDC')
    expect(backLine(next)[0]).toEndWith('It advanced 0.80 USDC of gas to your Safe since 2027-01-02, in 2 top-ups; 0.40 USDC is in earlier withdrawals')
  })
  test('the Safe cannot free both: it comes out of the amount, and the owner is told', async () => {
    const { plan, sent } = await withdraw(10_000_000n, '10000000', ['gas_payback'])
    expect(sent).toEqual([to(9_300_000n), relayer(700_000n)])
    expect(plan.ownerTx.summary.some((l: string) => l.startsWith('It comes out of this withdrawal: your Safe cannot free 10.70 USDC, so 9.30 USDC is sent'))).toBe(true)
  })
  test('its receipt is not read: the next withdrawal does not ask for the same again; once it is known to have failed, it does', async () => {
    const w = world(20_000_000n, flags('gas_payback'))
    w.chain.deployed = true
    const { acc } = (w.op as unknown as { account: (c: typeof ctx) => { acc: AccountState } }).account(ctx)
    acc.gasAdvances = [advance('700000')]
    const prepare = async () => (await quiet(() => w.op.prepareTransfer(ctx, { to: TO, amountUsdc: '10000000' }))).out
    const first = await prepare()
    expect(backLine(first)).toHaveLength(1)
    const r = (w.op as unknown as { relayer: { send: unknown } }).relayer
    r.send = async () => {
      throw new Error('Timed out while waiting for transaction receipt')
    }
    await quiet(() => w.op.submit(ctx, 'transfer', sign(first.ownerTx)).catch(() => undefined))
    const op = acc.ops.find((o) => o.kind === 'transfer')!
    expect(op).toMatchObject({ state: 'failed', code: 'OWNER_TX_ERROR', gasPaybackUsdc: '700000' })
    expect(backLine(await prepare())).toEqual([])
    op.code = 'OWNER_TX_FAILED'
    expect(backLine(await prepare())).toHaveLength(1)
  })
  test('books that cannot be read never stop a withdrawal', async () => {
    for (const gasAdvances of [5, 'x', [{}], {}, [{ usdc: '700000' }], [{ usdc: '700000', at: 5 }]] as never[]) {
      const { sent } = await withdraw(20_000_000n, '10000000', ['gas_payback'], '0', { gasAdvances })
      expect(sent).toEqual([to(10_000_000n)])
    }
  })
  test('beside the yield fee: two lines, two transfers; short of both, one sentence with the total', async () => {
    const ops = (usdc = '2000000') => [{ opId: 'eng-h1', kind: 'reduce', state: 'confirmed', updatedAt: '2026-11-05T10:00:00Z', txHash: '0xaa', facts: { at: '2026-11-05T10:00:00.000Z', gasWei: '1', fees: [{ tokenId: '1', pool: POOL, fee0: '1', fee1: '1', usdc }], feeable: true } }] as unknown as StoredOp[]
    const on = ['gas_payback', 'yield_fee']
    expect((await withdraw(20_000_000n, '10000000', on, '700000', { ops: ops() })).sent).toEqual([to(10_000_000n), relayer(200_000n), relayer(700_000n)])
    const short = await withdraw(10_000_000n, '10000000', on, '700000', { ops: ops() })
    expect(short.sent).toEqual([to(9_100_000n), relayer(200_000n), relayer(700_000n)])
    expect(short.plan.ownerTx.summary.filter((l: string) => l.includes('of this withdrawal'))).toEqual([expect.stringMatching(/^Both come out of this withdrawal: your Safe cannot free 10\.90 USDC, so 9\.10 USDC is sent/)])
    // 0.95 of fee and 0.10 of gas on 1.05 asked: larger than the fee, not than both. The fee is charged as always, the gas waits.
    for (const [amount, gas] of [['1050000', []], ['1060000', [relayer(106_000n)]]] as const)
      expect((await withdraw(20_000_000n, amount, on, '700000', { ops: ops('9500000') })).sent).toEqual([to(BigInt(amount)), relayer(950_000n), ...gas])
    // Exactly both: nothing would be left to send if they came out of it, so the gas waits too.
    expect((await withdraw(20_000_000n, '1000000', on, '700000', { ops: ops('9000000') })).sent).toEqual([to(1_000_000n), relayer(900_000n)])
  })
})

describe('a refill is kept as an advance (#326)', () => {
  /** What a new Safe buys for itself: 0.0003 ETH of reserve and 0.0002 of margin. */
  const MOST = 500_000_000_000_000n
  const WETH_POOL = address(POOL, baseRegistry).toLowerCase()
  async function refill(on: string[], o: { native?: bigint; maxFeePerGas?: bigint; twap?: number | null } = {}) {
    const native = o.native ?? 300_000_000_000_000n
    const w = world(0n, flags(...on))
    w.chain.safeEth = native
    w.knobs.twapByPool.set(WETH_POOL, o.twap === undefined ? TICK : o.twap)
    const acc = { accountKey: 'k', ctx, active: true, policyId: POLICIES['conservador-live-v2']!.policyId, grants: [], ops: [] } as unknown as AccountState
    w.state.accounts.k = acc
    const obs = { block: { number: 100n }, account: { address: SAFE }, native, gas: { maxFeePerGas: o.maxFeePerGas ?? 1_000_000n, opGasUnits: 5_100_000n }, positions: [{ tokenId: 1n, liquidity: 10n }], balances: {} } as unknown as Observation
    await quiet(() => (w.op as unknown as { refillReserve(a: AccountState, o: Observation): Promise<void> }).refillReserve(acc, obs))
    return { acc, sent: w.sent.filter((t) => t.to.toLowerCase() === SAFE.toLowerCase() && !t.data) }
  }
  const usdc = (wei: bigint) => usdcForWeiAtTick(wei, TICK, true).toString()

  test('in scope: the ETH sent plus the gas of sending it, in USDC at the TWAP', async () => {
    const { acc, sent } = await refill(['gas_payback'])
    expect(sent).toHaveLength(1)
    const wei = sent[0]!.value! + 200_000n * 10_000_000n
    expect(wei).toBeLessThan(MOST)
    expect(acc.gasAdvances).toMatchObject([{ wei: wei.toString(), usdc: usdc(wei) }])
    expect(owed(acc.gasAdvances, [])).toBeGreaterThan(GAS_PAYBACK_MIN)
  })
  test('a fee spike asks for a larger refill; what is charged is never more than a new Safe buys', async () => {
    const { acc, sent } = await refill(['gas_payback'], { maxFeePerGas: 200_000_000n })
    expect(sent[0]!.value!).toBeGreaterThan(3n * MOST)
    expect(acc.gasAdvances).toMatchObject([{ wei: MOST.toString(), usdc: usdc(MOST) }])
  })
  test('out of scope, or with no TWAP: the refill goes and nothing is kept', async () => {
    for (const r of [await refill([]), await refill(['gas_payback'], { twap: null })]) {
      expect(r.sent).toHaveLength(1)
      expect(r.acc.gasAdvances).toBeUndefined()
    }
  })
})
