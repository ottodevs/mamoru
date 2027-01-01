// otto/mamoru#547: the chain journal. The tail's blocks, logs, cursor and coverage in SQLite: a log read once is
// answered again below the memory window and after any restart, a selection asked from an earlier block is filled from
// the source's archive (never a keyed provider) with its progress kept across restarts, a new part of a selection (a
// tokenId) is read alone, and a rollback takes from the journal what it takes from the tail.
import { afterEach, describe, expect, test } from 'bun:test'
import { chmodSync, existsSync, mkdtempSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ChainJournal, JournalError, journalModeFromEnv, partsOf } from '../src/chain-journal.ts'
import { ChainTail, TailError, chainTailFromEnv, hyperSyncTailTransport, matches, type Header, type TailTransport } from '../src/chain-tail.ts'
import { MinuteLimiter, hypersyncDead, markHyperSyncDead, resetHyperSyncAccess, setHyperSyncAlertSink, type RpcLog, type Selection } from '../src/hypersync.ts'

const hex = (n: bigint | number) => `0x${n.toString(16)}`
const word = (c: string, n: bigint | number) => `0x${c.repeat(8)}${n.toString(16).padStart(56, '0')}`
const NPM = '0x03a520b32c04bf3beef7beb72e919cf822ed34f1'
const DECREASE = '0x26f6a048ee9138f2c0ce266f322cb99228e8d619ae2bff30c67f8dcf9d2377b4'
const COLLECT = '0x40d0efd1a53d60ecbf40971b9daf7dc90178c3aadc7aab1765632738fa8b8f01'
const id = (n: number) => `0x${n.toString(16).padStart(64, '0')}`
const history = (...ids: number[]): Selection => ({ address: [NPM], topics: [[DECREASE, COLLECT], ids.map(id)] })

type Entry = { n: bigint; idx: number; topics: string[] }

function chain(head: bigint) {
  const c = {
    head,
    branch: new Map<bigint, string>(),
    entries: [] as Entry[],
    hash: (n: bigint) => word(c.branch.get(n) ?? 'a', n),
    header: (n: bigint): Header => ({ number: n, hash: c.hash(n), parentHash: c.hash(n - 1n) }),
    log: (e: Entry): RpcLog => ({ address: NPM, topics: e.topics, data: '0x01', blockNumber: hex(e.n), blockHash: c.hash(e.n), transactionHash: word('c', e.n * 10n + BigInt(e.idx)), transactionIndex: '0x0', logIndex: hex(e.idx), removed: false }),
    collect(n: bigint, tokenId: number, idx = 0) {
      c.entries.push({ n, idx, topics: [COLLECT, id(tokenId)] })
    },
    reorg(k: bigint, b: string) {
      for (let n = k; n <= c.head + 64n; n++) c.branch.set(n, b)
      c.entries = c.entries.filter((e) => e.n < k)
    },
  }
  return c
}
type Chain = ReturnType<typeof chain>

function source(c: Chain, o: { archivePage?: bigint } = {}) {
  const archives: { from: bigint; to: bigint; filters: Selection[] }[] = []
  const select = (filters: readonly Selection[], from: bigint, to: bigint) =>
    c.entries
      .filter((e) => e.n >= from && e.n <= to)
      .map((e) => c.log(e))
      .filter((l) => filters.some((f) => matches(f, l)))
  const t: TailTransport = {
    label: 'hypersync',
    head: async () => c.header(c.head),
    header: async (n) => (n <= c.head ? c.header(n) : null),
    read: async (filters, from, to, headers) => ({ logs: select(filters, from, to), headers: new Map(headers.map((n) => [n, c.header(n)])) }),
    async archive(filters, from, to) {
      const end = o.archivePage !== undefined && to - from + 1n > o.archivePage ? from + o.archivePage - 1n : to
      archives.push({ from, to: end, filters: structuredClone([...filters]) })
      return { logs: select(filters, from, end), to: end }
    },
  }
  return { t, archives }
}

const dirs: string[] = []
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
})
const tmp = () => {
  const d = mkdtempSync(join(tmpdir(), 'journal-'))
  dirs.push(d)
  return d
}

function tailOver(c: Chain, db: ChainJournal, o: { mode?: 'shadow' | 'on'; src?: ReturnType<typeof source>; window?: bigint; finLag?: bigint; now?: { t: number } } = {}) {
  const clock = o.now ?? { t: 1_000_000 }
  const src = o.src ?? source(c)
  const tail = new ChainTail({
    chainId: 8453,
    mode: 'on',
    transport: src.t,
    windowBlocks: o.window ?? 50n,
    journal: { db, mode: o.mode ?? 'on' },
    keyed: { hash: async (n) => c.hash(n), safe: async () => c.head, finalized: async () => c.head - (o.finLag ?? 10n) },
    now: () => clock.t,
  })
  return { tail, src, clock }
}

/** Ticks with the clock moving, the chain `step` blocks ahead each time. */
async function run(c: Chain, tail: ChainTail, clock: { t: number }, ticks: number, step = 5n) {
  for (let i = 0; i < ticks; i++) {
    c.head += step
    clock.t += 20_000
    await tail.tick()
  }
}

describe('the journal file', () => {
  test('a commit is read back after a reopen; another chain or a second process cannot open it', () => {
    const path = join(tmp(), 'chain-journal-8453.sqlite')
    const j = ChainJournal.open(path, 8453)
    const c = chain(100n)
    c.collect(90n, 7)
    const ok = j.commit({
      cursor: { n: 100n, hash: c.hash(100n) },
      blocks: [{ n: 100n, hash: c.hash(100n), anchor: true }],
      logs: [c.log(c.entries[0]!)],
      selections: [{ key: 'k', sel: history(7), since: 50n, live: 50n, through: 100n, askFrom: 40n, archFrom: null, archTo: null, lastAsked: 1, active: true }],
      settled: 80n,
    })
    expect(ok).toBe(true)
    expect(() => ChainJournal.open(path, 8453)).toThrow(JournalError)
    j.close()
    expect(statSync(path).mode & 0o777).toBe(0o600)
    expect(() => ChainJournal.open(path, 143)).toThrow(JournalError)
    const k = ChainJournal.open(path, 8453)
    expect(k.cursor()).toMatchObject({ n: 100n, hash: c.hash(100n) })
    expect(k.settled()).toBe(80n)
    expect(k.logsIn([NPM], 0n, 100n).length).toBe(1)
    expect(k.selection('k')).toMatchObject({ since: 50n, live: 50n, through: 100n, askFrom: 40n, active: true })
    expect(k.hashOf(90n)).toBe(c.hash(90n))
    k.close()
  })

  test('a log of a block the journal holds with another hash fails the whole commit', () => {
    const j = ChainJournal.open(join(tmp(), 'j.sqlite'), 8453)
    const c = chain(100n)
    c.collect(90n, 7)
    const log = c.log(c.entries[0]!)
    expect(j.commit({ cursor: { n: 100n, hash: c.hash(100n) }, logs: [log] })).toBe(true)
    expect(j.commit({ cursor: { n: 101n, hash: c.hash(101n) }, logs: [{ ...log, blockHash: word('b', 90n) }] })).toBe(false)
    expect(j.cursor()!.n).toBe(100n)
    j.close()
  })

  test('MAMORU_CHAIN_JOURNAL is off unless shadow or on', () => {
    expect(journalModeFromEnv({})).toBe('off')
    expect(journalModeFromEnv({ MAMORU_CHAIN_JOURNAL: ' ON ' })).toBe('on')
    expect(journalModeFromEnv({ MAMORU_CHAIN_JOURNAL: 'shadow' })).toBe('shadow')
    expect(journalModeFromEnv({ MAMORU_CHAIN_JOURNAL: 'yes' })).toBe('off')
  })

  test('the tail config opens the journal in the state dir, and leaves it off without the flag', () => {
    const path = join(tmp(), 'chain-journal-8453.sqlite')
    const env = { MAMORU_CHAIN_TAIL: 'on', ENVIO_API_TOKEN: 'x', MAMORU_HYPERSYNC_RPM: '2' }
    expect(chainTailFromEnv(8453, null, { journalPath: path }, env)!.journal).toBeNull()
    const cfg = chainTailFromEnv(8453, null, { journalPath: path }, { ...env, MAMORU_CHAIN_JOURNAL: 'shadow' })!
    expect(cfg.journal!.mode).toBe('shadow')
    cfg.journal!.db.close()
  })
})

describe('parts of a selection', () => {
  test('one address and one value per constrained position; too many stay whole', () => {
    const parts = partsOf(history(1, 2))
    expect(parts.length).toBe(4)
    expect(parts).toContainEqual({ address: [NPM], topics: [[COLLECT], [id(2)]] })
    expect(partsOf({ address: [NPM], topics: [[COLLECT], []] })).toEqual([{ address: [NPM], topics: [[COLLECT]] }])
    const many = history(...Array.from({ length: 100 }, (_, i) => i))
    expect(partsOf(many)).toEqual([many])
  })
})

describe('the tail on a journal', () => {
  test('logs below the window are answered from the journal (on), not in shadow; a restart of any age resumes', async () => {
    const path = join(tmp(), 'j.sqlite')
    const c = chain(1_000n)
    const db = ChainJournal.open(path, 8453)
    const { tail, clock } = tailOver(c, db)
    await tail.tick()
    tail.learn(history(7), 1_001n)
    c.collect(1_003n, 7)
    await run(c, tail, clock, 2)
    expect(tail.answer(history(7), 1_001n, 1_010n)).toHaveLength(1)
    // The window (50 blocks) moves past it.
    await run(c, tail, clock, 15)
    tail.learn(history(7), 1_001n)
    expect(BigInt(tail.stats().windowStart!) > 1_003n).toBe(true)
    const got = tail.answer(history(7), 1_001n, c.head)
    expect(Array.isArray(got) && got.length).toBe(1)
    expect(tail.stats().journal!.served.logs).toBe(1)
    tail.stop()
    db.close()

    // Two hours later (past the JSON cursor's 30 min): resumed from the journal, the old log still answered.
    const db2 = ChainJournal.open(path, 8453)
    const clock2 = { t: clock.t + 2 * 3_600_000 }
    // Within the window of blocks (a stop of hours on a quiet test chain): resumed, the gap read from the cursor.
    c.head += 40n
    const { tail: t2, src: s2 } = tailOver(c, db2, { now: clock2 })
    for (let i = 0; i < 4; i++) {
      clock2.t += 20_000
      await t2.tick()
    }
    expect(t2.stats().resumed).toBe(1)
    // Not asked for two hours, the selection had expired: asked again, what it covered before is not served across the
    // gap (`on` serves what the tail read itself without a gap), and `on` reads nothing from the archive.
    t2.learn(history(7), 1_001n)
    expect(t2.answer(history(7), 1_001n, BigInt(t2.stats().cursor!))).toBe('filter')
    await run(c, t2, clock2, 3)
    expect(t2.answer(history(7), 1_001n, BigInt(t2.stats().cursor!))).toBe('filter')
    expect(s2.archives).toHaveLength(0)
    const live = BigInt(t2.stats().cursor!) - 5n
    expect(Array.isArray(t2.answer(history(7), live, BigInt(t2.stats().cursor!)))).toBe(true)
    db2.close()

    // Shadow: nothing below the window is served; it is only compared.
    const db3 = ChainJournal.open(path, 8453)
    const clock3 = { t: clock2.t + 60_000 }
    const { tail: t3 } = tailOver(c, db3, { mode: 'shadow', now: clock3 })
    clock3.t += 20_000
    await t3.tick()
    t3.learn(history(7), 1_001n)
    // Shadow fills the gaps from the archive, then compares.
    await run(c, t3, clock3, 3)
    t3.learn(history(7), 1_001n)
    expect(t3.answer(history(7), 1_001n, BigInt(t3.stats().cursor!))).toBe('before')
    t3.compareJournal(history(7), 1_001n, BigInt(t3.stats().cursor!), [c.log(c.entries[0]!)], 'engine')
    expect(t3.stats().journal!.compare).toEqual({ match: 1, mismatch: 0, uncovered: 0 })
    db3.close()
  })

  test('a selection asked from an earlier block is filled from the archive up to finalized, then covered from there', async () => {
    const c = chain(5_000n)
    c.collect(200n, 7)
    c.collect(4_000n, 7)
    const db = ChainJournal.open(join(tmp(), 'j.sqlite'), 8453)
    const { tail, clock, src } = tailOver(c, db, { mode: 'shadow' })
    await tail.tick()
    tail.learn(history(7), 100n)
    await run(c, tail, clock, 3)
    // Filled and kept (shadow only), compared, never served (only what the tail read itself is).
    expect(tail.answer(history(7), 100n, BigInt(tail.stats().cursor!))).toBe('before')
    const cursor = BigInt(tail.stats().cursor!)
    tail.compareJournal(history(7), 100n, cursor, c.entries.map((e) => c.log(e)), 'engine')
    expect(tail.stats().journal!.compare).toEqual({ match: 1, mismatch: 0, uncovered: 0 })
    // otto/mamoru#614: a request that ends past the cursor (every one that ends at the head does) is compared too, below
    // the window only; what the providers have above it is not the journal's to answer.
    const above = c.log({ ...c.entries[1]!, n: cursor + 40n })
    tail.compareJournal(history(7), 100n, cursor + 50n, [...c.entries.map((e) => c.log(e)), above], 'engine')
    expect(tail.stats().journal!.compare).toEqual({ match: 2, mismatch: 0, uncovered: 0 })
    // A log the providers have below the window and the journal does not: a mismatch.
    tail.compareJournal(history(7), 100n, cursor + 50n, [...c.entries.map((e) => c.log(e)), c.log({ ...c.entries[1]!, n: 3_000n })], 'engine')
    // A selection the journal never read there: said, not silent.
    tail.compareJournal(history(8), 100n, cursor + 50n, [], 'engine')
    expect(tail.stats().journal!.compare).toEqual({ match: 2, mismatch: 1, uncovered: 1 })
    expect(db.logsIn([NPM], 100n, 5_000n).map((l) => BigInt(l.blockNumber))).toEqual([200n, 4_000n])
    expect(src.archives.length).toBeGreaterThan(0)
    for (const a of src.archives) expect(a.to <= c.head - 10n).toBe(true)
    expect(tail.stats().journal!.archive.filled).toBe(2)
    db.close()
  })

  test('the fill goes on after a restart from where it got', async () => {
    const path = join(tmp(), 'j.sqlite')
    const c = chain(5_000n)
    c.collect(300n, 7)
    const db = ChainJournal.open(path, 8453)
    const src = source(c, { archivePage: 1_000n })
    const { tail, clock } = tailOver(c, db, { src, mode: 'shadow' })
    await tail.tick()
    tail.learn({ address: [NPM], topics: [[COLLECT], [id(7)]] }, 100n)
    await run(c, tail, clock, 3)
    const reached = src.archives[src.archives.length - 1]!.to
    expect(reached).toBeGreaterThanOrEqual(1_099n)
    tail.stop()
    db.close()

    const db2 = ChainJournal.open(path, 8453)
    const src2 = source(c, { archivePage: 1_000n })
    const { tail: t2, clock: k2 } = tailOver(c, db2, { src: src2, mode: 'shadow', now: { t: clock.t + 60_000 } })
    await run(c, t2, k2, 2)
    expect(src2.archives[0]!.from).toBe(reached + 1n)
    db2.close()
  })

  test('a new tokenId is filled alone; the parts already covered stay so', async () => {
    const c = chain(5_000n)
    c.collect(200n, 7)
    c.collect(300n, 8)
    const db = ChainJournal.open(join(tmp(), 'j.sqlite'), 8453)
    const { tail, clock, src } = tailOver(c, db, { mode: 'shadow' })
    await tail.tick()
    tail.learn(history(7), 100n)
    await run(c, tail, clock, 3)
    expect(tail.stats().journal!.archive.filled).toBe(2)
    const before = src.archives.length
    tail.learn(history(7, 8), 100n)
    await run(c, tail, clock, 3)
    expect(tail.stats().journal!.archive.filled).toBe(4)
    expect(db.logsIn([NPM], 100n, 5_000n).map((l) => BigInt(l.blockNumber))).toEqual([200n, 300n])
    for (const a of src.archives.slice(before)) for (const f of a.filters) expect(f.topics[1]).toEqual([id(8)])
    db.close()
  })

  test('a rollback takes from the journal the logs above the fork', async () => {
    const c = chain(1_000n)
    const db = ChainJournal.open(join(tmp(), 'j.sqlite'), 8453)
    const { tail, clock } = tailOver(c, db)
    await tail.tick()
    tail.learn(history(7), 1_001n)
    c.collect(1_004n, 7)
    await run(c, tail, clock, 2)
    expect(db.logsIn([NPM], 1_000n, 1_010n)).toHaveLength(1)
    c.reorg(1_003n, 'b')
    await run(c, tail, clock, 1)
    expect(tail.stats().reorgs).toBe(1)
    expect(db.logsIn([NPM], 1_000n, 1_100n)).toHaveLength(0)
    expect(db.cursor()!.hash).toBe(c.hash(db.cursor()!.n))
    db.close()
  })
})

describe('coverage across a fork', () => {
  test('a rollback clamps what a retired selection says it covered', () => {
    const j = ChainJournal.open(join(tmp(), 'j.sqlite'), 8453)
    const c = chain(200n)
    const row = { sel: history(7), askFrom: 10n, lastAsked: 1, active: false }
    j.commit({
      cursor: { n: 200n, hash: c.hash(200n) },
      selections: [
        { ...row, key: 'a', since: 50n, live: 60n, through: 200n, archFrom: null, archTo: null },
        { ...row, key: 'b', since: 180n, live: 180n, through: 200n, archFrom: null, archTo: null },
        { ...row, key: 'c', since: null, live: null, through: null, archFrom: 20n, archTo: 190n },
      ],
    })
    j.commit({ cursor: { n: 150n, hash: c.hash(150n) }, dropAbove: 150n })
    expect(j.selection('a')).toMatchObject({ since: 50n, through: 150n })
    expect(j.selection('b')).toMatchObject({ since: null, through: null })
    expect(j.selection('c')).toMatchObject({ archFrom: 20n, archTo: 150n })
    j.close()
  })
})

describe('clamps written with the rows', () => {
  test('a retired row written in the commit of a rollback is clamped too', () => {
    const j = ChainJournal.open(join(tmp(), 'j.sqlite'), 8453)
    const c = chain(200n)
    j.commit({
      cursor: { n: 150n, hash: c.hash(150n) },
      dropAbove: 150n,
      selections: [{ key: 'r', sel: history(7), since: 50n, live: 50n, through: 200n, askFrom: 10n, archFrom: null, archTo: null, lastAsked: 1, active: false }],
    })
    expect(j.selection('r')).toMatchObject({ since: 50n, through: 150n })
    j.close()
  })
})

describe('review round 1', () => {
  test('a fill from block zero is written (its progress is block −1 before the first page)', () => {
    const j = ChainJournal.open(join(tmp(), 'j.sqlite'), 8453)
    const c = chain(10n)
    expect(j.commit({ cursor: { n: 10n, hash: c.hash(10n) }, selections: [{ key: 'z', sel: history(7), since: 5n, live: 5n, through: 10n, askFrom: 0n, archFrom: 0n, archTo: -1n, lastAsked: 1, active: true }] })).toBe(true)
    expect(j.selection('z')).toMatchObject({ archFrom: 0n, archTo: -1n })
    j.close()
  })

  test('a tail its keyed witness stopped fills nothing from the archive', async () => {
    const c = chain(5_000n)
    c.collect(200n, 7)
    const db = ChainJournal.open(join(tmp(), 'j.sqlite'), 8453)
    const src = source(c)
    let t = 1_000_000
    const tail = new ChainTail({
      chainId: 8453,
      mode: 'on',
      transport: src.t,
      windowBlocks: 50n,
      // Review #628: shadow, the only mode the archive runs in (in `on` this held trivially).
      journal: { db, mode: 'shadow' },
      // The keyed providers never confirm the tail's hash: the witness stops the tail.
      keyed: { hash: async () => word('f', 1), safe: async () => c.head, finalized: async () => c.head - 10n },
      now: () => t,
    })
    await tail.tick()
    tail.learn(history(7), 100n)
    for (let i = 0; i < 3; i++) {
      c.head += 5n
      t += 20_000
      await tail.tick()
    }
    expect(src.archives.length).toBe(0)
    db.close()
  })

  test('after a failed commit nothing more is staged', async () => {
    const c = chain(1_000n)
    const db = ChainJournal.open(join(tmp(), 'j.sqlite'), 8453)
    const { tail, clock } = tailOver(c, db)
    await tail.tick()
    tail.learn(history(7), 1_001n)
    db.close()
    for (let i = 0; i < 3; i++) c.collect(1_002n + BigInt(i), 7)
    await run(c, tail, clock, 3)
    expect(tail.stats().journal!.ok).toBe(false)
    expect((tail as any).pending.logs.length).toBe(0)
  })
})

describe('review round 3', () => {
  test('a cursor that no longer stands at start empties the journal (nothing kept on a cached height)', async () => {
    const path = join(tmp(), 'j.sqlite')
    const c = chain(1_000n)
    const db = ChainJournal.open(path, 8453)
    const { tail, clock } = tailOver(c, db)
    await tail.tick()
    tail.learn(history(7), 1_001n)
    c.collect(1_004n, 7)
    await run(c, tail, clock, 3)
    tail.stop()
    db.close()
    c.reorg(900n, 'b')
    const db2 = ChainJournal.open(path, 8453)
    const { tail: t2, clock: k2 } = tailOver(c, db2, { now: { t: clock.t + 60_000 } })
    await run(c, t2, k2, 1)
    expect(db2.logsIn([NPM], 0n, 2_000n)).toHaveLength(0)
    expect(db2.settled()).toBeNull()
    expect(db2.selections().every((r) => r.since === null && r.live === null && r.archFrom === null)).toBe(true)
    db2.close()
  })
})

describe('provenance', () => {
  test('a log only the archive gave is never served in on mode, even inside a range the tail covers itself', () => {
    const j = ChainJournal.open(join(tmp(), 'j.sqlite'), 8453)
    const c = chain(300n)
    c.collect(150n, 7)
    c.collect(160n, 7, 1)
    const [a, b] = c.entries.map((e) => c.log(e))
    j.commit({ cursor: { n: 300n, hash: c.hash(300n) }, logs: [a!], archived: [b!] })
    expect(j.logsIn([NPM], 100n, 200n, true)).toHaveLength(1)
    expect(j.logsIn([NPM], 100n, 200n)).toHaveLength(2)
    // Read by the tail itself later: it becomes live; an archive read again never lowers it.
    j.commit({ cursor: { n: 300n, hash: c.hash(300n) }, logs: [{ ...b!, blockTimestamp: '0x10' }] })
    j.commit({ cursor: { n: 300n, hash: c.hash(300n) }, archived: [a!, { ...b!, blockTimestamp: '0x99' }] })
    const live = j.logsIn([NPM], 100n, 200n, true)
    expect(live).toHaveLength(2)
    // The tail's own copy is what is kept and served, never the archive's.
    expect(live[1]!.blockTimestamp).toBe('0x10')
    j.close()
  })
})

describe('review round 4', () => {
  test('a source behind the cursor drops nothing (asked again); a long stop starts at the head and keeps every log', async () => {
    const path = join(tmp(), 'j.sqlite')
    const c = chain(1_000n)
    const db = ChainJournal.open(path, 8453)
    const { tail, clock } = tailOver(c, db)
    await tail.tick()
    tail.learn(history(7), 1_001n)
    c.collect(1_004n, 7)
    await run(c, tail, clock, 3)
    tail.stop()
    db.close()
    const saved = c.head

    // Behind: nothing changes in the journal.
    const db2 = ChainJournal.open(path, 8453)
    const lagging = source(c)
    lagging.t.head = async () => c.header(saved - 3n)
    const { tail: t2 } = tailOver(c, db2, { src: lagging, now: { t: clock.t + 60_000 } })
    await t2.tick()
    expect(t2.stats().cursor).toBeNull()
    expect(db2.cursor()!.n).toBe(saved)
    expect(db2.logsIn([NPM], 0n, 2_000n)).toHaveLength(1)
    db2.close()

    // Past the window: at the head, the log still in the journal, the selection filled again from the archive.
    c.head += 1_000n
    const db3 = ChainJournal.open(path, 8453)
    const { tail: t3, clock: k3 } = tailOver(c, db3, { now: { t: clock.t + 120_000 } })
    await t3.tick()
    expect(BigInt(t3.stats().cursor!)).toBe(c.head)
    expect(db3.logsIn([NPM], 0n, 3_000n)).toHaveLength(1)
    await run(c, t3, k3, 1)
    expect(db3.selections().some((r) => r.archFrom !== null || r.since !== null)).toBe(true)
    db3.close()
  })
})

describe('final gate round', () => {
  test('a long stop over a reorg at the cursor empties the journal instead of keeping orphans', async () => {
    const path = join(tmp(), 'j.sqlite')
    const c = chain(1_000n)
    const db = ChainJournal.open(path, 8453)
    const { tail, clock } = tailOver(c, db)
    await tail.tick()
    tail.learn(history(7), 1_001n)
    c.collect(1_004n, 7)
    await run(c, tail, clock, 3)
    tail.stop()
    db.close()
    const saved = c.head
    c.reorg(saved - 20n, 'b')
    c.head += 1_000n
    const db2 = ChainJournal.open(path, 8453)
    const { tail: t2 } = tailOver(c, db2, { now: { t: clock.t + 60_000 } })
    await t2.tick()
    expect(BigInt(t2.stats().cursor!)).toBe(c.head)
    expect(db2.logsIn([NPM], 0n, 5_000n)).toHaveLength(0)
    db2.close()
  })
})

describe('HyperSync dead (otto/mamoru#606)', () => {
  afterEach(() => {
    resetHyperSyncAccess()
    setHyperSyncAlertSink(null)
  })

  /**
   * A shadow tail whose live reads come from a source that keeps answering, and whose archive fill goes to HyperSync
   * with `token` (the real transport over a fetch that counts what is sent). Every keyed read is counted.
   */
  function deadSetup(c: Chain, db: ChainJournal, token: string, answer: () => Response, clock = { t: 1_000_000 }) {
    const live = source(c)
    const sent: string[] = []
    const hs = hyperSyncTailTransport({
      url: 'https://hypersync.example',
      token,
      limiter: new MinuteLimiter(60),
      now: () => clock.t,
      fetch: async (url) => {
        sent.push(String(url))
        return answer()
      },
    })
    const reads: { from: bigint; to: bigint }[] = []
    const t: TailTransport = {
      ...live.t,
      read: async (filters, from, to, headers) => {
        reads.push({ from, to })
        return live.t.read(filters, from, to, headers)
      },
      archive: hs.archive!,
      archiveDead: hs.archiveDead!,
    }
    const keyed = { hash: 0, safe: 0, finalized: 0 }
    const tail = new ChainTail({
      chainId: 8453,
      mode: 'on',
      transport: t,
      windowBlocks: 50n,
      journal: { db, mode: 'shadow' },
      keyed: {
        hash: async (n) => (keyed.hash++, c.hash(n)),
        safe: async () => (keyed.safe++, c.head),
        finalized: async () => (keyed.finalized++, c.head - 10n),
      },
      now: () => clock.t,
    })
    return { tail, clock, sent, reads, keyed }
  }

  test('a refused token stops the archive fill; the live tail goes on; nothing is read in its place', async () => {
    const alerts: string[] = []
    setHyperSyncAlertSink((l) => alerts.push(l))
    const token = 'tok-606-refused'
    const c = chain(5_000n)
    c.collect(200n, 7)
    c.collect(4_000n, 7)
    const db = ChainJournal.open(join(tmp(), 'j.sqlite'), 8453)
    const { tail, clock, sent, reads, keyed } = deadSetup(c, db, token, () => new Response('unauthorized', { status: 401 }))
    await tail.tick()
    const begin = BigInt(tail.stats().cursor!)
    tail.learn(history(7), 100n)
    c.collect(5_012n, 7)
    await run(c, tail, clock, 4)
    // One request reached HyperSync (the refused one), one keyed finalized read before it; nothing after, in any tick.
    expect(sent).toHaveLength(1)
    expect(hypersyncDead(token)).toBe(true)
    expect(alerts).toHaveLength(1)
    expect(keyed.finalized).toBe(1)
    await run(c, tail, clock, 3)
    expect(sent).toHaveLength(1)
    expect(keyed.finalized).toBe(1)
    // The live tail is untouched: running, at the head, serving what it read itself.
    const st = tail.stats()
    expect(st.state).toBe('running')
    expect(BigInt(st.cursor!)).toBe(c.head)
    expect(st.errors.access).toBe(0)
    const got = tail.answer(history(7), begin + 1n, c.head)
    expect(Array.isArray(got) && got.map((l) => BigInt(l.blockNumber))).toEqual([5_012n])
    // No read of the gap in place of the archive: the live source was never asked below where the tail began.
    for (const r of reads) expect(r.from > begin).toBe(true)
    // In /metrics: dead, the selection (two parts: Decrease, Collect) still queued, nothing filled or archived, no error counted against the tail.
    expect(st.journal!.archive).toMatchObject({ dead: true, queued: 2, filled: 0, logs: 0, errors: 0 })
    expect(db.logsIn([NPM], 0n, begin)).toHaveLength(0)
    // The fill's start is kept in the journal (asked from 100, covered later): a restart with a valid token resumes it.
    const row = db.selections().find((r) => r.active)!
    expect(row.askFrom).toBe(100n)
    expect(row.since! > 100n).toBe(true)
    db.close()
  })

  test('dead before the first fill (refused in another reader): nothing sent, no keyed read; the queue resumes after a restart', async () => {
    setHyperSyncAlertSink(() => {})
    const token = 'tok-606-earlier'
    markHyperSyncDead(token, 403)
    const path = join(tmp(), 'j.sqlite')
    const c = chain(5_000n)
    c.collect(200n, 7)
    c.collect(4_000n, 7)
    const db = ChainJournal.open(path, 8453)
    const { tail, clock, sent, keyed } = deadSetup(c, db, token, () => new Response('{}', { status: 200 }))
    await tail.tick()
    tail.learn(history(7), 100n)
    await run(c, tail, clock, 4)
    expect(sent).toHaveLength(0)
    expect(keyed.finalized).toBe(0)
    expect(tail.stats().state).toBe('running')
    expect(tail.stats().journal!.archive).toMatchObject({ dead: true, queued: 2, reads: 0 })
    tail.stop()
    db.close()

    // Restarted with HyperSync alive (a valid token): the fill picks up the queue from the journal.
    resetHyperSyncAccess()
    const db2 = ChainJournal.open(path, 8453)
    const { tail: t2, clock: k2, src } = tailOver(c, db2, { mode: 'shadow', now: { t: clock.t + 60_000 } })
    await run(c, t2, k2, 4)
    expect(src.archives.length).toBeGreaterThan(0)
    expect(t2.stats().journal!.archive).toMatchObject({ dead: false, queued: 0, filled: 2 })
    expect(db2.logsIn([NPM], 100n, 4_999n).map((l) => BigInt(l.blockNumber))).toEqual([200n, 4_000n])
    db2.close()
  })

  test('an archive read failing for another reason leaves the live tail running and is tried again', async () => {
    const c = chain(5_000n)
    c.collect(200n, 7)
    const db = ChainJournal.open(join(tmp(), 'j.sqlite'), 8453)
    const src = source(c)
    const real = src.t.archive!
    let fails = 1
    src.t.archive = async (f, from, to) => {
      if (fails-- > 0) throw new TailError('http', 'HyperSync answered HTTP 500', 500)
      return real(f, from, to)
    }
    const { tail, clock } = tailOver(c, db, { mode: 'shadow', src })
    await tail.tick()
    tail.learn(history(7), 100n)
    await run(c, tail, clock, 4)
    const st = tail.stats()
    expect(st.state).toBe('running')
    expect(st.errors.http).toBe(0)
    expect(st.journal!.archive).toMatchObject({ errors: 1, dead: false, filled: 2, queued: 0 })
    expect(db.logsIn([NPM], 100n, 4_999n).map((l) => BigInt(l.blockNumber))).toEqual([200n])
    db.close()
  })
})

describe('review round 1 (#628)', () => {
  test('a restart keeps the rollback anchors below the cursor; a reorg under the resumed window keeps what it re-reads, served in on', async () => {
    const path = join(tmp(), 'j.sqlite')
    const c = chain(1_000n)
    const db = ChainJournal.open(path, 8453)
    const { tail, clock } = tailOver(c, db)
    await tail.tick()
    tail.learn(history(7), 1_001n)
    c.collect(1_003n, 7)
    await run(c, tail, clock, 10)
    tail.stop()
    db.close()
    const saved = c.head
    const anchorsBelow = (d: ChainJournal, n: bigint) => d.blocksFrom(n - 64n).filter((b) => b.anchor && b.n < n).map((b) => b.n)

    const db2 = ChainJournal.open(path, 8453)
    const before = anchorsBelow(db2, saved)
    expect(before.length).toBeGreaterThan(4)
    const k = { t: clock.t + 60_000 }
    const { tail: t2 } = tailOver(c, db2, { now: k })
    c.head += 2n
    k.t += 20_000
    await t2.tick()
    expect(t2.stats().resumed).toBe(1)
    // The resumed selection (covered, asked within its TTL) is served in `on` from the journal below the new window.
    const resumed = t2.answer(history(7), 1_001n, BigInt(t2.stats().cursor!))
    expect(Array.isArray(resumed) && resumed.map((l) => BigInt(l.blockNumber))).toEqual([1_003n])
    // The anchors a second restart would probe are still in the journal after the first commit.
    expect(anchorsBelow(db2, saved)).toEqual(before)

    // A reorg under the resumed window's start: back to an anchor below the old cursor, which the journal keeps.
    c.reorg(saved - 3n, 'b')
    c.collect(saved - 1n, 7)
    c.head += 5n
    k.t += 20_000
    await t2.tick()
    const m = BigInt(t2.stats().cursor!)
    expect(m < saved - 3n).toBe(true)
    expect(db2.hashOf(m)).toBe(c.hash(m))
    c.head += 5n
    k.t += 20_000
    await t2.tick()
    expect(BigInt(t2.stats().cursor!)).toBe(c.head)
    // What the advance re-read under the window's start stays, and the new branch's log is served.
    expect(db2.hashOf(m + 1n)).toBe(c.hash(m + 1n))
    const got = t2.answer(history(7), 1_001n, c.head)
    expect(Array.isArray(got) && got.map((l) => BigInt(l.blockNumber))).toEqual([1_003n, saved - 1n])
    db2.close()
  })

  test('a journal read that fails falls back as without a journal: no throw, no empty answer, the providers answer', async () => {
    const alerts: string[] = []
    const err = console.error
    console.error = (...a: unknown[]) => void alerts.push(a.map(String).join(' '))
    try {
      const c = chain(1_000n)
      const db = ChainJournal.open(join(tmp(), 'j.sqlite'), 8453)
      const { tail, clock } = tailOver(c, db)
      await tail.tick()
      tail.learn(history(7), 1_001n)
      c.collect(1_003n, 7)
      await run(c, tail, clock, 15)
      const ok = tail.answer(history(7), 1_001n, c.head)
      expect(Array.isArray(ok) && ok.length).toBe(1)
      // Every read of the file throws from here on (as an I/O error or a damaged file would).
      db.close()
      expect(tail.stats().journal!.ok).toBe(true)
      // Below the window: answer() reaches the journal read itself, which throws: not answered by the tail ('before':
      // the proxy reads the providers), never thrown, never empty.
      let got: unknown = null
      expect(() => {
        got = tail.answer(history(7), 1_001n, c.head)
      }).not.toThrow()
      expect(got).toBe('before')
      expect(tail.stats().journal!.ok).toBe(false)
      expect(alerts.filter((l) => l.startsWith('[alert] chain journal chain: a read failed'))).toHaveLength(1)
      // In the window, from memory, as without a journal.
      expect(Array.isArray(tail.answer(history(7), c.head - 5n, c.head))).toBe(true)
    } finally {
      console.error = err
    }
  })

  test('a journal read that fails when a selection is learned (request path) does not throw; the journal goes off', async () => {
    const alerts: string[] = []
    const err = console.error
    console.error = (...a: unknown[]) => void alerts.push(a.map(String).join(' '))
    try {
      const c = chain(1_000n)
      const db = ChainJournal.open(join(tmp(), 'j.sqlite'), 8453)
      const { tail, clock } = tailOver(c, db)
      await tail.tick()
      await run(c, tail, clock, 2)
      db.close()
      expect(() => tail.learn(history(8), 1_001n)).not.toThrow()
      expect(tail.stats().journal!.ok).toBe(false)
      expect(alerts.filter((l) => l.startsWith('[alert] chain journal chain: a read failed'))).toHaveLength(1)
      // The tail goes on without it.
      await run(c, tail, clock, 2)
      expect(tail.stats().state).toBe('running')
    } finally {
      console.error = err
    }
  })

  test('a reorg below the block a selection was first read at: on keeps serving it once read again (its live block stays)', async () => {
    const c = chain(1_000n)
    const db = ChainJournal.open(join(tmp(), 'j.sqlite'), 8453)
    const { tail, clock } = tailOver(c, db)
    await tail.tick()
    tail.learn(history(7), 1_001n)
    await run(c, tail, clock, 1)
    c.reorg(1_001n, 'b')
    c.collect(1_004n, 7)
    await run(c, tail, clock, 1)
    // Rolled back to block 1,000, under the selection's first block (1,001).
    expect(BigInt(tail.stats().cursor!)).toBe(1_000n)
    await run(c, tail, clock, 2)
    const got = tail.answer(history(7), 1_001n, c.head)
    expect(Array.isArray(got) && got.map((l) => BigInt(l.blockNumber))).toEqual([1_004n])
    // Memory and journal agree after the step: the live block was written back with the cursor past it.
    for (const r of db.selections().filter((r) => r.active)) expect(r.live).toBe(1_001n)
    db.close()
  })
})

describe('review round 1 (#628), file mode', () => {
  test('an existing journal file with a looser mode is tightened on open, its WAL files too', () => {
    const path = join(tmp(), 'chain-journal-8453.sqlite')
    const j = ChainJournal.open(path, 8453)
    j.close()
    chmodSync(path, 0o644)
    const k = ChainJournal.open(path, 8453)
    expect(statSync(path).mode & 0o777).toBe(0o600)
    for (const f of [`${path}-wal`, `${path}-shm`]) if (existsSync(f)) expect(statSync(f).mode & 0o777).toBe(0o600)
    k.close()
  })
})

describe('review round 2 (#628)', () => {
  const quiet = async <T>(f: (alerts: string[]) => Promise<T>): Promise<T> => {
    const alerts: string[] = []
    const err = console.error
    console.error = (...a: unknown[]) => void alerts.push(a.map(String).join(' '))
    try {
      return await f(alerts)
    } finally {
      console.error = err
    }
  }
  const staged = (t: ChainTail) => {
    const p = (t as unknown as { pending: { blocks: Map<bigint, unknown>; logs: unknown[]; archived: unknown[]; retired: Map<string, unknown> } }).pending
    return p.blocks.size + p.logs.length + p.archived.length + p.retired.size
  }

  test('once the journal is off, nothing stays staged (a fill read that answers after the journal went off included)', () =>
    quiet(async () => {
      const c = chain(5_000n)
      c.collect(200n, 7)
      const db = ChainJournal.open(join(tmp(), 'j.sqlite'), 8453)
      const src = source(c)
      const real = src.t.archive!
      let tailRef: ChainTail | null = null
      // During the fill's read, a request's journal read fails: the journal is off when the read answers.
      src.t.archive = async (f, from, to) => {
        db.selection = () => {
          throw new Error('disk I/O error')
        }
        tailRef!.learn(history(9), 100n)
        return real(f, from, to)
      }
      const { tail, clock } = tailOver(c, db, { mode: 'shadow', src })
      tailRef = tail
      await tail.tick()
      tail.learn(history(7), 100n)
      await run(c, tail, clock, 2)
      expect(tail.stats().journal!.ok).toBe(false)
      expect(src.archives.length).toBe(1)
      expect(staged(tail)).toBe(0)
      // Later ticks read and keep as without a journal; nothing is staged for it.
      c.collect(c.head + 2n, 7)
      await run(c, tail, clock, 3)
      expect(tail.stats().state).toBe('running')
      expect(staged(tail)).toBe(0)
    }))

  test('a request with more addresses than SQLite binds at once is read in chunks, in chain order', () => {
    const j = ChainJournal.open(join(tmp(), 'j.sqlite'), 8453)
    const c = chain(300n)
    c.collect(150n, 7)
    c.collect(120n, 7, 3)
    const other = '0x5a7e00000000000000000000000000000000beef'
    const logs = c.entries.map((e) => c.log(e))
    const theirs = { ...logs[0]!, address: other, logIndex: '0x5' }
    j.commit({ cursor: { n: 300n, hash: c.hash(300n) }, logs: [...logs, theirs] })
    // Past 65,535 variables one statement fails in this SQLite build ("too many SQL variables" at its 250,000 cap).
    const many = Array.from({ length: 70_000 }, (_, i) => `0x5a7e${i.toString(16).padStart(36, '0')}`)
    const got = j.logsIn([...many, NPM, other.toUpperCase().replace('0X', '0x')], 0n, 300n, true)
    expect(got.map((l) => `${BigInt(l.blockNumber)}:${BigInt(l.logIndex)}`)).toEqual(['120:3', '150:0', '150:5'])
    j.close()
  })

  test('a journal that cannot be read at boot: the tail starts at the head without it, said once, no retry every tick', () =>
    quiet(async (alerts) => {
      const path = join(tmp(), 'j.sqlite')
      const c = chain(1_000n)
      const db = ChainJournal.open(path, 8453)
      const { tail, clock } = tailOver(c, db)
      await tail.tick()
      tail.learn(history(7), 1_001n)
      await run(c, tail, clock, 3)
      tail.stop()
      db.close()

      // Every read throws (a closed handle stands for an I/O error): the boot (the constructor included) does not throw.
      const dead = ChainJournal.open(path, 8453)
      dead.close()
      let t2: ChainTail | null = null
      const k2 = { t: clock.t + 60_000 }
      expect(() => {
        t2 = tailOver(c, dead, { now: k2 }).tail
      }).not.toThrow()
      c.head += 2n
      k2.t += 20_000
      await t2!.tick()
      expect(BigInt(t2!.stats().cursor!)).toBe(c.head)
      expect(t2!.stats().journal!.ok).toBe(false)
      await run(c, t2!, k2, 3)
      expect(t2!.stats().state).toBe('running')
      expect(BigInt(t2!.stats().cursor!)).toBe(c.head)
      expect(alerts.filter((l) => l.includes('a read failed'))).toHaveLength(1)

      // Only the resume's selection read throws: at the head without the journal, not a resume retried every tick.
      const db3 = ChainJournal.open(path, 8453)
      db3.selections = () => {
        throw new Error('disk I/O error')
      }
      const k3 = { t: k2.t + 60_000 }
      const { tail: t3 } = tailOver(c, db3, { now: k3 })
      c.head += 2n
      k3.t += 20_000
      await t3.tick()
      expect(BigInt(t3.stats().cursor!)).toBe(c.head)
      expect(t3.stats().resumed).toBe(0)
      expect(t3.stats().journal!.ok).toBe(false)
      await run(c, t3, k3, 2)
      expect(t3.stats().state).toBe('running')
      expect(alerts.filter((l) => l.includes('a read failed'))).toHaveLength(2)
      db3.close()
    }))
})
