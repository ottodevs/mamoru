import { describe, expect, test } from 'bun:test'
import { PEER_ENGINE_HELD_MS, PEER_ENGINE_OVERDUE_MS, PeerExposure, engineWireOf, peerEngineView, type EngineWire } from '../src/exposure.ts'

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
  test('absurd clock figures drop the engine part, never throw', () => {
    for (const bad of [{ ...engine(), ageMs: -1 }, { ...engine(), ageMs: 'x' }, { ...engine(), ageMs: 1e20 }, { ...engine(), ageMs: 8 * 86_400_000 }, { ...engine(), dueInMs: 'soon' }, { ...engine(), dueInMs: -1e20 }, { ...engine(), dueInMs: 8 * 86_400_000 }]) expect(engineWireOf(bad)).toBeUndefined()
    expect(engineWireOf({ ...engine(), ageMs: 7 * 86_400_000 })).toBeDefined()
  })
  test('a malformed wait is skipped alone; a malformed savings figure or minimum is left out alone', () => {
    const good = { bucket: 'b', pool: null, code: 'DECIDE_WAIT_GAS', amountUsdc: '5' }
    const w = engineWireOf({ ...engine(), waiting: [{ bucket: 'b', pool: null, code: 'X', amountUsdc: '-1' }, good, { bucket: 'b', pool: undefined, code: 'X', amountUsdc: '1' }, { ...good, code: 'bad code!' }], savingsWait: { pendingUsdc: 'x', floorUsdc: '1' }, vaultMinUsdc: '1.5' })!
    expect(w.waiting).toEqual([good])
    expect(w.savingsWait).toBeUndefined()
    expect(w.vaultMinUsdc).toBeUndefined()
    const kept = engineWireOf({ ...engine(), waiting: 'nope', savingsWait: { pendingUsdc: '1', floorUsdc: '2' }, vaultMinUsdc: '7' })!
    expect(kept.waiting).toBeUndefined()
    expect(kept.savingsWait).toEqual({ pendingUsdc: '1', floorUsdc: '2' })
    // A wait that was skipped (or a list that was cut) would leave its money to read as under the minimum: no minimum then.
    expect(kept.vaultMinUsdc).toBeUndefined()
    expect(engineWireOf({ ...engine(), vaultMinUsdc: '7' })!.vaultMinUsdc).toBe('7')
    expect(engineWireOf({ ...engine(), waiting: [good, { ...good, code: 'bad code!' }], vaultMinUsdc: '7' })!.vaultMinUsdc).toBeUndefined()
  })
  test('at most 20 good waits are kept', () => {
    const many = Array.from({ length: 30 }, (_, i) => ({ bucket: 'b', pool: null, code: 'X', amountUsdc: String(i) }))
    const cutWire = engineWireOf({ ...engine(), waiting: many, vaultMinUsdc: '7' })!
    expect(cutWire.waiting).toHaveLength(20)
    expect(cutWire.vaultMinUsdc).toBeUndefined()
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
  test('never quoted for more than two minutes after the last good answer, whatever the peer said', () => {
    expect(peerEngineView(held(engine({ dueInMs: 30 * 60_000 })), 1_000_000 + PEER_ENGINE_HELD_MS)).toBeDefined()
    expect(peerEngineView(held(engine({ dueInMs: 30 * 60_000 })), 1_000_000 + PEER_ENGINE_HELD_MS + 1)).toBeUndefined()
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
    let failing = false
    const fetchFn = (async () => {
      calls += 1
      if (failing) return new Response('no', { status: 503 })
      return new Response(JSON.stringify(answer(next)), { status: 200, headers: { 'content-type': 'application/json' } })
    }) as unknown as typeof fetch
    const peers = new PeerExposure([{ chainId: 143, url: 'http://peer.invalid' }], 'secret', fetchFn, () => now)
    return { peers, calls: () => calls, setNext: (e: unknown) => (next = e), advance: (ms: number) => (now += ms), fail: () => (failing = true) }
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
  test('a failed read clears nothing at once and the reason is not kept for half an hour', async () => {
    const t = build(engine({ dueInMs: 30 * 60_000 }))
    await t.peers.read(SAFE, 0)
    t.fail()
    expect((await t.peers.read(SAFE, 0)).ok).toBe(false)
    expect(t.peers.engineOf(143, SAFE)).toBeDefined()
    t.advance(PEER_ENGINE_HELD_MS + 1)
    expect(t.peers.engineOf(143, SAFE)).toBeUndefined()
  })
  test('of two reads in flight the one that started later wins, whichever ends last', async () => {
    let now = 1_000_000
    const gates: ((r: Response) => void)[] = []
    const bodies = [answer(engine({ vaultMinUsdc: '111' })), answer(engine({ vaultMinUsdc: '222' }))]
    let n = 0
    const fetchFn = ((): Promise<Response> => {
      const body = bodies[n++]!
      return new Promise<Response>((res) => gates.push(() => res(new Response(JSON.stringify(body), { status: 200 }))))
    }) as unknown as typeof fetch
    const peers = new PeerExposure([{ chainId: 143, url: 'http://peer.invalid' }], 'secret', fetchFn, () => now)
    // Two reads that do not share a call (different covers in production): the private one-peer read, twice.
    const one = (peers as unknown as { readOne: (p: unknown, a: string, c: undefined) => Promise<unknown> }).readOne.bind(peers)
    const peer = { chainId: 143, url: 'http://peer.invalid' }
    const a = one(peer, SAFE, undefined)
    now += 100
    const b = one(peer, SAFE, undefined)
    await Promise.resolve()
    await new Promise((r) => setTimeout(r, 5))
    gates[1]!(new Response())
    await b
    gates[0]!(new Response())
    await a
    expect(peers.engineOf(143, SAFE)?.vaultMinUsdc).toBe('222')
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
