// otto/mamoru#624: an engine op nobody settled held a holding account whole: nothing bought, no withdrawal. One never signed is
// let go once the engine can no longer sign it; one signed, only by what the chain shows in two passes. hold-withdraw-618.test.ts
// takes money out with them, strategy-move-618.test.ts keeps such an account off `70 / 30`.
import { describe, expect, test } from 'bun:test'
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
/** What `f` does, with the errors it logs. */
const quiet = async <T>(f: () => Promise<T>) => {
  const said = alerts()
  try {
    return await f()
  } finally {
    said.stop()
  }
}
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
    expect(await tick(Date.now() + STRANDED_AGAIN_MS)).toBe(1)
    expect(sent).toMatchObject({ state: 'failed', code: 'RECON_UNINCLUDABLE' })
    expect((await w.review()).hold?.due).toBe(3_000n * U)
  })
  test('one just sent still holds it, whatever else landed', async () => {
    const w = world()
    const sent = w.dead()
    sent.updatedAt = ago(1_000)
    expect(await w.settle()).toBe(0)
    expect((await w.review()).hold).toMatchObject({ due: null })
    // Old enough to be asked, and not yet as old as the final block: nothing is over.
    sent.updatedAt = ago(700_000)
    expect(await w.settle()).toBe(0)
    expect(sent).toMatchObject(untouched)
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
  test('the burn is the same, and another op the search counted was read on another chain: the two do not agree', async () => {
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
    expect(await w.look()).toBe(0)
    expect(sent).toMatchObject(untouched)
    w.later()
    expect(await w.look()).toBe(1)
  })
  test('found again on another block: that one has to be found twice', async () => {
    const w = world()
    const sent = w.dead()
    await w.look()
    w.later()
    w.receipt('0xa51', 50, 126n, { burns: '77' })
    expect(await w.look()).toBe(0)
    expect(sent.stranded?.seen?.said).toContain('unincludable 50')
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
    expect(sent.stranded).toEqual({})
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
    expect(sent.stranded).toMatchObject({ to: '900' })
    const { reads } = w.chain
    await w.settle()
    expect(w.chain.reads).toBe(reads)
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
    expect(w.chain.pages).toEqual([[901n, 2_000n], [901n, 2_000n]])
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
    // The pass that confirms it reads its page again, and no other.
    const before = pages.length
    w.later()
    expect(await w.look()).toBe(1)
    expect(pages.slice(before)).toEqual([pages[before - 1]!])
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
    expect(sent.stranded).toEqual({})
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
      expect(sent.stranded).toBeUndefined()
      found()
      expect(await w.settle()).toBe(1)
      expect(sent).toMatchObject({ code: 'EXEC_INNER_REVERT', block: own.at })
    }
  })
  test('each lane counts on its own', async () => {
    const { sent } = await after((w) => {
      w.receipt('0xc1', 60, 7n, { lane: 1 })
      w.receipt('0xc2', 61, 8n, { lane: 1 })
      const c = w.op.client as { readContract: (q: { functionName: string; args?: readonly unknown[] }) => Promise<unknown> }
      const read = c.readContract
      c.readContract = async (q) => (q.functionName === 'getNonce' && q.args![1] === sessionNonceKey(1) ? (sessionNonceKey(1) << 64n) + 9n : read(q))
    })
    expect(sent.state).toBe('failed')
  })
})

describe('a row that kept the nonce it was signed with', () => {
  const LANE = sessionNonceKey(0).toString()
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
      ...([{ updatedAt: ago(0) }, { userOpHash: hashOf(7n) }, { state: 'confirmed', block: 60 }, { code: 'BUNDLER_REJECTED' }, { nonce: '3' }, { nonceKey: '3' }, { nonces: ['3'] }, { step: 'harvest' }, { tokenId: '78' }, { stranded: {} }] as Partial<StoredOp>[]).map((x) => (o: StoredOp) => void Object.assign(o, x)),
      (o, w) => void (w.acc.carried = [{ storedId: o.opId, userOpHash: OWN, nonce: 5n, prepareBlock: 1n } as never]),
    ]
    for (const change of changes) {
      const w = world()
      const sent = w.dead()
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
