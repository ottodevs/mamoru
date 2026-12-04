// otto/mamoru#501: funding's Safe read kept up to 5 min while the chain tail watches the Safe, dropped by any log the tail
// reads of it (a Transfer of a token funding reads, to or from the Safe, or any event the Safe emits) and by a reorg.
import { describe, expect, test } from 'bun:test'
import { address, baseRegistry } from '@mamoru/registry'
import { ChainTail, matches, type Header, type TailEvent, type TailTransport } from '../src/chain-tail.ts'
import { FUNDING_TAIL_MS, FundingTailWatch, TRANSFER_TOPIC, addressesOf, fundingTokens, safeSelections, type TailWatch } from '../src/funding-tail.ts'
import type { RpcLog, Selection } from '../src/hypersync.ts'

const SAFE = '0x00000000000000000000000000000000000000AA'
const safe = SAFE.toLowerCase()
const OTHER = '0x00000000000000000000000000000000000000bb'
const USDC = '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913'
const pad = (a: string) => `0x${a.slice(2).toLowerCase().padStart(64, '0')}`
const hex = (n: bigint) => `0x${n.toString(16)}`
const log = (n: bigint, addr: string, topics: string[], idx = 0): RpcLog => ({ address: addr, topics, data: '0x', blockNumber: hex(n), blockHash: `0x${n.toString(16).padStart(64, '0')}`, transactionHash: `0x${(n * 10n + BigInt(idx)).toString(16).padStart(64, '0')}`, transactionIndex: '0x0', logIndex: hex(BigInt(idx)), removed: false })

/** A tail stand-in: what was learned, a switch for `watching`, and a way to tell the listener. */
function fakeTail() {
  const learned: { sel: Selection; from: bigint }[] = []
  const fns: ((e: TailEvent) => void)[] = []
  const t = {
    on: true,
    learned,
    learn: (sel: Selection, from: bigint) => void learned.push({ sel, from }),
    watching: (_sel: Selection, from: bigint) => t.on && from >= 100n,
    onLogs: (fn: (e: TailEvent) => void) => {
      fns.push(fn)
      return () => void fns.splice(fns.indexOf(fn), 1)
    },
    tell: (e: TailEvent) => fns.forEach((f) => f(e)),
  }
  return t satisfies TailWatch & { tell: unknown }
}

describe('what the tail is asked to read', () => {
  test('every log of the Safe, and Transfers to or from it of the contracts funding reads', () => {
    const tokens = fundingTokens(baseRegistry)
    expect(tokens).toContain(USDC)
    expect(tokens).toContain(address('NonfungiblePositionManager', baseRegistry).toLowerCase())
    expect(tokens.every((t) => t === t.toLowerCase())).toBe(true)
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

describe('FundingTailWatch', () => {
  test('watch asks the tail for the three selections from the read block; covers once the tail watches them all', () => {
    const t = fakeTail()
    const w = new FundingTailWatch(t, [USDC], () => {})
    expect(w.covers(SAFE, 200n)).toBe(false)
    w.watch('acc', SAFE, 200n)
    expect(t.learned.map((l) => l.from)).toEqual([200n, 200n, 200n])
    expect(w.covers(SAFE, 200n)).toBe(true)
    expect(w.covers(SAFE.toLowerCase(), 99n)).toBe(false)
    t.on = false
    expect(w.covers(SAFE, 200n)).toBe(false)
  })

  test('a log naming the Safe moves each account that reads it; one newer than a read keeps that read short', () => {
    const t = fakeTail()
    const moved: string[] = []
    const w = new FundingTailWatch(t, [USDC], (k) => moved.push(k))
    w.watch('a', SAFE, 200n)
    w.watch('b', SAFE, 200n)
    w.watch('c', OTHER, 200n)
    t.tell({ logs: [log(201n, USDC, [TRANSFER_TOPIC, pad(OTHER), pad(SAFE)]), log(201n, safe, ['0x01'], 1)] })
    // Once per account per event, whatever how many of its logs it held.
    expect(moved.sort()).toEqual(['a', 'b', 'c'])
    // The Safe's read at 200 is before what moved at 201: not kept long. A read at 201 or after is.
    expect(w.covers(SAFE, 200n)).toBe(false)
    expect(w.covers(SAFE, 201n)).toBe(true)
    moved.length = 0
    t.tell({ logs: [log(202n, USDC, [TRANSFER_TOPIC, pad('0x00000000000000000000000000000000000000cc'), pad('0x00000000000000000000000000000000000000dd')])] })
    expect(moved).toEqual([])
  })

  test('a reorg moves every account watched; close stops listening', () => {
    const t = fakeTail()
    const moved: string[] = []
    const w = new FundingTailWatch(t, [USDC], (k) => moved.push(k))
    w.watch('a', SAFE, 200n)
    w.watch('c', OTHER, 200n)
    t.tell({ reorg: true })
    expect(moved.sort()).toEqual(['a', 'c'])
    w.close()
    t.tell({ reorg: true })
    expect(moved.length).toBe(2)
  })

  test('over a real tail: a Transfer to the Safe the tail reads moves the account, and a read after it is covered', async () => {
    let head = 1_000n
    const entries: RpcLog[] = []
    const h = (n: bigint): Header => ({ number: n, hash: `0x${n.toString(16).padStart(64, '0')}`, parentHash: `0x${(n - 1n).toString(16).padStart(64, '0')}` })
    const transport: TailTransport = {
      label: 'hyperrpc',
      head: async () => h(head),
      header: async (n) => (n <= head ? h(n) : null),
      read: async (filters, from, to, headers) => ({ logs: entries.filter((l) => BigInt(l.blockNumber) >= from && BigInt(l.blockNumber) <= to && filters.some((f) => matches(f, l))), headers: new Map(headers.map((n) => [n, h(n)])) }),
    }
    const tail = new ChainTail({ chainId: 8453, mode: 'shadow', transport, keyed: { hash: async (n) => h(n).hash, safe: async () => head }, now: () => 1_000_000 })
    const moved: string[] = []
    const w = new FundingTailWatch(tail, fundingTokens(baseRegistry), (k) => moved.push(k))
    await tail.tick()
    w.watch('acc', SAFE, 1_001n)
    head = 1_002n
    await tail.tick()
    expect(w.covers(SAFE, 1_002n)).toBe(true)
    entries.push(log(1_004n, USDC, [TRANSFER_TOPIC, pad(OTHER), pad(SAFE)]))
    head = 1_005n
    await tail.tick()
    expect(moved).toEqual(['acc'])
    expect(w.covers(SAFE, 1_003n)).toBe(false)
    expect(w.covers(SAFE, 1_005n)).toBe(true)
    expect(FUNDING_TAIL_MS).toBe(300_000)
  })
})
