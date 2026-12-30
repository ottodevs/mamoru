import { describe, expect, test } from 'bun:test'
import { PEER_ENGINE_OVERDUE_MS, PeerExposure, engineWireOf, peerEngineView, type EngineWire } from '../src/exposure.ts'

// otto/mamoru#659: the reason a peer's engine gives for the idle money of its chain, for the screen only.
const SAFE = '0x5a7e000000000000000000000000000000000021'
const U = 1_000_000n
const engine = (over: Partial<EngineWire> = {}): EngineWire => ({ ageMs: 5_000, dueInMs: 15_000, waiting: [{ bucket: 'b', pool: 'pool:WMON/USDC/3000', code: 'DECIDE_WAIT_GAS', amountUsdc: (3n * U).toString() }], vaultMinUsdc: U.toString(), ...over })

describe('engineWireOf', () => {
  test('a good answer is kept as it is; an absent one is none', () => {
    expect(engineWireOf(engine())).toEqual(engine())
    expect(engineWireOf(undefined)).toBeUndefined()
    expect(engineWireOf(null)).toBeUndefined()
  })
  test('anything malformed is dropped whole, never thrown', () => {
    for (const bad of [
      { ...engine(), ageMs: -1 },
      { ...engine(), ageMs: 'x' },
      { ...engine(), dueInMs: 'soon' },
      { ...engine(), waiting: [{ bucket: 'b', pool: null, code: 'X', amountUsdc: '-1' }] },
      { ...engine(), waiting: [{ bucket: 'b', pool: null, code: 'bad code!', amountUsdc: '1' }] },
      { ...engine(), waiting: Array.from({ length: 21 }, () => ({ bucket: 'b', pool: null, code: 'X', amountUsdc: '1' })) },
      { ...engine(), savingsWait: { pendingUsdc: 'x', floorUsdc: '1' } },
      { ...engine(), vaultMinUsdc: '1.5' },
    ]) expect(engineWireOf(bad)).toBeUndefined()
  })
})

describe('peerEngineView: told as current only while the peer reviews', () => {
  const held = (wire: EngineWire) => ({ at: 1_000_000, wire })
  test('a review not yet due, or due a minute ago at most, is current; asOf is its time', () => {
    const v = peerEngineView(held(engine({ ageMs: 5_000, dueInMs: 15_000 })), 1_010_000)!
    expect(v.asOf).toBe(new Date(1_010_000 - 15_000).toISOString())
    expect(v.waiting).toHaveLength(1)
    expect(v.vaultMinUsdc).toBe('1000000')
    expect(peerEngineView(held(engine({ dueInMs: 15_000 })), 1_000_000 + 15_000 + PEER_ENGINE_OVERDUE_MS)).toBeDefined()
  })
  test('more than a minute overdue, or none scheduled: no reason', () => {
    expect(peerEngineView(held(engine({ dueInMs: 15_000 })), 1_000_000 + 15_000 + PEER_ENGINE_OVERDUE_MS + 1)).toBeUndefined()
    expect(peerEngineView(held(engine({ dueInMs: null })), 1_000_000)).toBeUndefined()
  })
  test('the view carries neither the clocks nor anything to decide on', () => {
    expect(Object.keys(peerEngineView(held(engine()), 1_000_000)!).sort()).toEqual(['asOf', 'vaultMinUsdc', 'waiting'])
  })
})

describe('PeerExposure keeps the engine apart, and asks for nothing more', () => {
  const answer = (e: unknown): Record<string, unknown> => ({ chainId: 143, address: SAFE, block: '7', idleUsdc: '5000000', placedUsdc: '0', active: true, ...(e !== undefined ? { engine: e } : {}) })
  function build(first: unknown) {
    let now = 1_000_000
    let next: unknown = first
    let calls = 0
    const fetchFn = (async () => {
      calls += 1
      return new Response(JSON.stringify(answer(next)), { status: 200, headers: { 'content-type': 'application/json' } })
    }) as unknown as typeof fetch
    const peers = new PeerExposure([{ chainId: 143, url: 'http://peer.invalid' }], 'secret', fetchFn, () => now)
    return { peers, calls: () => calls, setNext: (e: unknown) => (next = e), advance: (ms: number) => (now += ms) }
  }

  test('one read gives the totals and the engine; engineOf is a memory read, never a call', async () => {
    const t = build(engine())
    const read = await t.peers.read(SAFE, 30_000)
    expect(read.ok).toBe(true)
    expect(t.calls()).toBe(1)
    expect(t.peers.engineOf(143, SAFE)?.waiting?.[0]?.code).toBe('DECIDE_WAIT_GAS')
    expect(t.peers.engineOf(143, SAFE.toUpperCase().replace('0X', '0x'))).toBeDefined()
    expect(t.peers.engineOf(1, SAFE)).toBeUndefined()
    expect(t.calls()).toBe(1)
  })
  test('with time and no new answer, it goes quiet once the peer is a minute overdue', async () => {
    const t = build(engine({ dueInMs: 15_000 }))
    await t.peers.read(SAFE, 30_000)
    t.advance(15_000 + PEER_ENGINE_OVERDUE_MS)
    expect(t.peers.engineOf(143, SAFE)).toBeDefined()
    t.advance(1_000)
    expect(t.peers.engineOf(143, SAFE)).toBeUndefined()
  })
  test('an answer with no engine (older peer) or a malformed one clears it and the read stands', async () => {
    const t = build(engine())
    await t.peers.read(SAFE, 0)
    t.setNext(undefined)
    expect((await t.peers.read(SAFE, 0)).ok).toBe(true)
    expect(t.peers.engineOf(143, SAFE)).toBeUndefined()
    t.setNext(engine())
    await t.peers.read(SAFE, 0)
    expect(t.peers.engineOf(143, SAFE)).toBeDefined()
    t.setNext({ ageMs: 'x' })
    expect((await t.peers.read(SAFE, 0)).ok).toBe(true)
    expect(t.peers.engineOf(143, SAFE)).toBeUndefined()
  })
})
