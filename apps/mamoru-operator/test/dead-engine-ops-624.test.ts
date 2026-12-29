// otto/mamoru#624: an engine op nobody settled held a holding account whole: nothing bought, no withdrawal. One never signed is
// let go once the engine can no longer sign it; one signed, only by what the chain shows in two passes. hold-withdraw-618.test.ts
// takes money out with them, strategy-move-618.test.ts keeps such an account off `70 / 30`.
import { describe, expect, setSystemTime, spyOn, test } from 'bun:test'
import { numberToHex } from 'viem'
import { sessionNonceKey } from '@mamoru/account/sessions'
import { SIGN_WITHIN_MS } from '@mamoru/scenarios/driver/journal.ts'
import { dueOf, unknownOp, unsettledOps } from '../src/hold-book.ts'
import { collapseFailed, Operator } from '../src/operator.ts'
import type { StoredOp } from '../src/state.ts'
import { finalView, STRANDED_AGAIN_MS, STRANDED_PAGES } from '../src/stranded.ts'
import { PROPOSAL_STALE_MS } from '../src/yield-receipts.ts'
import { alerts, btc, DAY, hashOf, OWN, U, world } from './hold-world-618.ts'

type World = ReturnType<typeof world>
const ago = (ms: number) => new Date(Date.now() - ms).toISOString()
const eng = (x: Partial<StoredOp>) => ({ opId: 'eng-2-1-op-1-enter_swap', kind: 'enter', state: 'submitted', updatedAt: ago(0), ...x }) as StoredOp
const OTHER = `0x${'cc'.repeat(20)}` as const
const upper = (h: string) => `0x${h.slice(2).toUpperCase()}` as `0x${string}`
const untouched = { state: 'submitted', code: 'OP_SIGNED' }
const LANE = sessionNonceKey(0).toString()
/** What `f` does, with the errors it logs. */
const quiet = async <T>(f: () => Promise<T>) => {
  const said = alerts()
  try {
    return await f()
  } finally {
    said.stop()
  }
}
/** All that `f` logs. */
const logged = async (f: () => Promise<unknown>) => {
  const [log, error] = [console.log, console.error]
  const lines: string[] = []
  console.log = (...a: unknown[]) => void lines.push(a.map(String).join(' '))
  console.error = (...a: unknown[]) => void lines.push(`error ${a.map(String).join(' ')}`)
  try {
    await f()
  } finally {
    Object.assign(console, { log, error })
  }
  return lines
}
/** What is left of a search that did not hold together: why, and nothing it found. */
const lost = (why: string, times = 1) => ({ of: expect.any(String), lost: { why: expect.stringContaining(why), times, at: expect.any(Number) } })
/** A day goes by for it. */
const aDay = (o: StoredOp) => void (o.stranded!.lost!.at -= 86_400_000)
/** The account after `change`, asked in two passes. */
const after = async (change: (w: World, sent: StoredOp) => void, own?: Parameters<World['dead']>[0]) => {
  const w = world()
  const sent = w.dead(own)
  change(w, sent)
  const n = await quiet(() => w.settle().catch((e: Error) => e.message))
  return { w, sent, n }
}

describe('what is unsettled', () => {
  test('a proposal counts while the engine can still sign it, or with no time to read; a signed op at any age', () => {
    const now = Date.now()
    const fresh = eng({ state: 'proposed', updatedAt: ago(PROPOSAL_STALE_MS - 5_000) })
    const undated = eng({ state: 'proposed', updatedAt: 'not a date' })
    const sent = eng({ updatedAt: ago(90 * 86_400_000) })
    const dropped = eng({ state: 'proposed', updatedAt: ago(PROPOSAL_STALE_MS + 5_000) })
    expect(unsettledOps([fresh, undated, dropped, sent], now)).toEqual([fresh, undated, sent])
    // engine-rows-624.test.ts: the engine signs nothing it started SIGN_WITHIN_MS ago.
    expect(PROPOSAL_STALE_MS - SIGN_WITHIN_MS).toBeGreaterThanOrEqual(60_000)
  })
})

describe('the purchase of an account with dead ops', () => {
  test('the tick settles the signed one from the chain, running or stopped, and the next review opens it', async () => {
    const w = world()
    const sent = w.dead()
    w.acc.active = false
    const op = w.op as unknown as Operator
    expect(unsettledOps(w.acc.ops, Date.now())).toEqual([sent])
    expect((await w.review()).hold).toMatchObject({ due: null })
    const tick = async (at: number) => (op.tickStranded(at), op.settleStranded(w.acc))
    expect(await tick(Date.now())).toBe(0)
    // Not again before its time.
    const { reads } = w.chain
    op.tickStranded(Date.now() + STRANDED_AGAIN_MS - 5_000)
    expect(w.chain.reads).toBe(reads)
    w.chain.final++
    expect(await tick(Date.now() + STRANDED_AGAIN_MS + 1_000)).toBe(1)
    expect(sent).toMatchObject({ state: 'failed', code: 'RECON_UNINCLUDABLE' })
    expect((await w.review()).hold?.due).toBe(3_000n * U)
  })
  test('one just sent still holds it, whatever else landed', async () => {
    const w = world()
    const sent = w.dead()
    sent.updatedAt = ago(1_000)
    expect(await w.settle()).toBe(0)
    expect((await w.review()).hold).toMatchObject({ due: null })
    // Old enough to be asked, and not yet as old as the final block: nothing is over, and nothing is wrong.
    sent.updatedAt = ago(700_000)
    expect(await w.settle()).toBe(0)
    expect(sent).toMatchObject(untouched)
    expect(sent.outcome).toBeUndefined()
    // Prepared after it: not searched before that block is final, even where the counts could not agree yet.
    Object.assign(sent, { prepareBlock: '950' })
    w.receipt('0xc9', 930, w.chain.engine++)
    const said = alerts()
    const lines = (console.error as unknown as { mock: { calls: unknown[] } }).mock.calls
    w.chain.pages.length = 0
    expect(await w.settle()).toBe(0)
    expect([lines.length, w.chain.pages]).toEqual([0, []])
    said.stop()
    expect(sent.outcome).toBeUndefined()
  })
  test('the counters of the book, past them all, know every op before and after', async () => {
    const w = world()
    const sent = w.dead()
    const said = () => unknownOp(w.acc.holdBook!, w.acc.ops, { owner: '0', engine: w.chain.engine.toString(), safe: '10' }, Date.now())
    expect(said()).toBeNull()
    await w.settle()
    expect(sent.state).toBe('failed')
    expect(said()).toBeNull()
  })
})

describe('two passes before anything is written (point 1)', () => {
  test('the first one only keeps what it saw; ten minutes later the same again is written', async () => {
    const w = world()
    const sent = w.dead()
    expect(await w.look()).toBe(0)
    expect(sent).toMatchObject(untouched)
    expect(sent.stranded?.seen).toMatchObject({ final: '900', hash: hashOf(900n) })
    // The final block and the head, nothing else: it is not time.
    const { reads } = w.chain
    expect(await w.look()).toBe(0)
    expect(w.chain.reads).toBe(reads + 2)
    w.later()
    expect(await w.look()).toBe(1)
    expect(sent).toMatchObject({ state: 'failed', code: 'RECON_UNINCLUDABLE' })
  })
  test('a receipt and its header that agree with each other in the first pass and are gone in the second: nothing', async () => {
    for (const gone of ['the block', 'the receipt', 'the log'] as const) {
      const w = world()
      const sent = w.dead()
      // This provider answers the final block from one chain, and block 51 with the burn in it from another.
      w.chain.forks.set(51n, hashOf(0xf51n))
      const r = w.chain.receipts.get('0xa51')!
      const real = structuredClone(r)
      r.blockHash = hashOf(0xf51n)
      r.logs = r.logs.map((l) => ({ ...(l as object), blockHash: hashOf(0xf51n) }))
      await quiet(w.look)
      expect(sent.stranded?.seen?.said).toContain(hashOf(0xf51n))
      w.later()
      w.chain.forks.clear()
      if (gone === 'the receipt') w.chain.receipts.delete('0xa51')
      if (gone === 'the log') w.chain.receipts.set('0xa51', { ...real, logs: real.logs.slice(1) })
      await quiet(w.look)
      expect(sent).toMatchObject(untouched)
      w.later()
      await quiet(w.look)
      expect(sent).toMatchObject(untouched)
    }
  })
  test('the burn is the same, and another op the search counted was read on another chain: it starts over', async () => {
    const w = world()
    const sent = w.dead()
    const r = w.chain.receipts.get('0xa40')!
    const real = structuredClone(r)
    w.chain.forks.set(40n, hashOf(0xf40n))
    r.logs = r.logs.map((l) => ({ ...(l as object), blockHash: hashOf(0xf40n) }))
    await w.look()
    w.later()
    w.chain.forks.clear()
    w.chain.receipts.set('0xa40', real)
    expect(await quiet(w.look)).toBe(0)
    expect(sent).toMatchObject(untouched)
    expect(sent.stranded).toEqual(lost('found different ops'))
    expect(await w.settle()).toBe(1)
  })
  test('found again on another block: that one has to be found twice', async () => {
    const w = world()
    const sent = w.dead()
    await w.look()
    w.later()
    w.receipt('0xa51', 50, 126n, { burns: '77' })
    expect(await quiet(w.look)).toBe(0)
    expect(sent).toMatchObject(untouched)
    expect(await w.look()).toBe(0)
    expect(sent.stranded?.seen?.said).toStartWith('burned in 50 ')
    w.later()
    expect(await w.look()).toBe(1)
  })
  test('the first final block is not on the chain any more, or a later one is before it: nothing', async () => {
    const w = world()
    const sent = w.dead()
    await w.look()
    w.later()
    w.chain.final = 899n
    expect(await quiet(w.look)).toBe(0)
    expect(sent.stranded?.seen).toBeDefined()
    w.chain.final = 950n
    w.chain.forks.set(900n, hashOf(0xf900n))
    expect(await quiet(w.look)).toBe(0)
    // What that pass saw goes, and it starts over.
    expect(sent).toMatchObject(untouched)
    expect(sent.stranded).toEqual(lost('block 900 is not the one an earlier pass read'))
    expect(await w.settle()).toBe(1)
  })
  test('a restart loses none of it', async () => {
    const w = world()
    w.dead()
    await w.look()
    w.later()
    const acc = JSON.parse(JSON.stringify(w.acc))
    const o = w.op as unknown as { cfg: object; client: object }
    const next = new Operator(o.cfg as never, o.client as never, {} as never, { state: { accounts: { [acc.accountKey]: acc } }, save: () => {} } as never)
    expect(await next.settleStranded(acc)).toBe(1)
    expect(acc.ops.find((x: StoredOp) => x.userOpHash === OWN)).toMatchObject({ state: 'failed', code: 'RECON_UNINCLUDABLE' })
  })
  test('what is kept for it is not shown to the owner', async () => {
    const w = world()
    w.dead()
    await w.look()
    expect(JSON.stringify(collapseFailed(w.acc.ops))).not.toContain('stranded')
  })
})

describe('a re-range whose position another op burned (point 2)', () => {
  test('its event absent up to the final block: it never landed, and can only revert', async () => {
    const { sent, n } = await after(() => {})
    expect([n, sent.state, sent.code, sent.block]).toEqual([1, 'failed', 'RECON_UNINCLUDABLE', undefined])
  })
  test('not burned by that op, or another position burned: still counts', async () => {
    expect((await after((w) => w.receipt('0xa51', 51, 126n))).sent).toMatchObject({ ...untouched, outcome: 'unknown' })
    expect((await after((w) => w.receipt('0xa51', 51, 126n, { burns: '78' }))).sent).toMatchObject(untouched)
    // An op that does more than close that position proves nothing by it.
    expect((await after((_, sent) => void (sent.step = 'harvest'))).sent).toMatchObject(untouched)
  })
  test('a later op of that position that did not burn it does not hide the one that did (point 9)', async () => {
    const { sent } = await after((w) => void w.acc.ops.push(eng({ opId: 'eng-1-9-op-9-harvest', state: 'confirmed', tokenId: '77', block: 52, txHash: '0xa52' })))
    expect(sent.state).toBe('failed')
  })
  test('the receipt of a later op of that position is not found: the one that burned it still counts', async () => {
    const { sent, w } = await after((w) => void w.acc.ops.push(eng({ opId: 'eng-1-9-op-9-rerange', state: 'confirmed', tokenId: '77', block: 60, txHash: '0xgone' })))
    expect(w.chain.receipts.has('0xgone')).toBe(false)
    expect(sent.code).toBe('RECON_UNINCLUDABLE')
  })
  test('it did land, before the burn, in its block or after it: counted with the nonce it took, however its hash is written', async () => {
    for (const at of [45, 51, 101]) {
      const { sent, n, w } = await after((_, sent) => void (sent.userOpHash = upper(sent.userOpHash!)), { at, success: false })
      const nonce = at === 101 ? '128' : '126'
      expect([n, sent.state, sent.code, sent.block, sent.nonce, sent.lateIncluded, sent.lateReverted, sent.stranded]).toEqual([1, 'failed', 'EXEC_INNER_REVERT', at, nonce, true, true, undefined])
      expect(unsettledOps(w.acc.ops, Date.now())).toEqual([])
    }
  })
  test('it lands between the two passes', async () => {
    const w = world()
    const sent = w.dead()
    await w.look()
    w.later()
    w.receipt('0xb1', 1_500, w.chain.engine++, { hash: OWN, success: false })
    w.chain.final = 2_000n
    w.chain.head = 2_500n
    expect(await w.look()).toBe(0)
    w.later()
    expect(await w.look()).toBe(1)
    expect(sent).toMatchObject({ state: 'failed', code: 'EXEC_INNER_REVERT', block: 1_500, nonce: '128' })
  })
  test('it shows up once closed: the book is in doubt, and the row is corrected with the nonce it took', async () => {
    const w = world()
    const sent = w.dead()
    await w.settle()
    expect(sent.stranded).toMatchObject({ to: '901' })
    const { reads } = w.chain
    await w.settle()
    expect(w.chain.reads).toBe(reads)
    w.at(2_100)
    w.receipt('0xb1', 1_500, w.chain.engine++, { hash: OWN, success: false })
    Object.assign(w.chain, { final: 2_000n, head: 2_500n })
    const counted = () => unknownOp(w.acc.holdBook!, w.acc.ops, { owner: '0', engine: w.chain.engine.toString(), safe: '10' }, Date.now())
    expect(counted()).toBe('engine operation 128')
    const said = alerts()
    expect((await w.review()).hold).toMatchObject({ wait: 'DECIDE_HOLD_BOOK_WRONG' })
    said.stop()
    w.chain.pages.length = 0
    expect(await w.settle()).toBe(1)
    expect(sent).toMatchObject({ state: 'failed', code: 'EXEC_INNER_REVERT', block: 1_500, nonce: '128' })
    expect(w.chain.pages).toEqual([[902n, 2_000n]])
    expect(counted()).toBeNull()
  })
  test('the burn is not final yet: nothing is written, and it is asked again', async () => {
    const { w, sent, n } = await after((w) => void (w.chain.final = 50n))
    expect(n).toBe(0)
    expect(sent).toMatchObject(untouched)
    w.chain.final = 900n
    expect(await w.settle()).toBe(1)
  })
  test('a receipt of a block the chain does not have, or one that cannot be read: nothing is written', async () => {
    for (const change of [(w: World) => void (w.chain.receipts.get('0xa51')!.blockHash = hashOf(9n)), (w: World) => void ((w.op.client as { getTransactionReceipt: unknown }).getTransactionReceipt = async () => { throw new Error('gone') })]) {
      const { sent, n } = await after(change)
      expect(n).toBe(0)
      expect(sent).toMatchObject(untouched)
      // Not known is not the same as nothing shows it.
      expect(sent.outcome).toBeUndefined()
    }
  })
})

describe('the search (point 3)', () => {
  /** A chain of five blocks a second that is `days` old where it is final; the op was signed at its block 0. */
  const long = (days: number) => {
    const w = world()
    const sent = w.dead()
    const start = BigInt(Math.floor(Date.parse(sent.updatedAt) / 1_000)) - 7_200n
    Object.assign(w.chain, { time: (n: bigint) => start + n / 5n, final: BigInt(days * DAY * 5), head: BigInt(days * DAY * 5 + 4_500) })
    return { w, sent }
  }
  const gaps = (pages: [bigint, bigint][]) => pages.filter(([lo], i) => i > 0 && lo !== pages[i - 1]![1] + 1n)

  test('a deposit that lands days later is found: each pass goes on where the last one stopped, in pages the provider takes', async () => {
    const { w, sent } = long(30)
    sent.step = 'vault_deposit'
    const at = 25 * DAY * 5
    w.receipt('0xb1', at, w.chain.engine++, { hash: OWN })
    const { pages } = w.chain
    let passes = 0
    while (!sent.stranded?.seen && passes++ < 10) expect(await w.look()).toBe(0)
    expect(passes).toBe(3)
    expect(pages.length).toBe(Math.ceil((at + 1 - Number(pages[0]![0])) / 10_000))
    expect(pages.length).toBeGreaterThan(2 * STRANDED_PAGES)
    expect(gaps(pages)).toEqual([])
    expect(pages.every(([lo, hi]) => hi - lo < 10_000n)).toBe(true)
    // The pass that confirms it reads its receipt again, and searches nothing.
    const before = pages.length
    w.later()
    expect(await w.look()).toBe(1)
    expect(pages).toHaveLength(before)
    expect(sent).toMatchObject({ state: 'confirmed', block: at, lateIncluded: true })
  })
  test('one nothing shows is looked for in every block that becomes final, and in no block twice', async () => {
    const { w, sent } = long(2)
    sent.step = 'vault_deposit'
    await w.look()
    expect(sent).toMatchObject({ ...untouched, outcome: 'unknown' })
    const until = w.chain.final
    w.chain.pages.length = 0
    await w.look()
    expect(w.chain.pages).toEqual([])
    w.chain.final += 3_000n
    w.chain.head += 3_000n
    await w.look()
    expect(w.chain.pages).toEqual([[until + 1n, until + 3_000n]])
  })
  test('a burn days later closes it, once the whole of it was searched twice', async () => {
    const { w, sent } = long(12)
    w.chain.receipts.delete('0xa51')
    w.chain.receipts.delete('0xa52')
    const at = 10 * DAY * 5
    w.acc.ops.find((o) => o.tokenId === '77' && o !== sent)!.block = at
    w.receipt('0xa51', at, 126n, { burns: '77' })
    w.chain.engine = 127n
    for (let i = 0; i < 2; i++) expect(await w.look()).toBe(0)
    expect(sent.stranded).toMatchObject({ seen: { final: w.chain.final.toString() } })
    w.later()
    expect(await w.look()).toBe(0)
    expect(await w.look()).toBe(1)
    expect(sent).toMatchObject({ state: 'failed', code: 'RECON_UNINCLUDABLE' })
  })
  test('it starts before the op was signed by the time of the blocks, also on the far side of a change of pace', async () => {
    const w = world()
    const sent = w.dead()
    sent.step = 'vault_deposit'
    const signed = Math.floor(Date.parse(sent.updatedAt) / 1_000)
    // A block every two seconds up to 1,000,000, five a second from there. It was signed 100,000 blocks before the change.
    const change = 1_000_000n
    const time = (n: bigint) => BigInt(signed) + (n < change ? (n - change) * 2n + 200_000n : 200_000n + (n - change) / 5n)
    Object.assign(w.chain, { time, final: 9_000_000n, head: 9_004_500n })
    w.receipt('0xb1', 900_300, 1n, { hash: OWN, lane: 1 })
    expect(await w.settle()).toBe(1)
    expect(sent).toMatchObject({ state: 'confirmed', block: 900_300 })
    const [from] = w.chain.pages[0]!
    expect(time(from)).toBeLessThanOrEqual(BigInt(signed) - 3_600n)
    expect(from).toBeGreaterThan(900_000n - 1_800n - 10_000n)
  })
  test('a page that fails leaves the ones before it searched', async () => {
    const { w, sent } = long(2)
    const c = w.op.client as { getLogs: (q: { fromBlock: bigint }) => Promise<unknown> }
    const read = c.getLogs
    c.getLogs = async (q) => {
      if (q.fromBlock > 300_000n) throw new Error('over the rate')
      return read(q)
    }
    expect(await quiet(w.look)).toBe(0)
    c.getLogs = read
    expect(sent.stranded).toMatchObject({ to: w.chain.pages.at(-1)![1].toString(), hash: hashOf(w.chain.pages.at(-1)![1]) })
    const done = w.chain.pages.length
    await w.look()
    expect(w.chain.pages[done]![0]).toBe(w.chain.pages[done - 1]![1] + 1n)
  })
  test('where it stopped is not on the chain any more: it starts over', async () => {
    const { w, sent } = long(2)
    sent.step = 'vault_deposit'
    await w.look()
    w.chain.forks.set(w.chain.final, hashOf(0xf1n))
    await quiet(w.look)
    expect(sent.stranded).toEqual(lost('is not the one an earlier pass read'))
  })
})

describe('several attempts in one row (point 4)', () => {
  test('a row that stands for more than one is not settled, whatever is found of the hash it kept', async () => {
    const kept = { nonce: '126', nonceKey: sessionNonceKey(0).toString(), nonces: ['127'] }
    for (const own of [undefined, { at: 45, success: false }]) {
      const { sent, w } = await after((_, sent) => void Object.assign(sent, kept), own)
      expect(sent).toMatchObject(untouched)
      expect(unsettledOps(w.acc.ops, Date.now())).toEqual([sent])
    }
  })
  test('a hash that is not 32 bytes is no hash: nothing is another one than it', async () => {
    for (const userOpHash of ['0x1234', `${OWN}00`, 'abcdef', '', undefined]) expect((await after((_, sent) => void (sent.userOpHash = userOpHash as never))).sent).toMatchObject(untouched)
  })
})

describe('a page the provider lost (point 5)', () => {
  /** The account's ops as the search gives them, less the ones in `at`. */
  const without = (w: World, at: number) => {
    const c = w.op.client as { getLogs: (q: unknown) => Promise<{ blockNumber: bigint }[]> }
    const read = c.getLogs
    c.getLogs = async (q) => (await read(q)).filter((l) => l.blockNumber !== BigInt(at))
    return () => void (c.getLogs = read)
  }
  test('a nonce missing between two, or after the last one: the whole read is thrown away', async () => {
    // Its revert is in that page: without the check it is closed as never landed, and the nonce it took is known to nobody.
    for (const own of [{ at: 45, success: false }, { at: 101, success: false }]) {
      const w = world()
      const sent = w.dead(own)
      const found = without(w, own.at)
      expect(await quiet(w.settle)).toBe(0)
      expect(sent).toMatchObject(untouched)
      expect(sent.stranded).toEqual(lost('a page was lost', 2))
      found()
      aDay(sent)
      expect(await w.settle()).toBe(1)
      expect(sent).toMatchObject({ code: 'EXEC_INNER_REVERT', block: own.at })
    }
  })
  test('each lane counts on its own', async () => {
    const lanes = (w: World) => (w.receipt('0xc1', 60, 7n, { lane: 1 }), w.receipt('0xc2', 61, 8n, { lane: 1 }))
    expect((await after(lanes)).sent.state).toBe('failed')
    // The last one of the other lane is in a lost page: this read is not whole either.
    expect((await after((w) => (lanes(w), without(w, 61)))).sent).toMatchObject(untouched)
  })
  test('at the start: the EntryPoint counts fewer ops before the first block than the first one found says', async () => {
    const w = world()
    const sent = w.dead({ at: 39, success: false })
    const found = without(w, 39)
    expect(await quiet(w.settle)).toBe(0)
    expect(sent).toMatchObject(untouched)
    found()
    aDay(sent)
    expect(await w.settle()).toBe(1)
    expect(sent).toMatchObject({ code: 'EXEC_INNER_REVERT', block: 39, nonce: '125' })
  })
  test('nothing at all found in the lane, and the count at both ends is another one', async () => {
    const w = world()
    const sent = w.dead()
    const c = w.op.client as { getLogs: (q: unknown) => Promise<unknown[]> }
    const read = c.getLogs
    c.getLogs = async (q) => (await read(q), [])
    expect(await quiet(w.settle)).toBe(0)
    expect(sent).toMatchObject(untouched)
    c.getLogs = read
    aDay(sent)
    expect(await w.settle()).toBe(1)
  })
  test('the same page lost each time: searched later and later, up to a day, with one line and its outcome unknown; found, it goes on', async () => {
    const w = world()
    const sent = w.dead({ at: 45, success: false })
    const found = without(w, 45)
    const op = w.op as unknown as Operator
    const start = Date.now()
    setSystemTime(new Date(start))
    const searched: number[] = []
    let minute = 0
    const tick = async () => {
      w.chain.pages.length = 0
      await op.settleStranded(w.acc, start + minute * 60_000)
      if (w.chain.pages.length) searched.push(minute)
      minute += 10
    }
    const lines = await logged(async () => {
      while (minute < 5_500) await tick()
    })
    expect(searched).toEqual([0, 10, 30, 70, 150, 310, 630, 1_270, 2_550, 3_990, 5_430])
    expect(lines).toHaveLength(2)
    expect(lines[0]).toStartWith('error ')
    expect(lines[1]).toContain('a page was lost, or the search began too late; so said a new search too')
    expect(sent).toMatchObject({ ...untouched, outcome: 'unknown' })
    found()
    while (minute < 6_900) (w.chain.final++, w.chain.head++, await quiet(tick))
    expect(sent).toMatchObject({ code: 'EXEC_INNER_REVERT', block: 45 })
    expect(sent.stranded).toBeUndefined()
    setSystemTime()
  })
  test('another reason, or another op in the row, counts from the start: searched again in ten minutes', async () => {
    const w = world()
    const sent = w.dead()
    let found = without(w, 40)
    expect(await quiet(w.settle)).toBe(0)
    expect(sent.stranded).toEqual(lost('nonce 126 found after 124', 2))
    found()
    found = without(w, 52)
    aDay(sent)
    await quiet(w.look)
    expect(sent.stranded).toEqual(lost('the last nonce found is 126', 1))
    await quiet(w.look)
    expect(sent.stranded).toEqual(lost('the last nonce found is 126', 2))
    sent.userOpHash = hashOf(0x77n)
    await quiet(w.look)
    expect(sent.stranded).toEqual(lost('the last nonce found is 126', 1))
    found()
  })
  test('no provider has the count before the first block: never written off, the log says why, and a landing still counts', async () => {
    const old = (w: World) => {
      const c = w.op.client as { readContract: (q: { functionName: string; blockNumber?: bigint }) => Promise<unknown> }
      const read = c.readContract
      c.readContract = async (q) => {
        if (q.functionName === 'getNonce' && q.blockNumber === 0n) throw new Error('missing trie node')
        return read(q)
      }
      return () => void (c.readContract = read)
    }
    const w = world()
    const sent = w.dead()
    const served = old(w)
    const log = spyOn(console, 'log').mockImplementation(() => {})
    for (let i = 0; i < 4; i++) expect(await quiet(w.settle)).toBe(0)
    const said = log.mock.calls.flat().map(String).filter((l) => l.includes('missing trie node'))
    log.mockRestore()
    expect(sent).toMatchObject({ ...untouched, outcome: 'unknown' })
    expect(said).toHaveLength(1)
    expect(said[0]).toContain('before block 1 is served by no provider')
    // Served again: searched again from its start, this time with the count.
    served()
    expect(await quiet(w.look)).toBe(0)
    expect(sent.stranded).toEqual(lost('can be read now'))
    expect(await w.settle()).toBe(1)
    expect(sent).toMatchObject({ code: 'RECON_UNINCLUDABLE' })
    const landed = await after(old, { at: 101, success: false })
    expect(landed.sent).toMatchObject({ code: 'EXEC_INNER_REVERT', block: 101 })
  })
})

describe('an outcome is what two passes and two providers say, whole', () => {
  const OWN_AT = { at: 101, success: false }
  /** What the second provider says otherwise of the read `method`. */
  const other = (w: World, method: string, f: (answer: any, params: unknown[]) => unknown) => void (w.chain.providers[1] = (x, m, params) => (m === method ? f(structuredClone(x), params) : x))
  const tampered = (r: { logs: { topics: string[]; data: string; address: string; logIndex: string }[] }, f: (l: { topics: string[]; data: string; address: string; logIndex: string }) => void) => (r.logs.forEach(f), r)

  test('a log that is not the EntryPoint\'s, was removed or is of a block nobody asked for: the read is refused', async () => {
    // The last one of the account, or its first: moved out of the page, its nonce is still the next one.
    const changes: [(l: Record<string, unknown>) => Record<string, unknown>, typeof OWN_AT][] = [
      [(l) => ({ ...l, address: OTHER }), OWN_AT], [(l) => ({ ...l, removed: true }), OWN_AT],
      [(l) => ({ ...l, blockNumber: 0n, blockHash: hashOf(0n) }), { at: 39, success: false }], [(l) => ({ ...l, blockNumber: 901n, blockHash: hashOf(901n) }), OWN_AT],
    ]
    for (const [change, own] of changes) {
      const w = world()
      const sent = w.dead(own)
      const c = w.op.client as { getLogs: (q: unknown) => Promise<Record<string, unknown>[]> }
      const read = c.getLogs
      c.getLogs = async (q) => (await read(q)).map((l) => ((l.args as { userOpHash: string }).userOpHash === OWN ? change(l) : l))
      expect(await quiet(w.look)).toBe(0)
      expect(sent.stranded?.seen).toBeUndefined()
      expect(sent).toMatchObject(untouched)
    }
  })
  test('the second pass finds the same transaction with any of it changed: it starts over', async () => {
    for (const change of ['success', 'nonce', 'logIndex', 'address', 'gone'] as const) {
      const w = world()
      const sent = w.dead(OWN_AT)
      expect(await w.look()).toBe(0)
      expect(sent.stranded?.seen).toMatchObject({ tx: '0xb1' })
      w.later()
      if (change === 'success') w.receipt('0xb1', 101, 128n, { hash: OWN })
      if (change === 'nonce') w.receipt('0xb1', 101, 129n, { hash: OWN, success: false })
      const r = w.chain.receipts.get('0xb1')!
      if (change === 'logIndex') r.logs = r.logs.map((l) => ({ ...(l as object), logIndex: 2 }))
      if (change === 'address') r.logs = r.logs.map((l) => ({ ...(l as object), address: OTHER }))
      if (change === 'gone') w.chain.receipts.delete('0xb1')
      expect(await quiet(w.look)).toBe(0)
      expect(sent).toMatchObject(untouched)
      expect(sent.stranded).toEqual(lost('what an earlier pass read in 0xb1 is not there'))
    }
  })
  test('a first pass that saw it land, and it is on another block in the second: found there, from the start', async () => {
    const w = world()
    const sent = w.dead(OWN_AT)
    await w.look()
    w.later()
    w.receipt('0xb1', 99, 128n, { hash: OWN, success: false })
    expect(await quiet(w.look)).toBe(0)
    expect(await w.settle()).toBe(1)
    expect(sent).toMatchObject({ code: 'EXEC_INNER_REVERT', block: 99 })
  })
  test('the burner\'s own receipt has the event the search did not give: a landing, not a write-off', async () => {
    const w = world()
    const sent = w.dead({ at: 51, success: false })
    // One transaction with both ops, of which the logs only give the burner's; and the count agrees with them.
    const burn = w.chain.receipts.get('0xa51')!
    burn.logs = [...burn.logs, { ...(w.chain.receipts.get('0xb1')!.logs[0] as object), transactionHash: '0xa51', logIndex: 9 }]
    w.chain.receipts.delete('0xb1')
    w.receipt('0xa52', 52, 127n)
    w.chain.engine--
    const c = w.op.client as { getLogs: (q: unknown) => Promise<{ args: { userOpHash: string; nonce: bigint } }[]> }
    const read = c.getLogs
    c.getLogs = async (q) => (await read(q)).filter((l) => l.args.userOpHash !== OWN).map((l, i) => ({ ...l, args: { ...l.args, nonce: (sessionNonceKey(0) << 64n) | (125n + BigInt(i)) } }))
    const place = (w.op.client as { readContract: (q: { functionName: string; args: readonly unknown[]; blockNumber?: bigint }) => Promise<unknown> })
    const counted = place.readContract
    place.readContract = async (q) => (q.functionName === 'getNonce' && q.blockNumber === 0n ? (sessionNonceKey(0) << 64n) | 125n : q.functionName === 'getNonce' ? (sessionNonceKey(0) << 64n) | 128n : counted(q))
    expect(await quiet(w.settle)).toBe(1)
    expect(sent).toMatchObject({ code: 'EXEC_INNER_REVERT', block: 51, txHash: '0xa51', lateIncluded: true })
  })
  test('the second provider does not have the block, the receipt or the count as the first: it waits, and is asked again', async () => {
    /** The count at the end of the search, or at its start, `more` than it is. */
    const count = (end: boolean, more: bigint) => (x: string, [, at]: unknown[]) => ((at !== '0x0') === end ? `0x${(BigInt(x) + more).toString(16).padStart(64, '0')}` : x)
    const cases: [string, (answer: any, params: unknown[]) => unknown, Parameters<World['dead']>[0]?][] = [
      ['eth_getBlockByNumber', (b) => ({ ...b, hash: hashOf(0xf1n) })],
      // Only the block of the burn, or only the last one of the search.
      ['eth_getBlockByNumber', (b, [n]) => (n === numberToHex(51) ? { ...b, hash: hashOf(0xf1n) } : b)],
      ['eth_getBlockByNumber', (b, [n]) => (n === numberToHex(901) ? { ...b, hash: hashOf(0xf1n) } : b)],
      ['eth_getBlockByNumber', (b, [n]) => (n === 'finalized' ? b : { ...b, number: '0x7' })],
      ['eth_getBlockByNumber', (b) => ({ ...b, timestamp: numberToHex(BigInt(b.timestamp) + 1n) })],
      ['eth_getBlockByNumber', () => null],
      ['eth_getTransactionReceipt', () => null],
      ['eth_getTransactionReceipt', (r) => ({ ...r, blockHash: hashOf(0xf1n) })],
      ['eth_getTransactionReceipt', (r) => ({ ...r, logs: r.logs.slice(1) })],
      ['eth_getTransactionReceipt', (r) => ({ ...r, transactionHash: hashOf(0x77n) })],
      ['eth_getTransactionReceipt', (r) => ({ ...r, blockNumber: '0x32' })],
      ['eth_call', count(true, 1n)],
      ['eth_call', count(true, 1n << 64n)],
      ['eth_call', count(false, 1n)],
      ['eth_getBlockByNumber', (b) => ({ ...b, hash: hashOf(0xf1n) }), OWN_AT],
      ['eth_getTransactionReceipt', () => null, OWN_AT],
      ['eth_getTransactionReceipt', (r) => tampered(r, (l) => void (l.address = OTHER)), OWN_AT],
      ['eth_getTransactionReceipt', (r) => tampered(r, (l) => void (l.logIndex = '0x7')), OWN_AT],
    ]
    for (const [method, says, own] of cases) {
      const w = world()
      const sent = w.dead(own)
      other(w, method, says)
      expect(await quiet(w.settle)).toBe(0)
      expect(w.chain.asked).toContain(method)
      expect(sent).toMatchObject(untouched)
      expect(sent.stranded?.seen).toBeDefined()
      w.chain.providers[1] = (x) => x
      expect(await w.look()).toBe(1)
    }
  })
  test('one of them does not have it as final yet: it waits for that block, says it once, and goes on by itself', async () => {
    // Of a landing its own block, whatever comes after it; of an absence the last one of the search.
    for (const [own, needs, code] of [[undefined, 901n, 'RECON_UNINCLUDABLE'], [OWN_AT, 101n, 'EXEC_INNER_REVERT']] as const) {
      for (const which of [0, 1]) {
        const w = world()
        const sent = w.dead(own)
        let final = needs - 1n
        w.chain.providers[which] = (b: { number: string }, m, [n]) => (m === 'eth_getBlockByNumber' && n === 'finalized' ? { ...b, number: numberToHex(final) } : b)
        const lines = await logged(async () => {
          expect(await w.settle()).toBe(0)
          for (let k = 0; k < 3; k++) expect(await w.look()).toBe(0)
        })
        expect(lines).toHaveLength(1)
        expect(lines[0]).toContain(`it waits for two providers to have block ${needs} as final: kept, asked again`)
        expect(sent).toMatchObject(untouched)
        expect(sent.outcome).toBeUndefined()
        final = needs
        expect(await quiet(w.look)).toBe(1)
        expect(sent.code).toBe(code)
      }
    }
  })
  test('hashes written in capitals by one of them, or in one of the passes, are the same hashes', async () => {
    const loud = (r: { blockHash: string; transactionHash: string; logs: object[] }) => {
      const h = { blockHash: upper(r.blockHash), transactionHash: upper(r.transactionHash) }
      return { ...r, ...h, logs: r.logs.map((l) => ({ ...l, ...h })) }
    }
    // Block 106 has a letter in its hash.
    for (const own of [undefined, { ...OWN_AT, at: 106 }]) {
      for (const who of ['a provider', 'the second pass']) {
        const w = world()
        w.dead(own)
        if (who === 'a provider') other(w, 'eth_getTransactionReceipt', loud)
        await w.look()
        w.later()
        if (who === 'the second pass') for (const [tx, r] of w.chain.receipts) w.chain.receipts.set(tx, loud(r as never) as never)
        expect(await w.look()).toBe(1)
      }
    }
  })
  test('only one of them answers, or there is only one: nothing is written, with one line that says it', async () => {
    const w = world()
    const sent = w.dead()
    ;(w.op.client as { request: unknown }).request = async () => { throw new Error('no independent trusted provider to ask') }
    await w.look()
    w.later()
    const said = alerts()
    const spy = console.error as unknown as { mock: { calls: unknown[][] } }
    expect(await w.look()).toBe(0)
    const lines = spy.mock.calls.map((c) => c.join(' '))
    said.stop()
    expect(lines).toHaveLength(1)
    expect(lines[0]).toContain('no independent trusted provider to ask')
    expect(sent).toMatchObject(untouched)
  })
  test('a second pass under the same final block says nothing new', async () => {
    const w = world()
    const sent = w.dead()
    await w.look()
    sent.stranded!.seen!.at -= STRANDED_AGAIN_MS
    expect(await w.look()).toBe(0)
    expect(sent).toMatchObject(untouched)
    w.later()
    expect(await w.look()).toBe(1)
  })
  test('the ten minutes run from when the first pass had read it, not from when it began', async () => {
    const w = world()
    const sent = w.dead()
    const c = w.op.client as { getTransactionReceipt: (q: unknown) => Promise<unknown> }
    const read = c.getTransactionReceipt
    const began = Date.now()
    c.getTransactionReceipt = async (q) => (setSystemTime(new Date(Date.now() + 240_000)), read(q))
    await w.look()
    expect(sent.stranded!.seen!.at).toBeGreaterThanOrEqual(began + 240_000)
    setSystemTime()
  })
  test('they count from the first read of the pass: a final block that took four minutes to come is not taken off them', async () => {
    const w = world()
    const sent = w.dead()
    const c = w.op.client as { getBlock: (q?: { blockTag?: string }) => Promise<unknown> }
    const read = c.getBlock
    const began = Date.now()
    c.getBlock = async (q) => {
      const b = await read(q)
      if (q?.blockTag === 'finalized') setSystemTime(new Date(Date.now() + 240_000))
      return b
    }
    await w.look()
    expect(sent.stranded!.seen!.at).toBeGreaterThanOrEqual(began + 240_000)
    setSystemTime()
  })
  test('what a first pass said goes when a whole second one says something else', async () => {
    const w = world()
    const sent = w.dead()
    await w.look()
    expect(sent.stranded?.seen).toBeDefined()
    w.later()
    // The burn is read no more as one: nothing closes the row, and nothing of the first pass is left to agree with.
    const r = w.chain.receipts.get('0xa51')!
    const [burn, ...rest] = r.logs
    r.logs = rest
    expect(await w.look()).toBe(0)
    expect(sent).toMatchObject({ ...untouched, outcome: 'unknown' })
    expect(sent.stranded?.seen).toBeUndefined()
    r.logs = [burn, ...rest]
    w.later()
    expect(await w.look()).toBe(0)
    w.later()
    expect(await w.look()).toBe(1)
  })
  test('what was found up to a block is compared up to that block: one that lands between the passes is no difference', async () => {
    const w = world()
    const sent = w.dead()
    await w.look()
    w.later()
    w.receipt('0xc9', 901, w.chain.engine++)
    expect(await w.look()).toBe(1)
    expect(sent.code).toBe('RECON_UNINCLUDABLE')
    expect(w.chain.pages.slice(1)).toEqual([[1n, 900n], [901n, 901n]])
  })
})

describe('one provider serves the final block', () => {
  test('it stands still: the second pass waits for as long as that takes, says it once, and goes on by itself', async () => {
    const w = world()
    const sent = w.dead()
    await w.look()
    const kept = structuredClone(sent.stranded!)
    w.chain.pages.length = 0
    const op = w.op as unknown as Operator
    let at = Date.now()
    const tick = async () => {
      op.tickStranded((at += 600_000))
      await op.settleStranded(w.acc)
    }
    const lines = await logged(async () => {
      for (let k = 0; k < 6; k++) await tick()
    })
    expect(lines).toHaveLength(1)
    expect(lines[0]).toContain('it waits for a final block from 901 on: kept, asked again')
    expect([w.chain.pages, sent.stranded, sent.outcome]).toEqual([[], kept, undefined])
    expect(sent).toMatchObject(untouched)
    w.chain.final++
    await quiet(tick)
    expect(sent.code).toBe('RECON_UNINCLUDABLE')
  })
  test('it is behind the one another provider served: nothing that was read is lost, and it is no error', async () => {
    const { w, sent } = await after((_, sent) => void (sent.step = 'harvest'))
    const kept = structuredClone(sent.stranded!)
    expect(kept.to).toBe('901')
    w.chain.final = 700n
    w.chain.pages.length = 0
    const lines = await logged(async () => {
      for (let k = 0; k < 3; k++) await w.look()
    })
    expect(lines).toHaveLength(1)
    expect(lines[0]).toContain('it waits for a final block from 901 on')
    expect([w.chain.pages, sent.stranded]).toEqual([[], kept])
    w.chain.final = 905n
    await quiet(w.look)
    expect(w.chain.pages).toEqual([[902n, 905n]])
  })
})

describe('what a search was made for, and where it begins', () => {
  test('a row whose time cannot be read is never written off, and says so', async () => {
    const { sent } = await after((_, sent) => void (sent.updatedAt = 'not a date'))
    expect(sent).toMatchObject({ ...untouched, outcome: 'unknown' })
  })
  test('another hash, nonce or block of preparation: it starts over', async () => {
    for (const change of [{ userOpHash: hashOf(0x77n) }, { nonce: '128', nonceKey: LANE }, { prepareBlock: '30' }] as Partial<StoredOp>[]) {
      const w = world()
      const sent = w.dead()
      await w.look()
      Object.assign(sent, change)
      w.chain.pages.length = 0
      w.later()
      await quiet(w.look)
      expect(sent).toMatchObject(untouched)
      expect(w.chain.pages).toEqual([[BigInt(change.prepareBlock ?? 1), 901n]])
    }
  })
  test('the row and its signed copy have different nonces: unknown, nothing read for it', async () => {
    for (const x of [{ nonce: '3', nonceKey: LANE }, { nonce: '128', nonceKey: sessionNonceKey(1).toString() }]) {
      const w = world()
      const sent = w.dead()
      Object.assign(sent, x)
      w.acc.carried = [{ storedId: sent.opId, userOpHash: OWN, nonce: (sessionNonceKey(0) << 64n) | 128n, prepareBlock: 30n } as never]
      expect(await w.settle()).toBe(0)
      expect(sent).toMatchObject({ ...untouched, outcome: 'unknown' })
      expect(w.chain.pages).toEqual([])
    }
  })
  test('its nonce was spent before the block it was prepared in: searched from the first one of the account, and what spent it is found', async () => {
    for (const [own, nonce, says] of [[undefined, '125', { code: 'RECON_NONCE_CONSUMED_BY_OTHER' }], [{ at: 45, success: false }, '126', { code: 'EXEC_INNER_REVERT', block: 45 }]] as const) {
      const w = world()
      const sent = w.dead(own)
      Object.assign(sent, { nonce, nonceKey: LANE, prepareBlock: '60' })
      expect(await w.settle()).toBe(1)
      expect(sent).toMatchObject(says)
      expect(w.chain.pages).toEqual([[1n, 900n]])
    }
  })
  test('spent before the first one of the account too: unknown, with that reason, and no page is asked for', async () => {
    for (const prepareBlock of ['1', '60']) {
      const w = world()
      const sent = w.dead()
      Object.assign(sent, { nonce: '3', nonceKey: LANE, prepareBlock })
      const lines = await logged(async () => {
        for (let k = 0; k < 3; k++) await w.settle()
      })
      expect(sent).toMatchObject({ ...untouched, outcome: 'unknown' })
      expect(lines).toHaveLength(1)
      expect(lines[0]).toContain('its nonce was spent before block 1, the first one known of its account')
      expect(w.chain.pages).toEqual([])
    }
  })
  test('a Start after it moved the first block of the account on: it is searched from the first one any row has', async () => {
    // Its landing is before the Start, and before the block it has now.
    const { sent } = await after((w, sent) => (Object.assign(w.acc, { historyFromBlock: '500' }), void (sent.code = 'BUNDLER_ACCEPTED')), { at: 45, success: false })
    expect(sent).toMatchObject({ code: 'EXEC_INNER_REVERT', block: 45 })
  })
  test('no row has an older block than that Start, and it is older: never written off', async () => {
    for (const code of ['BUNDLER_ACCEPTED', 'OP_SIGNED']) {
      const { sent } = await after((w, sent) => {
        w.acc.historyFromBlock = '500'
        w.acc.ops = [sent, eng({ opId: 'eng-1-9-op-1-rerange', state: 'confirmed', step: 'rerange', tokenId: '77', block: 600, txHash: '0xa600' })]
        for (const tx of ['0xa51', '0xa52']) w.chain.receipts.delete(tx)
        w.receipt('0xa600', 600, w.chain.engine - 2n, { burns: '77' })
        w.chain.engine--
        sent.code = code
      }, { at: 45, success: false })
      expect(sent).toMatchObject({ state: 'submitted', code, outcome: 'unknown' })
    }
  })
  test('the block it was prepared in when it is kept; the time of the row only while it says OP_SIGNED; else the first block of the account', async () => {
    const start = async (x: Partial<StoredOp>) => {
      const w = world()
      const sent = w.dead()
      const signed = BigInt(Math.floor(Date.parse(sent.updatedAt) / 1_000))
      // Signed at about block 4,000,000, and the row written again long after.
      Object.assign(w.chain, { time: (n: bigint) => signed + (n - 4_000_000n) / 5n, final: 9_000_000n, head: 9_004_500n })
      Object.assign(sent, { step: 'vault_deposit' }, x)
      await quiet(w.look)
      return w.chain.pages[0]![0]
    }
    expect(await start({ prepareBlock: '4000123' })).toBe(4_000_123n)
    const bySignature = await start({})
    expect(bySignature).toBeGreaterThan(3_900_000n)
    expect(bySignature).toBeLessThanOrEqual(4_000_000n - 18_000n)
    for (const x of [{ code: 'BUNDLER_REJECTED' }, { code: 'BUNDLER_ACCEPTED' }, { updatedAt: 'not a date' }]) expect(await start(x)).toBe(1n)
  })
})

describe('a row that kept the nonce it was signed with', () => {
  /** Not a re-range, so only its nonce can settle it. The op with place 127 landed in block 52. */
  const kept = async (nonce: string, more: Partial<StoredOp> = {}, change: (w: World) => void = () => {}) =>
    (await after((w, sent) => (Object.assign(sent, { step: 'enter_swap', nonce, nonceKey: LANE }, more), change(w)))).sent
  test('another op took it: over, and nothing more is looked for', async () => {
    const sent = await kept('127')
    expect(sent).toMatchObject({ state: 'failed', code: 'RECON_NONCE_CONSUMED_BY_OTHER' })
    expect(sent.stranded).toBeUndefined()
  })
  test('nobody took it on the chain, whatever a stored row says it was signed with (point 9)', async () => {
    const says = (w: World) => void (w.acc.ops.find((o) => o.txHash === '0xa52')!.nonce = '128')
    expect((await kept('128', {}, says)).state).toBe('submitted')
  })
  test('the same place on another lane, or a row that does not say its lane, proves nothing', async () => {
    expect((await kept('127', { nonceKey: sessionNonceKey(1).toString() })).state).toBe('submitted')
    expect((await kept('127', { nonceKey: undefined })).state).toBe('submitted')
  })
  test('that op was this very one: counted', async () => {
    expect(await kept('127', { userOpHash: upper(hashOf(1_127n)) })).toMatchObject({ state: 'confirmed', block: 52, lateIncluded: true })
  })
})

describe('one pass', () => {
  const extra = (w: World, i: number, x: Partial<StoredOp> = {}) => {
    const o = eng({ opId: `eng-1-10-op-${i}-harvest`, step: 'harvest', userOpHash: hashOf(BigInt(5_000 + i)), updatedAt: ago(36 * 86_400_000), ...x })
    w.acc.ops.push(o)
    return o
  }
  test('a row whose read fails leaves the verdicts of the others', async () => {
    const w = world()
    const sent = w.dead()
    const bad = extra(w, 1, { step: 'rerange', tokenId: '78' })
    w.acc.ops.push(eng({ opId: 'eng-1-10-op-2-rerange', state: 'confirmed', step: 'rerange', tokenId: '78', block: 60, txHash: '0xgone' }))
    expect(await quiet(w.settle)).toBe(1)
    expect(sent.state).toBe('failed')
    expect(bad).toMatchObject({ state: 'submitted' })
    w.receipt('0xgone', 60, w.chain.engine++, { burns: '78' })
    // Found past its first search only: a search from before that op cannot say it did not land.
    for (let i = 0; i < 3 && bad.state === 'submitted'; i++) await quiet(w.settle)
    expect(bad.state).toBe('failed')
  })
  test('four newer ones nothing proves do not hide an older one', async () => {
    const w = world()
    const sent = w.dead()
    w.acc.ops.splice(w.acc.ops.indexOf(sent), 1)
    for (let i = 0; i < 5; i++) extra(w, i)
    w.acc.ops.push(sent)
    for (let i = 0; i < 4 && sent.state === 'submitted'; i++) await w.settle()
    expect(sent.state).toBe('failed')
  })
  test('two at once are the same one', async () => {
    const w = world()
    w.dead()
    const [a, b] = [w.look(), w.look()]
    expect(a).toBe(b)
    expect(await a).toBe(0)
  })
  test('a row where anything its proof used changed after it was read is not written over (point 9)', async () => {
    const changes: ((o: StoredOp, w: World) => void)[] = [
      ...([{ updatedAt: ago(0) }, { userOpHash: hashOf(7n) }, { state: 'confirmed', block: 60 }, { code: 'BUNDLER_REJECTED' }, { nonce: '3' }, { nonceKey: '3' }, { prepareBlock: '3' }, { nonces: ['3'] }, { step: 'harvest' }, { tokenId: '78' }, { stranded: {} }] as Partial<StoredOp>[]).map((x) => (o: StoredOp) => void Object.assign(o, x)),
      (o, w) => void (w.acc.carried = [{ storedId: o.opId, userOpHash: OWN, nonce: 5n, prepareBlock: 1n } as never]),
      (_, w) => void Object.assign(w.acc.carried![0]!, { permissionId: hashOf(2n) }),
      (_, w) => void Object.assign(w.acc.carried![0]!, { calls: [{ target: OTHER, value: 2n, callData: '0x' }] }),
    ]
    for (const [i, change] of changes.entries()) {
      const w = world()
      const sent = w.dead()
      if (i >= changes.length - 2) w.acc.carried = [{ storedId: sent.opId, userOpHash: OWN, nonce: (sessionNonceKey(0) << 64n) | 128n, prepareBlock: 1n, permissionId: hashOf(1n), calls: [{ target: OTHER, value: 1n, callData: '0x' }] } as never]
      await w.look()
      w.later()
      let free = () => {}
      const op = w.op as unknown as { lock(k: string): { run<T>(f: () => Promise<T>): Promise<T> } }
      const held = op.lock(w.acc.accountKey).run(() => new Promise<void>((r) => (free = r)))
      const pass = w.look()
      // Its verdict is in, and waits for the lock.
      await Bun.sleep(20)
      change(sent, w)
      const now = structuredClone(sent)
      free()
      await held
      expect(await pass).toBe(0)
      expect(sent).toEqual(now)
    }
  })
  test('a provider that serves its newest block as final is not asked, nor is a chain whose lag nobody measured (point 9)', async () => {
    const { sent, n } = await after((w) => void (w.chain.finalLag = 30))
    expect(n).toContain('was served as final')
    expect(sent).toMatchObject(untouched)
    const { client } = world().op as unknown as { client: Parameters<typeof finalView>[0] }
    for (const chain of [1, 10, 84_532]) await expect(finalView(client, chain)).rejects.toThrow('is not known')
    for (const chain of [8453, 143, 31_337]) expect((await finalView(client, chain)).number).toBe(900n)
  })
  test('an op of another sender in the answer: the read is refused', async () => {
    const { sent } = await after((w) => {
      const c = w.op.client as { getLogs: (q: { args: { sender: string } }) => Promise<unknown> }
      const read = c.getLogs
      w.receipt('0xc1', 45, 1n, { sender: OTHER, hash: OWN })
      c.getLogs = async (q) => read({ ...q, args: { sender: OTHER } })
    })
    expect(sent).toMatchObject(untouched)
  })
})

test('a buy that landed and nobody saw is counted, not dropped', async () => {
  const w = world()
  await w.review()
  const buy = w.engine({ usdc: 1_000, state: 'submitted', block: undefined, txHash: undefined, userOpHash: hashOf(0x42n), updatedAt: ago(36 * 86_400_000) })
  w.at(110, 60)
  expect((await w.review({ usdc: 2_000n, btc: btc(1_000n), vault: 7_000n })).hold).toMatchObject({ wait: 'DECIDE_SLOT_BUSY' })
  w.receipt('0xb1', 105, BigInt(buy.nonce!), { hash: hashOf(0x42n) })
  await w.settle()
  expect(buy).toMatchObject({ state: 'confirmed', block: 105, lateIncluded: true })
  expect(dueOf(w.acc.holdBook!.open!, w.acc.ops, 110)).toBe(2_000n * U)
  expect((await w.review({ usdc: 2_000n, btc: btc(1_000n), vault: 7_000n })).hold).toMatchObject({ due: 2_000n * U })
})
