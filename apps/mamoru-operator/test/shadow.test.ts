// otto/mamoru#523: a shadow operator sends nothing. Each way out is closed on its own (the relayers, the L1 bundler
// client, every RPC proxy, the peer client, the HTTP routes that act), the loops that would act return at once, and
// the boot refuses a live state dir, a link into one, a live port or a public address.
import { afterAll, describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { PublicClient } from 'viem'
import type { AccountContext } from '@mamoru/domain'
import { assertShadowRelayers } from '../src/boot.ts'
import { L1Bundler } from '../src/paymaster.ts'
import { Operator } from '../src/operator.ts'
import { Relayer } from '../src/relayer.ts'
import { RemotePeer } from '../src/remote-peer.ts'
import { startRpcProxy } from '../src/rpc-proxy.ts'
import { operatorSignature, startServer } from '../src/server.ts'
import { LIVE_PORTS, LiveStateFollower, liveStateDirs, liveStateFileOf, muteAlerts, SHADOW_REFUSAL, shadowBootRefusal, shadowFromEnv, shadowRefuses, shadowSwitches } from '../src/shadow.ts'
import { StateStore } from '../src/state.ts'

const KEY = `0x${'11'.repeat(32)}` as const
const TO = '0x00000000000000000000000000000000000000aa'

/** A client whose every call fails the test: a refused send must not even read. */
const untouchable = new Proxy({}, { get: (_t, p) => () => Promise.reject(new Error(`client.${String(p)} was called`)) }) as PublicClient

describe('MAMORU_OPERATOR_SHADOW', () => {
  test('1 is a shadow; unset, empty and 0 are not; anything else refuses the boot', () => {
    expect(shadowFromEnv('1')).toBe(true)
    for (const v of [undefined, '', '0']) expect(shadowFromEnv(v)).toBe(false)
    for (const v of ['true', 'yes', '2', ' 1']) expect(() => shadowFromEnv(v)).toThrow('refusing to boot')
  })

  test('send and sign methods are refused, reads are not', () => {
    for (const m of ['eth_sendRawTransaction', 'eth_sendTransaction', 'eth_sendUserOperation', 'eth_sendRawTransactionConditional', 'eth_sendRawTransactionSync', 'eth_sendBundle', 'eth_sendPrivateTransaction', 'eth_signTransaction', 'eth_sign', 'personal_sign', 'wallet_sendCalls', 'mev_sendBundle', 'flashbots_sendBundle', 'eth_submitWork', undefined, 7]) expect(shadowRefuses(m)).toBe(true)
    for (const m of ['eth_call', 'eth_getLogs', 'eth_blockNumber', 'eth_estimateGas', 'eth_getTransactionReceipt', 'eth_estimateUserOperationGas', 'eth_getUserOperationReceipt', 'eth_simulateV1']) expect(shadowRefuses(m)).toBe(false)
  })
})

describe('the relayer refuses every send before any read', () => {
  const relayer = new Relayer(KEY, untouchable, 'http://127.0.0.1:1', 8453, SHADOW_REFUSAL)
  test('send', async () => {
    await expect(relayer.send({ to: TO, value: 1n })).rejects.toThrow(SHADOW_REFUSAL)
  })
  test('cancel', async () => {
    await expect(relayer.cancel(3, { maxFeePerGas: 1n, maxPriorityFeePerGas: 1n })).rejects.toThrow(SHADOW_REFUSAL)
  })
  test('boot asserts every relayer carries the refusal', () => {
    expect(() => assertShadowRelayers([relayer, { refusal: SHADOW_REFUSAL }])).not.toThrow()
    expect(() => assertShadowRelayers([relayer, { refusal: null }])).toThrow('1 of 2 relayer(s) without the shadow refusal')
    // A chain refusal (off Base) is not the shadow's: a shadow on Monad with writes still needs its own.
    expect(() => assertShadowRelayers([{ refusal: 'read only' }])).toThrow('refusing to boot a shadow operator')
  })
})

describe('the L1 bundler client refuses eth_sendUserOperation', () => {
  test('nothing reaches the bundler; reads still go', async () => {
    const asked: string[] = []
    const fetcher = (async (_url: string, init: RequestInit) => {
      const body = JSON.parse(String(init.body)) as { id: number; method: string }
      asked.push(body.method)
      return Response.json({ jsonrpc: '2.0', id: body.id, result: null })
    }) as unknown as typeof fetch
    const b = new L1Bundler('http://127.0.0.1:1', fetcher, 1_000, SHADOW_REFUSAL)
    await expect(b.send({} as never)).rejects.toThrow(SHADOW_REFUSAL)
    expect(await b.receipt(`0x${'22'.repeat(32)}`)).toBeNull()
    expect(asked).toEqual(['eth_getUserOperationReceipt'])
  })
})

describe('an RPC proxy of a shadow', () => {
  const asked: string[] = []
  const upstream = async (_url: string, init: RequestInit) => {
    const body = JSON.parse(String(init.body)) as { id: number; method: string } | { id: number; method: string }[]
    for (const b of [body].flat()) asked.push(b.method)
    const one = (b: { id: number; method: string }) => ({ jsonrpc: '2.0', id: b.id, result: b.method === 'eth_chainId' ? '0x2105' : '0x10' })
    return Response.json(Array.isArray(body) ? body.map(one) : one(body))
  }
  const proxy = startRpcProxy('https://base.example', { fetch: upstream, logRanges: {}, shadow: true })
  afterAll(() => proxy.stop())
  const ask = async (payload: unknown) => (await fetch(proxy.url, { method: 'POST', body: JSON.stringify(payload) })).json() as Promise<any>

  test('refuses every write method with an error; no provider is asked', async () => {
    for (const method of ['eth_sendRawTransaction', 'eth_sendTransaction', 'eth_sendUserOperation', 'eth_sendRawTransactionConditional']) {
      const r = await ask({ jsonrpc: '2.0', id: 9, method, params: ['0x00'] })
      expect(r.error).toEqual({ code: -32003, message: SHADOW_REFUSAL })
      expect(r.id).toBe(9)
    }
    expect(asked.filter((m) => m.startsWith('eth_send'))).toEqual([])
  })

  test('in a batch too, while the reads beside it are answered', async () => {
    const r = await ask([
      { jsonrpc: '2.0', id: 1, method: 'eth_blockNumber', params: [] },
      { jsonrpc: '2.0', id: 2, method: 'eth_sendRawTransaction', params: ['0x00'] },
    ])
    expect(r[0].result).toBeDefined()
    expect(r[1].error.message).toBe(SHADOW_REFUSAL)
    expect(asked).toContain('eth_blockNumber')
    expect(asked.filter((m) => m.startsWith('eth_send'))).toEqual([])
  })
})

describe('the peer client of a shadow', () => {
  test('a POST to another operator never leaves', async () => {
    const peer = new RemotePeer(143, 'http://127.0.0.1:1', 'secret', () => Promise.reject(new Error(SHADOW_REFUSAL)))
    peer.guard = async () => null
    await expect(peer.provision({ accountKey: 'a', chainId: 143, address: TO } as unknown as AccountContext)).rejects.toThrow(SHADOW_REFUSAL)
  })
})

describe('the HTTP server of a shadow answers reads only', () => {
  const SECRET = 'test-secret'
  const ctx = { accountKey: 'acc-1', chainId: 8453, address: '0x1111111111111111111111111111111111111111', owners: [], passkey: { credentialId: 'c', x: '0x1', y: '0x2' } }
  const header = Buffer.from(JSON.stringify(ctx)).toString('base64url')
  const calls: string[] = []
  const op = { funding: async () => (calls.push('funding'), { ok: true }), submit: async () => (calls.push('submit'), {}), prepareActivate: async () => (calls.push('prepare'), {}) } as unknown as Operator
  const server = startServer(op, { secret: SECRET, hostname: '127.0.0.1', port: 0, rpcMetrics: {} as never, gitSha: 'abc', bootedAt: Date.now(), shadow: true })
  afterAll(() => server.stop(true))
  const signed = (method: string, path: string, body = '') => {
    const ts = Math.floor(Date.now() / 1000).toString()
    return fetch(`http://127.0.0.1:${server.port}${path}`, { method, body: method === 'GET' ? undefined : body, headers: { 'x-mamoru-account': header, 'x-mamoru-ts': ts, 'x-mamoru-sig': operatorSignature(SECRET, method, path, header, body, ts) } })
  }
  test('a signed submit or prepare is refused 403 SHADOW and never reaches the operator', async () => {
    for (const path of ['/api/accounts/acc-1/activate', '/api/accounts/acc-1/activate/prepare', '/api/accounts/acc-1/provision']) {
      const res = await signed('POST', path, '{}')
      expect(res.status).toBe(403)
      expect(((await res.json()) as { code: string }).code).toBe('SHADOW')
    }
    expect(calls).toEqual([])
  })
  test('a signed read is served', async () => {
    const res = await signed('GET', '/api/accounts/acc-1/funding')
    expect(res.status).toBe(200)
    expect(calls).toEqual(['funding'])
  })
})

describe('the loops of a shadow operator', () => {
  /** An operator reached through the prototype (like relayer-short.test.ts): any store, relayer or peer use throws. */
  function shadowOperator() {
    const touched: string[] = []
    const trap = (name: string) => new Proxy({}, { get: (_t, p) => (touched.push(`${name}.${String(p)}`), () => { throw new Error(`${name}.${String(p)}`) }) })
    const started: string[] = []
    const active = { accountKey: 'k1', active: true, trusted: true, admittedTokenIds: [], ops: [{ opId: 'own-1', state: 'submitted', updatedAt: new Date().toISOString() }], armed: { opId: 'own-1' } }
    const op = Object.assign(Object.create(Operator.prototype), {
      cfg: { chainId: 8453, registry: { chainId: 8453 }, shadow: true, reviewMs: 20_000, returnHome: trap('returnHome'), remotePeers: { 143: trap('peer') } },
      relayer: trap('relayer'),
      store: { state: { accounts: { k1: active } }, save: () => touched.push('store.save') },
      startLoop: (acc: { accountKey: string }) => started.push(acc.accountKey),
      reconcileSoon: () => touched.push('reconcileSoon'),
      scanRevertedExposure: async () => (touched.push('scanRevertedExposure'), 0),
    }) as Operator
    return { op, touched, started, active }
  }

  test('resume starts the engine loops and nothing else: no armed approval, owner op or reconciliation is touched', () => {
    const { op, touched, started, active } = shadowOperator()
    op.resume()
    expect(started).toEqual(['k1'])
    expect(touched).toEqual([])
    expect(active.ops[0]!.state).toBe('submitted')
    expect(active.armed).toEqual({ opId: 'own-1' })
    expect((op as unknown as { armTimer: unknown }).armTimer ?? null).toBeNull()
  })

  test('the minute ticks that send or ask a peer to act return at once', async () => {
    const { op, touched } = shadowOperator()
    await op.tickRemotes()
    await op.tickOneAuth()
    await op.tickReleases()
    await op.tickReturns()
    const inner = op as unknown as { refillReserve(a: unknown, o: unknown): Promise<void>; askReturn(a: unknown, n: bigint, v: bigint, at: number): Promise<void>; watchArmed(): Promise<void>; reconcileSoon(a: unknown): void }
    await inner.refillReserve({ accountKey: 'k1', active: true }, {})
    await inner.askReturn({ accountKey: 'k1', active: true }, 1n, 1n, 0)
    await inner.watchArmed()
    expect(touched).toEqual([])
  })
})

describe('a shadow refuses to boot on live state or a live port', () => {
  const root = mkdtempSync(join(tmpdir(), 'shadow-boot-'))
  afterAll(() => rmSync(root, { recursive: true, force: true }))
  const live = join(root, 'live')
  mkdirSync(live)
  writeFileSync(join(live, 'accounts.json'), '{}')
  const shadowRoot = join(root, 'mamoru-operator-shadow')
  const ok = join(shadowRoot, `mamoru-operator-${'a'.repeat(12)}`)
  mkdirSync(ok, { recursive: true })
  writeFileSync(join(ok, 'accounts.json'), '{}')
  type Over = { port?: number; hostname?: string; explicitStateDir?: string | undefined; env?: Record<string, string | undefined> }
  const at = (stateDir: string, over: Over = {}) =>
    shadowBootRefusal({ stateDir, port: over.port ?? 8797, hostname: over.hostname ?? '127.0.0.1', liveStateDirs: [live], explicitStateDir: 'explicitStateDir' in over ? over.explicitStateDir : stateDir, shadowRoot, env: over.env ?? { MAMORU_LIVE: '0', MAMORU_CHAIN_WRITES: '' } })

  test('a copy of its own under the shadow root, on a shadow port, on loopback, its switches off: allowed', () => {
    expect(at(ok)).toBeNull()
  })
  test('the live state dir itself, a dir inside it, or one that holds it', () => {
    expect(at(live)).toContain('overlaps the live state dir')
    mkdirSync(join(live, 'sub'), { recursive: true })
    expect(at(join(live, 'sub'))).toContain('overlaps the live state dir')
    expect(at(root)).toContain('overlaps the live state dir')
  })
  test('a symlink to the live dir, or a symlink inside its own dir', () => {
    const link = join(shadowRoot, 'link')
    symlinkSync(live, link)
    expect(at(link)).toContain('is a symlink')
    const sneaky = join(shadowRoot, `mamoru-operator-${'b'.repeat(12)}`)
    mkdirSync(sneaky)
    symlinkSync(join(live, 'accounts.json'), join(sneaky, 'accounts.json'))
    expect(at(sneaky)).toContain('holds a symlink')
  })
  test('a missing state dir (a shadow runs on a copy)', () => {
    expect(at(join(shadowRoot, 'nope'))).toContain('does not exist')
  })
  test('review of #482: no default dir, nothing outside the shadow root, no relayer key of the live one', () => {
    expect(at(ok, { explicitStateDir: undefined })).toContain('MAMORU_OPERATOR_STATE_DIR is not set')
    expect(at(ok, { explicitStateDir: join(shadowRoot, 'other') })).toContain('MAMORU_OPERATOR_STATE_DIR is not set')
    const elsewhere = join(root, 'elsewhere')
    mkdirSync(elsewhere)
    expect(at(elsewhere)).toContain('is not under')
    const keyed = join(shadowRoot, `mamoru-operator-${'c'.repeat(12)}`)
    mkdirSync(keyed)
    writeFileSync(join(keyed, 'relayer.key'), `0x${'11'.repeat(32)}`)
    expect(at(keyed)).toContain('holds relayer.key')
  })
  test('review of #482: its own write switches off (MAMORU_LIVE=0, no chain opt-in)', () => {
    expect(at(ok, { env: { MAMORU_LIVE: '1' } })).toContain('MAMORU_LIVE=1')
    expect(at(ok, { env: {} })).toContain('MAMORU_LIVE=(unset)')
    expect(at(ok, { env: { MAMORU_LIVE: '0', MAMORU_CHAIN_WRITES: '143' } })).toContain('MAMORU_CHAIN_WRITES=143')
    expect(shadowSwitches({ MAMORU_LIVE: '0', MAMORU_SHADOW_LIVE: '1', MAMORU_SHADOW_CHAIN_WRITES: '143' })).toEqual({ MAMORU_LIVE: '1', MAMORU_CHAIN_WRITES: '143' })
  })
  test('a live port, or an address other than loopback', () => {
    for (const port of LIVE_PORTS) expect(at(ok, { port })).toContain('live operator')
    expect(at(ok, { hostname: '0.0.0.0' })).toContain('127.0.0.1 only')
  })
  test('the live dirs are both defaults and the one the runner names', () => {
    expect(liveStateDirs({ MAMORU_OPERATOR_LIVE_STATE_DIR: '/x/live' }, '/h')).toEqual(['/h/.local/state/mamoru-operator', '/h/.local/state/mamoru-operator-monad', '/x/live'])
  })
})

test('[alert] lines of a shadow say [shadow-alert]', () => {
  const lines: unknown[][] = []
  const c = { log: (...a: unknown[]) => lines.push(a), error: (...a: unknown[]) => lines.push(a), warn: (...a: unknown[]) => lines.push(a) }
  muteAlerts(c)
  c.error('[alert] peer down')
  c.log('[alert]', 'x', 3)
  expect(lines).toEqual([['[shadow-alert] peer down'], ['[shadow-alert]', 'x', 3]])
})

test('the relayer balance a shadow reads is the live relayer address it was given', async () => {
  const asked: string[] = []
  const op = Object.assign(Object.create(Operator.prototype), {
    cfg: { relayerReadAddress: '0x00000000000000000000000000000000000000bb' },
    relayer: { address: '0x00000000000000000000000000000000000000cc' },
    relayerBalanceCache: null,
    client: { getBalance: async ({ address }: { address: string }) => (asked.push(address), 5n) },
  }) as Operator
  expect((await op.relayerBalance()).wei).toBe('5')
  expect(asked).toEqual(['0x00000000000000000000000000000000000000bb'])
})

describe('a shadow follows the live state file (boot v3)', () => {
  const base = mkdtempSync(join(tmpdir(), 'shadow-follow-'))
  afterAll(() => rmSync(base, { recursive: true, force: true }))
  const live = join(base, 'live')
  const own = join(base, 'own')
  mkdirSync(live)
  const liveFile = join(live, 'accounts.json')
  // As the live operator writes it: a new file renamed over the old one.
  const writeLive = (state: unknown) => {
    writeFileSync(`${liveFile}.tmp`, JSON.stringify(state))
    renameSync(`${liveFile}.tmp`, liveFile)
  }

  test('takes the live state on every tick', () => {
    writeLive({ accounts: { a: { accountKey: 'a', n: 1 } } })
    const store = new StateStore(own)
    const f = new LiveStateFollower(store, liveFile, undefined, () => new Date('2026-12-04T10:00:00Z'))
    expect(f.tick()).toBe(true)
    expect(store.state.accounts.a).toEqual({ accountKey: 'a', n: 1 } as never)
    writeLive({ accounts: { a: { accountKey: 'a', n: 2 }, b: { accountKey: 'b' } } })
    expect(f.tick()).toBe(true)
    expect(Object.keys(store.state.accounts)).toEqual(['a', 'b'])
    expect(f.stats).toEqual({ reloads: 2, failures: 0, parseFailures: 0, longestGapMs: 0, failingNow: 0, lastAt: '2026-12-04T10:00:00.000Z', lastError: null })
  })

  test('what the shadow wrote into its state, saved or not, lasts one tick: a review written back over a newer take is undone', () => {
    writeLive({ accounts: { a: { accountKey: 'a', ops: ['live-op'] } } })
    const store = new StateStore(own)
    const f = new LiveStateFollower(store, liveFile)
    f.tick()
    // A review that read the account before the take writes it back after its awaits, without the live op.
    store.state.accounts.a = { accountKey: 'a', ops: [] } as never
    expect(f.tick()).toBe(true)
    expect(store.state.accounts.a).toEqual({ accountKey: 'a', ops: ['live-op'] } as never)
    ;(store.state.accounts.a as unknown as { ops: string[] }).ops.push('refused-by-shadow')
    store.save()
    f.tick()
    expect(store.state.accounts.a).toEqual({ accountKey: 'a', ops: ['live-op'] } as never)
  })

  test('bigints come back as bigints', () => {
    writeLive({ accounts: { a: { accountKey: 'a', held: { $big: '123' } } } })
    const store = new StateStore(own)
    new LiveStateFollower(store, liveFile).tick()
    expect((store.state.accounts.a as unknown as { held: bigint }).held).toBe(123n)
  })

  test('a live file it cannot read or parse keeps the state it has; failingNow counts the reads in a row', () => {
    writeLive({ accounts: { a: { accountKey: 'a' } } })
    const store = new StateStore(own)
    const f = new LiveStateFollower(store, liveFile)
    f.tick()
    writeFileSync(liveFile, '{"accounts": {')
    expect(f.tick()).toBe(false)
    writeFileSync(liveFile, '[]')
    expect(f.tick()).toBe(false)
    rmSync(liveFile)
    expect(f.tick()).toBe(false)
    expect(store.state.accounts.a).toBeDefined()
    // Two parse failures (the build could not load what it read), one read failure (the file was gone).
    expect(f.stats).toMatchObject({ failures: 3, parseFailures: 2, failingNow: 3 })
    writeLive({ accounts: {} })
    expect(f.tick()).toBe(true)
    expect(f.stats).toMatchObject({ failures: 3, failingNow: 0 })
  })

  test('longestGapMs is the longest time between two good takes', () => {
    let t = Date.parse('2026-12-04T10:00:00Z')
    let fail = false
    const f = new LiveStateFollower({ state: { accounts: {} } }, liveFile, () => {
      if (fail) throw new Error('EACCES')
      return '{"accounts":{}}'
    }, () => new Date(t))
    f.tick()
    t += 5_000
    f.tick()
    fail = true
    for (let i = 0; i < 6; i++) (t += 5_000), f.tick()
    fail = false
    t += 5_000
    f.tick()
    expect(f.stats).toMatchObject({ longestGapMs: 35_000, failures: 6, parseFailures: 0, failingNow: 0 })
  })

  test('failures from the very start are a gap too, counted from when the follower was made', () => {
    let t = Date.parse('2026-12-04T10:00:00Z')
    let fail = true
    const f = new LiveStateFollower({ state: { accounts: {} } }, liveFile, () => {
      if (fail) throw new Error('EACCES')
      return '{"accounts":{}}'
    }, () => new Date(t))
    for (let i = 0; i < 300; i++) (t += 5_000), f.tick()
    fail = false
    t += 5_000
    f.tick()
    expect(f.stats.longestGapMs).toBeGreaterThanOrEqual(300 * 5_000)
  })

  test('it only reads the live file', () => {
    const calls: string[] = []
    const f = new LiveStateFollower({ state: { accounts: {} } }, liveFile, (q) => (calls.push(q), '{"accounts":{}}'))
    f.tick()
    f.tick()
    expect(calls).toEqual([liveFile, liveFile])
  })

  test('the live file is the one the runner names; unset, or the shadow dir itself, refuses the boot', () => {
    expect(liveStateFileOf({ MAMORU_OPERATOR_LIVE_STATE_DIR: live }, own)).toBe(liveFile)
    expect(liveStateFileOf({}, own)).toEqual([expect.stringContaining('not set')])
    expect(liveStateFileOf({ MAMORU_OPERATOR_LIVE_STATE_DIR: own }, own)).toEqual([expect.stringContaining("shadow's own")])
  })
})
