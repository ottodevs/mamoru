// otto/mamoru#618 (spec 020 T3): what the operator tells the engine is left to buy under `70 / 30`, review by review, and
// what `decide` does with it. A book that is wrong buys twice, so most of this is about the ways it can be.
import { describe, expect, test } from 'bun:test'
import { alerts, btc, DAY, KEY, position, U, V8, V9, world } from './hold-world-618.ts'

const WRONG = 'DECIDE_HOLD_BOOK_WRONG'

describe('opening (HB-08, HB-09)', () => {
  test('with the pools empty it is fixed once: 3,000 of 10,000, redeemed from the vault and bought', async () => {
    const w = world()
    const a = await w.review()
    expect(a.hold?.due).toBe(3_000n * U)
    expect(a.p).toMatchObject({ kind: 'vault_redeem', hold: true })
    w.engine({ opId: 'eng-1-1-r-vault_redeem', tokenIn: undefined, tokenOut: undefined, amountIn: undefined })
    w.at(110, 60)
    const b = await w.review({ usdc: 3_000n, vault: 7_000n })
    expect(b.p).toMatchObject({ kind: 'enter_swap', tokenOut: 'cbBTC', amountIn: 3_000n * U, hold: true })
    w.engine({ usdc: 3_000 })
    w.at(120, 60)
    const c = await w.review({ btc: btc(3_000n), vault: 7_000n })
    expect(c.hold).toBeUndefined()
    expect(c.p).toBeNull()
    // Bitcoin at half the price, or twice: nothing is due (H-02).
    expect((await w.review({ btc: btc(1_500n), vault: 7_000n })).p).toBeNull()
    expect((await w.review({ btc: btc(6_000n), vault: 7_000n })).p).toBeNull()
  })
  test('while a pool holds money nothing is fixed, and what it frees waits on the Safe', async () => {
    const w = world()
    const a = await w.review({ positions: [position(2_500n)], usdc: 2_500n, vault: 5_000n })
    expect(a.hold).toMatchObject({ due: null })
    expect(a.p).toMatchObject({ kind: 'reduce' })
    expect(w.acc.holdBook?.open).toBeUndefined()
  })
  test('an operation on its way, a young deposit or a look at deposits that is old: it waits (H-03)', async () => {
    const w = world()
    const sent = w.owner({ state: 'submitted', block: undefined })
    expect((await w.review()).hold).toMatchObject({ due: null })
    sent.state = 'confirmed'
    sent.block = 100
    w.looks.arriving = [{ block: '99', amountUsdc: (500n * U).toString(), txHash: '0x1' }]
    expect((await w.review()).hold).toMatchObject({ due: null })
    w.looks.arriving = []
    w.op.watchDeposits = (async () => { w.looks.okAt = 0 }) as never
    expect((await w.review()).hold).toMatchObject({ due: null })
  })
  test('a look at deposits with no answer holds no review back: nothing is fixed, and what is idle goes to the vault', async () => {
    const w = world()
    const slow = w.op as unknown as { holdDepositWaitMs: number }
    slow.holdDepositWaitMs = 20
    const look = w.op.watchDeposits
    w.looks.okAt = 0
    w.op.watchDeposits = (() => new Promise<void>(() => {})) as never
    expect((await w.review()).hold).toMatchObject({ due: null })
    expect(w.acc.holdBook?.open).toBeUndefined()
    // Once it is fixed, the same: the review decides with what it knows, and the deposit is counted when it is read.
    w.op.watchDeposits = look
    await w.review()
    expect(w.acc.holdBook?.open?.due).toBe((3_000n * U).toString())
    w.at(110)
    w.engine({ usdc: 3_000 })
    w.at(120)
    w.op.watchDeposits = (() => new Promise<void>(() => {})) as never
    const r = await w.review({ btc: btc(3_000n), vault: 7_000n, usdc: 1_000n })
    expect([r.p?.kind, r.hold]).toEqual(['vault_deposit', undefined])
  })
  test('no choice, one for another policy, one it has seen: nothing is bought and nothing waits', async () => {
    for (const row of [null, { policyId: V8 }, { id: 0 }]) {
      const w = world({ row })
      expect((await w.review()).hold).toBeUndefined()
      expect(w.chain.reads).toBe(0)
    }
  })
  test('the same strategy again, a renewal, a restart: the one there is (H-04)', async () => {
    const w = world()
    await w.review()
    const open = w.acc.holdBook!.open
    w.choose({ id: 9 })
    w.owner({ kind: 'renew', opId: 'own-r-renew' })
    w.restore(JSON.parse(JSON.stringify(w.file())))
    w.at(110, 60)
    const again = await w.review()
    expect(again.hold?.due).toBe(3_000n * U)
    expect(w.acc.holdBook).toMatchObject({ row: 9, open: { block: open!.block, due: open!.due } })
  })
  test('an account that starts with more than 30 % in bitcoin sells none and buys none (H-08)', async () => {
    const w = world()
    const a = await w.review({ btc: btc(5_000n), vault: 5_000n })
    expect(w.acc.holdBook?.open?.due).toBe('0')
    expect(a.p).toBeNull()
  })
})

describe('deposits (HB-13, H-05)', () => {
  const full = async () => {
    const w = world()
    await w.review()
    w.at(110, 30)
    w.engine({ usdc: 3_000 })
    w.at(120, 30)
    return w
  }
  test('300 of 1,000 wait on the Safe while it arrives, 700 go to the vault, and 300 are bought once', async () => {
    const w = await full()
    w.looks.arriving = [{ block: '119', amountUsdc: (1_000n * U).toString(), txHash: '0xd119' }]
    const a = await w.review({ usdc: 1_000n, btc: btc(3_000n), vault: 7_000n })
    expect(a.hold).toMatchObject({ due: 0n, coming: 300n * U, reserve: true })
    expect(a.p).toMatchObject({ kind: 'vault_deposit', assets: 700n * U })
    w.engine({ opId: 'eng-1-1-v-vault_deposit', hold: undefined, tokenIn: undefined, amountIn: undefined })
    w.looks.arriving = []
    w.deposit(119, 1_000)
    w.seen(130)
    w.at(140, 600)
    const b = await w.review({ usdc: 300n, btc: btc(3_000n), vault: 7_700n })
    expect(b.p).toMatchObject({ kind: 'enter_swap', tokenOut: 'cbBTC', amountIn: 300n * U })
    w.engine({ usdc: 300 })
    w.at(150, 60)
    expect((await w.review({ btc: btc(3_300n), vault: 7_700n })).p).toBeNull()
  })
  test('one of 2 USDC goes to the vault, and its 0.60 adds up', async () => {
    const w = await full()
    w.deposit(119, 2)
    w.seen(130)
    w.at(140, 600)
    // Gas dear enough that 0.60 is not worth a swap: nothing is kept aside, and the chain is not asked.
    const reads = w.chain.reads
    const dear = { gas: { maxFeePerGas: 60_000_000n, opGasUnits: 5_100_000n } }
    expect((await w.review({ usdc: 2n, btc: btc(3_000n), vault: 7_000n, ...dear })).hold).toBeUndefined()
    expect(w.chain.reads).toBe(reads)
    expect(w.acc.holdBook?.open?.added).toEqual([{ block: 130, amount: '600000' }])
  })
  test('its USDC waits a day, then goes to the vault and what is due stays (HB-11)', async () => {
    const w = await full()
    w.deposit(119, 1_000)
    w.seen(130)
    w.at(140, 600)
    // No room under the signed limits: the buy waits.
    w.chain.left = [0n, 45_000n * U]
    const a = await w.review({ usdc: 300n, btc: btc(3_000n), vault: 7_700n })
    expect(a.p).toBeNull()
    expect(a.d.holdWait).toMatchObject({ code: 'DECIDE_WAIT_BUDGET' })
    w.at(150, DAY)
    const b = await w.review({ usdc: 300n, btc: btc(3_000n), vault: 7_700n })
    expect(b.hold).toMatchObject({ due: 300n * U, reserve: false })
    expect(b.p).toMatchObject({ kind: 'vault_deposit' })
  })
})

describe('the way out (HB-12, HB-16)', () => {
  test('`100% vault` ends what is due and sells; `70 / 30` again buys only the difference (H-07)', async () => {
    const w = world()
    await w.review()
    w.engine({ usdc: 3_000 })
    w.choose({ id: 6, strategy: 'vault', policyId: null })
    w.at(120, 60)
    const a = await w.review({ btc: btc(3_000n), vault: 7_000n })
    expect(a.hold).toEqual({ left: { window: 8_910n * U, total: 44_550n * U } })
    expect(a.p).toMatchObject({ kind: 'enter_swap', tokenIn: 'cbBTC', tokenOut: 'USDC', hold: true })
    expect(w.acc.holdBook).toMatchObject({ row: 6 })
    expect(w.acc.holdBook?.open).toBeUndefined()
    w.engine({ tokenIn: 'cbBTC', tokenOut: 'USDC', amountIn: btc(1_000n).toString() })
    w.choose({ id: 7 })
    w.at(130, 60)
    const b = await w.review({ btc: btc(2_000n), vault: 8_000n })
    expect(Number(b.hold!.due!) / 1e6).toBeCloseTo(1_000, 0)
  })
  test('after a Stop nothing is left, and the choice that was in force opens no other (H-09)', async () => {
    const w = world()
    await w.review()
    w.op.closeHoldBook(w.acc)
    w.at(130, 60)
    expect((await w.review()).hold).toBeUndefined()
    w.choose({ id: 8 })
    expect((await w.review()).hold?.due).toBe(3_000n * U)
  })
})

describe('a book that cannot be believed (HB-10, HB-17, H-13)', () => {
  const bought = async () => {
    const w = world()
    await w.review()
    const before = w.file()
    w.at(120, 60)
    return { w, before }
  }
  test('a file from before the buy, with bitcoin at half the price: no buy, one alert, and its USDC goes to the vault', async () => {
    const { w, before } = await bought()
    w.engine({ usdc: 1_000 })
    w.restore(before)
    const said = alerts()
    // 3,000 due over 9,000 that are not bitcoin: more than its share, whatever the counters say.
    const a = await w.review({ usdc: 2_000n, btc: btc(500n), vault: 7_000n })
    const b = await w.review({ usdc: 2_000n, btc: btc(500n), vault: 7_000n })
    said.stop()
    expect(a.d.holdWait?.code).toBe(WRONG)
    expect(b.p).toMatchObject({ kind: 'vault_deposit', assets: 2_000n * U })
    expect(said.of()).toHaveLength(1)
  })
  test('a file from before a deposit was bought, which its share does not show: the counters do', async () => {
    const { w } = await bought()
    w.engine({ usdc: 3_000 })
    w.deposit(119, 1_000)
    w.seen(130)
    w.at(140, 600)
    await w.review({ usdc: 300n, btc: btc(3_000n), vault: 7_700n })
    const before = w.file()
    w.engine({ usdc: 300 })
    w.restore(before)
    w.at(150, 60)
    const said = alerts()
    const a = await w.review({ btc: btc(3_300n), vault: 7_700n })
    said.stop()
    expect(a.p).toBeNull()
    expect(said.of()[0]).toContain('engine operation 5')
  })
  test('one from before a withdrawal or a renewal, and a transaction from another wallet', async () => {
    for (const lost of ['transfer', 'renew'] as const) {
      const { w } = await bought()
      w.owner({ kind: lost, lost: true })
      const said = alerts()
      const a = await w.review()
      said.stop()
      expect(a.p).toBeNull()
      expect(a.hold).toMatchObject({ due: 0n, reserve: false, wait: WRONG })
      expect(w.acc.holdBook?.doubt?.why).toContain('Safe transaction 10')
    }
  })
  test('an empty file, or one from before the approval of v9: there is no book', async () => {
    const { w } = await bought()
    delete w.acc.holdBook
    const said = alerts()
    const a = await w.review()
    said.stop()
    expect(a.p).toBeNull()
    expect(w.file().holdBook?.doubt?.why).toBe('there is none')
    // The approval is not asked again: running it once more does not make a book out of nothing.
    w.acc.ops.push({ opId: 'own-9-renew', kind: 'renew', state: 'confirmed', updatedAt: '', holdFrom: { owner: '0', engine: '4', safe: '10' } } as never)
    delete w.acc.holdBook
    w.op.openHoldBook(w.acc, V9)
    expect(w.acc.holdBook).toBeUndefined()
  })
  test('a buy that reverts, a cap change, a renewal and a second signer raise none', async () => {
    const { w } = await bought()
    w.engine({ state: 'failed', usdc: 1_000 })
    w.owner({ kind: 'renew' })
    w.chain.safe++
    w.acc.holdBook = { ...w.acc.holdBook!, signerNonces: ['11'] }
    const said = alerts()
    const a = await w.review()
    said.stop()
    expect(said.of()).toEqual([])
    expect(a.p).toMatchObject({ kind: 'vault_redeem', hold: true })
  })
  test('counters or limits that cannot be read throw: the engine buys nothing in that review', async () => {
    const { w } = await bought()
    w.chain.down = true
    await expect(w.review()).rejects.toThrow('rpc down')
    expect(w.acc.holdBook?.doubt).toBeUndefined()
  })
  test('ops clears it with what was left: 0 buys nothing, 500 buys 500', async () => {
    for (const left of [0n, 500n]) {
      const { w } = await bought()
      const said = alerts()
      await w.op.opsHoldBook(KEY, { action: 'doubt', reason: 'state file restored' })
      expect((await w.review()).hold).toMatchObject({ wait: WRONG })
      await expect(w.op.opsHoldBook(KEY, { action: 'clear', reason: 'x' })).rejects.toThrow('dueUsdc')
      w.chain.engine = 9n
      w.chain.head = 125n
      await w.op.opsHoldBook(KEY, { action: 'clear', dueUsdc: (left * U).toString(), reason: 'read on chain' })
      said.stop()
      w.at(130, 60)
      const a = await w.review()
      expect(a.hold?.due).toBe(left ? left * U : undefined)
      expect(a.hold?.wait).toBeUndefined()
    }
  })
})

describe('the approval (HB-17)', () => {
  test('starts the book at the counters read before it was sent; a renewal keeps the one there is', () => {
    const w = world({ acc: { holdBook: undefined } as never })
    w.acc.ops.push({ opId: 'own-3-renew', kind: 'renew', state: 'submitted', updatedAt: '', holdFrom: { owner: '0', engine: '7', safe: '2' } } as never)
    w.op.openHoldBook(w.acc, V8)
    expect(w.acc.holdBook).toEqual({ row: 0, counters: { owner: '0', engine: '7', safe: '2' } })
    const kept = w.acc.holdBook
    w.op.openHoldBook(w.acc, V9)
    expect(w.acc.holdBook).toBe(kept)
  })
})
