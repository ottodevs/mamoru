// otto/mamoru#624: an engine op nobody settled held a holding account whole: nothing bought, no withdrawal. One never signed is
// let go once the engine can no longer sign it; one signed, only by what the chain shows in two passes. hold-withdraw-618.test.ts
// takes money out with them, strategy-move-618.test.ts keeps such an account off `70 / 30`.
import { describe, expect, setSystemTime, spyOn, test } from 'bun:test'
import { numberToHex } from 'viem'
import { sessionNonceKey } from '@mamoru/account/sessions'
import { SIGN_WITHIN_MS } from '@mamoru/scenarios/driver/journal.ts'
import { dueOf, unknownOp, unsettledOps } from '../src/hold-book.ts'
import { HISTORY_CAPPED, HISTORY_CAPPED_CODE, HISTORY_TOO_WIDE } from '../src/history-cap.ts'
import { collapseFailed, Operator } from '../src/operator.ts'
import { currentScope, scoped } from '../src/rpc-scope.ts'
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
/** What is left of a search that did not hold together: why, and nothing it found. `said`: something had been said before. */
const lost = (why: string, times = 1, said?: 'said') => ({ of: expect.any(String), lost: { why: expect.stringContaining(why), times, at: expect.any(Number), ...(said && { said: true as const }) } })
/** The account's ops as the search gives them, less the ones in `at`. */
const without = (w: World, at: number) => {
  const c = w.op.client as { getLogs: (q: unknown) => Promise<{ blockNumber: bigint }[]> }
  const read = c.getLogs
  c.getLogs = async (q) => (await read(q)).filter((l) => l.blockNumber !== BigInt(at))
  return () => void (c.getLogs = read)
}
/** The two providers, with `change` before the read of either. */
const beforeBoth = (w: World, change: (method: string, params: unknown[]) => void) => {
  const c = w.op.client as { request: (q: { method: string; params: [{ method: string; params: unknown[] }] }) => Promise<unknown> }
  const read = c.request
  c.request = async (q) => (change(q.params[0].method, q.params[0].params), read(q))
  return () => void (c.request = read)
}
/** What each of the two says of how many ops the account had before the search: a count as the chain writes it, or what is given. Nothing: the truth. */
const startsWith = (w: World, ...counts: (bigint | string | null | undefined)[]) => {
  for (const i of [0, 1] as const) {
    const says = counts[i]
    w.chain.providers[i] = (x, m, [, at]) => (!counts.length || m !== 'eth_call' || at !== '0x0' ? x : typeof says === 'bigint' ? numberToHex((sessionNonceKey(0) << 64n) | says, { size: 32 }) : says)
  }
}
/** The provider the operator reads from has no state as old as this block, nor have the two. */
const unserved = (w: World, block: bigint) => {
  const c = w.op.client as { readContract: (q: { functionName: string; blockNumber?: bigint }) => Promise<unknown> }
  const read = c.readContract
  const no = () => { throw new Error('missing trie node') }
  c.readContract = async (q) => (q.functionName === 'getNonce' && q.blockNumber === block ? no() : read(q))
  const both = beforeBoth(w, (m, [, at]) => { if (m === 'eth_call' && at === numberToHex(block)) no() })
  return () => (both(), void (c.readContract = read))
}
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
    // Nor is it unknown when no provider serves the count from before the search.
    const c = w.op.client as { readContract: (q: { functionName: string; blockNumber?: bigint }) => Promise<unknown> }
    const read = c.readContract
    c.readContract = async (q) => { if (q.functionName === 'getNonce' && q.blockNumber === 0n) throw new Error('missing trie node'); return read(q) }
    delete sent.stranded
    expect(await w.settle()).toBe(0)
    expect(sent.stranded).toMatchObject({ from: '1', to: '903' })
    expect(sent.outcome).toBeUndefined()
    c.readContract = read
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
    expect(sent.stranded).toEqual(lost('found different ops', 1, 'said'))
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
    expect(sent.stranded).toEqual(lost('block 900 is not the one an earlier pass read', 1, 'said'))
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

  test('a deposit that lands days later is found: each pass goes on where the last one stopped, in pages HyperSync takes', async () => {
    const { w, sent } = long(30)
    sent.step = 'vault_deposit'
    const at = 25 * DAY * 5
    w.receipt('0xb1', at, w.chain.engine++, { hash: OWN })
    const { pages } = w.chain
    let passes = 0
    while (!sent.stranded?.seen && passes++ < 10) expect(await w.look()).toBe(0)
    expect(passes).toBe(3)
    expect(pages.length).toBe(Math.ceil((at + 1 - Number(pages[0]![0])) / 100_000))
    expect(pages.length).toBeGreaterThan(2 * STRANDED_PAGES)
    expect(gaps(pages)).toEqual([])
    expect(pages.every(([lo, hi]) => hi - lo < 100_000n)).toBe(true)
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
  test('its reads are their own purpose, whoever asks for the pass; a recent search, or one with an hour of blocks left, has another one, and an old one never spends it', async () => {
    const asked = (w: World, spentAfter = Infinity) => {
      const [others, pages] = [new Set<string | undefined>(), [] as (string | undefined)[]]
      const c = w.op.client as unknown as Record<'getLogs' | 'getBlock' | 'request', (q: { fromBlock?: bigint; toBlock?: bigint }) => Promise<unknown>>
      for (const m of ['getLogs', 'getBlock', 'request'] as const) {
        const read = c[m]
        c[m] = async (q) => {
          if (m !== 'getLogs') return (others.add(currentScope()), read(q))
          // Every page is narrowed once: a narrow page of an old search is not one of a recent one.
          if (q.toBlock! - q.fromBlock! >= 10_000n) throw new Error('block range is too wide')
          if (pages.length >= spentAfter) throw Object.assign(new Error(`${HISTORY_CAPPED} until 12:00`), { code: HISTORY_CAPPED_CODE })
          pages.push(currentScope())
          return read(q)
        }
      }
      return { others, pages, more: (n: number) => (spentAfter = pages.length + n) }
    }
    // 259,200 blocks: 26 pages. Its hour ends with 60,000 left, which is under four hours of Base; the next pass still has its own share.
    const old = long(0.6)
    old.sent.step = 'vault_deposit'
    const a = asked(old.w, 20)
    await scoped('http', () => quiet(old.w.look))
    expect(Number(old.w.chain.final) - Number(old.sent.stranded!.to)).toBeLessThan(72_000)
    a.more(Infinity)
    await scoped('operator', () => old.w.look())
    expect(old.sent.stranded!.to).toBe(old.w.chain.final.toString())
    expect(a.pages.length).toBeGreaterThan(20)
    expect([...new Set(a.pages)]).toEqual(['stranded'])
    expect([...a.others]).toEqual(['stranded'])
    // At the end, what each pass reads is what the chain made since.
    a.pages.length = 0
    old.w.chain.final += 3_000n
    old.w.chain.head += 3_000n
    await old.w.look()
    expect(a.pages).toEqual(['stranded_near'])
    const recent = long(0.1)
    recent.sent.step = 'vault_deposit'
    const b = asked(recent.w)
    await scoped('http', () => recent.w.look())
    expect(b.pages.length).toBeGreaterThan(1)
    expect([...new Set(b.pages)]).toEqual(['stranded_near'])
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
  test('a page refused as too wide, or that no node serves whole, is asked again in narrower ones: what landed is found', async () => {
    for (const why of [{ code: HISTORY_CAPPED_CODE, message: `${HISTORY_CAPPED}: 1000 requests, ${HISTORY_TOO_WIDE} of 40` }, { code: -32000, message: 'block range is too wide' }]) {
      const { w, sent } = long(0.5)
      const at = Number(w.chain.final) - 500
      w.receipt('0xb1', at, w.chain.engine++, { hash: OWN })
      const c = w.op.client as { getLogs: (q: { fromBlock: bigint; toBlock: bigint }) => Promise<unknown> }
      const read = c.getLogs
      const refused: bigint[] = []
      c.getLogs = async (q) => {
        const span = q.toBlock - q.fromBlock + 1n
        if (span > 10_000n) throw (refused.push(span), Object.assign(new Error(why.message), why))
        return read(q)
      }
      for (let i = 0; i < 12 && !sent.stranded?.seen; i++) await w.look()
      w.later()
      expect(await w.look()).toBe(1)
      expect(sent).toMatchObject({ state: 'confirmed', block: at })
      expect(refused.length).toBeGreaterThan(0)
      expect(gaps(w.chain.pages)).toEqual([])
    }
  })
  test('one refused because the hour is spent is not asked again in that pass, nor one of 1,000 blocks', async () => {
    const spent = Object.assign(new Error(`${HISTORY_CAPPED} for stranded on infura.io until 12:00`), { code: HISTORY_CAPPED_CODE })
    // One that no later hour takes either is no wait.
    const wide = Object.assign(new Error(`${HISTORY_CAPPED}: ${HISTORY_TOO_WIDE}`), { code: HISTORY_CAPPED_CODE })
    for (const [e, asked] of [[spent, 1], [wide, 3], [new Error('no provider'), 3]] as const) {
      const { w, sent } = long(2)
      const c = w.op.client as { getLogs: (q: { fromBlock: bigint; toBlock: bigint }) => Promise<unknown> }
      const spans: bigint[] = []
      c.getLogs = async (q) => {
        spans.push(q.toBlock - q.fromBlock + 1n)
        throw e
      }
      const said = (await logged(w.look)).join()
      // Spent, it is a wait and no error, said once.
      expect(said).toContain(e === spent ? 'it waits for a provider with room for its next blocks under the history cap: kept' : 'error')
      if (e === spent) expect([said.includes('error'), await logged(w.look)]).toEqual([false, []])
      expect(spans.slice(0, asked)).toEqual([100_000n, 10_000n, 1_000n].slice(0, asked))
      expect(spans).toHaveLength(e === spent ? 2 : asked)
      expect(sent).toMatchObject(untouched)
    }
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
  test('the same reason with other numbers in it is the same one; a search that says something ends the count', async () => {
    const w = world()
    const sent = w.dead()
    let found = without(w, 40)
    await quiet(w.look)
    expect(sent.stranded).toEqual(lost('nonce 126 found after 124', 1))
    found()
    found = without(w, 51)
    await quiet(w.look)
    expect(sent.stranded).toEqual(lost('nonce 127 found after 125', 2))
    found()
    aDay(sent)
    await w.look()
    expect(sent.stranded?.seen).toBeDefined()
    expect(sent.stranded?.lost).toBeUndefined()
  })
  test('what a pass says cannot be found again, each time: that count goes on, though each new search says it again', async () => {
    const w = world()
    const sent = w.dead()
    let hidden = () => {}
    for (let k = 1; k <= 3; k++) {
      await quiet(w.look)
      expect(sent.stranded?.seen).toBeDefined()
      expect(sent.stranded?.lost?.times).toBe(k === 1 ? undefined : k - 1)
      w.later()
      hidden = without(w, 51)
      await quiet(w.look)
      hidden()
      expect(sent.stranded).toEqual(lost('nonce 127 found after 125', k, 'said'))
      w.chain.pages.length = 0
      // The third search would be one more at once.
      if (k > 1) (await quiet(w.look), expect(w.chain.pages).toEqual([]))
      aDay(sent)
    }
    expect(await quiet(w.settle)).toBe(1)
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
    const old = (w: World) => unserved(w, 0n)
    const w = world()
    const sent = w.dead()
    const served = old(w)
    const log = spyOn(console, 'log').mockImplementation(() => {})
    for (let i = 0; i < 4; i++) expect(await quiet(w.settle)).toBe(0)
    const said = log.mock.calls.flat().map(String).filter((l) => l.includes('stranded since'))
    log.mockRestore()
    expect(sent).toMatchObject({ ...untouched, outcome: 'unknown' })
    expect(said).toHaveLength(1)
    expect(said[0]).toContain('before block 1 is served by no provider: kept')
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

describe('its time is over and its nonce is still the next one, where nobody serves the count before the search', () => {
  /** The time of the final block, 900 s behind the clock. */
  const final = () => BigInt(Math.floor(Date.now() / 1_000)) - 900n
  /** Prepared after all the account did, of a kind no burn shows, and past its time an hour before the final block. */
  const over = (more: object = {}) => {
    const w = world()
    const sent = w.dead()
    sent.step = 'harvest'
    w.acc.carried = [{ opId: 'op-1', storedId: sent.opId, state: 'pending_reconciliation', userOpHash: OWN, nonce: (sessionNonceKey(0) << 64n) | 128n, prepareBlock: 400n, expiresAt: final() - 3_600n, ...more }] as never
    unserved(w, 399n)
    return { w, sent }
  }
  const nobody = 'before block 400 is served by no provider: kept'
  test('it did not land and never will: written off in two passes, each with the two providers at its end', async () => {
    const { w, sent } = over()
    expect(await w.look()).toBe(0)
    expect(sent).toMatchObject(untouched)
    expect(sent.stranded?.seen).toMatchObject({ said: 'expired', final: '900' })
    expect(sent.stranded?.before).toBeUndefined()
    w.later()
    expect(await w.look()).toBe(1)
    expect(sent).toMatchObject({ state: 'failed', code: 'RECON_UNINCLUDABLE' })
    expect(sent.outcome).toBeUndefined()
  })
  test('its nonce was taken by an op the search did not show: not written off', async () => {
    const { w, sent } = over()
    w.receipt('0xb1', 500, w.chain.engine++)
    without(w, 500)
    expect((await logged(w.settle)).join()).toContain(nobody)
    expect(sent).toMatchObject({ ...untouched, outcome: 'unknown' })
    // The provider of the logs says it is the next one still, and one of the two that it is not.
    for (const which of [0, 1]) {
      const { w, sent } = over()
      w.chain.providers[which] = (x, m) => (m === 'eth_call' ? numberToHex((sessionNonceKey(0) << 64n) | 129n, { size: 32 }) : x)
      for (let k = 0; k < 3; k++) await quiet(w.settle)
      expect(sent).toMatchObject(untouched)
      expect(sent.stranded?.seen?.said).toBe('expired')
      w.chain.providers[which] = (x) => x
      w.later()
      expect(await w.look()).toBe(1)
    }
  })
  test('one of the two has another final block at that height: not written off', async () => {
    for (const which of [0, 1]) {
      const { w, sent } = over()
      await w.look()
      w.later()
      w.chain.providers[which] = (b, m, [n]) => (m === 'eth_getBlockByNumber' && n !== 'finalized' ? { ...b, hash: hashOf(0xf1n) } : b)
      await quiet(w.look)
      expect(sent).toMatchObject(untouched)
    }
  })
  test('its time is not over in the final block, or nobody knows when it is: the count is still asked for', async () => {
    setSystemTime(new Date())
    try {
      for (const expiresAt of [final() + 600n, final(), null, undefined]) {
        const { w, sent } = over({ expiresAt })
        expect((await logged(w.look)).join()).toContain(nobody)
        expect(sent).toMatchObject({ ...untouched, outcome: 'unknown' })
      }
    } finally {
      setSystemTime()
    }
  })
  test('its row says something newer than the final block: it waits', async () => {
    const { w, sent } = over()
    sent.updatedAt = ago(800_000)
    expect(await w.look()).toBe(0)
    expect(sent.stranded).toMatchObject({ from: '400', to: '900' })
    expect([sent.state, sent.outcome, sent.stranded?.seen]).toEqual(['submitted', undefined, undefined])
  })
})

describe('an outcome is what two passes and two providers say, whole', () => {
  const OWN_AT = { at: 101, success: false }
  /** What the second provider says otherwise of the read `method`. */
  const other = (w: World, method: string, f: (answer: any, params: unknown[]) => unknown) => void (w.chain.providers[1] = (x, m, params) => (m === method && params[0] !== 'finalized' ? f(structuredClone(x), params) : x))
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
      expect(sent.stranded).toEqual(lost('what an earlier pass read in 0xb1 is not there', 1, 'said'))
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
  test('its receipt says a block that is not on the chain any more: what was said goes, and it is found where it landed', async () => {
    const w = world()
    const sent = w.dead(OWN_AT)
    await w.look()
    w.later()
    // The provider goes on answering the receipt it had.
    w.chain.forks.set(101n, hashOf(0xf101n))
    await quiet(w.look)
    expect(sent.stranded).toEqual(lost('block 101 of a receipt or a log is not the one on the chain', 1, 'said'))
    expect(await quiet(w.settle)).toBe(0)
    expect(sent).toMatchObject(untouched)
    w.chain.receipts.delete('0xb1')
    w.receipt('0xb2', 103, 128n, { hash: OWN, success: false })
    expect(await quiet(w.settle)).toBe(1)
    expect(sent).toMatchObject({ code: 'EXEC_INNER_REVERT', block: 103, txHash: '0xb2' })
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
      // Only the block of the burn, the last one of the search, or the first one, by whose time it was not signed yet.
      ['eth_getBlockByNumber', (b, [n]) => (n === numberToHex(51) ? { ...b, hash: hashOf(0xf1n) } : b)],
      ['eth_getBlockByNumber', (b, [n]) => (n === numberToHex(901) ? { ...b, hash: hashOf(0xf1n) } : b)],
      ['eth_getBlockByNumber', (b, [n]) => (n === '0x1' ? { ...b, hash: hashOf(0xf1n) } : b)],
      ['eth_getBlockByNumber', (b, [n]) => (n === '0x1' ? { ...b, timestamp: numberToHex(BigInt(b.timestamp) + 1n) } : b)],
      ['eth_getBlockByNumber', (b) => ({ ...b, number: '0x7' })],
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
      // The same number, and not as a count is written.
      ['eth_call', (x, [, at]) => (at === '0x0' ? x : `0x0${x.slice(2)}`)],
      ['eth_call', (x, [, at]) => (at === '0x0' ? x : '')],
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
  test('the final block of a pass is the lower of theirs: nothing is said of a block one of them does not have as final', async () => {
    for (const which of [0, 1]) {
      const w = world()
      const sent = w.dead(OWN_AT)
      let final = 100n
      w.chain.providers[which] = (b: { number: string }, m, [n]) => (m === 'eth_getBlockByNumber' && n === 'finalized' ? { ...b, number: numberToHex(final), hash: hashOf(final) } : b)
      for (let k = 0; k < 3; k++) expect(await quiet(w.settle)).toBe(0)
      expect(w.chain.pages.every(([, to]) => to <= 100n)).toBe(true)
      expect(sent).toMatchObject(untouched)
      expect(sent.stranded?.seen).toBeUndefined()
      final = 101n
      expect(await w.look()).toBe(0)
      w.later()
      final = 102n
      expect(await w.look()).toBe(1)
      expect(sent.code).toBe('EXEC_INNER_REVERT')
    }
  })
  test('one of them always some blocks behind, and the final block moves all the time: settled in two passes', async () => {
    for (const own of [undefined, OWN_AT]) {
      const w = world()
      const sent = w.dead(own)
      const { time } = w.chain
      w.chain.time = (n) => (n > 800n ? BigInt(Math.floor(Date.now() / 1_000)) - 1_900n + n : time(n))
      w.chain.providers[1] = (b: { number: string }, m, [n]) => (m === 'eth_getBlockByNumber' && n === 'finalized' ? { ...b, number: numberToHex(w.chain.final - 7n), hash: hashOf(w.chain.final - 7n) } : b)
      beforeBoth(w, () => void (w.chain.final++, w.chain.head++))
      expect(await w.settle()).toBe(1)
      expect(sent.state).toBe('failed')
    }
  })
  test('a final block one of them does not have, that is another one for the operator, or is its newest: the pass says nothing', async () => {
    const cases: [(b: any) => unknown, string][] = [
      [() => null, 'two providers do not both have a final block'],
      [(b) => ({ ...b, number: numberToHex(899), hash: hashOf(0xf1n) }), 'block 899 is not the one that was served as final'],
      [(b) => ({ ...b, timestamp: numberToHex(BigInt(b.timestamp) + 700n) }), 'was served as final, 200 s behind the head'],
    ]
    for (const [says, why] of cases) {
      for (const which of [0, 1]) {
        const w = world()
        const sent = w.dead()
        w.chain.providers[which] = (b, m, [n]) => (m === 'eth_getBlockByNumber' && n === 'finalized' ? says(b) : b)
        await expect(w.look()).rejects.toThrow(why)
        expect([sent.stranded, w.chain.pages]).toEqual([undefined, []])
      }
    }
  })
  test('two that do not serve the count before the search: it waits, with one line and no error; a row with its nonce does not need it', async () => {
    const old = (w: World) => beforeBoth(w, (m, [, at]) => { if (m === 'eth_call' && at === '0x0') throw new Error('missing trie node') })
    const w = world()
    const sent = w.dead()
    const served = old(w)
    const lines = await logged(async () => {
      for (let k = 0; k < 4; k++) await w.settle()
    })
    expect(lines).toHaveLength(1)
    expect(lines[0]).toContain('it waits for two providers to serve how many ops the account had before block 1, and the same number: no two of them answered: kept, asked again')
    expect(sent).toMatchObject(untouched)
    expect(sent.outcome).toBeUndefined()
    served()
    expect(await w.look()).toBe(1)
    expect(sent.code).toBe('RECON_UNINCLUDABLE')
    // An answer that is no count, or a count of one of them alone: the same, and what was read stays.
    const long = `0x0${numberToHex((sessionNonceKey(0) << 64n) | 125n, { size: 32 }).slice(2)}`
    const answers: [bigint | string | null | undefined, bigint | string | null | undefined, string][] = [
      [null, null, 'nothing and nothing'], [null, 126n, 'nothing and 126'], [125n, null, '125 and nothing'], [125n, '', '125 and no count'], [125n, '0x', '125 and no count'], [125n, undefined, '125 and nothing'],
      [125n, '0x7d', '125 and no count'], ['', '', 'no count and no count'], [long, long, 'no count and no count'], [125n, 126n, '125 and 126'], [126n, 125n, '126 and 125'], [126n, 127n, '126 and 127'],
    ]
    for (const [a, b, said] of answers) {
      const w = world()
      const sent = w.dead()
      startsWith(w, a, b)
      expect((await logged(w.settle)).join()).toContain(`it waits for two providers to serve how many ops the account had before block 1, and the same number: ${said}: kept`)
      expect(sent).toMatchObject(untouched)
      expect(sent.stranded).toMatchObject({ before: '125', seen: { final: '900' } })
      expect(sent.stranded?.lost).toBeUndefined()
      startsWith(w)
      expect(await w.look()).toBe(1)
    }
    // Its nonce is still unspent at the end of the search, which both say.
    const kept = await after((w, sent) => (old(w), void Object.assign(sent, { nonce: '128', nonceKey: LANE })))
    expect(kept.sent.code).toBe('RECON_UNINCLUDABLE')
    // The block it was prepared in says where to begin, and not that nothing was missed since.
    const block = await after((w, sent) => (beforeBoth(w, (m, [, at]) => { if (m === 'eth_call' && at === numberToHex(29)) throw new Error('missing trie node') }), void Object.assign(sent, { prepareBlock: '30' })))
    expect(block.sent).toMatchObject(untouched)
  })
  test('both have another count before the search than the one it began with: it was read wrong, and the search starts over', async () => {
    const w = world()
    const sent = w.dead()
    await w.look()
    w.later()
    startsWith(w, 126n, 126n)
    expect(await quiet(w.look)).toBe(0)
    expect(sent.stranded).toEqual(lost('two providers have 126 as the next nonce before block 1, and the search began with 125', 1, 'said'))
    // The same again: a search later, and then not at once.
    await quiet(w.settle)
    expect(sent.stranded?.lost?.times).toBe(2)
    w.chain.pages.length = 0
    await quiet(w.look)
    expect(w.chain.pages).toEqual([])
    // The same place under another key is another count; the same number in capitals is not.
    const said = (n: bigint, upper = false) => { const x = numberToHex(n, { size: 32 }); return upper ? `0x${x.slice(2).toUpperCase()}` : x }
    const [x, y] = [world(), world()]
    const [other, same] = [x.dead(), y.dead()]
    startsWith(x, said(125n), said(125n))
    await quiet(x.settle)
    expect(other.stranded).toEqual(lost('two providers have 125 under key 0 as the next nonce before block 1, and the search began with 125', 1, 'said'))
    const right = (sessionNonceKey(0) << 64n) | 125n
    startsWith(y, said(right, true), said(right))
    expect(await y.settle()).toBe(1)
    expect(same.code).toBe('RECON_UNINCLUDABLE')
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
    beforeBoth(w, (_, [n]) => { if (n !== 'finalized') throw new Error('no independent trusted provider to ask') })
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
    beforeBoth(w, () => { throw new Error('no independent trusted provider to ask') })
    const kept = structuredClone(sent)
    await expect(w.look()).rejects.toThrow('no independent trusted provider to ask')
    expect(sent).toEqual(kept)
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
    const began = Date.now()
    beforeBoth(w, (_, [n]) => { if (n === 'finalized') setSystemTime(new Date(Date.now() + 240_000)) })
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

test('no pass moves the time of a row it does not settle: while it says OP_SIGNED, it is when it was signed', async () => {
  // Its search waits, says something, is lost, is put off, ends as unknown.
  const ways: ((w: World, sent: StoredOp) => unknown)[] = [
    (w) => void (w.chain.final = 100n), () => {}, (w) => without(w, 40), (w) => beforeBoth(w, (_, [n]) => { if (n !== 'finalized') throw new Error('none') }), (_, sent) => void (sent.step = 'harvest'),
  ]
  const kept = new Set<string>()
  for (const way of ways) {
    const w = world()
    const sent = w.dead()
    const { updatedAt } = sent
    way(w, sent)
    for (let k = 0; k < 3; k++) {
      const before = structuredClone(sent)
      if ((await quiet(w.look)) > 0) break
      expect(sent).toEqual({ ...before, ...(sent.stranded && { stranded: sent.stranded }), ...(sent.outcome && { outcome: 'unknown' }) })
      expect(sent).toMatchObject({ updatedAt, code: 'OP_SIGNED', state: 'submitted' })
      for (const x of Object.keys(sent.stranded ?? {})) kept.add(x)
      if (sent.outcome) kept.add('outcome')
      w.later()
    }
  }
  expect([...kept].sort()).toEqual(['before', 'from', 'hash', 'lanes', 'logs', 'lost', 'of', 'outcome', 'seen', 'to'])
})

describe('the final block', () => {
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
    expect(lines[0]).toContain('it waits for two providers to have block 901 as final: kept, asked again')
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
    expect(lines[0]).toContain('it waits for two providers to have block 901 as final')
    expect([w.chain.pages, sent.stranded]).toEqual([[], kept])
    w.chain.final = 905n
    await quiet(w.look)
    expect(w.chain.pages).toEqual([[902n, 905n]])
  })
})

describe('what a search was made for, and where it begins', () => {
  test('a row whose time cannot be read is never written off, and says so', async () => {
    // Its nonce is kept and unspent, so nothing else keeps it.
    const { sent } = await after((_, sent) => void Object.assign(sent, { updatedAt: 'not a date', nonce: '128', nonceKey: LANE }))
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
  test('one wrong count of what was spent before does not park it: it is read again each time', async () => {
    const w = world()
    const sent = w.dead({ at: 45, success: false })
    Object.assign(sent, { nonce: '126', nonceKey: LANE, prepareBlock: '1' })
    const c = w.op.client as { readContract: (q: { functionName: string; blockNumber?: bigint }) => Promise<unknown> }
    const read = c.readContract
    c.readContract = async (q) => (q.functionName === 'getNonce' && q.blockNumber === 0n ? (await read(q) as bigint) + 2n : read(q))
    for (let k = 0; k < 2; k++) expect(await quiet(w.settle)).toBe(0)
    expect(sent).toMatchObject({ ...untouched, outcome: 'unknown' })
    expect(w.chain.pages).toEqual([])
    c.readContract = read
    expect(await w.settle()).toBe(1)
    expect(sent).toMatchObject({ code: 'EXEC_INNER_REVERT', block: 45 })
  })
  test('a Start after it moved the first block of the account on: it is searched from the first one any row has', async () => {
    // Its landing is before the Start, and before the block it has now.
    const { sent } = await after((w, sent) => (Object.assign(w.acc, { historyFromBlock: '500' }), void (sent.code = 'BUNDLER_ACCEPTED')), { at: 45, success: false })
    expect(sent).toMatchObject({ code: 'EXEC_INNER_REVERT', block: 45 })
  })
  /** A Start in block 500 is all the account knows, and the burn is in block 600. `from`: how many ops the lane had before 500. */
  const restarted = (w: World, sent: StoredOp, from: bigint) => {
    w.acc.historyFromBlock = '500'
    w.acc.ops = [sent, eng({ opId: 'eng-1-9-op-1-rerange', state: 'confirmed', step: 'rerange', tokenId: '77', block: 600, txHash: '0xa600' })]
    w.chain.receipts.clear()
    w.receipt('0xa600', 600, from, { burns: '77' })
    w.chain.engine = from + 1n
  }
  /** Block `n` is that many seconds after it was signed. */
  const signedAt = (w: World, sent: StoredOp, n: bigint) => {
    const signed = BigInt(Math.floor(Date.parse(sent.updatedAt) / 1_000))
    w.chain.time = (b) => signed + b - n
  }
  test('without its nonce or a block of its own, a search that may have begun after it was signed writes nothing off', async () => {
    // It landed in block 45, and no row the account has is that old: what is read from 500 on cannot say so.
    for (const [code, signed, written] of [['BUNDLER_ACCEPTED', 40n, 40n], ['OP_SIGNED', 40n, 40n], ['BUNDLER_ACCEPTED', 40n, 9_000n], ['OP_SIGNED', 4_099n, 4_099n], ['BUNDLER_ACCEPTED', 9_000n, 9_000n]] as const) {
      const w = world()
      const sent = w.dead()
      restarted(w, sent, 126n)
      signedAt(w, sent, signed)
      sent.code = code
      sent.updatedAt = new Date(Date.parse(sent.updatedAt) + Number(written - signed) * 1_000).toISOString()
      const lines = await logged(async () => expect(await w.settle()).toBe(0))
      expect(lines).toHaveLength(1)
      expect(lines[0]).toContain('nothing says that it was signed after block 500, the first one known of its account')
      expect(sent).toMatchObject({ state: 'submitted', code, outcome: 'unknown' })
    }
  })
  /** Signed who knows when, of a kind no burn shows, with no time to read, or closed already: whatever a whole search ends in. */
  const ends: [Partial<StoredOp>, string][] = [
    [{ code: 'BUNDLER_ACCEPTED' }, 'nothing says that it was signed after block 500'], [{ step: 'harvest' }, 'nothing on chain shows what became of it'],
    [{ updatedAt: 'not a date' }, 'its row has no time that can be read'], [{ state: 'failed', code: 'RECON_UNINCLUDABLE', stranded: {} }, ''],
  ]
  /** It landed in block 4,200 as the first op of the account, and the provider leaves that out. `count`: what it says of the ops before block 500. */
  const hidden = (x: Partial<StoredOp>, count: (truth: bigint) => bigint) => {
    const w = world()
    const sent = w.dead()
    restarted(w, sent, 0n)
    w.chain.receipts.clear()
    Object.assign(w.chain, { engine: 0n, final: 9_000n, head: 9_900n })
    signedAt(w, sent, 4_150n)
    Object.assign(sent, structuredClone(x))
    // A closed one is asked for while the book is in doubt.
    if (x.state) w.acc.holdBook!.doubt = { at: new Date().toISOString(), why: 'engine operation 0' }
    w.receipt('0xb1', 4_200, w.chain.engine++, { hash: OWN, success: false })
    w.receipt('0xb2', 4_300, w.chain.engine++)
    const c = w.op.client as { readContract: (q: { functionName: string; blockNumber?: bigint }) => Promise<unknown> }
    const read = c.readContract
    c.readContract = async (q) => (q.functionName === 'getNonce' && q.blockNumber === 499n ? count((await read(q)) as bigint) : read(q))
    const logs = without(w, 4_200)
    return { w, sent, right: () => (logs(), void (c.readContract = read)) }
  }
  const landed = { code: 'EXEC_INNER_REVERT', block: 4_200, txHash: '0xb1' }
  test('one provider began it with a count of one op too many and left its landing out: it is found once that provider is right again', async () => {
    for (const [x, why] of ends) {
      const { w, sent, right } = hidden(x, (n) => n + 1n)
      w.chain.providers[1] = (a, m, [, at]) => (m === 'eth_call' && at === numberToHex(499) ? null : a)
      const lines = await logged(w.settle)
      // What nobody could confirm is said with the reason, on the row as before. A closed one says nothing.
      if (why) for (const x of [why, '; first count not confirmed by two providers: 0 and nothing: kept']) expect(lines.join()).toContain(x)
      expect(sent.outcome).toBe(why ? 'unknown' : undefined)
      expect(sent.stranded).toMatchObject({ from: '500', before: '1', to: '9001' })
      expect(sent.stranded?.seen).toBeUndefined()
      // It is right again, and the search goes on from what it kept: not from its start.
      right()
      w.chain.pages.length = 0
      await quiet(w.settle)
      expect(w.chain.pages.every(([from]) => from > 4_300n)).toBe(true)
      expect(sent).toMatchObject({ state: x.state ?? 'submitted', stranded: { before: '1' } })
      w.chain.providers[1] = (a) => a
      await quiet(w.look)
      expect(sent.stranded).toEqual(lost('two providers have 0 as the next nonce before block 500, and the search began with 1'))
      expect(await quiet(w.settle)).toBe(1)
      expect(sent).toMatchObject(landed)
    }
  })
  test('the same when it gave no count at all, once or each time: one that can be read later starts the search over', async () => {
    for (const [x] of ends) {
      for (const times of [1, Infinity]) {
        let left = times
        const { w, sent, right } = hidden(x, (n) => { if (left-- > 0) throw new Error('missing trie node'); return n })
        await quiet(w.look)
        expect(sent.stranded).toMatchObject(times === 1 ? lost('how many ops the account had before block 500 can be read now') : { from: '500', to: '9000' })
        expect(sent.stranded?.before).toBeUndefined()
        right()
        await quiet(w.look)
        if (times > 1) expect(sent.stranded).toEqual(lost('how many ops the account had before block 500 can be read now'))
        if (sent.stranded?.seen === undefined) await quiet(w.look)
        w.later()
        expect(await quiet(w.look)).toBe(1)
        expect(sent).toMatchObject(landed)
      }
    }
  })
  test('it is written off when it was signed an hour after that block, or its lane had no op before it, or it keeps its nonce or block', async () => {
    const cases: [Partial<StoredOp>, bigint, bigint][] = [
      [{ code: 'OP_SIGNED' }, 4_100n, 126n], [{ code: 'BUNDLER_ACCEPTED' }, 40n, 0n],
      [{ code: 'BUNDLER_ACCEPTED', prepareBlock: '550' }, 40n, 126n], [{ code: 'BUNDLER_ACCEPTED', nonce: '127', nonceKey: LANE }, 40n, 126n],
    ]
    for (const [x, signed, from] of cases) {
      const w = world()
      const sent = w.dead()
      restarted(w, sent, from)
      signedAt(w, sent, signed)
      Object.assign(sent, x)
      expect(await w.settle()).toBe(1)
      expect(sent).toMatchObject({ state: 'failed', code: 'RECON_UNINCLUDABLE' })
    }
  })
  test('one provider dated a block before it was signed, and it landed before that block: nothing is written, and it is found once that is known', async () => {
    const w = world()
    const sent = w.dead()
    const signed = BigInt(Math.floor(Date.parse(sent.updatedAt) / 1_000))
    Object.assign(w.chain, { time: (n: bigint) => signed + (n - 40_000n) / 5n, final: 90_000n, head: 94_500n })
    w.receipt('0xb1', 41_000, w.chain.engine++, { hash: OWN, success: false })
    w.receipt('0xa60', 60_000, w.chain.engine++, { burns: '77' })
    w.acc.ops.push(eng({ opId: 'eng-1-9-op-7-rerange', state: 'confirmed', step: 'rerange', tokenId: '77', block: 60_000, txHash: '0xa60' }))
    const c = w.op.client as { getBlock: (q?: { blockNumber?: bigint }) => Promise<{ timestamp: bigint }> }
    const read = c.getBlock
    c.getBlock = async (q) => {
      const b = await read(q)
      return q?.blockNumber !== undefined && q.blockNumber < 58_000n ? { ...b, timestamp: b.timestamp - 100_000n } : b
    }
    for (let k = 0; k < 3; k++) expect(await quiet(w.settle)).toBe(0)
    expect(BigInt(sent.stranded!.from!)).toBeGreaterThan(41_000n)
    expect(sent).toMatchObject(untouched)
    c.getBlock = read
    await quiet(w.look)
    expect(sent.stranded).toEqual(lost('may have begun after it was signed', 1, 'said'))
    expect(await quiet(w.settle)).toBe(1)
    expect(sent).toMatchObject({ code: 'EXEC_INNER_REVERT', block: 41_000 })
  })
  test('a row stored with block 0 is not the first block of the account', async () => {
    const w = world()
    const sent = w.dead()
    w.acc.historyFromBlock = '30'
    w.acc.ops.push(eng({ opId: 'eng-1-9-op-8-harvest', state: 'confirmed', block: 0 }))
    sent.code = 'BUNDLER_ACCEPTED'
    await w.look()
    expect(w.chain.pages[0]![0]).toBe(30n)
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
    const bad = extra(w, 1, { step: 'rerange', tokenId: '78', code: 'OP_SIGNED' })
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
    const at = (n: bigint, lag: number) => ({ number: numberToHex(n), hash: hashOf(n), timestamp: numberToHex(Math.floor(Date.now() / 1_000) - lag) })
    const two = (...b: unknown[]) => async () => b
    for (const chain of [1, 10, 84_532]) await expect(finalView(client, two(at(900n, 900), at(900n, 900)), chain)).rejects.toThrow('is not known')
    for (const chain of [8453, 143, 31_337]) expect((await finalView(client, two(at(900n, 900), at(901n, 899)), chain)).number).toBe(900n)
    // Two blocks behind the head, one of them can be past the head the operator reads from another.
    expect((await finalView(client, two(at(1_003n, -2), at(998n, 0)), 143)).number).toBe(998n)
    await expect(finalView(client, two(at(1_003n, -2), at(1_004n, -3)), 143)).rejects.toThrow('block 1003 was served as final, past the head')
    expect((await finalView(client, two(at(900n, 900), at(900n, 900)), 8453)).number).toBe(900n)
    // Two blocks of one height, whichever answers first; and the operator's own provider with the right hash under a higher number.
    const other = { ...at(900n, 900), hash: hashOf(0xf1n) }
    for (const pair of [[at(900n, 900), other], [other, at(900n, 900)]]) await expect(finalView(client, two(...pair), 8453)).rejects.toThrow('block 900 is not the one that was served as final')
    const higher = { ...client, getBlock: async (q: never) => ({ ...(await client.getBlock(q)), ...((q as { blockNumber?: bigint }).blockNumber === 900n && { number: 950n }) }) } as unknown as typeof client
    await expect(finalView(higher, two(at(900n, 900), at(900n, 900)), 8453)).rejects.toThrow('block 900 is not the one that was served as final')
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
