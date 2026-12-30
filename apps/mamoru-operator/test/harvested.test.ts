import { describe, expect, test } from 'bun:test'
import { baseRegistry } from '@mamoru/registry'
import { bringsHarvest, clampHarvested as clampKept, harvestedOf, keptCuts, unreadHarvests, type HarvestedCut } from '../src/harvested.ts'
import { clampSavings, keptCaps, savingsOf, type SavingsCuts } from '../src/savings.ts'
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
  /** A review here drops nothing of the last BACK blocks. */
  const BACK = 1_000
  const read = (block: number, WETH?: bigint) => ({ block, balances: WETH === undefined ? {} : { WETH } })
  const clampHarvested = (rows: StoredOp[], x: ReturnType<typeof read> | { block: number; balances: Record<string, bigint | undefined> }, cuts: HarvestedCut[] = []) => clampKept(rows, baseRegistry, x as ReturnType<typeof read>, keptCuts(rows, baseRegistry, x.block - BACK, cuts))
  const clamp = (rows: StoredOp[], block: number, held: bigint | undefined, cuts: HarvestedCut[] = []) => clampHarvested(rows, read(block, held), cuts)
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
    // Never of a token the read did not return.
    for (const balances of [{}, { WETH: undefined }]) expect(clampHarvested([unread(1)], { block: 6, balances }).cuts).toEqual([])
  })
  /** The cuts left after reads of these balances. */
  const kept = (rows: StoredOp[], reads: [number, bigint][], from: HarvestedCut[] = []) => reads.reduce((cuts, [block, held]) => clamp(rows, block, held, cuts).cuts, from)
  const old = BACK + 20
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
  test('one goes only when an op of the owner, or a mint with the token, left nothing of what was before it, and no review reads there any more', () => {
    const ended = (o: StoredOp, block = old, held = 100n) => kept([harvest(1, 10n), harvest(30, 10n), o], [[block, held]], [cut(10, 3n), cut(20, 4n)]).map((c) => c.block)
    for (const o of [op(20, undefined, { opId: 'own-20' }), op(20, 'rerange'), op(20, 'enter_mint')]) expect([ended(o), ended(o, old - 1), ended(o, old, 1n)]).toEqual([[20], [10, 20], [20, old]])
    for (const o of [op(10, undefined, { opId: 'own-10' }), op(20, 'reduce'), op(20, 'enter_mint', { pool: 'pool:USDC/cbBTC/500' }), sale(20, 1n), sale(20, 100n), op(20, undefined, { opId: 'own-20', kind: 'migrate-v4', migrateStep: 1 }), op(20, 'rerange', { block: undefined })]) expect(ended(o, 100 * old, 1n)).toEqual([10, 20, 100 * old])
    // However old, an equal one after it is no reason.
    expect(kept([unread(1, { block: undefined })], [[10, 5n], [20, 5n], [100 * old, 5n]])).toEqual([cut(10, 5n), cut(20, 5n), cut(100 * old, 5n)])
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
    expect(dip).toEqual({ harvested: has(4n, 1050), cuts: [cut(100, 2n), cut(90, 4n)] })
    expect(clamp(rows, 110, 100n, dip.cuts).harvested).toEqual(has(2n, 1050))
  })
  test('while it waits the balances stored are those of every token read, for its receipt can name any; each by itself', () => {
    const rows = [unread(1), { ...harvest(2, 0n), facts: { ...harvest(2, 0n).facts!, fees: [{ tokenId: '2', pool: 'pool:USDC/cbBTC/500', fee0: '4', fee1: '4' }] } }]
    const cutsOf = (rows: StoredOp[], block: number, from: HarvestedCut[] = []) => clampHarvested(rows, { block, balances: { USDC: 5n, WETH: 3n, cbBTC: 2n, EURC: 0n } }, from).cuts
    const all = [['WETH', '3'], ['cbBTC', '2'], ['EURC', '0']]
    expect(cutsOf(rows, 6).map((c) => [c.token, c.held])).toEqual(all)
    expect(cutsOf(rows, 7, [{ token: 'cbBTC', block: 6, held: '2' }, cut(6, 4n)]).slice(2).map((c) => [c.token, c.held])).toEqual([['WETH', '3'], ['EURC', '0']])
    // Nor are they lost when an op with no place in the order makes the whole unknown.
    expect(cutsOf([rows[1]!, op(3, 'reduce', { block: undefined })], 6).map((c) => [c.token, c.held])).toEqual(all)
    // With all of it read, only a balance below the book.
    expect(cutsOf([rows[1]!], 6).map((c) => [c.token, c.held])).toEqual([['cbBTC', '2']])
    // A harvest of a pool nobody expected: 200 held before 500 of principal came in.
    const dip = clampHarvested([unread(50)], { block: 100, balances: { WETH: 0n, cbBTC: 200n } })
    const btc = { ...harvest(50, 0n), facts: { ...harvest(50, 0n).facts!, fees: [{ tokenId: '2', pool: 'pool:USDC/cbBTC/500', fee0: '0', fee1: '700' }] } }
    expect(clampHarvested([btc], { block: 110, balances: { WETH: 0n, cbBTC: 700n } }, dip.cuts).harvested).toEqual({ cbBTC: { amount: 200n, since: 1050 } })
  })
})

const big = (_: string, v: unknown) => (typeof v === 'bigint' ? `${v}` : v)
/** The blocks of the histories below are this far apart, and what was held is kept for one of them after an op left nothing of it. */
const STEP = 400
/**
 * The ways the rows can turn out: each one with no block at each of the blocks above it can be in (a savings deposit only at its
 * own), each one not read with 0 and with 4 in its receipt.
 */
function* everyWay(rows: StoredOp[], after: ReadonlyMap<string, number>, upTo: number): Generator<StoredOp[]> {
  const i = rows.findIndex((o) => o.block === undefined || (!o.facts && bringsHarvest(o)))
  if (i < 0) return void (yield rows)
  const o = rows[i]!
  const blocks = o.block !== undefined ? [o.block] : o.savings ? [Number(o.opId.slice(4))] : Array.from({ length: (upTo - after.get(o.opId)!) / STEP }, (_, k) => upTo - k * STEP)
  for (const block of blocks) for (const brought of bringsHarvest(o) ? [0n, 4n] : [0n]) {
    const facts = o.step === 'harvest' ? harvest(block, brought, brought).facts : o.savingsIn ? { at: at(1000 + block), gasWei: '1', fees: [], usdcNet: `${brought}` } : o.facts
    yield* everyWay(rows.with(i, { ...o, block, facts }), after, upTo)
  }
}

test('no stored balance is missed: both books are those of every balance there was, wherever an op with no block turns out to be', () => {
  const n = { reviews: 0, back: 0, unread: 0, lost: 0, absent: 0, ways: 0, capped: 0, shares: 0, dropped: 0, refused: 0, stops: 0, beforeStop: 0, unsplit: 0, unknown: 0, compared: 0 }
  const vault = 'vault:gtUSDCp'
  for (let seed = 1; seed <= 500; seed++) {
    let x = seed * 7_919
    const rnd = (k: number) => (x = (x * 48_271) % 2_147_483_647) % k
    // Small amounts, so that the same balance comes back.
    const some = (from = 0) => BigInt(from + rnd(5))
    // What the account did, and from when its row says the block it was in, and what its receipt says. An `absent` one is in no
    // review until then: the engine that signed it stopped before it knew.
    const ops: { o: StoredOp; placed: number; read: number; absent: boolean }[] = []
    // WETH, USDC and shares of the vault, one USDC each.
    const held: [bigint, bigint, bigint][] = [[some(), some(), some()]]
    let [cuts, savings]: [HarvestedCut[], SavingsCuts | undefined] = [[], undefined]
    const every: { block: number; w: bigint; u: bigint; v: bigint }[] = []
    // The newest block read by a review that found the op not in yet: it is in none up to there.
    const after = new Map<string, number>()
    // Where shares last left with no op to say so, and the first block a review still has books of.
    let [left, floor] = [0, 0]
    const books = (rows: StoredOp[], block: number, kept: boolean) => {
      const h = harvestedOf(rows, baseRegistry, block, kept ? cuts : every.map((c) => ({ token: 'WETH', block: c.block, held: `${c.w}` })))
      const v = held[block / STEP]![2]
      const s = savingsOf(rows, baseRegistry, { atBlock: block, rates: [{ name: vault, shares: v, assets: v }], cuts: kept ? savings : { epoch: '', cuts: every.map((c) => ({ block: c.block, usdc: `${c.u}`, shares: { [vault]: `${c.v}` } })) } })
      return JSON.stringify([h, s.pending, s.vaults], big)
    }
    const same = (rows: StoredOp[], block: number, now: number) => {
      n.ways++
      const [a, b] = [books(rows, block, true), books(rows, block, false)]
      if (a !== b) expect([seed, now, block, rows.map((o) => [o.opId, o.block]), a]).toEqual([seed, now, block, rows.map((o) => [o.opId, o.block]), b])
    }
    for (let now = 1; now <= 14; now++) {
      const here = now * STEP
      let [w, u, v] = held[now - 1]!
      const add = (o: StoredOp) => {
        const placed = now + (rnd(3) ? 0 : 1 + rnd(6))
        ops.push({ o, placed, read: placed + (rnd(3) ? 0 : 1 + rnd(4)), absent: !bringsHarvest(o) && rnd(2) > 0 })
        after.set(o.opId, Math.max(0, ...every.map((c) => c.block)))
      }
      const depositing = () => ops.some(({ o, read }) => o.savings && read > now)
      const did = rnd(12)
      if (did <= 2) {
        const [dw, du] = [some(), some()]
        add({ ...harvest(here, dw, du), savingsIn: true })
        ;[w, u] = [w + dw, u + du]
      } else if (did <= 4 && w > 0n) {
        // A sale of a harvest, or of what a bucket holds over its weight.
        const [dw, du] = [1n + (some() % w), some()]
        const facts = { at: at(1000 + here), gasWei: '1', fees: [], usdcNet: `${du}` }
        add(op(here, 'enter_swap', { ...(rnd(3) ? { savingsIn: true as const } : {}), userOpHash: '0x1', tokenIn: 'WETH', amountIn: `${dw}`, facts }))
        ;[w, u] = [w - dw, u + du]
      } else if (did === 5) {
        add(op(here, 'enter_mint'))
        w /= 2n
      } else if (did === 6 && u > 0n) {
        const out = 1n + (some() % u)
        if (rnd(2) && every.some((c) => c.block >= left)) {
          add(op(here, undefined, { savings: true, pool: undefined, tokenIn: 'USDC', tokenOut: vault, amountIn: `${out}`, facts: { at: at(1000 + here), gasWei: '1', fees: [], vaultFlows: [{ vault, kind: 'deposit', assets: `${out}`, shares: `${out}`, logIndex: 1 }] } }))
          v += out
        } else {
          // A withdrawal, split when it was prepared or not.
          const shares = depositing() ? 0n : some() % (v + 1n)
          const split = rnd(2) ? { savingsOut: { pending: `${out}`, shares: { [vault]: `${shares}` } } } : (n.unsplit++, { savingsUnsplit: { amount: `${out + shares}`, usdc: `${u}`, vaults: [{ name: vault, shares: `${v}`, assets: `${v}` }] } })
          add(op(here, undefined, { opId: `own-${here}`, kind: 'transfer', ...split }))
          v -= shares
        }
        u -= out
      } else if (did === 7 && !rnd(3) && !depositing()) {
        add(op(here, undefined, { opId: `own-${here}`, kind: 'exit' }))
        ;[w, u, v] = [0n, u + w + v, 0n]
        n.stops++
      } else if (did <= 9) [w, u, v] = [w + some(), u + some(), v + some()]
      else if (did === 10) {
        // Money that left with no op to say so. Not from the vault while nobody has read a savings deposit, nor is there one before a
        // review has seen it: what the vault held is not stored for a deposit (otto/mamoru#643).
        ;[w, u] = [w / BigInt(1 + rnd(3)), u / BigInt(1 + rnd(3))]
        if (!depositing()) [v, left] = [v / BigInt(1 + rnd(3)), here]
      }
      held.push([w, u, v])
      if (!rnd(4)) continue
      // A review can read an older block than the one before it.
      const block = rnd(4) ? here : Math.max(1, now - 1 - rnd(4)) * STEP
      if (block < floor) {
        n.refused++
        continue
      }
      const rows = ops.flatMap(({ o, placed, read, absent }) => (placed <= now ? [{ ...o, facts: read <= now ? o.facts : undefined }] : o.block! <= block && !absent ? [{ ...o, block: undefined, facts: undefined }] : []))
      for (const { o } of ops) if (!rows.some((r) => r.opId === o.opId)) after.set(o.opId, Math.max(block, after.get(o.opId)!))
      const [hw, hu, hv] = held[block / STEP]!
      every.push({ block, w: hw, u: hu, v: hv })
      const old = block - STEP
      const kept = { cuts: keptCuts(rows, baseRegistry, old, cuts), caps: keptCaps(rows, old, savings?.cuts ?? []) }
      if (kept.cuts.length + kept.caps.length < cuts.length + (savings?.cuts.length ?? 0)) {
        floor = Math.max(floor, old)
        n.dropped++
      }
      const a = clampKept(rows, baseRegistry, { block, balances: { WETH: hw, USDC: hu } }, kept.cuts)
      const b = clampSavings(rows, baseRegistry, { block, usdc: hu, vaults: [{ name: vault, shares: hv, assets: hv }] }, { epoch: '', cuts: kept.caps })
      // What is of a later block is not touched.
      const later = (l: readonly { block: number }[] = []) => JSON.stringify(l.filter((c) => c.block > block))
      expect([later(a.cuts), later(b.cuts.cuts)]).toEqual([later(cuts), later(savings?.cuts)])
      ;[cuts, savings] = [a.cuts, b.cuts]
      n.reviews++
      if (block < here) n.back++
      if (unreadHarvests(rows, block).length) n.unread++
      if (rows.some((o) => o.block === undefined)) n.lost++
      if (ops.some(({ placed, absent }) => absent && placed > now)) n.absent++
      if (rows.some((o) => o.kind === 'exit' && o.block !== undefined && o.block > block)) n.beforeStop++
      if (cuts.at(-1)?.block === block) n.capped++
      if (savings.cuts.at(-1)?.shares) n.shares++
      expect(JSON.stringify([a.harvested, b.books.pending, b.books.vaults], big)).toBe(books(rows, block, true))
      same(rows, block, now)
      // What it says of the vault is all the savings there can be in it, or it says that it does not know. Not of a deposit with no
      // block, which is in no book until it has one.
      const known = !b.books.unsplit && !rows.some((o) => o.savings && o.block === undefined)
      if (b.books.unsplit) n.unknown++
      for (const way of everyWay(rows, after, block)) {
        same(way, block, now)
        if (!known) continue
        const [most, now_] = [savingsOf(way, baseRegistry, { atBlock: block, cuts: savings }).vaults[vault]?.shares ?? 0n, b.books.vaults[vault]?.shares ?? 0n]
        if (most > now_) expect([seed, now, block, most]).toEqual([seed, now, block, now_])
        n.compared++
      }
      // As it was, with the absent ones too, at every block that still has books.
      for (let b = Math.max(STEP, floor); b <= here; b += STEP) same(ops.map(({ o }) => o), b, now)
    }
  }
  // What they went through, so that none of it is said without being there.
  const least = { reviews: 5_000, back: 1_000, unread: 2_000, lost: 1_500, absent: 500, ways: 40_000, capped: 1_500, shares: 1_000, dropped: 250, refused: 20, stops: 150, beforeStop: 20, unsplit: 100, unknown: 100, compared: 20_000 }
  for (const [k, m] of Object.entries(least)) expect([k, n[k as keyof typeof n] >= m]).toEqual([k, true])
}, 60_000)

describe('round 3 (Opus): a stale read never cuts for good', () => {
  test('ops after the balances\' block are left out, so a harvest the read predates is not clamped to 0', () => {
    expect(harvestedOf([harvest(1, 5n), harvest(10, 10n)], baseRegistry, 5)).toEqual({ WETH: { amount: 5n, since: 1001 } })
    expect(harvestedOf([harvest(10, 10n)], baseRegistry, 5)).toEqual({})
  })
  test('a token missing from the balances read grows no cut', () => {
    expect(clampKept([harvest(1, 10n)], baseRegistry, { block: 5, balances: {} })).toEqual({ harvested: { WETH: { amount: 10n, since: 1001 } }, cuts: [] })
  })
})

