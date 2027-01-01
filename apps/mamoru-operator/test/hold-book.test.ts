import { expect, test, describe } from 'bun:test'
import { clearDoubt, closeBook, countDeposits, cutDue, doubtBook, dueOf, freshDeposits, HOLD_WAIT_SECONDS, holdWaits, readableBook, unknownOp, UNREAD_MS, unsettledOps, type Counters, type HoldBook, type HoldOpen } from '../src/hold-book.ts'
import type { StoredOp } from '../src/state.ts'

const U = 1_000_000n
const usd = (n: number) => (BigInt(Math.round(n * 100)) * U / 100n).toString()
const NOW = Date.parse('2026-12-27T10:00:00Z')
const at = (o: Partial<StoredOp>): StoredOp => ({ opId: 'eng-1-1-1-enter_swap', kind: 'enter', state: 'confirmed', updatedAt: new Date(NOW).toISOString(), ...o }) as StoredOp
let n = 0
const buy = (block: number, usdc: number, o: Partial<StoredOp> = {}) => at({ opId: `eng-1-1-${++n}-enter_swap`, block, hold: true, tokenIn: 'USDC', tokenOut: 'cbBTC', amountIn: usd(usdc), txHash: `0xb${n}`, ...o })
const out = (block: number, due: number, o: Partial<StoredOp> = {}) => at({ opId: `own-${++n}-transfer`, kind: 'transfer', block, holdOut: { due: usd(due) }, txHash: `0xc${n}`, ...o })
const open = (o: Partial<HoldOpen> = {}): HoldOpen => ({ block: 100, due: usd(3_000), mark: '100', added: [], ...o })
const dep = (block: number, usdc: number, tx = `0xd${block}`) => ({ block: String(block), amountUsdc: usd(usdc), txHash: tx as `0x${string}` })

describe('dueOf (HB-10)', () => {
  test('a buy takes what it was sent with, once, and only when it is in', () => {
    expect(dueOf(open(), [buy(110, 1_000), buy(120, 1_000, { quotedIn: usd(400) })], 130)).toBe(1_600n * U)
    expect(dueOf(open(), [buy(110, 1_000, { state: 'submitted' }), buy(111, 1_000, { state: 'failed' })], 130)).toBe(3_000n * U)
    // One settled failed that landed later is a buy.
    expect(dueOf(open(), [buy(111, 1_000, { state: 'failed', lateIncluded: true })], 130)).toBe(2_000n * U)
    // At or before the opening it was in the amount; after the block read it is not known yet.
    expect(dueOf(open(), [buy(100, 1_000), buy(131, 1_000)], 130)).toBe(3_000n * U)
  })
  test('one buy in several rows of one hash is taken once, whichever of them says what it spent', () => {
    const hash = `0x${'ab'.repeat(32)}` as `0x${string}`
    const row = (o: Partial<StoredOp> = {}) => buy(110, 1_000, { userOpHash: hash, ...o })
    const lost = { state: 'failed', lateIncluded: true } as const
    expect(dueOf(open(), [row(lost), row({ ...lost, userOpHash: `0x${'AB'.repeat(32)}` }), row()], 130)).toBe(2_000n * U)
    // The first of them says nothing of what it bought.
    expect(dueOf(open(), [row({ ...lost, hold: undefined }), row(lost), row(lost)], 130)).toBe(2_000n * U)
    expect(dueOf(open(), [row(), buy(111, 500, { userOpHash: `0x${'cd'.repeat(32)}` })], 130)).toBe(1_500n * U)
    // One row kept the size it was sent with and the other only what was asked: 600 was spent, in whatever order they are.
    const rows = [row(), row({ quotedIn: usd(600) }), row({ amountIn: usd(800) })]
    for (const order of [rows, rows.toReversed(), [rows[1]!, rows[0]!, rows[2]!]]) expect(dueOf(open(), order, 130)).toBe(2_400n * U)
    // Bought at 111 or at 115, as its rows say: before a deposit is counted at 112, and before what cuts it at 113.
    const at = [row({ block: 115 }), row({ block: 111 })]
    const later = open({ due: usd(500), added: [{ block: 112, amount: usd(900) }] })
    for (const order of [at, at.toReversed()]) expect(dueOf(later, order, 130)).toBe(900n * U)
  })
  test('a sale, a vault redeem and any other swap take nothing', () => {
    const sale = buy(110, 0, { tokenIn: 'cbBTC', tokenOut: 'USDC', amountIn: '1000000' })
    const redeem = at({ opId: 'eng-1-1-r-vault_redeem', block: 111, hold: true, amountIn: usd(500) })
    const other = buy(112, 700, { hold: undefined })
    expect(dueOf(open(), [sale, redeem, other], 130)).toBe(3_000n * U)
  })
  test('a withdrawal takes its part, a deposit adds its own, never below zero, whatever order they are stored in', () => {
    const o = open({ added: [{ block: 120, amount: usd(300) }] })
    expect(dueOf(o, [out(115, 600), buy(110, 2_000)], 130)).toBe(700n * U)
    expect(dueOf(o, [out(115, 5_000)], 130)).toBe(300n * U)
    expect(dueOf(o, [out(115, 600, { state: 'failed' })], 130)).toBe(3_300n * U)
  })
  test('one that reverted when it came in late takes nothing, and is over all the same', () => {
    const late = buy(111, 1_000, { state: 'failed', code: 'RECON_UNINCLUDABLE', lateIncluded: true })
    expect(dueOf(open(), [late], 130)).toBe(2_000n * U)
    expect(dueOf(open(), [{ ...late, lateReverted: true }], 130)).toBe(3_000n * U)
    expect(unsettledOps([{ ...late, lateReverted: true }], NOW)).toEqual([])
  })
  test('a deposit counted after the block it is asked for is not in yet', () => {
    const o = open({ added: [{ block: 150, amount: usd(300) }] })
    expect(dueOf(o, [], 149)).toBe(3_000n * U)
    expect(dueOf(o, [], 150)).toBe(3_300n * U)
  })
  test('a cut holds from its block on, for good', () => {
    const o = cutDue(open(), 3_000n * U, 1_000n * U, 105)
    expect(dueOf(o, [], 130)).toBe(1_000n * U)
    expect(dueOf({ ...o, added: [{ block: 120, amount: usd(300) }] }, [buy(110, 400)], 130)).toBe(900n * U)
    expect(cutDue(open(), 3_000n * U, 3_000n * U, 105)).toEqual(open())
  })
})

describe('unknownOp (HB-17, H-13)', () => {
  const c = (owner: bigint, engine: bigint, safe: bigint): Counters => ({ owner: owner.toString(), engine: engine.toString(), safe: safe.toString() })
  const book = { counters: c(0n, 4n, 10n) }
  const eng = (seq: bigint, o: Partial<StoredOp> = {}) => buy(110, 100, { nonce: seq.toString(), ...o })
  const own = (nonce: number, o: Partial<StoredOp> = {}) => out(110, 0, { safeNonce: String(nonce), ...o })
  const ask = (ops: StoredOp[], now: Counters, b: Pick<HoldBook, 'counters' | 'signers'> = book) => unknownOp(b, ops, now, NOW)

  test('one of the owner that ran and failed is known; one another transaction replaced is not', () => {
    expect(ask([own(10, { state: 'failed', code: 'OWNER_TX_FAILED', nonceSpent: true })], c(0n, 4n, 11n))).toBeNull()
    expect(ask([own(10, { state: 'failed', code: 'RENEWAL_PARTLY_REVOKED' })], c(0n, 4n, 11n))).toBeNull()
    expect(ask([own(10, { state: 'failed', code: 'SAFE_NONCE_MOVED' })], c(0n, 4n, 11n))).toBe('Safe transaction 10')
    expect(ask([own(10, { state: 'failed', code: 'BAD_SIGNATURE', block: undefined })], c(0n, 4n, 11n))).toBe('Safe transaction 10')
  })
  test('nothing since, and every op since known', () => {
    expect(ask([], c(0n, 4n, 10n))).toBeNull()
    expect(ask([eng(4n), eng(5n), own(10), own(11, { kind: 'renew' })], c(0n, 6n, 12n))).toBeNull()
  })
  test('a file from before a buy, a withdrawal or a renewal is behind the chain', () => {
    expect(ask([], c(0n, 5n, 10n))).toBe('engine operation 4')
    expect(ask([eng(4n)], c(0n, 6n, 10n))).toBe('engine operation 5')
    expect(ask([], c(0n, 4n, 11n))).toBe('Safe transaction 10')
    expect(ask([own(10)], c(0n, 4n, 12n))).toBe('Safe transaction 11')
    expect(ask([], c(1n, 4n, 10n))).toBe('owner operation 0')
  })
  test('a buy that reverts, identical failures in one row, one still on its way: known', () => {
    expect(ask([eng(4n, { state: 'failed' })], c(0n, 5n, 10n))).toBeNull()
    expect(ask([eng(6n, { state: 'failed', nonces: [4n.toString(), 5n.toString()] })], c(0n, 7n, 10n))).toBeNull()
    expect(ask([eng(4n, { state: 'submitted', block: undefined })], c(0n, 5n, 10n))).toBeNull()
    expect(ask([own(10, { state: 'submitted', block: undefined })], c(0n, 4n, 11n))).toBeNull()
  })
  test('one that never landed does not account for the nonce another took', () => {
    expect(ask([own(10, { state: 'failed', code: 'OWNER_TX_REVERTS', block: undefined })], c(0n, 4n, 11n))).toBe('Safe transaction 10')
    expect(ask([eng(4n, { state: 'failed', block: undefined })], c(0n, 5n, 10n))).toBe('engine operation 4')
  })
  test('one that reverted whole left its nonce: what took it is known only by its own outcome', () => {
    // A withdrawal nobody read, and its second copy, that reverted because the first one was in.
    const first = own(10, { state: 'failed', code: 'OWNER_TX_ERROR', block: undefined })
    const second = own(10, { state: 'failed', code: 'OWNER_TX_FAILED' })
    const safe = { nonce: '11', signers: [] }
    expect(unsettledOps([first, second], NOW, safe)).toEqual([first])
    const seen = { ...first, pastAt: NOW - UNREAD_MS + 1 }
    expect(unsettledOps([seen, second], NOW, safe)).toEqual([seen])
    expect(ask([seen, second], c(0n, 4n, 11n))).toBeNull()
    const gone = { ...first, pastAt: NOW - UNREAD_MS - 1 }
    expect(unsettledOps([gone, second], NOW, safe)).toEqual([])
    expect(ask([gone, second], c(0n, 4n, 11n))).toBe('Safe transaction 10')
    // The second one ran and failed: the first one never can.
    expect(unsettledOps([first, { ...second, nonceSpent: true }], NOW, safe)).toEqual([])
  })
  test('a second signer or a recovery file moves the Safe nonce and no money, once its receipt says it ran', () => {
    const sent = { nonce: '10', hash: '0xaa', at: NOW }
    expect(ask([], c(0n, 4n, 11n), { ...book, signers: [sent] })).toBe('Safe transaction 10')
    expect(ask([], c(0n, 4n, 11n), { ...book, signers: [{ ...sent, ran: true }] })).toBeNull()
  })
  test('a read of an older block is no alert', () => {
    expect(ask([eng(4n), own(10)], c(0n, 4n, 10n))).toBeNull()
  })
})

describe('deposits (HB-13, H-05)', () => {
  test('30 % of each range, once; the mark moves with it', () => {
    const a = countDeposits(open(), [dep(100, 500), dep(105, 1_000), dep(105, 200, '0xe'), dep(130, 900)], [], 120n, 3_000, NOW)
    expect(a.added).toEqual([{ block: 120, amount: usd(360) }])
    expect(a.mark).toBe('120')
    expect(countDeposits(a, [dep(105, 1_000), dep(105, 200, '0xe')], [], 125n, 3_000, NOW)).toBe(a)
    expect(countDeposits(a, [dep(105, 1_000), dep(130, 900)], [], 140n, 3_000, NOW).added.at(-1)).toEqual({ block: 140, amount: usd(270) })
  })
  test('a transfer of an op of the account is no deposit, and nothing is counted while one is on its way', () => {
    const redeem = at({ opId: 'eng-1-1-r-vault_redeem', block: 105, txHash: '0xAB' as never })
    expect(countDeposits(open(), [dep(105, 1_000, '0xab')], [redeem], 120n, 3_000, NOW)).toEqual(open())
    const sent = out(0, 0, { state: 'submitted', block: undefined })
    expect(countDeposits(open(), [dep(105, 1_000)], [sent], 120n, 3_000, NOW)).toEqual(open())
  })
  test('what a withdrawal took from a deposit not counted yet comes off it once', () => {
    const w = out(108, 0, { holdOut: { due: '0', fresh: usd(1_000) } })
    expect(freshDeposits(open(), [dep(105, 1_000)], [], 110n)).toBe(1_000n * U)
    expect(freshDeposits(open(), [dep(105, 1_000)], [], 104n)).toBe(0n)
    expect(freshDeposits(open(), [dep(105, 1_000)], [w], 110n)).toBe(0n)
    const a = countDeposits(open(), [dep(105, 1_000)], [w], 120n, 3_000, NOW)
    expect(a.added).toEqual([])
    // The next one is whole.
    expect(countDeposits(a, [dep(105, 1_000), dep(130, 1_000)], [w], 140n, 3_000, NOW).added).toEqual([{ block: 140, amount: usd(300) }])
  })
  test('one that took more than the range has takes the rest from the next one', () => {
    const w = out(115, 0, { holdOut: { due: '0', fresh: usd(1_500) } })
    const a = countDeposits(open(), [dep(105, 1_000), dep(114, 1_000)], [w], 110n, 3_000, NOW)
    expect(a.added).toEqual([])
    expect(countDeposits(a, [dep(105, 1_000), dep(114, 1_000)], [w], 140n, 3_000, NOW).added).toEqual([{ block: 140, amount: usd(150) }])
  })
  test('what no deposit up to its block covers comes off no later one', () => {
    // Prepared with the logs unread: the 1,000 it took for a deposit had been counted long before.
    const w = out(108, 0, { holdOut: { due: '0', fresh: usd(1_000) } })
    expect(freshDeposits(open(), [dep(130, 1_000)], [w], 140n)).toBe(1_000n * U)
    expect(countDeposits(open(), [dep(130, 1_000)], [w], 140n, 3_000, NOW).added).toEqual([{ block: 140, amount: usd(300) }])
    // Nor one that came in while it was signed and sent.
    const late = out(108, 0, { holdOut: { due: '0', fresh: usd(1_000), through: 104 } })
    expect(countDeposits(open(), [dep(106, 1_000)], [late], 140n, 3_000, NOW).added).toEqual([{ block: 140, amount: usd(300) }])
    // What another took off a deposit is that one's: the first has no claim on it, and the last deposit is left whole.
    const two = out(111, 0, { holdOut: { due: '0', fresh: usd(1_000), through: 110 } })
    const all = [dep(106, 1_000), dep(109, 1_000)]
    const b = countDeposits(open(), all, [late, two], 106n, 3_000, NOW)
    expect([b.added, b.carry]).toEqual([[], { [two.opId]: usd(1_000) }])
    expect(freshDeposits(b, all, [late, two], 120n)).toBe(1_000n * U)
    // Nor what is left of it after a count that covered part.
    const a = countDeposits(open(), [dep(105, 400)], [w], 120n, 3_000, NOW)
    expect([a.added, a.carry]).toEqual([[], undefined])
    expect(countDeposits(a, [dep(105, 400), dep(130, 1_000)], [w], 140n, 3_000, NOW).added).toEqual([{ block: 140, amount: usd(300) }])
  })
  test('small ones add up', () => {
    let o = open({ due: '0' })
    for (const b of [110, 120, 130]) o = countDeposits(o, [dep(b - 1, 2)], [], BigInt(b), 3_000, NOW)
    expect(dueOf(o, [], 200)).toBe(1_800_000n)
  })
})

describe('the wait on the Safe (HB-11)', () => {
  test('a day from the last step that put USDC there', () => {
    const a = holdWaits(open(), [], 130, 1_000)
    expect(a.reserve).toBe(true)
    expect(holdWaits(a.open, [], 131, 1_000 + HOLD_WAIT_SECONDS - 1)).toEqual({ open: a.open, reserve: true })
    expect(holdWaits(a.open, [], 131, 1_000 + HOLD_WAIT_SECONDS).reserve).toBe(false)
    // Two deposits in one range, each with less than what waits, start no day; one with as much does.
    const few = countDeposits(open({ due: usd(300) }), [dep(110, 600), dep(111, 600)], [], 120n, 3_000, NOW)
    expect(few.added).toEqual([{ block: 120, amount: usd(360) }])
    expect(holdWaits(few, [], 130, 1_000).open.waits?.after).toBe('open@100')
    const one = countDeposits(open({ due: usd(300) }), [dep(110, 1_000), dep(111, 1)], [], 120n, 3_000, NOW)
    expect(holdWaits(one, [], 130, 1_000).open.waits?.after).toBe('added@120')
    // What was waiting is what there was at that block: a cut after it changes nothing of that.
    expect(countDeposits(open({ due: usd(300), cuts: [{ block: 125, due: usd(100) }] }), [dep(110, 600)], [], 120n, 3_000, NOW).added).toEqual([{ block: 120, amount: usd(180) }])
    // A redeem that funds the next buy starts it again.
    const redeem = at({ opId: 'eng-1-1-r2-vault_redeem', block: 140, hold: true })
    const b = holdWaits(a.open, [redeem], 141, 1_000 + 2 * HOLD_WAIT_SECONDS)
    expect(b.reserve).toBe(true)
    expect(b.open.waits).toEqual({ from: 1_000 + 2 * HOLD_WAIT_SECONDS, after: redeem.opId })
  })
})

describe('the book', () => {
  const book: HoldBook = { row: 3, counters: { owner: '0', engine: '0', safe: '1' }, open: open() }
  test('closing keeps the newest choice, so the one that was in force opens no other', () => {
    expect(closeBook(book, 5)).toEqual({ row: 5, counters: book.counters })
    expect(closeBook(book, 2).row).toBe(3)
  })
  test('a doubt stays with its first reason until a person clears it with what was left', () => {
    const d = doubtBook(doubtBook(book, 'engine operation 4', 'a'), 'other', 'b')
    expect(d.doubt).toEqual({ at: 'a', why: 'engine operation 4' })
    const c = clearDoubt(d, { due: 700n * U, counters: { owner: '0', engine: '5', safe: '2' }, block: 200, row: 4 })
    expect(c.doubt).toBeUndefined()
    expect(c.row).toBe(4)
    expect(dueOf(c.open!, [buy(150, 1_000), buy(210, 200)], 220)).toBe(500n * U)
  })
  test('a change of signers still on its way outlives the clear; one that is in does not', () => {
    const signers = [{ nonce: '1', hash: '0xaa', at: NOW, ran: true as const }, { nonce: '2', hash: '0xbb', at: NOW }]
    expect(clearDoubt({ ...book, signers }, { due: 0n, counters: { owner: '0', engine: '5', safe: '2' }, block: 200, row: 4 }).signers).toEqual([signers[1]!])
  })
  test('a stored book with a part that is null or of another shape cannot be read', () => {
    expect(readableBook(book)).toBe(true)
    for (const x of [null, { ...book, open: null }, { ...book, signers: ['10'] }, { ...book, signers: {} }, { ...book, signers: [null] }]) expect(readableBook(x)).toBe(false)
    const signer = { nonce: '10', hash: '0xaa', at: NOW }
    for (const carry of [null, 'x', { a: 1 }, { a: '-1' }]) expect(readableBook({ ...book, open: { ...open(), carry } })).toBe(false)
    expect(readableBook({ ...book, open: { ...open(), carry: { a: '1' } } })).toBe(true)
    for (const ran of [undefined, true]) expect(readableBook({ ...book, signers: [{ ...signer, ran }] })).toBe(true)
    for (const ran of ['false', 0, false, null]) expect(readableBook({ ...book, signers: [{ ...signer, ran }] })).toBe(false)
  })
  test('what is on its way: an unread owner op until its nonce is taken, an unsent one for a day', () => {
    const lost = out(0, 0, { state: 'failed', code: 'OWNER_TX_ERROR', block: undefined, safeNonce: '4' })
    expect(unsettledOps([lost], NOW)).toEqual([lost])
    expect(unsettledOps([lost, out(120, 0, { safeNonce: '4' })], NOW)).toEqual([])
    const old = out(0, 0, { state: 'proposed', block: undefined, updatedAt: new Date(NOW - 2 * 86_400_000).toISOString() })
    expect(unsettledOps([old], NOW)).toEqual([])
    expect(unsettledOps([{ ...old, updatedAt: new Date(NOW - 1_000).toISOString() }], NOW)).toHaveLength(1)
  })
})
