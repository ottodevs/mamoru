import { describe, expect, test } from 'bun:test'
import { baseRegistry } from '@mamoru/registry'
import { clampHarvested, harvestedOf, unreadHarvests, type HarvestedCut } from '../src/harvested.ts'
import { clampSavings, savingsOf, type SavingsCuts } from '../src/savings.ts'
import type { StoredOp } from '../src/state.ts'

const POOL = 'pool:WETH/USDC/500'
const pool = baseRegistry.entries.find((e) => e.name === POOL)!
const weth = pool.token0 === 'USDC' ? 'fee1' : 'fee0'
const at = (s: number) => new Date(s * 1000).toISOString()
const op = (n: number, step: StoredOp['step'], extra: Partial<StoredOp> = {}): StoredOp => ({ opId: `eng-${n}`, kind: 'reduce', state: 'confirmed', updatedAt: at(n), block: n, step, pool: POOL, ...extra }) as StoredOp
const harvest = (n: number, wethFee: bigint, usdcFee = 0n) =>
  op(n, 'harvest', { facts: { at: at(1000 + n), gasWei: '1', fees: [{ tokenId: '1', pool: POOL, fee0: (weth === 'fee0' ? wethFee : usdcFee).toString(), fee1: (weth === 'fee1' ? wethFee : usdcFee).toString() }] } })

describe('harvestedOf (spec 012 HT5, HRV-R1/R2, HRV-S21, S25)', () => {
  test('a harvest adds its non-USDC fees, from its own time; USDC fees are not harvested volatile', () => {
    expect(harvestedOf([harvest(1, 10n, 5n)], baseRegistry)).toEqual({ WETH: { amount: 10n, since: 1001 } })
  })

  test('a swap of the token takes its amount off, harvested first; the counter never goes below 0', () => {
    expect(harvestedOf([harvest(1, 10n), op(2, 'enter_swap', { tokenIn: 'WETH', tokenOut: 'USDC', amountIn: '4' })], baseRegistry)).toEqual({ WETH: { amount: 6n, since: 1001 } })
    expect(harvestedOf([harvest(1, 10n), op(2, 'enter_swap', { tokenIn: 'WETH', tokenOut: 'USDC', amountIn: '40' })], baseRegistry)).toEqual({})
  })

  test('HRV-S21: a re-range mint in a pool with the token zeroes it: a later sale never reaches principal', () => {
    expect(harvestedOf([harvest(1, 10n), op(2, 'rerange')], baseRegistry)).toEqual({})
    expect(harvestedOf([harvest(1, 10n), op(2, 'rerange'), harvest(3, 7n)], baseRegistry)).toEqual({ WETH: { amount: 7n, since: 1003 } })
  })

  test('HRV-S25: derived from the stored ops, so a restart keeps it and its since; order is by block, not by array', () => {
    const ops = [harvest(5, 3n), harvest(1, 10n)]
    expect(harvestedOf(ops, baseRegistry)).toEqual({ WETH: { amount: 13n, since: 1001 } })
  })

  test('a confirmed harvest whose receipt is not read yet adds nothing: what is known is the least there is (otto/mamoru#626)', () => {
    expect(harvestedOf([harvest(1, 10n), op(2, 'harvest')], baseRegistry)).toEqual({ WETH: { amount: 10n, since: 1001 } })
  })

  test('an unconfirmed op does not count; any confirmed owner op (a withdrawal) clears everything before it', () => {
    expect(harvestedOf([{ ...harvest(1, 10n), state: 'submitted' } as StoredOp], baseRegistry)).toEqual({})
    const withdraw = { opId: 'own-2', kind: 'transfer', state: 'confirmed', updatedAt: at(2), block: 2 } as StoredOp
    expect(harvestedOf([harvest(1, 10n), withdraw, harvest(3, 4n)], baseRegistry)).toEqual({ WETH: { amount: 4n, since: 1003 } })
  })

  test('a confirmed op with no block recorded yet makes it unknown (null)', () => {
    expect(harvestedOf([harvest(1, 10n), { ...op(2, 'enter_swap', { tokenIn: 'WETH', amountIn: '10' }), block: undefined } as StoredOp], baseRegistry)).toBeNull()
  })
})

describe('clampHarvested (coordinator, #318): min(harvested, balance) kept, so a dip lowers it for good', () => {
  const read = (block: number, WETH?: bigint) => ({ block, balances: WETH === undefined ? {} : { WETH } })
  const clamp = (rows: StoredOp[], block: number, held: bigint | undefined, cuts: HarvestedCut[] = []) => clampHarvested(rows, baseRegistry, read(block, held), cuts)
  const cut = (block: number, held: bigint) => ({ token: 'WETH', block, held: `${held}` })
  const unread = (n: number, x: Partial<StoredOp> = {}) => op(n, 'harvest', x)
  const sale = (n: number, amountIn: bigint, x: Partial<StoredOp> = {}) => op(n, 'enter_swap', { tokenIn: 'WETH', amountIn: `${amountIn}`, ...x })
  const has = (amount: bigint, since = 1001) => ({ WETH: { amount, since } })
  test('balance 100, harvested 10 → owner withdraws to 3 outside Mamoru → 3 → owner sends 100 back → sale ≤ 3', () => {
    const rows = [harvest(1, 10n)]
    let r = clamp(rows, 5, 100n)
    expect(r).toEqual({ harvested: has(10n), cuts: [] })
    r = clamp(rows, 6, 3n, r.cuts)
    expect(r).toEqual({ harvested: has(3n), cuts: [cut(6, 3n)] })
    expect(clamp(rows, 7, 103n, r.cuts)).toEqual({ harvested: has(3n), cuts: [cut(6, 3n)] })
  })
  test('a later harvest adds on top of what is left; one after all was sold starts on its own', () => {
    expect(clamp([harvest(1, 10n), harvest(7, 4n)], 8, 100n, [cut(6, 3n)]).harvested).toEqual(has(7n))
    expect(clamp([harvest(1, 10n), sale(7, 3n), harvest(8, 4n)], 9, 100n, [cut(6, 3n)]).harvested).toEqual(has(4n, 1008))
    // A cut goes after the ops of its own block, and an op with no block after the cuts of the reads before.
    expect(clamp([harvest(6, 10n), sale(6, 4n)], 9, 100n, [cut(6, 3n)]).harvested).toEqual(has(3n, 1006))
    const lost = sale(7, 1n, { savingsIn: true, block: undefined })
    expect(clamp([harvest(1, 10n), lost], 9, 100n, [cut(6, 3n)]).harvested).toEqual(has(2n))
    expect(clamp([lost, harvest(9, 10n)], 9, 100n).harvested).toEqual(has(9n, 1009))
    // It is in what this read held, and hides no dip of the rest.
    expect(clamp([harvest(1, 10n), lost], 9, 9n)).toEqual({ harvested: has(9n), cuts: [cut(9, 9n)] })
    expect(clamp([harvest(1, 10n), sale(7, 1n)], 10, 100n, [cut(9, 4n)]).harvested).toEqual(has(4n))
  })
  test('an op of the owner, or a mint with the token, ends the cuts before it', () => {
    const ended = (o: StoredOp, block = 9) => clamp([harvest(1, 10n), o], block, 100n, [cut(6, 3n)]).cuts
    for (const o of [op(7, undefined, { opId: 'own-7' }), op(7, 'rerange'), op(7, 'enter_mint')]) expect(ended(o)).toEqual([])
    for (const o of [op(6, undefined, { opId: 'own-6' }), op(7, 'reduce'), op(7, 'enter_mint', { pool: 'pool:USDC/cbBTC/500' }), sale(7, 1n)]) expect(ended(o)).toEqual([cut(6, 3n)])
    expect(ended(op(7, 'rerange'), 6)).toEqual([cut(6, 3n)])
  })
  test('with a harvest unread every balance is stored: what it brought, read later, is no more than that', () => {
    const r = clamp([unread(1)], 6, 3n)
    expect(r).toEqual({ harvested: {}, cuts: [cut(6, 3n)] })
    expect(clamp([harvest(1, 10n)], 7, 103n, r.cuts).harvested).toEqual(has(3n))
    // The same while an op of the account has no place in the order.
    const lost = clamp([harvest(1, 10n), op(2, 'reduce', { block: undefined })], 6, 3n)
    expect(lost).toEqual({ harvested: null, cuts: [cut(6, 3n)] })
    // A sale that is not read is on its row: its token is known.
    expect(clamp([harvest(1, 10n), sale(2, 4n, { savingsIn: true })], 6, 8n)).toEqual({ harvested: has(6n), cuts: [] })
    // Only the tokens of the pools that were harvested, and never one the read did not return.
    expect(clampHarvested([unread(1)], baseRegistry, { block: 6, balances: { USDC: 5n, WETH: 3n, cbBTC: 2n } }).cuts).toEqual([cut(6, 3n)])
    expect(clamp([unread(1)], 6, undefined).cuts).toEqual([])
  })
  test('while it waits the list does not grow: a balance that is no lower than the next one is dropped, unless a sale is between them', () => {
    const of = (rows: StoredOp[], held: bigint[]) => held.reduce((cuts, x, i) => clamp(rows, 10 + i, x, cuts).cuts, [] as HarvestedCut[])
    expect(of([unread(1)], [5n, 5n, 5n])).toEqual([cut(12, 5n)])
    expect(of([unread(1)], [9n, 5n])).toEqual([cut(11, 5n)])
    expect(of([unread(1)], [5n, 9n, 7n])).toEqual([cut(10, 5n), cut(12, 7n)])
    expect(of([unread(1), sale(11, 4n)], [9n, 5n, 5n])).toEqual([cut(10, 9n), cut(12, 5n)])
    // Nobody knows where a sale with no block is: only the same balance again says that nothing moved.
    expect(of([unread(1), sale(11, 4n, { savingsIn: true, block: undefined })], [9n, 5n, 5n])).toEqual([cut(10, 9n), cut(12, 5n)])
  })
})

test('whatever is read late, both books end as if every harvest had been read at once and every balance stored', () => {
  const n = { reviews: 0, waiting: 0, capped: 0 }
  for (let seed = 1; seed <= 600; seed++) {
    let x = seed
    const rnd = (k: number) => (x = (x * 48_271) % 2_147_483_647) % k
    const some = () => BigInt(1 + rnd(1_000_000_007))
    // What the account did (`ops`), and what is known of it (`seen`): a harvest or a sale is read, and placed, some steps later.
    const [ops, seen]: [StoredOp[], { o: StoredOp; from: number }[]] = [[], []]
    let [weth_, usdc] = [some(), some()]
    let [cuts, savings]: [HarvestedCut[], SavingsCuts | undefined] = [[], undefined]
    const every: { weth: HarvestedCut[]; usdc: SavingsCuts } = { weth: [], usdc: { epoch: '', cuts: [] } }
    for (let block = 1; block <= 24; block++) {
      const did = rnd(9)
      const from = block + (rnd(3) ? 0 : 1 + rnd(8))
      if (did <= 1) {
        const [w, u] = [some(), some()]
        ops.push({ ...harvest(block, w, u), savingsIn: true })
        ;[weth_, usdc] = [weth_ + w, usdc + u]
      } else if (did === 2 && weth_ > 0n) {
        const [w, u] = [1n + some() % weth_, some()]
        ops.push(op(block, 'enter_swap', { savingsIn: true, userOpHash: '0x1', tokenIn: 'WETH', amountIn: `${w}`, facts: { at: at(1000 + block), gasWei: '1', fees: [], usdcNet: `${u}` } }))
        ;[weth_, usdc] = [weth_ - w, usdc + u]
      } else if (did === 3 && !rnd(3)) {
        ops.push(op(block, 'enter_mint'))
        weth_ = rnd(2) ? 0n : weth_ / 2n
      } else if (did === 4) [weth_, usdc] = [rnd(2) ? 0n : weth_ / 3n, rnd(2) ? 0n : usdc / 3n]
      else if (did === 5) [weth_, usdc] = [weth_ + some(), usdc + some()]
      if (ops.length > seen.length) seen.push({ o: ops.at(-1)!, from })
      if (!rnd(4)) continue
      const rows = seen.map(({ o, from }) => (from <= block || !o.facts ? o : { ...o, facts: undefined, ...(o.step === 'enter_swap' ? { block: undefined } : {}) }))
      const read = { block, usdc, vaults: [] }
      every.weth.push({ token: 'WETH', block, held: `${weth_}` })
      every.usdc.cuts.push({ block, usdc: `${usdc}` })
      const w = clampHarvested(rows, baseRegistry, { block, balances: { WETH: weth_, USDC: usdc } }, cuts)
      const u = clampSavings(rows, baseRegistry, read, savings, unreadHarvests(rows, block).length > 0)
      ;[cuts, savings] = [w.cuts, u.cuts]
      const [bestW, bestU] = [harvestedOf(ops, baseRegistry, block, every.weth)!, savingsOf(ops, baseRegistry, { atBlock: block, cuts: every.usdc }).pending]
      const waits = rows.some((o, i) => o !== seen[i]!.o)
      n.reviews++
      if (waits) {
        n.waiting++
        expect((w.harvested!.WETH?.amount ?? 0n) <= (bestW.WETH?.amount ?? 0n) && u.books.pending <= bestU).toBe(true)
      } else {
        expect([seed, block, w.harvested, u.books.pending]).toEqual([seed, block, bestW, bestU])
        if (harvestedOf(ops, baseRegistry, block)!.WETH?.amount !== bestW.WETH?.amount) n.capped++
      }
    }
  }
  expect(n.waiting).toBeGreaterThan(1_000)
  expect(n.reviews - n.waiting).toBeGreaterThan(1_000)
  expect(n.capped).toBeGreaterThan(500)
})

describe('round 3 (Opus): a stale read never cuts for good', () => {
  test('ops after the balances\' block are left out, so a harvest the read predates is not clamped to 0', () => {
    expect(harvestedOf([harvest(1, 5n), harvest(10, 10n)], baseRegistry, 5)).toEqual({ WETH: { amount: 5n, since: 1001 } })
    expect(harvestedOf([harvest(10, 10n)], baseRegistry, 5)).toEqual({})
  })
  test('a token missing from the balances read grows no cut', () => {
    expect(clampHarvested([harvest(1, 10n)], baseRegistry, { block: 5, balances: {} })).toEqual({ harvested: { WETH: { amount: 10n, since: 1001 } }, cuts: [] })
  })
})

