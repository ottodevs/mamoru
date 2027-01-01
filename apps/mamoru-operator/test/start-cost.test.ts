// otto/mamoru#667: a new account pays for its own sign-up out of its first deposit. Its activation carries a plain USDC
// transfer to the relayer, priced when it is signed, so an approval signed before any deposit can wait with it.
import { describe, expect, setDefaultTimeout, test } from 'bun:test'
import { encodeFunctionData, type Hex } from 'viem'
import { address, baseRegistry, erc20Abi, swapRouter02Abi } from '@mamoru/registry'
import { POLICIES } from '@mamoru/policy'
import { START_COST_MAX_USDC, type OpView } from '@mamoru/domain'
import type { Operator } from '../src/operator.ts'
import { SELF_RESERVE_MAX_USDC, SELF_RESERVE_MIN_USDC, usdcForWeiAtTick } from '../src/self-reserve.ts'
import { START_GAS, START_GAS_MAX_WEI, startCost } from '../src/start-cost.ts'
import type { AccountState } from '../src/state.ts'
import { dayReceipts } from '../src/yield-receipts.ts'
import { SAFE, ctx, quiet, sign, world } from './owner-world.ts'

setDefaultTimeout(30_000)

type Privates = { fireArmed(a: AccountState, usdc: bigint): Promise<void>; relayerBalanceCache: null; startLoop(a: AccountState): void; relayer: { address: Hex } }
const priv = (op: Operator) => op as unknown as Privates

const TARGET = POLICIES['conservador-live-v2']!.gasReserveWei + 200_000_000_000_000n
const RATE = 370_370_370_370_370n
/** pool:WETH/USDC/500 (WETH token0) at ~2,699.73 USD/ETH. */
const TICK = -197_311
const WETH = address('WETH', baseRegistry).toLowerCase()
/** The world's gas price: 0.01 gwei. 10.7M gas = 0.000107 ETH = 0.2889 USDC; the reserve, 0.0005 ETH = 1.3499 USDC. */
const COST = 290_000n + 1_350_000n
const MIN = 1_000_000n + COST

function costWorld(usdc: bigint, cfg: Parameters<typeof world>[1] = {}) {
  const w = world(usdc, cfg)
  priv(w.op).startLoop = () => {}
  w.knobs.blockTime = BigInt(Math.floor(Date.now() / 1000))
  w.knobs.quote = (q) => (q.tokenOut.toLowerCase() === WETH ? (q.amountIn * RATE) / 1_000_000n : (q.amountIn * BigInt(1_000_000 - q.fee)) / 1_000_000n)
  for (const pool of ['pool:WETH/USDC/500', 'pool:WETH/USDC/3000'] as const) w.knobs.twapByPool.set(address(pool, baseRegistry).toLowerCase(), TICK)
  return w
}
type W = ReturnType<typeof costWorld>

/** The signed context of an account whose environment start_cost covers. */
const on = { ...ctx, startCost: true as const }
const topUps = (w: W) => w.sent.filter((t) => t.to.toLowerCase() === SAFE.toLowerCase() && !t.data)
const execs = (w: W) => w.sent.filter((t) => t.to.toLowerCase() === SAFE.toLowerCase() && t.data)
const transferOf = (w: W, usdc: bigint) => encodeFunctionData({ abi: erc20Abi, functionName: 'transfer', args: [priv(w.op).relayer.address, usdc] }).slice(2).toLowerCase()
/** The signed batch pays the relayer exactly this. */
const pays = (w: W, usdc: bigint, data = execs(w)[0]?.data) => !!data && data.toLowerCase().includes(transferOf(w, usdc))
/** It pays the relayer some USDC, whatever the amount. */
const paysAny = (w: W, data: Hex | undefined) => !!data && data.toLowerCase().includes(transferOf(w, 0n).slice(0, 72))
const payLines = (s: string[]) => s.filter((l) => l.startsWith('Pay '))
const last = (w: W) => w.op.ops(ctx, null).ops.at(-1) as OpView
const acc = (w: W) => w.state.accounts.k!

describe('startCost', () => {
  const at = (x: Partial<Parameters<typeof startCost>[0]>) => startCost({ gasPrice: 6_000_000n, reserveWei: TARGET, tick: TICK, wethIsToken0: true, ...x })

  test('the gas a sign-up uses and the reserve it is given, in whole cents, never under what they cost', () => {
    const c = at({})
    expect(c).toEqual({ usdc: 1_530_000n, reserveUsdc: 1_350_000n })
    expect(c.usdc - c.reserveUsdc).toBeGreaterThanOrEqual(usdcForWeiAtTick(START_GAS * 6_000_000n, TICK, true))
    expect(c.reserveUsdc).toBeGreaterThanOrEqual(usdcForWeiAtTick(TARGET, TICK, true))
  })

  test('only the gas when the batch buys the reserve, or the Safe has it', () => {
    expect(at({ reserveWei: 0n })).toEqual({ usdc: 180_000n, reserveUsdc: 0n })
  })

  test('a fee spike charges at most the bound of one sign-up', () => {
    const most = at({ gasPrice: 10n ** 9n, reserveWei: 0n })
    expect(most.usdc).toBe(540_000n)
    expect(most).toEqual(at({ gasPrice: START_GAS_MAX_WEI, reserveWei: 0n }))
  })

  test('never over 3 USDC in all: the gas first, the reserve takes what is left', () => {
    // ~9,900 USD/ETH: the reserve alone is 4.95 USDC.
    const c = at({ tick: TICK + 13_000 })
    expect(c.usdc).toBe(3_000_000n)
    expect(c.usdc - c.reserveUsdc).toBe(640_000n)
  })
})

describe('a sign-up that pays for itself', () => {
  test('signed before the deposit: the approval names the exact cost, waits for a deposit that covers it, and pays it once', async () => {
    const w = costWorld(0n)
    const tx = await w.op.prepareActivate(on)
    expect(payLines(tx.summary)).toEqual([`Pay 1.64 USDC from your first deposit to Mamoru's relayer ${priv(w.op).relayer.address}, once: 0.29 USDC for the network fees of creating your account and 1.35 USDC for the ETH it puts in your Safe as its gas reserve`])
    expect((await quiet(() => w.op.submit(ctx, 'activate', sign(tx)))).out).toMatchObject({ code: 'ARMED', startCostUsdc: COST.toString(), startReserveUsdc: '1350000' })
    expect(acc(w).armed).toMatchObject({ startCostUsdc: COST.toString(), startReserveUsdc: '1350000' })
    expect(await w.op.funding(ctx)).toMatchObject({ startCostUsdc: COST.toString(), startReserveUsdc: '1350000', deployMinUsdc: MIN.toString() })

    // Not enough for the cost and the minimum: nothing is sent, and the approval stays.
    w.chain.usdc = MIN - 1n
    await quiet(() => priv(w.op).fireArmed(acc(w), MIN - 1n))
    expect(w.sent).toHaveLength(0)
    expect(acc(w).armed).toBeDefined()

    w.chain.usdc = MIN
    await quiet(() => priv(w.op).fireArmed(acc(w), MIN))
    expect(acc(w).active).toBe(true)
    expect(execs(w)).toHaveLength(1)
    expect(pays(w, COST)).toBe(true)
    // The relayer still puts the reserve in: that is what the 1.35 USDC pays for.
    expect(topUps(w)).toMatchObject([{ value: TARGET }])
    expect(last(w)).toMatchObject({ kind: 'activate', state: 'confirmed', startCostUsdc: COST.toString(), startReserveUsdc: '1350000' })
    // Running: nothing waits for a deposit any more.
    const f = await w.op.funding(ctx)
    expect(f.startCostUsdc).toBeUndefined()
    expect(f.deployMinUsdc).toBe('1000000')
  })

  test('signed with the deposit there: the batch buys its own reserve and pays the relayer only the gas', async () => {
    const w = costWorld(20_000_000n)
    const tx = await w.op.prepareActivate(on)
    expect(payLines(tx.summary)).toEqual([`Pay 0.29 USDC from your deposit to Mamoru's relayer ${priv(w.op).relayer.address}, once: 0.29 USDC for the network fees of creating your account`])
    // 20 - 1.364039 (the reserve swap) - 0.29.
    expect(tx.summary.some((l) => l.includes('your 18.34 USDC'))).toBe(true)
    expect((await quiet(() => w.op.submit(ctx, 'activate', sign(tx)))).out).toMatchObject({ state: 'confirmed' })
    expect(topUps(w)).toHaveLength(0)
    expect(pays(w, 290_000n)).toBe(true)
    expect(last(w).startReserveUsdc).toBeUndefined()
    // The reserve is bought before the payment leaves, in the same batch.
    const data = execs(w)[0]!.data!.toLowerCase()
    const unwrap = encodeFunctionData({ abi: swapRouter02Abi, functionName: 'unwrapWETH9', args: [TARGET, SAFE] }).slice(2).toLowerCase()
    expect(data.indexOf(unwrap)).toBeGreaterThan(0)
    expect(data.indexOf(transferOf(w, 290_000n))).toBeGreaterThan(data.indexOf(unwrap))
  })

  test('a deposit too small to pay for it is refused before anything is signed, with the figure it needs', async () => {
    const w = costWorld(MIN - 10_000n)
    await expect(w.op.prepareActivate(on)).rejects.toMatchObject({ code: 'BELOW_DEPLOY_MINIMUM', message: expect.stringContaining('from 2.64 USDC') })
    const v = costWorld(MIN)
    expect((await quiet(async () => v.op.submit(ctx, 'activate', sign(await v.op.prepareActivate(on))))).out).toMatchObject({ state: 'confirmed' })
    expect(pays(v, COST)).toBe(true)
  })

  test('a small deposit that lands between the prepare and the signature: the approval waits for the rest', async () => {
    const w = costWorld(0n)
    const tx = await w.op.prepareActivate(on)
    w.chain.usdc = 1_500_000n
    expect((await quiet(() => w.op.submit(ctx, 'activate', sign(tx)))).out).toMatchObject({ code: 'ARMED' })
    expect(w.sent).toHaveLength(0)
  })

  test('the money gone by the time it is checked: nothing is sent, the Safe is not even created', async () => {
    const w = costWorld(0n)
    await quiet(async () => w.op.submit(ctx, 'activate', sign(await w.op.prepareActivate(on))))
    w.chain.usdc = MIN - 1n
    // The watcher read MIN a moment ago; the check before sending reads the chain.
    await quiet(() => priv(w.op).fireArmed(acc(w), MIN))
    expect(w.sent).toHaveLength(0)
    expect(acc(w).active).toBe(false)
    // Nothing of the owner's went out: the approval waits, and the deposit completed runs it with no new signature.
    expect(last(w)).toMatchObject({ state: 'proposed', code: 'ARMED' })
    w.chain.usdc = MIN
    await quiet(() => priv(w.op).fireArmed(acc(w), MIN))
    expect(acc(w).active).toBe(true)
    expect(pays(w, COST)).toBe(true)
  })

  test('the money gone once the Safe is there: the activation does not leave, and the approval waits', async () => {
    const w = costWorld(0n)
    await quiet(async () => w.op.submit(ctx, 'activate', sign(await w.op.prepareActivate(on))))
    w.chain.usdc = MIN
    // The relayer's top-up is the last thing sent before the activation: the balance drops with it.
    const send = w.op.relayer.send.bind(w.op.relayer)
    w.op.relayer.send = (async (...x: Parameters<typeof send>) => {
      const r = await send(...x)
      if (!x[0].data) Object.assign(w.chain, { usdc: MIN - 1n, safeEth: TARGET })
      return r
    }) as typeof send
    await quiet(() => priv(w.op).fireArmed(acc(w), MIN))
    expect(topUps(w)).toHaveLength(1)
    expect(execs(w)).toHaveLength(0)
    expect(acc(w).armed).toBeDefined()
    expect(last(w)).toMatchObject({ state: 'proposed', code: 'ARMED' })
    w.chain.usdc = MIN
    await quiet(() => priv(w.op).fireArmed(acc(w), MIN))
    expect(acc(w).active).toBe(true)
    expect(execs(w)).toHaveLength(1)
    expect(topUps(w)).toHaveLength(1)
  })

  test('what a request is charged is never kept with the account', async () => {
    const w = costWorld(0n)
    await quiet(async () => w.op.submit(on, 'activate', sign(await w.op.prepareActivate(on))))
    expect('startCost' in acc(w).ctx).toBe(false)
    expect(payLines((await w.op.prepareActivate(ctx)).summary)).toEqual([])
  })

  test('ETH reaches the Safe after the signature: the reserve its owner paid for is added all the same, once', async () => {
    const w = costWorld(0n)
    const tx = await w.op.prepareActivate(on)
    expect(tx).toMatchObject({ startCostUsdc: COST.toString(), startReserveUsdc: '1350000' })
    await quiet(() => w.op.submit(ctx, 'activate', sign(tx)))
    Object.assign(w.chain, { usdc: MIN, safeEth: TARGET })
    const send = w.op.relayer.send.bind(w.op.relayer)
    let first = true
    w.op.relayer.send = (async (...x: Parameters<typeof send>) => {
      const r = await send(...x)
      if (x[0].data) return r
      w.chain.safeEth += x[0].value ?? 0n
      // The first attempt ends right after the reserve: the next one must not add it again.
      if (first) {
        first = false
        throw new Error('timeout')
      }
      return r
    }) as typeof send
    await quiet(() => priv(w.op).fireArmed(acc(w), MIN))
    expect(acc(w).armed).toMatchObject({ startReserveWei: TARGET.toString() })
    delete acc(w).armed!.retryAt
    await quiet(() => priv(w.op).fireArmed(acc(w), MIN))
    expect(acc(w).active).toBe(true)
    expect(topUps(w)).toMatchObject([{ value: TARGET }])
  })

  test('another approval signed in its place does not add the reserve again', async () => {
    const w = costWorld(0n)
    await quiet(async () => w.op.submit(ctx, 'activate', sign(await w.op.prepareActivate(on))))
    const two = await w.op.prepareActivate(on)
    w.chain.usdc = MIN
    const send = w.op.relayer.send.bind(w.op.relayer)
    // The first approval stops right after its reserve went in.
    w.op.relayer.send = (async (...x: Parameters<typeof send>) => {
      const r = await send(...x)
      if (x[0].data) return r
      w.chain.safeEth += x[0].value ?? 0n
      throw new Error('timeout')
    }) as typeof send
    await quiet(() => priv(w.op).fireArmed(acc(w), MIN))
    expect(execs(w)).toHaveLength(0)
    w.op.relayer.send = send
    expect((await quiet(() => w.op.submit(ctx, 'activate', sign(two)))).out).toMatchObject({ state: 'confirmed' })
    expect(topUps(w)).toMatchObject([{ value: TARGET }])
  })

  // The balance read before the simulation covers it, and the next one does not.
  const goesShort = (w: W, calls: number) => {
    let n = 0
    const read = w.op as unknown as { usdcOf(a: string): Promise<bigint> }
    const real = read.usdcOf.bind(w.op)
    read.usdcOf = async (a) => (++n > calls ? MIN - 1n : real(a))
    return () => void (read.usdcOf = real)
  }

  for (const [at, reads, reverts] of [
    ['the preflight', 1, null],
    ['the preflight, which sees it as a revert', 4, 'sim'],
    ['the last simulation, which sees it as a revert', 2, 'call'],
    ['the last check before it leaves', 2, null],
  ] as const) {
    test(`signed with the deposit there, short by ${at}: the approval waits, with no new signature`, async () => {
      const w = costWorld(MIN)
      const tx = await w.op.prepareActivate(on)
      const back = goesShort(w, reads)
      if (reverts) w.knobs[reverts] = 'revert'
      expect((await quiet(() => w.op.submit(ctx, 'activate', sign(tx)))).out).toMatchObject({ state: 'proposed', code: 'ARMED' })
      expect(execs(w)).toHaveLength(0)
      expect(acc(w).armed).toMatchObject({ startCostUsdc: COST.toString(), startReserveWei: TARGET.toString() })
      back()
      if (reverts) w.knobs[reverts] = 'ok'
      await quiet(() => priv(w.op).fireArmed(acc(w), MIN))
      expect(acc(w).active).toBe(true)
      expect(pays(w, COST)).toBe(true)
    })
  }

  test('the reserve that did not go in: the activation that pays for it does not leave', async () => {
    const w = costWorld(0n)
    await quiet(async () => w.op.submit(ctx, 'activate', sign(await w.op.prepareActivate(on))))
    w.chain.usdc = MIN
    const send = w.op.relayer.send.bind(w.op.relayer)
    w.op.relayer.send = (async (...x: Parameters<typeof send>) => {
      const r = await send(...x)
      return x[0].data ? r : { ...r, receipt: { ...r.receipt, status: 'reverted' } }
    }) as typeof send
    await quiet(() => priv(w.op).fireArmed(acc(w), MIN))
    expect(topUps(w)).toHaveLength(1)
    expect(execs(w)).toHaveLength(0)
    expect(acc(w).armed).toBeDefined()
  })

  test('a deposit big enough to buy its own reserve always covers the cost and the minimum too', () => {
    expect(SELF_RESERVE_MIN_USDC).toBeGreaterThanOrEqual(SELF_RESERVE_MAX_USDC + START_COST_MAX_USDC + 1_000_000n)
  })

  test('the relayer runs dry in the middle: the approval goes back to wait with what it pays', async () => {
    const w = costWorld(MIN)
    const tx = await w.op.prepareActivate(on)
    const send = w.op.relayer.send.bind(w.op.relayer)
    w.op.relayer.send = (async () => {
      throw new Error('insufficient funds for gas * price + value')
    }) as typeof send
    await quiet(() => w.op.submit(ctx, 'activate', sign(tx)))
    expect(last(w)).toMatchObject({ state: 'proposed', code: 'ARMED' })
    expect(acc(w).armed).toMatchObject({ startCostUsdc: COST.toString(), startReserveUsdc: '1350000', startReserveWei: TARGET.toString() })
    w.op.relayer.send = send
    priv(w.op).relayerBalanceCache = null
    await quiet(() => priv(w.op).fireArmed(acc(w), MIN))
    expect(acc(w).active).toBe(true)
    expect(pays(w, COST)).toBe(true)
  })

  test('an approval that waits for the relayer from the start keeps what it pays', async () => {
    const w = costWorld(20_000_000n)
    w.knobs.relayerWei = 0n
    expect((await quiet(async () => w.op.submit(ctx, 'activate', sign(await w.op.prepareActivate(on))))).out).toMatchObject({ code: 'ARMED' })
    expect(acc(w).armed?.startCostUsdc).toBe('290000')
    w.knobs.relayerWei = 10n ** 18n
    priv(w.op).relayerBalanceCache = null
    await quiet(() => priv(w.op).fireArmed(acc(w), 20_000_000n))
    expect(pays(w, 290_000n)).toBe(true)
  })

  test('not charged: the flag off, a Safe that exists already, no TWAP', async () => {
    const off = costWorld(0n)
    const t1 = await off.op.prepareActivate(ctx)
    expect(payLines(t1.summary)).toEqual([])
    expect((await quiet(() => off.op.submit(ctx, 'activate', sign(t1)))).out.startCostUsdc).toBeUndefined()
    off.chain.usdc = 1_000_000n
    await quiet(() => priv(off.op).fireArmed(acc(off), 1_000_000n))
    expect(acc(off).active).toBe(true)
    expect(paysAny(off, execs(off)[0]?.data)).toBe(false)

    const there = costWorld(20_000_000n)
    there.chain.deployed = true
    expect(payLines((await there.op.prepareActivate(on)).summary)).toEqual([])

    // The sign-up's price is the first TWAP read of a start with no deposit: that one fails, the rest answer.
    const blind = costWorld(0n)
    const twap = blind.knobs.twapByPool
    const read = twap.get.bind(twap)
    let asked = 0
    twap.get = (k) => (asked++ === 0 ? null : read(k))
    expect(payLines((await quiet(() => blind.op.prepareActivate(on))).out.summary)).toEqual([])
    expect(asked).toBeGreaterThan(1)
  })
})

describe('the Costs row', () => {
  const op = (x: object) => ({ opId: 'own-1', kind: 'activate', state: 'confirmed', txHash: `0x${'ab'.repeat(32)}`, updatedAt: '2027-01-02T10:00:00.000Z', startCostUsdc: '1640000', startReserveUsdc: '1350000', facts: { at: '2027-01-02T10:00:00.000Z', gasWei: '0', fees: [] }, ...x }) as never

  test('a sign-up counts what was spent, once per transaction, and not the reserve, which counts when it is spent', () => {
    expect(dayReceipts([op({}), op({ opId: 'own-2' })])).toMatchObject([{ day: '2027-01-02', gasWei: '0', gasUsdc: '290000' }])
  })

  test('with the gas the Safe paid that day; nothing for one that failed or was not charged', () => {
    const engine = { opId: 'eng-1', kind: 'enter', state: 'confirmed', txHash: `0x${'cd'.repeat(32)}`, userOpHash: `0x${'ef'.repeat(32)}`, updatedAt: '2027-01-02T11:00:00.000Z', facts: { at: '2027-01-02T11:00:00.000Z', gasWei: '5000', gasUsdc: '12', fees: [] } } as never
    expect(dayReceipts([op({}), engine])).toMatchObject([{ gasWei: '5000', gasUsdc: '290012' }])
    expect(dayReceipts([op({ state: 'failed' }), engine])).toMatchObject([{ gasUsdc: '12' }])
    expect(dayReceipts([op({ startCostUsdc: undefined, startReserveUsdc: undefined }), engine])).toMatchObject([{ gasUsdc: '12' }])
  })
})
