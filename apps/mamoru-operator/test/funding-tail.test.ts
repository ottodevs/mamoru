// otto/mamoru#501: funding's Safe read kept up to 5 min while the chain tail watches the Safe, dropped by any log the tail
// reads of it (a Transfer of a token funding reads, to or from the Safe, or any event the Safe emits) and by a reorg.
import { describe, expect, test } from 'bun:test'
import { address, baseRegistry } from '@mamoru/registry'
import { ChainTail, matches, type Header, type TailEvent, type TailTransport } from '../src/chain-tail.ts'
import { safeBalanceContracts, safeTokenNames, usdcVaults } from '../src/chain.ts'
import { FUNDING_REORG_SETTLE_MS, FUNDING_TAIL_BEHIND_MS, FundingTailWatch, MAX_WATCHED_SAFES, WATCHED_SAFE_IDLE_MS, TRANSFER_TOPIC, addressesOf, safeSelections, type TailWatch } from '../src/funding-tail.ts'
import type { RpcLog, Selection } from '../src/hypersync.ts'

const SAFE = '0x00000000000000000000000000000000000000AA'
const safe = SAFE.toLowerCase()
const OTHER = '0x00000000000000000000000000000000000000bb'
const USDC = '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913'
const pad = (a: string) => `0x${a.slice(2).toLowerCase().padStart(64, '0')}`
const hex = (n: bigint) => `0x${n.toString(16)}`
const log = (n: bigint, addr: string, topics: string[], idx = 0): RpcLog => ({ address: addr, topics, data: '0x', blockNumber: hex(n), blockHash: `0x${n.toString(16).padStart(64, '0')}`, transactionHash: `0x${(n * 10n + BigInt(idx)).toString(16).padStart(64, '0')}`, transactionIndex: '0x0', logIndex: hex(BigInt(idx)), removed: false })

/** A tail stand-in: what was learned, a switch for `watching`, its cursor, and a way to tell the listener. */
function fakeTail() {
  const fns: ((e: TailEvent) => void)[] = []
  const t = {
    on: true,
    // Where the tail is when a Safe enters the watch: reads from there on can be covered (otto/mamoru#541).
    cursor: 200n as bigint | null,
    room: true,
    learned: [] as { sel: Selection; from: bigint; evict?: boolean }[],
    learn: (sel: Selection, from: bigint, opts: { evict?: boolean } = {}) => (t.learned.push({ sel, from, evict: opts.evict }), t.room),
    watching: (_sel: Selection, from: bigint) => t.on && from >= 100n && t.cursor !== null && from <= t.cursor,
    reached: () => t.cursor,
    // What the tail holds: every log it told, answered for [from, to] while it is on and has reached `to`.
    told: [] as RpcLog[],
    answer: (sel: Selection, from: bigint, to: bigint, _count?: boolean): RpcLog[] | 'ahead' => (t.on && t.cursor !== null && to <= t.cursor ? t.told.filter((l) => BigInt(l.blockNumber) >= from && BigInt(l.blockNumber) <= to && matches(sel, l)) : 'ahead'),
    onLogs: (fn: (e: TailEvent) => void) => {
      fns.push(fn)
      return () => void fns.splice(fns.indexOf(fn), 1)
    },
    tell: (e: TailEvent) => (e.logs && t.told.push(...e.logs), fns.forEach((f) => f(e))),
  }
  return t satisfies TailWatch
}
function watchOver(t: ReturnType<typeof fakeTail>, moved: string[] = []) {
  const clock = { t: 1_000_000 }
  const w = new FundingTailWatch(t, 8453, [USDC], (k) => moved.push(k), () => clock.t)
  return { w, clock, moved }
}
const read = (block: bigint, at: number, deployed = true) => ({ block, at, deployed })

describe('what the tail is asked to read', () => {
  test('every log of the Safe, and Transfers to or from it of every contract readSafe reads a balance of', () => {
    const tokens = safeBalanceContracts(baseRegistry)
    for (const n of [...safeTokenNames(baseRegistry), ...usdcVaults(baseRegistry), 'NonfungiblePositionManager']) expect(tokens).toContain(address(n, baseRegistry).toLowerCase())
    expect(tokens).toContain(USDC)
    const [own, out, inn] = safeSelections(SAFE, tokens)
    const exec = log(5n, safe, ['0x442e715f626346e8c54381002da614f62bee8d27386535b2521ec8540898556e'])
    const sent = log(5n, USDC, [TRANSFER_TOPIC, pad(SAFE), pad(OTHER)])
    const got = log(5n, USDC, [TRANSFER_TOPIC, pad(OTHER), pad(SAFE)])
    const elsewhere = log(5n, USDC, [TRANSFER_TOPIC, pad(OTHER), pad(OTHER)])
    expect(matches(own!, exec)).toBe(true)
    expect(matches(out!, sent)).toBe(true)
    expect(matches(inn!, got)).toBe(true)
    expect([own!, out!, inn!].some((s) => matches(s, elsewhere))).toBe(false)
  })

  test('addressesOf names the emitter and every address word of its topics', () => {
    expect(addressesOf(log(1n, USDC, [TRANSFER_TOPIC, pad(SAFE), pad(OTHER)]))).toEqual([USDC, safe, OTHER])
    // A topic that is not an address word (a hash, an amount) names nothing.
    expect(addressesOf(log(1n, safe, [TRANSFER_TOPIC, `0x${'ff'.repeat(32)}`]))).toEqual([safe])
  })
})

describe('FundingTailWatch.covers', () => {
  test('watch asks the tail for the three selections from the read block, never evicting; covered once the tail watches them all', () => {
    const t = fakeTail()
    const { w, clock } = watchOver(t)
    expect(w.covers(SAFE, read(200n, clock.t))).toBe(false)
    w.watch('acc', SAFE, 200n)
    expect(t.learned.map((l) => [l.from, l.evict])).toEqual([[200n, false], [200n, false], [200n, false]])
    expect(w.covers(SAFE, read(200n, clock.t))).toBe(true)
    expect(w.covers(SAFE, read(99n, clock.t))).toBe(false)
    t.on = false
    expect(w.covers(SAFE, read(200n, clock.t))).toBe(false)
  })

  test('not a Safe without code (ETH reaching it emits nothing), not a read of unknown time', () => {
    const t = fakeTail()
    const { w, clock } = watchOver(t)
    w.watch('acc', SAFE, 200n)
    expect(w.covers(SAFE, read(200n, clock.t, false))).toBe(false)
    expect(w.covers(SAFE, { block: 200n, deployed: true, at: undefined })).toBe(false)
  })

  test('not before the tail reached the read block, nor once it falls behind the chain', () => {
    const t = fakeTail()
    const { w, clock } = watchOver(t)
    w.watch('acc', SAFE, 900n)
    t.cursor = 899n
    expect(w.covers(SAFE, read(900n, clock.t))).toBe(false)
    t.cursor = 900n
    const at = clock.t
    expect(w.covers(SAFE, read(900n, at))).toBe(true)
    // Two minutes on, Base made 600 blocks; the tail still at 900 is more than FUNDING_TAIL_BEHIND_MS behind.
    clock.t += 120_000
    expect(w.covers(SAFE, read(900n, at))).toBe(false)
    // Within the lag (75 s of 120 s = 375 blocks at 200 ms): kept.
    t.cursor = 900n + 375n
    expect(w.covers(SAFE, read(900n, at))).toBe(true)
    expect(FUNDING_TAIL_BEHIND_MS).toBe(45_000)
  })

  test('room for at most MAX_WATCHED_SAFES Safes; one more is not watched', () => {
    const t = fakeTail()
    const { w, clock } = watchOver(t)
    for (let i = 0; i < MAX_WATCHED_SAFES; i++) w.watch(`a${i}`, `0x${(i + 1).toString(16).padStart(40, '0')}`, 200n)
    const n = t.learned.length
    w.watch('late', SAFE, 200n)
    expect(t.learned.length).toBe(n)
    expect(w.covers(SAFE, read(200n, clock.t))).toBe(false)
  })

  // otto/mamoru#541: the list is pruned, so the 5 min keep goes on working past MAX_WATCHED_SAFES distinct Safes.
  test('a Safe idle WATCHED_SAFE_IDLE_MS gives its room to a new one; its accounts are moved and it is no longer covered', () => {
    const t = fakeTail()
    const { w, clock, moved } = watchOver(t)
    const safeAt = (i: number) => `0x${(i + 1).toString(16).padStart(40, '0')}`
    for (let i = 0; i < MAX_WATCHED_SAFES; i++) w.watch(`a${i}`, safeAt(i), 200n)
    clock.t += WATCHED_SAFE_IDLE_MS - 1
    // Asked again just before going idle: every Safe but a0 stays.
    for (let i = 1; i < MAX_WATCHED_SAFES; i++) w.watch(`a${i}`, safeAt(i), 200n)
    clock.t += 1
    w.watch('late', SAFE, 200n)
    expect(w.covers(SAFE, read(200n, clock.t))).toBe(true)
    expect(moved).toEqual(['a0'])
    expect(w.covers(safeAt(0), read(200n, clock.t))).toBe(false)
    for (let i = 1; i < MAX_WATCHED_SAFES; i++) expect(w.covers(safeAt(i), read(200n, clock.t))).toBe(true)
    // Full again and nothing idle: a new Safe is not watched, nothing is let go.
    w.watch('later', OTHER, 200n)
    expect(w.covers(OTHER, read(200n, clock.t))).toBe(false)
    expect(moved).toEqual(['a0'])
  })

  test('prune runs only for a new Safe on a full list, and never drops the tail selections (they may be the proxy\'s)', () => {
    const t = fakeTail()
    const { w, clock, moved } = watchOver(t)
    w.watch('a', SAFE, 200n)
    clock.t += 10 * WATCHED_SAFE_IDLE_MS
    // Room left: an idle Safe stays watched and is covered again on its next read.
    w.watch('c', OTHER, 300n)
    expect(moved).toEqual([])
    w.watch('a', SAFE, 300n)
    t.cursor = 300n
    expect(w.covers(SAFE, read(300n, clock.t))).toBe(true)
    // Every learn asked never to evict, and the watch has no way to unlearn: the tail's TTL drops what nobody asks for.
    expect(t.learned.every((l) => l.evict === false)).toBe(true)
  })
  test('a read taken while the Safe was not watched is not covered once it is watched again (logs of it went unrecorded)', () => {
    const t = fakeTail()
    const { w, clock } = watchOver(t)
    const safeAt = (i: number) => `0x${(i + 1).toString(16).padStart(40, '0')}`
    t.cursor = 300n
    w.watch('a', SAFE, 300n)
    for (let i = 1; i < MAX_WATCHED_SAFES; i++) w.watch(`a${i}`, safeAt(i), 300n)
    clock.t += WATCHED_SAFE_IDLE_MS
    for (let i = 1; i < MAX_WATCHED_SAFES; i++) w.watch(`a${i}`, safeAt(i), 300n)
    // SAFE is let go; 'b' reads it at 400 with the list full, so it is not watched.
    w.watch('c', OTHER, 300n)
    t.cursor = 400n
    w.watch('b', SAFE, 400n)
    // A Transfer to SAFE at 405 is read by the tail (its selections live on) but not recorded: SAFE is not watched.
    t.tell({ logs: [log(405n, USDC, [TRANSFER_TOPIC, pad(OTHER), pad(SAFE)])] })
    // Room again; b's cached read at 400 asks for SAFE, which enters with the tail at 410.
    clock.t += WATCHED_SAFE_IDLE_MS
    t.cursor = 410n
    w.watch('b', SAFE, 400n)
    expect(w.covers(SAFE, read(400n, clock.t))).toBe(false)
    expect(w.covers(SAFE, read(405n, clock.t))).toBe(true)
    expect(w.covers(SAFE, read(410n, clock.t))).toBe(true)
  })

  test('the read that starts the watch is covered though the tail is past its block, unless the tail holds a log of the Safe in between', () => {
    const t = fakeTail()
    const { w, clock } = watchOver(t)
    t.cursor = 1_000n
    // A provider a little behind the tail: the read at 990 enters the watch with the tail at 1000.
    w.watch('a', SAFE, 990n)
    expect(w.covers(SAFE, read(990n, clock.t))).toBe(true)
    t.told.push(log(995n, safe, ['0x01']))
    expect(w.covers(SAFE, read(990n, clock.t))).toBe(false)
    expect(w.covers(SAFE, read(995n, clock.t))).toBe(true)
    // A tail that watches the read's block but cannot answer for the whole gap (its cursor back below 1000): not covered.
    t.told.length = 0
    t.cursor = 999n
    expect(t.watching(safeSelections(SAFE, [USDC])[0]!, 990n)).toBe(true)
    expect(w.covers(SAFE, read(990n, clock.t))).toBe(false)
  })
})

describe('FundingTailWatch events', () => {
  test('a log naming the Safe moves each account that reads it; one newer than a read keeps that read short', () => {
    const t = fakeTail()
    const { w, clock, moved } = watchOver(t)
    w.watch('a', SAFE, 200n)
    w.watch('b', SAFE, 200n)
    w.watch('c', OTHER, 200n)
    t.cursor = 1_000n
    t.tell({ logs: [log(201n, USDC, [TRANSFER_TOPIC, pad(OTHER), pad(SAFE)]), log(201n, safe, ['0x01'], 1)] })
    expect(moved.sort()).toEqual(['a', 'b', 'c'])
    // A provider behind the tail: its read at 200 is before what moved at 201. A read at 201 or after is kept.
    expect(w.covers(SAFE, read(200n, clock.t))).toBe(false)
    expect(w.covers(SAFE, read(201n, clock.t))).toBe(true)
    moved.length = 0
    t.tell({ logs: [log(202n, USDC, [TRANSFER_TOPIC, pad('0x00000000000000000000000000000000000000cc'), pad('0x00000000000000000000000000000000000000dd')])] })
    expect(moved).toEqual([])
  })

  test('a reorg moves every account watched, and reads taken just after it are not kept long; close stops listening', () => {
    const t = fakeTail()
    const { w, clock, moved } = watchOver(t)
    w.watch('a', SAFE, 200n)
    w.watch('c', OTHER, 200n)
    t.tell({ reorg: true })
    expect(moved.sort()).toEqual(['a', 'c'])
    expect(w.covers(SAFE, read(200n, clock.t + 1_000))).toBe(false)
    clock.t += FUNDING_REORG_SETTLE_MS
    expect(w.covers(SAFE, read(200n, clock.t))).toBe(true)
    w.close()
    t.tell({ reorg: true })
    expect(moved.length).toBe(2)
  })

  test('over a real tail: covered once the tail passed the read block and was witnessed; a Transfer to the Safe moves the account', async () => {
    let head = 1_000n
    let now = 1_000_000
    const entries: RpcLog[] = []
    const h = (n: bigint): Header => ({ number: n, hash: `0x${n.toString(16).padStart(64, '0')}`, parentHash: `0x${(n - 1n).toString(16).padStart(64, '0')}` })
    const transport: TailTransport = {
      label: 'hyperrpc',
      head: async () => h(head),
      header: async (n) => (n <= head ? h(n) : null),
      read: async (filters, from, to, headers) => ({ logs: entries.filter((l) => BigInt(l.blockNumber) >= from && BigInt(l.blockNumber) <= to && filters.some((f) => matches(f, l))), headers: new Map(headers.map((n) => [n, h(n)])) }),
    }
    const tail = new ChainTail({ chainId: 8453, mode: 'shadow', transport, keyed: { hash: async (n) => h(n).hash, safe: async () => head }, now: () => now })
    const moved: string[] = []
    const w = new FundingTailWatch(tail, 8453, safeBalanceContracts(baseRegistry), (k) => moved.push(k), () => now)
    await tail.tick()
    w.watch('acc', SAFE, 1_001n)
    // A read ahead of the tail is not covered until the tail reaches it.
    expect(w.covers(SAFE, read(1_002n, now))).toBe(false)
    head = 1_002n
    await tail.tick()
    expect(w.covers(SAFE, read(1_002n, now))).toBe(true)
    entries.push(log(1_004n, USDC, [TRANSFER_TOPIC, pad(OTHER), pad(SAFE)]))
    head = 1_005n
    now += 1_000
    await tail.tick()
    expect(moved).toEqual(['acc'])
    expect(w.covers(SAFE, read(1_003n, now))).toBe(false)
    expect(w.covers(SAFE, read(1_005n, now))).toBe(true)
  })
})
