// otto/mamoru#618 (spec 020 T4): money out of an account that holds bitcoin. A withdrawal takes from both sides in the
// proportion they have, never sells more than it needs, and is not sent once the engine traded since it was prepared.
import { describe, expect, test } from 'bun:test'
import { decodeFunctionData } from 'viem'
import { address, baseRegistry, swapRouter02Abi } from '@mamoru/registry'
import { splitWithdrawal } from '../src/hold-book.ts'
import { alerts, BTC, btc, KEY, SAFE, U, V9, WETH, world } from './hold-world-618.ts'

const TO = '0x00000000000000000000000000000000000000bb'
const usdcOf = (sats: bigint) => (sats << 192n) / BTC.sqrtPriceX96 ** 2n
/** What the pool pays for `sats`: its fee, and less per unit the more it is sold (1 % at 1,000,000 USDC). */
const quoteOf = (sats: bigint) => {
  const value = (usdcOf(sats) * 9_995n) / 10_000n
  return value - (value * value) / (100_000_000n * U)
}

/** `world` with what a prepare reads: the Safe's balances, a pool that quotes, and `hold` keeping what it is asked to sign. */
function purse(over: Parameters<typeof world>[0] = {}) {
  const w = world(over)
  const has = { usdc: 0n, btc: 0n, weth: 0n, vault: 10_000n * U, unread: false, pays: undefined as bigint | undefined, twap: BTC.tick, quotes: 0 }
  type Signed = { kind: string; calls: { to: string; data: `0x${string}` }[]; summary: string[]; held?: { mode: string; after: string | null }; meta?: { amountUsdc: string; holdOut?: { due: string; fresh?: string; through?: number } }; tx: { nonce: bigint }; revokeOnly?: boolean }
  let signed: Signed | undefined
  const o = w.op as unknown as Record<string, unknown> & { client: { readContract: (c: { functionName: string; args?: readonly unknown[] }) => Promise<unknown>; getBlock?: unknown; getCode?: unknown } }
  const base = o.client.readContract
  o.client.readContract = async (c) => {
    if (c.functionName === 'observe') return [[0n, BigInt(has.twap) * BigInt((c.args![0] as number[])[0]!)]]
    if (c.functionName === 'getPermissionIDs') return []
    return base(c)
  }
  o.client.getCode = async () => '0x01'
  const live = { safe: SAFE, chainId: 8453 }
  const reads = () => {
    const assets = has.vault
    const max = has.pays ?? assets
    return {
      block: BigInt(w.now()), deployed: true, eth: 0n, usdc: has.usdc, sqrtPriceX96: BTC.sqrtPriceX96, tick: BTC.tick, tokens: { USDC: has.usdc, cbBTC: has.btc, WETH: has.weth, USDT: 0n },
      prices: Object.fromEntries([BTC, WETH].map((p) => [p.name, { sqrtPriceX96: p.sqrtPriceX96, tick: p.tick }])), positions: [],
      ...(has.unread ? { vaultsUnread: ['vault:gtUSDCp'] } : {}),
      vaults: assets && !has.unread ? [{ name: 'vault:gtUSDCp', shares: assets * 10n ** 12n, assets, maxWithdraw: max, maxRedeem: max * 10n ** 12n }] : [],
    }
  }
  Object.assign(o, {
    account: () => ({ acc: w.acc, live }),
    readOf: async () => reads(),
    checkFromSafe: async () => ({}),
    simulateFromSafe: async () => [],
    divergenceOf: async () => undefined,
    v3: { quoteExactInputSingle: async (_: unknown, q: { tokenIn: string; amountIn: bigint }) => (has.quotes++, q.tokenIn === address('cbBTC', baseRegistry) ? quoteOf(q.amountIn) : ((q.amountIn * WETH.sqrtPriceX96 ** 2n) >> 192n)) },
    hold: async (_a: unknown, _l: unknown, kind: string, calls: Signed['calls'], summary: string[], extra: Partial<Signed>) => ((signed = { kind, calls, summary, ...extra, tx: { nonce: w.chain.safe } }), { prepareId: 'p' }),
    enforceGrants: async () => true,
    stopRevokes: () => [`0x${'1'.repeat(64)}`],
  })
  const ops = w.op as unknown as { planTransfer(c: unknown, r: unknown): Promise<{ held?: { token: string; amount: string; minimumUsdc: string }[] }>; planStop(c: unknown): Promise<unknown>; holdMoved(a: unknown, p: unknown): Promise<string | null> }
  const sales = () => signed!.calls.flatMap((c) => {
    if (c.to.toLowerCase() !== address('SwapRouter02', baseRegistry).toLowerCase()) return []
    const { args } = decodeFunctionData({ abi: swapRouter02Abi, data: c.data }) as unknown as { args: [{ tokenIn: string; amountIn: bigint; amountOutMinimum: bigint }] }
    return [args[0]]
  })
  return {
    ...w, has, sales,
    withdraw: async (usdc: bigint, tier?: 'savings' | 'all') => {
      const plan = await ops.planTransfer({ accountKey: KEY }, { to: TO, amountUsdc: (usdc * U).toString(), ...(tier ? { tier } : {}) })
      const sold = sales()
      expect(plan.held?.map((h) => h.amount)).toEqual(sold.filter((s) => s.tokenIn === address('cbBTC', baseRegistry)).map((s) => s.amountIn.toString()))
      return { signed: signed!, out: signed!.meta?.holdOut, sats: sold.reduce((s, x) => s + x.amountIn, 0n), min: sold.reduce((s, x) => s + x.amountOutMinimum, 0n) }
    },
    stop: async () => (await ops.planStop({ accountKey: KEY }), signed!),
    moved: () => ops.holdMoved(w.acc, signed),
    /** The withdrawal prepared last, landed. */
    land: () => w.owner({ amountUsdc: signed!.meta!.amountUsdc, holdOut: signed!.meta!.holdOut } as never),
  }
}

/** 10,000 chosen 70 / 30 and `bought` of its 3,000 spent. */
const after = async (bought: number) => {
  const w = purse()
  await w.review()
  w.at(110, 30)
  if (bought) w.engine({ usdc: bought })
  w.has.btc = btc(BigInt(bought))
  w.has.vault = BigInt(10_000 - bought) * U
  w.at(120, 30)
  return w
}

describe('the split (HB-14)', () => {
  const split = (x: Partial<Parameters<typeof splitWithdrawal>[0]>) => {
    const p = { total: 0n, held: 0n, rest: 0n, due: 0n, fresh: 0n, ...x }
    const s = splitWithdrawal({ total: p.total * U, held: p.held * U, rest: p.rest * U, due: p.due * U, fresh: p.fresh * U })
    return [s.due / U, s.sell / U, s.fresh / U]
  }
  test('each side gives the part it is of the account, `due` before bitcoin', () => {
    expect(split({ total: 2_000n, held: 3_000n, rest: 7_000n })).toEqual([0n, 600n, 0n])
    expect(split({ total: 2_000n, rest: 10_000n, due: 3_000n })).toEqual([600n, 0n, 0n])
    expect(split({ total: 5_000n, held: 2_000n, rest: 8_000n, due: 1_000n })).toEqual([1_000n, 500n, 0n])
    // Bitcoin tripled: it is more of the account, and gives more.
    expect(split({ total: 1_600n, held: 9_000n, rest: 7_000n })).toEqual([0n, 900n, 0n])
  })
  test('a new deposit leaves whole; only what is above it is split', () => {
    expect(split({ total: 10_000n, held: 3_000n, rest: 17_000n, fresh: 10_000n })).toEqual([0n, 0n, 10_000n])
    expect(split({ total: 12_000n, held: 3_000n, rest: 17_000n, fresh: 10_000n })).toEqual([0n, 600n, 10_000n])
    expect(split({ total: 500n, held: 3_000n, rest: 8_000n, fresh: 1_000n })).toEqual([0n, 0n, 500n])
  })
  test('under a dollar of bitcoin comes from the vault, and nothing divides by zero', () => {
    expect(split({ total: 3n, held: 3_000n, rest: 7_000n })).toEqual([0n, 0n, 0n])
    expect(split({ total: 3n })).toEqual([0n, 0n, 0n])
    expect(split({ total: 3n, rest: 5n, fresh: 9n })).toEqual([0n, 0n, 3n])
  })
  test('what is left to buy never passes its share of the rest, whatever the sizes', () => {
    for (const held of [0n, 100n, 3_000n, 50_000n]) for (const total of [1n, 777n, 5_000n, 9_999n]) for (const due of [0n, 40n, 3_000n]) {
      const rest = 10_000n
      const s = splitWithdrawal({ total: total * U, held: held * U, rest: rest * U, due: due * U, fresh: 0n })
      const left = due * U - s.due
      expect(left >= 0n && left * 10n <= (rest * U - (total * U - s.sell)) * 3n + 10n).toBe(true)
    }
  })
})

describe('a withdrawal (H-06)', () => {
  test('of a fifth sells a fifth of the bitcoin, plus what its slippage allowance asks for', async () => {
    const w = await after(3_000)
    const p = await w.withdraw(2_000n)
    expect(p.min).toBeGreaterThanOrEqual(600n * U)
    expect(p.min).toBeLessThan(600n * U + U / 100n)
    expect(Number(p.sats) / Number(w.has.btc)).toBeCloseTo(0.2, 2)
    expect(p.out).toEqual({ due: '0' })
    expect(p.signed.summary.join('\n')).toMatch(/Sell 0\.\d+ cbBTC for at least 600\.00 USDC/)
    // One quote for all of it and a few to bring the size down.
    expect(w.has.quotes).toBeLessThanOrEqual(4)
  })
  test('in the middle of the buy takes `due` first, and the book is right after it', async () => {
    const w = await after(0)
    const p = await w.withdraw(2_000n)
    expect(p.sats).toBe(0n)
    expect(p.out).toEqual({ due: (600n * U).toString() })
    w.land()
    w.at(130, 30)
    const said = alerts()
    expect((await w.review({ vault: 8_000n })).hold?.due).toBe(2_400n * U)
    said.stop()
    expect(said.of()).toEqual([])
    const half = await after(2_000)
    const q = await half.withdraw(5_000n)
    expect(q.out).toEqual({ due: (1_000n * U).toString() })
    expect(q.min).toBeGreaterThanOrEqual(500n * U)
    expect(q.min).toBeLessThan(501n * U)
  })
  test('one that fails changes nothing', async () => {
    const w = await after(0)
    await w.withdraw(2_000n)
    Object.assign(w.land(), { state: 'failed', code: 'OWNER_TX_FAILED', nonceSpent: true })
    w.at(130, 30)
    expect((await w.review()).hold?.due).toBe(3_000n * U)
  })
  test('10,000 that came in three minutes ago and leaves: no bitcoin sold, and nothing added to what is left to buy (H-05)', async () => {
    const w = await after(3_000)
    w.looks.arriving = [{ block: '115', amountUsdc: (10_000n * U).toString(), txHash: '0xd115' }]
    w.has.usdc = 10_000n * U
    const p = await w.withdraw(10_000n)
    expect(p.sats).toBe(0n)
    expect(p.out).toEqual({ due: '0', fresh: (10_000n * U).toString(), through: 120 })
    w.land()
    w.has.usdc = 0n
    // A second one before that deposit is counted takes nothing from it: it is split.
    w.at(125, 10)
    expect((await w.withdraw(1_000n)).out).toEqual({ due: '0' })
    w.looks.arriving = []
    w.deposit(115, 10_000)
    w.seen(400)
    w.at(500, 700)
    expect((await w.review({ btc: btc(3_000n), vault: 7_000n })).hold).toBeUndefined()
    expect(w.acc.holdBook?.open?.added).toEqual([])
  })
  test('one the logs did not say in time: it leaves whole all the same, and is netted once it is read', async () => {
    const w = await after(3_000)
    w.op.watchDeposits = (async () => { w.looks.okBlock = 1n }) as never
    ;(w.op as unknown as { holdDepositWaitMs: number }).holdDepositWaitMs = 20
    w.has.usdc = 10_000n * U
    const p = await w.withdraw(10_000n)
    expect(p.sats).toBe(0n)
    expect(p.out).toEqual({ due: '0', fresh: (10_000n * U).toString(), through: 120 })
    // Still not read when it is sent: nothing to compare it with.
    expect(await w.moved()).toBeNull()
    w.land()
    w.has.usdc = 0n
    w.op.watchDeposits = (async (_a: unknown, _s: unknown, _e: number, through: bigint) => { w.looks.okBlock = through }) as never
    w.deposit(115, 10_000)
    w.seen(400)
    w.at(500, 700)
    expect((await w.review({ btc: btc(3_000n), vault: 7_000n })).hold).toBeUndefined()
    expect(w.acc.holdBook?.open?.added).toEqual([])
  })
  test('prepared with the logs unread, and read before it is sent: it goes only if that money was a deposit', async () => {
    for (const real of [true, false]) {
      const w = await after(3_000)
      w.op.watchDeposits = (async () => { w.looks.okBlock = 1n }) as never
      ;(w.op as unknown as { holdDepositWaitMs: number }).holdDepositWaitMs = 20
      w.has.usdc = 1_000n * U
      expect((await w.withdraw(1_000n)).signed.held).toMatchObject({ unread: true, block: 120 })
      w.looks.okBlock = 130n
      if (real) w.looks.arriving = [{ block: '119', amountUsdc: (1_000n * U).toString(), txHash: '0xd119' }]
      expect(await w.moved()).toBe(real ? null : 'HOLD_STALE')
    }
  })
  test('its deposit was counted, and another of the same size came: prepared again', async () => {
    const w = await after(3_000)
    w.deposit(119, 1_000)
    w.has.usdc = 1_000n * U
    expect((await w.withdraw(2_000n)).out?.fresh).toBe((1_000n * U).toString())
    expect(await w.moved()).toBeNull()
    w.seen(130)
    w.at(140, 600)
    await w.review({ usdc: 1_000n, btc: btc(3_000n), vault: 7_000n })
    w.looks.arriving = [{ block: '141', amountUsdc: (1_000n * U).toString(), txHash: '0xd141' }]
    expect(await w.moved()).toBe('HOLD_STALE')
  })
  test('a deposit after the block of its balances is not in the split', async () => {
    const w = await after(3_000)
    w.looks.arriving = [{ block: '121', amountUsdc: (1_000n * U).toString(), txHash: '0xd121' }]
    const p = await w.withdraw(2_000n)
    expect(p.out).toEqual({ due: '0' })
    expect(p.min).toBeGreaterThanOrEqual(600n * U)
  })
  test('more left to buy than the rest of the account allows: the book is in doubt, and USDC and the vaults pay first', async () => {
    const w = await after(0)
    // The vault lost most of it.
    w.has.vault = 5_000n * U
    const said = alerts()
    const p = await w.withdraw(2_000n)
    said.stop()
    expect([p.sats, p.out, p.signed.held?.mode]).toEqual([0n, undefined, 'last'])
    expect(w.acc.holdBook?.doubt?.why).toContain('over the 1515.00')
    expect(await w.moved()).toBeNull()
  })
  test('a vault that does not answer says nothing of the book, nor what part is bitcoin: only what is left to buy pays', async () => {
    const w = await after(0)
    w.has.usdc = 5_000n * U
    w.has.unread = true
    const p = await w.withdraw(2_000n)
    expect([p.sats, p.out, p.signed.held?.mode, w.acc.holdBook?.doubt]).toEqual([0n, { due: (2_000n * U).toString() }, 'split', undefined])
    expect(await w.moved()).toBeNull()
    // 2,000 in bitcoin, 1,000 left to buy, 3,000 there and the rest in the vault: no bitcoin goes for a proportion nobody knows.
    const v = await after(2_000)
    Object.assign(v.has, { usdc: 3_000n * U, unread: true })
    const q = await v.withdraw(2_500n)
    expect([q.sats, q.out]).toEqual([0n, { due: (1_000n * U).toString() }])
    // It covers what USDC cannot pay, and no more.
    const r = await v.withdraw(3_500n)
    expect(r.out).toEqual({ due: (1_000n * U).toString() })
    expect(r.min).toBeGreaterThanOrEqual(500n * U)
    expect(r.min).toBeLessThan(510n * U)
  })
  test('what waits on the Safe for a buy is no deposit, read or not', async () => {
    const w = await after(1_000)
    w.op.watchDeposits = (async () => { w.looks.okBlock = 1n }) as never
    ;(w.op as unknown as { holdDepositWaitMs: number }).holdDepositWaitMs = 20
    w.has.usdc = 2_000n * U
    w.has.vault = 7_000n * U
    const { out } = await w.withdraw(2_000n)
    expect(out?.fresh).toBeUndefined()
    expect(Number(out!.due) / 1e6).toBeCloseTo(600, 2)
  })
  test('the TWAP cannot be read: nothing is prepared, and it can be tried again', async () => {
    const w = await after(3_000)
    const client = w.op.client as { readContract: (c: { functionName: string }) => Promise<unknown> }
    const read = client.readContract
    client.readContract = async (c) => {
      if (c.functionName === 'observe') throw new Error('rpc down')
      return read(c)
    }
    const said = alerts()
    await expect(w.withdraw(2_000n)).rejects.toMatchObject({ status: 503, code: 'PRICE_UNAVAILABLE' })
    said.stop()
  })
  test('a small sale the pool did not quote is no reason to sell all of it (HB-15)', async () => {
    const w = await after(3_000)
    const v3 = (w.op as unknown as { v3: { quoteExactInputSingle: (c: unknown, q: { amountIn: bigint }) => Promise<bigint> } }).v3
    const quote = v3.quoteExactInputSingle
    v3.quoteExactInputSingle = async (c, q) => (q.amountIn < w.has.btc / 2n ? 0n : quote(c, q))
    await expect(w.withdraw(1_000n)).rejects.toMatchObject({ status: 503, code: 'PRICE_UNAVAILABLE' })
  })
  test('nearly all of it goes through', async () => {
    const w = await after(3_000)
    const p = await w.withdraw(9_900n)
    expect(p.min).toBeGreaterThanOrEqual(2_900n * U)
    expect(p.sats).toBeLessThan(w.has.btc)
  })
  test('the price of the held side is the TWAP, not the pool at that second', async () => {
    const w = await after(3_000)
    // The pool was moved: at its price the bitcoin is worth about half of what the TWAP says.
    w.has.twap = BTC.tick - 6_931
    const p = await w.withdraw(2_000n)
    expect(Number(p.min) / 1e6).toBeCloseTo((2_000 * 6_000) / 13_000, -1)
  })
})

describe('one side short (HB-14, HB-15)', () => {
  test('a vault that cannot pay: bitcoin covers it, only as much as is missing', async () => {
    const w = await after(3_000)
    w.has.pays = 1_000n * U
    const p = await w.withdraw(2_000n)
    expect(p.min).toBeGreaterThanOrEqual(1_000n * U)
    expect(p.min).toBeLessThan(1_015n * U)
  })
  test('nothing fixed yet, `100% vault` or a book in doubt: USDC and the vaults first, and bitcoin only for the rest', async () => {
    const early = purse()
    early.has.btc = btc(5_000n)
    early.has.vault = 5_000n * U
    const gone = await after(3_000)
    gone.choose({ id: 6, strategy: 'vault', policyId: null })
    const doubt = await after(3_000)
    doubt.owner({ lost: true })
    const said = alerts()
    for (const w of [early, gone, doubt]) {
      const all = w.has.vault / U
      const p = await w.withdraw(2_000n)
      expect(p.sats).toBe(0n)
      expect(p.out).toBeUndefined()
      expect(p.signed.held?.mode).toBe('last')
      const q = await w.withdraw(all + 500n)
      expect(q.min).toBeGreaterThanOrEqual(500n * U)
      expect(q.min).toBeLessThan(501n * U)
    }
    said.stop()
    expect(said.of()).toHaveLength(1)
    // The choice of `100% vault` ended what was left to buy, here as in a review.
    expect(gone.acc.holdBook).toMatchObject({ row: 6 })
    expect(gone.acc.holdBook?.open).toBeUndefined()
  })
  test('bitcoin does not reach: all of it goes, and what else there is', async () => {
    const w = purse()
    w.has.btc = btc(1_000n)
    w.has.vault = 1_000n * U
    w.has.weth = 10n ** 18n
    const p = await w.withdraw(3_000n)
    expect(p.min).toBeGreaterThanOrEqual(2_000n * U)
    expect(w.sales().map((x) => x.tokenIn).sort()).toEqual([address('WETH', baseRegistry), address('cbBTC', baseRegistry)].sort())
  })
  test('from savings it never sells, and what is left to buy still gives its part', async () => {
    const w = await after(2_000)
    const p = await w.withdraw(5_000n, 'savings')
    expect(p.sats).toBe(0n)
    expect(p.out).toEqual({ due: (1_000n * U).toString() })
    await expect(w.withdraw(8_500n, 'savings')).rejects.toMatchObject({ code: 'SAVINGS_SHORT' })
  })
  test('more than there is says how much there is', async () => {
    const w = await after(3_000)
    await expect(w.withdraw(10_500n)).rejects.toMatchObject({ code: 'INSUFFICIENT_FUNDS' })
  })
})

describe('one operation at a time (HB-14)', () => {
  test('prepared before a buy and signed after it: not sent', async () => {
    const w = await after(0)
    await w.withdraw(2_000n)
    expect(await w.moved()).toBeNull()
    const buy = w.engine({ usdc: 3_000, state: 'submitted', block: undefined })
    expect(await w.moved()).toBe('OWNER_OP_SETTLING')
    await expect(w.withdraw(1_000n)).rejects.toMatchObject({ code: 'OWNER_OP_SETTLING', status: 409 })
    Object.assign(buy, { state: 'confirmed', block: 121 })
    expect(await w.moved()).toBe('HOLD_STALE')
  })
  test('before the amounts are fixed, before its deposit is counted, before `100% vault` or before a doubt: not sent', async () => {
    const early = purse()
    await early.withdraw(2_000n)
    await early.review()
    expect(early.acc.holdBook?.open).toBeDefined()
    expect(await early.moved()).toBe('HOLD_STALE')

    const w = await after(3_000)
    w.deposit(119, 1_000)
    w.has.usdc = 1_000n * U
    await w.withdraw(400n)
    w.seen(130)
    w.at(140, 600)
    await w.review({ usdc: 1_000n, btc: btc(3_000n), vault: 7_000n })
    expect(await w.moved()).toBe('HOLD_STALE')

    const back = await after(3_000)
    await back.withdraw(400n)
    back.choose({ id: 6, strategy: 'vault', policyId: null })
    expect(await back.moved()).toBe('HOLD_STALE')

    const said = alerts()
    const wrong = await after(3_000)
    await wrong.withdraw(400n)
    wrong.engine({ lost: true })
    expect(await wrong.moved()).toBe('HOLD_STALE')
    said.stop()
  })
  test('a deposit it took nothing from holds nothing back, counted or not', async () => {
    const w = await after(3_000)
    await w.withdraw(2_000n)
    w.deposit(121, 1)
    expect(await w.moved()).toBeNull()
    w.seen(130)
    w.at(140, 600)
    await w.review({ usdc: 1n, btc: btc(3_000n), vault: 7_000n })
    expect(w.acc.holdBook?.open?.added).toHaveLength(1)
    expect(await w.moved()).toBeNull()
  })
  test('one of the owner with an unread outcome does not lock the money in: the next one is for the same nonce', async () => {
    const w = await after(3_000)
    const lost = w.owner({ state: 'failed', code: 'OWNER_TX_ERROR', block: undefined })
    w.chain.safe--
    expect(lost.safeNonce).toBe(w.chain.safe.toString())
    await w.withdraw(2_000n)
    expect(await w.moved()).toBeNull()
    // With the Safe past it, whether it ran is read first.
    w.chain.safe++
    await expect(w.withdraw(2_000n)).rejects.toMatchObject({ code: 'OWNER_OP_SETTLING' })
  })
  test('counters that cannot be read: nothing is sent, and it can be tried again', async () => {
    const w = await after(3_000)
    await w.withdraw(2_000n)
    w.chain.down = true
    const said = alerts()
    await expect(w.moved()).rejects.toMatchObject({ status: 503 })
    said.stop()
    expect(w.acc.holdBook?.doubt).toBeUndefined()
  })
})

describe('engine ops from weeks ago whose outcome nobody read (otto/mamoru#624)', () => {
  /** Through the lock, as the server asks for them: nobody reviews the account, so nothing else settles its rows. */
  const asked = (w: ReturnType<typeof purse>) => {
    const op = w.op as unknown as { prepareTransfer(c: unknown, r: unknown): Promise<unknown>; prepareStop(c: unknown, o?: unknown): Promise<unknown>; ownerSettleMs: number }
    return { op, withdraw: () => op.prepareTransfer({ accountKey: KEY }, { to: TO, amountUsdc: (2_000n * U).toString() }), stop: () => op.prepareStop({ accountKey: KEY }) }
  }
  test('settled: the withdrawal and the full Stop are prepared and sent, before the purchase opens and after it', async () => {
    const w = purse()
    const sent = w.dead()
    expect(await w.settle()).toBe(1)
    expect(sent).toMatchObject({ state: 'failed', code: 'RECON_UNINCLUDABLE' })
    expect((await w.withdraw(2_000n)).signed.held).toMatchObject({ mode: 'last' })
    expect(await w.moved()).toBeNull()
    expect((await w.stop()).revokeOnly).toBeUndefined()
    expect(await w.moved()).toBeNull()
    await w.review()
    expect((await w.withdraw(2_000n)).out).toEqual({ due: (600n * U).toString() })
    expect(await w.moved()).toBeNull()
    expect((await w.stop()).revokeOnly).toBeUndefined()
    expect(await w.moved()).toBeNull()
  })
  test('an account nobody reviews: preparing either one asks the chain, refuses on a first look, and goes once a second one agrees', async () => {
    for (const what of ['withdraw', 'stop'] as const) {
      const w = purse()
      const sent = w.dead()
      const said = alerts()
      if (what === 'withdraw') await expect(asked(w).withdraw()).rejects.toMatchObject({ code: 'OWNER_OP_SETTLING', status: 409 })
      else expect(await asked(w).stop()).toBeDefined()
      said.stop()
      expect(sent).toMatchObject({ state: 'submitted', stranded: { seen: {} } })
      w.later()
      await asked(w)[what]()
      expect(sent.state).toBe('failed')
    }
  })
  test('one that nothing proves refuses the withdrawal, and leaves the Stop its revocation only', async () => {
    const w = purse()
    const sent = w.dead()
    w.receipt('0xa51', 51, 126n)
    const said = alerts()
    for (let i = 0; i < 2; i++, w.later()) await expect(asked(w).withdraw()).rejects.toMatchObject({ code: 'OWNER_OP_SETTLING', status: 409 })
    expect((await w.stop()).revokeOnly).toBe(true)
    said.stop()
    expect(sent.state).toBe('submitted')
  })
  test('a chain that does not answer: refused in time, and the look goes on for the next try', async () => {
    const w = purse()
    const sent = w.dead()
    const c = w.op.client as { getLogs: (q: never) => Promise<unknown> }
    const read = c.getLogs
    let answer = () => {}
    c.getLogs = async (q) => (await new Promise<void>((r) => (answer = r)), read(q))
    const { op, withdraw } = asked(w)
    op.ownerSettleMs = 20
    const said = alerts()
    await expect(withdraw()).rejects.toMatchObject({ code: 'OWNER_OP_SETTLING' })
    said.stop()
    expect(sent.stranded).toBeUndefined()
    c.getLogs = read
    answer()
    await w.settle()
    await withdraw()
    expect(sent.state).toBe('failed')
  })
  test('revoking only never waits for it', async () => {
    const w = purse()
    w.dead()
    w.chain.down = true
    const op = w.op as unknown as Record<string, unknown>
    Object.assign(op, { enabledElsewhere: async () => [], listedEnabled: async () => [], planRevokeOnly: async () => 'revoke', settleStranded: () => { throw new Error('asked') } })
    expect(await (op.prepareStop as (c: unknown, o: unknown) => Promise<unknown>).call(op, { accountKey: KEY }, { revokeOnly: true })).toBe('revoke')
  })
})

describe('Stop (HB-16)', () => {
  test('sells all the bitcoin, in one signature', async () => {
    const w = await after(3_000)
    const s = await w.stop()
    expect(s.revokeOnly).toBeUndefined()
    expect(w.sales().map((x) => x.amountIn)).toEqual([w.has.btc])
    // Deposits do not make it be signed again; a buy does.
    w.deposit(121, 500)
    expect(await w.moved()).toBeNull()
    w.engine({ usdc: 100 })
    expect(await w.moved()).toBe('HOLD_STALE')
  })
  test('with a buy on its way it still revokes, and sells nothing yet', async () => {
    const w = await after(0)
    w.engine({ usdc: 3_000, state: 'submitted', block: undefined })
    const said = alerts()
    const s = await w.stop()
    said.stop()
    expect(s.revokeOnly).toBe(true)
    expect(s.held).toBeUndefined()
    expect(await w.moved()).toBeNull()
  })
})

test('a policy that holds nothing plans as before: no counter read, nothing about it in what is signed', async () => {
  const w = purse()
  w.acc.policyId = undefined
  const o = w.op as unknown as { enginePolicyOf: (a: unknown) => object }
  const real = o.enginePolicyOf.bind(o)
  o.enginePolicyOf = (a) => ({ ...real(a), hold: undefined })
  const p = await (w.op as unknown as { planTransfer(c: unknown, r: unknown): Promise<{ held?: unknown }> }).planTransfer({ accountKey: KEY }, { to: TO, amountUsdc: (100n * U).toString() })
  expect(p.held).toBeUndefined()
  expect(w.chain.reads).toBe(0)
  expect(V9).toBe('conservador-live-v9')
})
