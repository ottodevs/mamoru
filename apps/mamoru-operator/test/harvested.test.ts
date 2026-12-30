import { describe, expect, test } from 'bun:test'
import { baseRegistry } from '@mamoru/registry'
import { BACK_BLOCKS, bringsHarvest, clampHarvested, harvestedOf, unreadHarvests, type HarvestedCut } from '../src/harvested.ts'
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
  /** The cuts left after reads of these balances. */
  const kept = (rows: StoredOp[], reads: [number, bigint][], from: HarvestedCut[] = []) => reads.reduce((cuts, [block, held]) => clamp(rows, block, held, cuts).cuts, from)
  const old = BACK_BLOCKS + 20
  test('while it waits, a balance no lower than one before it is stored only if a harvest can lie between them', () => {
    expect(kept([unread(1)], [[10, 5n], [11, 5n], [12, 9n]])).toEqual([cut(10, 5n)])
    expect(kept([unread(1)], [[10, 9n], [11, 5n], [12, 7n]])).toEqual([cut(10, 9n), cut(11, 5n)])
    // A sale takes off what is known: it makes no balance after it say more.
    for (const sold of [sale(11, 4n), sale(11, 4n, { savingsIn: true, block: undefined })]) expect(kept([unread(1), sold], [[10, 5n], [12, 5n], [13, 6n]])).toEqual([cut(10, 5n)])
    for (const brings of [unread(11), harvest(11, 2n), unread(1, { block: undefined }), unread(11, { pool: 'pool:USDC/cbBTC/500' })]) expect(kept([unread(1), brings], [[10, 5n], [12, 5n]])).toEqual([cut(10, 5n), cut(12, 5n)])
    // Not one of the same block, nor one whose receipt says it brought none of the token.
    const other = { ...harvest(11, 0n), pool: 'pool:USDC/cbBTC/500', facts: { ...harvest(11, 0n).facts!, fees: [] } }
    for (const none of [unread(10), other]) expect(kept([unread(1), none], [[10, 5n], [12, 5n]])).toEqual([cut(10, 5n)])
  })
  test('one goes when an equal one follows and nothing between can have taken the token; not while a review can still read before that', () => {
    const lost = unread(1, { block: undefined })
    expect(kept([lost], [[10, 5n], [20, 5n], [old - 1, 5n]])).toEqual([cut(10, 5n), cut(20, 5n), cut(old - 1, 5n)])
    expect(kept([lost], [[10, 5n], [20, 5n], [old, 5n]])).toEqual([cut(20, 5n), cut(old, 5n)])
    for (const other of [6n, 4n]) expect(kept([lost], [[10, 5n], [20, other], [old, 5n]])).toEqual([cut(10, 5n), cut(20, other), cut(old, 5n)])
    for (const took of [sale(15, 1n), sale(20, 1n), sale(15, 1n, { savingsIn: true, block: undefined })]) expect(kept([lost, took], [[10, 5n], [20, 5n], [old, 5n]])).toEqual([cut(10, 5n), cut(20, 5n), cut(old, 5n)])
    for (const not of [sale(15, 1n, { tokenIn: 'cbBTC' }), sale(10, 1n), sale(21, 1n), harvest(15, 1n)]) expect(kept([lost, not], [[10, 5n], [20, 5n], [old, 5n]])).toEqual([cut(20, 5n), cut(old, 5n)])
  })
  test('an op of the owner, or a mint with the token, ends the ones before it, no sooner', () => {
    const ended = (o: StoredOp, block = old) => kept([harvest(1, 10n), harvest(30, 10n), o], [[block, 1n]], [cut(10, 3n)]).map((c) => c.block)
    for (const o of [op(20, undefined, { opId: 'own-20' }), op(20, 'rerange'), op(20, 'enter_mint')]) expect([ended(o), ended(o, old - 1)]).toEqual([[old], [10, old - 1]])
    for (const o of [op(10, undefined, { opId: 'own-10' }), op(20, 'reduce'), op(20, 'enter_mint', { pool: 'pool:USDC/cbBTC/500' }), sale(20, 1n), op(20, undefined, { opId: 'own-20', kind: 'migrate-v4', migrateStep: 1 })]) expect(ended(o)).toEqual([10, old])
    // Only as another is stored: with nothing to store the list stays as it is.
    expect(kept([harvest(1, 10n), op(20, 'rerange')], [[old, 100n]], [cut(10, 3n)])).toEqual([cut(10, 3n)])
  })
  test('a sale with no outcome lands between two equal balances, and principal comes in after it', () => {
    const cuts = kept([harvest(50, 700n)], [[100, 200n]])
    const lost = sale(105, 100n, { savingsIn: true, block: undefined })
    const before = clamp([harvest(50, 700n), lost], 110, 200n, cuts)
    expect([before.harvested, before.cuts]).toEqual([has(100n, 1050), [cut(100, 200n)]])
    expect(clamp([harvest(50, 700n), sale(105, 100n)], 120, 200n, before.cuts).harvested).toEqual(has(100n, 1050))
  })
  test('a review that reads an older block than the last one is given the balances up to it, and keeps the later ones', () => {
    const rows = [harvest(50, 10n), harvest(95, 7n)]
    const back = clamp(rows, 90, 100n, [cut(100, 2n)])
    expect(back).toEqual({ harvested: has(10n, 1050), cuts: [cut(100, 2n)] })
    const dip = clamp(rows, 90, 4n, back.cuts)
    expect(dip).toEqual({ harvested: has(4n, 1050), cuts: [cut(90, 4n), cut(100, 2n)] })
    expect(clamp(rows, 110, 100n, dip.cuts).harvested).toEqual(has(2n, 1050))
  })
  test('while it waits the tokens stored are those of the pool on the row and those the receipts name, each by itself', () => {
    const btc = { ...harvest(2, 0n), facts: { ...harvest(2, 0n).facts!, fees: [{ tokenId: '2', pool: 'pool:USDC/cbBTC/500', fee0: '4', fee1: '4' }] } }
    const both = (rows: StoredOp[]) => clampHarvested(rows, baseRegistry, { block: 6, balances: { USDC: 5n, WETH: 3n, cbBTC: 2n } }).cuts.map((c) => [c.token, c.held]).sort()
    expect(both([unread(1), btc])).toEqual([['WETH', '3'], ['cbBTC', '2']])
    expect(clampHarvested([unread(1), btc], baseRegistry, { block: 7, balances: { WETH: 3n, cbBTC: 2n } }, [cut(6, 2n)]).cuts.map((c) => [c.token, c.held])).toEqual([['WETH', '2'], ['cbBTC', '2']])
    // Nor are they lost when an op with no place in the order makes the whole unknown.
    expect(both([btc, op(3, 'reduce', { block: undefined })])).toEqual([['WETH', '3'], ['cbBTC', '2']])
  })
})

const big = (_: string, v: unknown) => (typeof v === 'bigint' ? `${v}` : v)
/** The blocks of the histories below are this far apart: a review that reads two of them back is still within BACK_BLOCKS. */
const STEP = 400
/** Every way the rows can turn out: each one with no block at each it can be in, each one not read with nothing and with something in its receipt. */
function* everyWay(rows: StoredOp[], after: ReadonlyMap<string, number>, upTo: number): Generator<StoredOp[]> {
  const i = rows.findIndex((o) => o.block === undefined || (!o.facts && bringsHarvest(o)))
  if (i < 0) return void (yield rows)
  const o = rows[i]!
  const blocks = o.block !== undefined ? [o.block] : Array.from({ length: (upTo - after.get(o.opId)!) / STEP }, (_, k) => upTo - k * STEP)
  for (const block of blocks) for (const brought of bringsHarvest(o) ? [0n, 4n] : [0n]) {
    const facts = o.step === 'harvest' ? harvest(block, brought, brought).facts : o.savingsIn ? { at: at(1000 + block), gasWei: '1', fees: [], usdcNet: `${brought}` } : o.facts
    yield* everyWay(rows.with(i, { ...o, block, facts }), after, upTo)
  }
}

test('no stored balance is missed: both books are those of every balance there was, wherever an op with no block turns out to be', () => {
  const n = { reviews: 0, back: 0, unread: 0, lost: 0, ways: 0, capped: 0, dropped: 0, stops: 0, longest: 0 }
  for (let seed = 1; seed <= 1_500; seed++) {
    let x = seed * 7_919
    const rnd = (k: number) => (x = (x * 48_271) % 2_147_483_647) % k
    // Small amounts, so that the same balance comes back.
    const some = (from = 0) => BigInt(from + rnd(5))
    // What the account did, and from when its row says the block it was in, and what its receipt says.
    const ops: { o: StoredOp; placed: number; read: number }[] = []
    const held: [bigint, bigint][] = [[some(), some()]]
    let [cuts, savings]: [HarvestedCut[], SavingsCuts | undefined] = [[], undefined]
    const every: { block: number; w: bigint; u: bigint }[] = []
    // The newest block read by a review that found the op not in yet: it is in none up to there.
    const after = new Map<string, number>()
    for (let now = 1; now <= 14; now++) {
      const here = now * STEP
      let [w, u] = held[now - 1]!
      const add = (o: StoredOp) => {
        const placed = now + (rnd(3) ? 0 : 1 + rnd(6))
        ops.push({ o, placed, read: placed + (rnd(3) ? 0 : 1 + rnd(4)) })
        after.set(o.opId, Math.max(0, ...every.map((c) => c.block)))
      }
      const did = rnd(12)
      if (did <= 2) {
        const [dw, du] = [some(), some()]
        add({ ...harvest(here, dw, du), savingsIn: true })
        ;[w, u] = [w + dw, u + du]
      } else if (did <= 4 && w > 0n) {
        const [dw, du] = [1n + (some() % w), some()]
        add(op(here, 'enter_swap', { savingsIn: true, userOpHash: '0x1', tokenIn: 'WETH', amountIn: `${dw}`, facts: { at: at(1000 + here), gasWei: '1', fees: [], usdcNet: `${du}` } }))
        ;[w, u] = [w - dw, u + du]
      } else if (did === 5) {
        add(op(here, 'enter_mint'))
        w /= 2n
      } else if (did === 6 && u > 0n) {
        // Savings into their vault, or a withdrawal that takes some of them.
        const out = 1n + (some() % u)
        const vault = 'vault:gtUSDCp'
        if (rnd(2)) add(op(here, undefined, { savings: true, pool: undefined, tokenIn: 'USDC', tokenOut: vault, amountIn: `${out}`, facts: { at: at(1000 + here), gasWei: '1', fees: [], vaultFlows: [{ vault, kind: 'deposit', assets: `${out}`, shares: `${out}`, logIndex: 1 }] } }))
        else add(op(here, undefined, { opId: `own-${here}`, kind: 'transfer', savingsOut: { pending: `${out}`, shares: {} } }))
        u -= out
      } else if (did === 7 && !rnd(3)) {
        add(op(here, undefined, { opId: `own-${here}`, kind: 'exit' }))
        ;[w, u] = [0n, u + w]
        n.stops++
      } else if (did <= 9) [w, u] = [w + some(), u + some()]
      // Money that left with no op to say so.
      else if (did === 10) [w, u] = [w / BigInt(1 + rnd(3)), u / BigInt(1 + rnd(3))]
      held.push([w, u])
      if (!rnd(4)) continue
      // A review can read an older block than the one before it.
      const block = rnd(4) ? here : Math.max(1, now - 1 - rnd(2)) * STEP
      const rows = ops.flatMap(({ o, placed, read }) => (placed <= now ? [{ ...o, facts: read <= now ? o.facts : undefined }] : o.block! <= block ? [{ ...o, block: undefined, facts: undefined }] : []))
      for (const { o } of ops) if (!rows.some((r) => r.opId === o.opId)) after.set(o.opId, Math.max(block, after.get(o.opId)!))
      const [hw, hu] = held[block / STEP]!
      every.push({ block, w: hw, u: hu })
      const later = JSON.stringify([cuts, savings?.cuts ?? []].map((l) => l.filter((c) => c.block > block)))
      const was = cuts.length + (savings?.cuts.length ?? 0)
      const a = clampHarvested(rows, baseRegistry, { block, balances: { WETH: hw, USDC: hu } }, cuts)
      const b = clampSavings(rows, baseRegistry, { block, usdc: hu, vaults: [] }, savings, unreadHarvests(rows, block).length > 0)
      const from = JSON.stringify([a.cuts, b.cuts.cuts].map((l) => l.filter((c) => c.block > block)))
      ;[cuts, savings] = [a.cuts, b.cuts]
      const stop = Math.max(0, ...rows.flatMap((o) => (o.kind === 'exit' && o.block !== undefined ? [o.block] : [])))
      if (from !== later) expect([seed, now, block, from]).toEqual([seed, now, block, later])
      n.reviews++
      if (block < here) n.back++
      if (cuts.length + savings.cuts.length < was) n.dropped++
      n.longest = Math.max(n.longest, cuts.length, savings.cuts.length)
      if (unreadHarvests(rows, block).length) n.unread++
      if (rows.some((o) => o.block === undefined)) n.lost++
      if (JSON.stringify(harvestedOf(rows, baseRegistry, block), big) !== JSON.stringify(a.harvested, big)) n.capped++
      const books = (rows: StoredOp[], kept: boolean) => JSON.stringify([
        harvestedOf(rows, baseRegistry, block, kept ? cuts : every.map((c) => ({ token: 'WETH', block: c.block, held: `${c.w}` }))),
        // Before a Stop that is known, the caps are of the books after it.
        stop > block ? 0 : savingsOf(rows, baseRegistry, { atBlock: block, cuts: kept ? savings : { epoch: stop ? `own-${stop}` : '', cuts: every.filter((c) => c.block >= stop).map((c) => ({ block: c.block, usdc: `${c.u}` })) } }).pending,
      ], big)
      const where = [seed, now, block]
      expect([...where, JSON.stringify([a.harvested, stop > block ? 0 : b.books.pending], big)]).toEqual([...where, books(rows, false)])
      for (const way of everyWay(rows, after, block)) {
        n.ways++
        if (books(way, true) !== books(way, false)) expect([...where, way.map((o) => [o.opId, o.block]), books(way, true)]).toEqual([...where, way.map((o) => [o.opId, o.block]), books(way, false)])
      }
    }
  }
  // What they went through, so that none of it is said without being there.
  const least = { reviews: 10_000, back: 3_000, unread: 5_000, lost: 5_000, ways: 100_000, capped: 400, dropped: 400, stops: 500 }
  for (const [k, m] of Object.entries(least)) expect([k, n[k as keyof typeof n] >= m]).toEqual([k, true])
  expect(n.longest).toBeLessThan(15)
}, 60_000)

describe('round 3 (Opus): a stale read never cuts for good', () => {
  test('ops after the balances\' block are left out, so a harvest the read predates is not clamped to 0', () => {
    expect(harvestedOf([harvest(1, 5n), harvest(10, 10n)], baseRegistry, 5)).toEqual({ WETH: { amount: 5n, since: 1001 } })
    expect(harvestedOf([harvest(10, 10n)], baseRegistry, 5)).toEqual({})
  })
  test('a token missing from the balances read grows no cut', () => {
    expect(clampHarvested([harvest(1, 10n)], baseRegistry, { block: 5, balances: {} })).toEqual({ harvested: { WETH: { amount: 10n, since: 1001 } }, cuts: [] })
  })
})

