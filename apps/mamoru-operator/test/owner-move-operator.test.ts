import { describe, expect, spyOn, test } from 'bun:test'
import { getAddress, type Hex } from 'viem'
import { privateKeyToAccount } from 'viem/accounts'
import type { AccountContext, Address } from '@mamoru/domain'
import { address, baseRegistry, monadRegistry, type Registry } from '@mamoru/registry'
import { ONE_AUTH_V4, type OneAuthV4Deployment } from '@mamoru/policy'
import { baseKeyOf, ownerSetRemoteAccountKey } from '@mamoru/account/remote'
import { v4StoredGrant } from '../src/one-auth.ts'
import type { Operator, OperatorConfig } from '../src/operator.ts'
import type { AccountState } from '../src/state.ts'
import { ctx, world } from './owner-world.ts'

// otto/mamoru#508: the Base operator moves a V4 home's Monad remote to the home's new owner set (a backup owner added on
// Base): it holds the account's bridges, brings the old remote's funds home, registers the remote for the new owners,
// has the Monad operator create and run it, and records the owner set only once Base's V4 holds that remote ready.

const D: OneAuthV4Deployment = { table: '0x00000000000000000000000000000000000000a1', policy: '0x00000000000000000000000000000000000000a2', gasPolicy: '0x00000000000000000000000000000000000000a3', migrationCheck: '0x00000000000000000000000000000000000000a4' }
const KEY = `0x${'5'.repeat(64)}` as Hex
const SK = privateKeyToAccount(KEY).address
const pinned = (r: Registry): Registry => {
  const names = ['MamoruV4Table', 'MamoruActionPolicyV4', 'MamoruGasPolicyV2', 'MamoruMigrationCheck'] as const
  const at = [D.table, D.policy, D.gasPolicy, D.migrationCheck]
  return { ...r, undeployed: [], entries: [...r.entries.filter((e) => !(names as readonly string[]).includes(e.name)), ...names.map((name, i) => ({ name, kind: 'smart-sessions-policy', role: 'test', address: at[i]!, codeHash: null }) as never)] }
}
const SIGNER = address('SafeWebAuthnSharedSigner', baseRegistry)
const B = getAddress(`0x${'b'.repeat(40)}`) as Address
const CAP = 170_000_000n

type Priv = {
  client: { readContract: (a: { functionName: string; args?: readonly unknown[] }) => Promise<unknown> }
  tickOneAuth(): Promise<void>
  tickReturns(): Promise<void>
  sendV4SessionOp(a: AccountState, intents: { kind: string; domain?: number; sessionKey?: Address }[]): Promise<Hex | null>
  stepRemoteReady(a: AccountState, c: AccountContext, p: unknown): Promise<void>
  v4RemoteTarget(a: AccountState, k: Address, c: bigint, owners?: readonly Address[]): { address: Address; ownersHash: Hex } | null
  remoteOf(a: AccountState): { remote?: (block: bigint) => Promise<{ value: bigint; ready?: boolean; inFlight?: bigint }> }
  ownerMoveFromContext(a: AccountState): AccountContext | null
  startLoop(a: AccountState): void
  registeredAt: Map<string, number>
}
const priv = (op: Operator) => op as unknown as Priv

function setup() {
  const provisioned: AccountContext[] = []
  const peer = {
    key: async () => SK,
    provision: async (c: AccountContext) => (provisioned.push(c), { state: 'active' as const, address: c.address }),
    announce: async () => ({ state: 'pending' as const, code: 'ANNOUNCE_SENT' }),
    release: async () => ({ state: 'none' as const }),
    releaseStatus: async () => ({ state: 'none' as const }),
  }
  const requests: { key: string; home: Address; remote: AccountContext; amount: bigint }[] = []
  let busy = false
  const returnHome = {
    busy: () => busy,
    request: async (key: string, home: Address, remote: AccountContext, _p: unknown, amount: bigint) => (requests.push({ key, home, remote, amount }), (busy = true), { id: 'ret-1' }),
    tick: async (peerOf: (k: string) => unknown) => void tickedWith.push(peerOf('k')),
    inFlight: () => 0n,
    floor: () => 0n,
    open: () => undefined,
    lastClosedAt: () => 0,
    capUsdc: () => ({ usdc: 0n, ids: [] }),
    returns: () => [],
    holds: () => false,
    noteReported: () => {},
  }
  const tickedWith: unknown[] = []
  const sleeve = { value: 50_000_000n, inFlight: 0n }
  const reads: string[] = []
  const bridgeMonad = { remote: async (_k: string, safe: Address) => (reads.push(safe), { value: sleeve.value + sleeve.inFlight, inFlight: sleeve.inFlight, ready: true }) }
  const w = world(0n, { oneAuth: D, opsFlags: () => ({}), opsScopedFlags: () => ({ one_auth_v4: ['k'] }), remoteRegistry: () => pinned(monadRegistry), remotePeers: { 143: peer }, returnHome: returnHome as unknown as OperatorConfig['returnHome'], bridgeMonad: bridgeMonad as unknown as OperatorConfig['bridgeMonad'] })
  const g = v4StoredGrant({ account: ctx.address, chainId: 8453, sessionKey: SK, permissionId: `0x${'ee'.repeat(32)}`, salt: `0x${'00'.repeat(32)}`, deployment: D, registry: baseRegistry })
  const acc = { accountKey: 'k', ctx, active: true, trusted: true, policyId: ONE_AUTH_V4, sessionKey: KEY, grants: [{ name: 'one-auth-v4', grant: g, permissionId: `0x${'ee'.repeat(32)}`, remote: null }], ops: [{ opId: 'own-1-migrate-v4', kind: 'migrate-v4', state: 'confirmed', updatedAt: '', migrateStep: 0 }], revoked: [], managedTokenIds: [], depositsAfter: '1', historyFromBlock: '1', epoch: 1, seq: 1 } as unknown as AccountState
  w.state.accounts.k = acc
  const op = priv(w.op)
  const old = op.v4RemoteTarget(acc, SK, CAP)!
  const next = op.v4RemoteTarget(acc, SK, CAP, [B, SIGNER])!
  // the account ran with its remote ready for its original owners
  acc.oneAuth = { capUsd: CAP.toString(), remote: { domain: 15, address: old.address, sessionKey: SK, ready: true, capUsd: CAP.toString(), accountKey: 'k@143' } }
  const chain = { owners: [SIGNER] as Address[], remote: old.address, ready: true }
  const c = op.client
  const real = c.readContract.bind(c)
  c.readContract = async (a) => {
    if (a.functionName === 'configOf') return { set: true, capUsd: CAP }
    if (a.functionName === 'remoteOf') return { remote: chain.remote, capUsd: CAP, ownersHash: `0x${'00'.repeat(32)}`, sessionKey: SK }
    if (a.functionName === 'isReady') return chain.ready
    if (a.functionName === 'getOwners') return chain.owners
    return real(a)
  }
  const lane1: string[] = []
  op.sendV4SessionOp = async (_a, intents) => (lane1.push(intents.map((i) => `${i.kind}(${i.domain},${i.sessionKey})`).join()), `0x${'1'.repeat(64)}`)
  const readiness: AccountContext[] = []
  op.stepRemoteReady = async (_a, rc) => void readiness.push(rc)
  const loops: number[] = []
  op.startLoop = () => void loops.push(1)
  const tick = async () => {
    // tickOneAuth reads a V4 home every minute while something of its remote is on its way
    ;(w.op as unknown as { oneAuthAt: Map<string, number> }).oneAuthAt.clear()
    await op.tickOneAuth()
  }
  return { w, op, acc, old, next, chain, provisioned, requests, setBusy: (b: boolean) => void (busy = b), sleeve, reads, lane1, readiness, loops, tick, tickedWith }
}

describe('V4 remote moves to a new owner set (#508)', () => {
  test('backup added on Base: held, drained home, registered, provisioned, ready, then the owner set is recorded', async () => {
    const s = setup()
    expect(s.next.address).not.toBe(s.old.address)
    // the backup lands on Base: V4 no longer holds the remote ready (its owners hash changed)
    s.chain.owners = [B, SIGNER]
    s.chain.ready = false
    await s.tick()
    const m = s.acc.oneAuth?.ownerMove
    expect(m?.step).toBe('draining')
    expect(m?.owners).toEqual([B, SIGNER])
    expect(m?.from).toEqual({ address: s.old.address, accountKey: 'k@143', sessionKey: SK, capUsd: CAP.toString() })
    expect(s.acc.oneAuth?.remote?.ready).toBe(false)
    expect(s.loops.length).toBeGreaterThan(0) // the engine restarts with its remote leg held
    // the old remote's 50 USDC asked home, from the old remote's own context (its key, its owners, its session)
    expect(s.requests.map((r) => [r.key, r.home, r.remote.accountKey, r.remote.address, r.remote.owners, r.amount])).toEqual([['k', ctx.address, 'k@143', s.old.address, [SIGNER], 50_000_000n]])
    expect(s.lane1).toEqual([])
    // the engine: the old remote counted, never ready (nothing bridged out, nothing asked back by the engine)
    const leg = await s.op.remoteOf(s.acc).remote!(1n)
    expect(leg.ready).toBe(false)
    expect(s.reads.at(-1)).toBe(s.old.address)
    // the return leg follows the old remote while the move runs
    await s.op.tickReturns()
    expect((s.tickedWith.at(-1) as { remote: AccountContext }).remote.address).toBe(s.old.address)
    // the return is on its way: nothing else happens
    await s.tick()
    expect([s.requests.length, s.lane1.length]).toEqual([1, 0])
    // minted on Base: the old remote holds dust, the remote is registered for the new owners
    s.setBusy(false)
    s.sleeve.value = 10_000n
    await s.tick()
    expect(s.acc.oneAuth?.ownerMove?.step).toBe('registering')
    expect(s.lane1).toEqual([`registerRemote(15,${SK})`])
    await s.tick() // at most one registration per REREGISTER_MS
    expect(s.lane1.length).toBe(1)
    // V4 registered it: the Monad operator creates and runs it under its own key, with the new owners in order
    s.chain.remote = s.next.address
    await s.tick()
    const key = ownerSetRemoteAccountKey('k', 143, s.next.ownersHash)
    expect(baseKeyOf(key, 143)).toBe('k')
    expect(s.provisioned.map((p) => [p.accountKey, p.address, p.owners])).toEqual([[key, s.next.address, [B, SIGNER]]])
    expect(s.acc.oneAuth?.ownerMove?.step).toBe('provisioning')
    expect(s.readiness.map((r) => r.address)).toEqual([s.next.address])
    expect(s.acc.oneAuth?.owners).toBeUndefined() // not recorded before it is ready
    // ready on Base for the new owners: done
    s.chain.ready = true
    await s.tick()
    expect(s.acc.oneAuth?.ownerMove).toBeUndefined()
    expect(s.acc.oneAuth?.owners).toEqual([B, SIGNER])
    expect(s.acc.oneAuth?.remote).toMatchObject({ address: s.next.address, ready: true, accountKey: key })
    // the engine bridges to the new remote; the next pass reads it ready and changes nothing
    await s.op.remoteOf(s.acc).remote!(1n)
    expect(s.reads.at(-1)).toBe(s.next.address)
    const before = JSON.stringify(s.acc.oneAuth)
    await s.tick()
    expect(JSON.stringify(s.acc.oneAuth)).toBe(before)
    expect(s.lane1.length).toBe(1)
  })

  test('a restart in the middle resumes from the persisted move (a new operator over the same state)', async () => {
    const s = setup()
    s.chain.owners = [B, SIGNER]
    s.chain.ready = false
    s.sleeve.value = 0n
    await s.tick()
    expect(s.acc.oneAuth?.ownerMove?.step).toBe('registering')
    expect(s.lane1.length).toBe(1)
    // the operator restarts: its in-memory throttle is gone, the move is on disk; V4 shows the registration landed
    const t = setup()
    t.acc.oneAuth = JSON.parse(JSON.stringify(s.acc.oneAuth))
    t.chain.owners = [B, SIGNER]
    t.chain.ready = false
    t.chain.remote = t.next.address
    await t.tick()
    expect(t.lane1).toEqual([]) // never registered twice
    expect(t.acc.oneAuth?.ownerMove?.step).toBe('provisioning')
    expect(t.provisioned.length).toBe(1)
  })

  test('owners unreadable: nothing moves, nothing registered', async () => {
    const s = setup()
    s.chain.ready = false
    s.chain.owners = null as never
    const c = s.op.client
    const real = c.readContract.bind(c)
    c.readContract = async (a) => {
      if (a.functionName === 'getOwners') throw new Error('HTTP 429')
      return real(a)
    }
    await s.tick()
    expect(s.acc.oneAuth?.ownerMove).toBeUndefined()
    expect([s.lane1.length, s.requests.length]).toEqual([0, 0])
  })

  test('the owner-set lock held (a backup add on its way): the pass waits', async () => {
    const s = setup()
    s.chain.owners = [B, SIGNER]
    s.chain.ready = false
    const release = s.w.op.ownerSetLock('k')!
    await s.tick()
    expect(s.acc.oneAuth?.ownerMove).toBeUndefined()
    release()
    await s.tick()
    expect(s.acc.oneAuth?.ownerMove?.step).toBe('draining')
  })

  test('/metrics lists the moving accounts with their step', async () => {
    const s = setup()
    s.chain.owners = [B, SIGNER]
    s.chain.ready = false
    await s.tick()
    expect(s.w.op.ownerMoves()).toMatchObject([{ account: 'k', step: 'draining', from: s.old.address, owners: 2 }])
  })
})

// otto/mamoru#613 (spec 018 RC-13): the account's guardians came after its creation, and every Safe is recovered.
describe('the remote of a home with guardians on record', () => {
  const FILE = getAddress(`0x5a7e${'f1'.repeat(18)}`) as Address
  type Guarded = { cfg: OperatorConfig; homeHolds: () => Promise<Address[]> }
  function guarded(home: Address[] = [FILE]) {
    const s = setup()
    const g = s.op as unknown as Guarded
    g.cfg.recoversEverySafe = true
    g.homeHolds = async () => home
    s.acc.guardian = { address: FILE, at: '' }
    const says: { guardian?: 'held' | 'missing' | 'unknown'; guardians?: Address[] } = {}
    const peer = g.cfg.remotePeers![143] as unknown as { provision: (c: AccountContext) => Promise<unknown> }
    peer.provision = async (c) => (s.provisioned.push(c), { state: 'active', address: c.address, ...says })
    const bridges = async () => (await s.op.remoteOf(s.acc).remote!(1n)).ready
    return { ...s, says, bridges, mark: () => s.acc.oneAuth?.remote?.guardian }
  }

  test('one that is not ready waits for them, and goes on waiting once it is ready', async () => {
    const s = guarded()
    s.chain.ready = false
    Object.assign(s.says, { guardian: 'missing', guardians: [FILE] })
    await s.tick()
    expect(s.mark()).toMatchObject({ held: false, address: s.old.address })
    expect(s.readiness).toEqual([])
    s.chain.ready = true
    await s.tick()
    expect(await s.bridges()).toBe(false)
    // An answer that names none, or others, is not about what this home holds.
    Object.assign(s.says, { guardian: 'held', guardians: undefined })
    await s.tick()
    expect(await s.bridges()).toBe(false)
    Object.assign(s.says, { guardians: [B] })
    await s.tick()
    expect(await s.bridges()).toBe(false)
    Object.assign(s.says, { guardians: [FILE] })
    await s.tick()
    expect(await s.bridges()).toBe(true)
    // Nothing more goes once the home's change.
    ;(s.op as unknown as Guarded).homeHolds = async () => [FILE, B]
    await s.tick()
    expect(await s.bridges()).toBe(false)
  })

  test('a pass waits while a change of the account is on its way, and takes it up after it', async () => {
    const s = guarded()
    s.chain.ready = false
    const release = s.w.op.ownerSetLock('k')!
    await s.tick()
    expect([s.provisioned.length, s.mark()]).toEqual([0, undefined])
    release()
    await s.tick()
    expect([s.provisioned.length, s.mark()]).toMatchObject([1, { held: false, address: s.old.address }])
    // Until every Safe is recovered it goes on as it did.
    const today = guarded()
    ;(today.op as unknown as Guarded).cfg.recoversEverySafe = false
    today.chain.ready = false
    expect(!!today.w.op.ownerSetLock('k')).toBe(true)
    await today.tick()
    expect(today.provisioned.length).toBe(1)
  })

  test('that it waits is written with the line that names it or calls it ready: a disk that fails leaves none that takes money', async () => {
    const quiet = spyOn(console, 'error').mockImplementation(() => {})
    try {
      for (const record of ['none', 'not ready'] as const) {
        const s = guarded()
        const store = (s.w.op as unknown as { store: { save: () => void } }).store
        if (record === 'none') delete s.acc.oneAuth!.remote
        else s.acc.oneAuth!.remote!.ready = false
        const disk: unknown[] = []
        store.save = () => {
          disk.push(structuredClone(s.acc.oneAuth?.remote))
          throw new Error('ENOSPC')
        }
        await s.tick()
        expect([record, disk[0]]).toMatchObject([record, { address: s.old.address, ready: true, guardian: { held: false, address: s.old.address } }])
        expect([record, await s.bridges()]).toEqual([record, false])
      }
    } finally {
      quiet.mockRestore()
    }
  })

  test('that line keeps the mark of that Safe, and gives none to one that waits for nothing', async () => {
    const s0 = guarded()
    const held = { held: true, at: '2026-01-01T00:00:00.000Z', address: s0.old.address }
    const cases: [string, (s: ReturnType<typeof guarded>) => void, unknown][] = [
      ['nothing at home', (s) => (delete s.acc.guardian, delete s.acc.oneAuth!.remote), undefined],
      ['until every Safe is recovered', (s) => (((s.op as unknown as Guarded).cfg.recoversEverySafe = false), delete s.acc.oneAuth!.remote), undefined],
      ['another Safe had it', (s) => Object.assign(s.acc.oneAuth!.remote!, { address: B, guardian: { ...held, address: B } }), { held: false, at: expect.any(String), address: s0.old.address }],
      ['the same one', (s) => Object.assign(s.acc.oneAuth!.remote!, { capUsd: '1', guardian: held }), held],
    ]
    for (const [name, change, want] of cases) {
      const s = guarded()
      change(s)
      const disk: { guardian?: unknown }[] = []
      ;(s.w.op as unknown as { store: { save: () => void } }).store.save = () => void disk.push(structuredClone(s.acc.oneAuth!.remote!))
      await s.tick()
      expect([name, disk[0]?.guardian]).toEqual([name, want])
    }
  })

  test('what a refusal could not write is written by the next pass', async () => {
    const s = guarded()
    const inside = s.w.op as unknown as { store: { save: () => void }; recordUnsaved: Set<string> }
    let saves = 0
    inside.store.save = () => void saves++
    await s.tick()
    expect(saves).toBe(0)
    inside.recordUnsaved.add('k')
    await s.tick()
    await s.tick()
    expect([saves, inside.recordUnsaved.size]).toEqual([1, 0])
  })

  test('it is proven ready only with them', async () => {
    const s = guarded()
    s.chain.ready = false
    Object.assign(s.says, { guardian: 'held', guardians: [FILE] })
    await s.tick()
    expect(s.readiness.map((r) => r.address)).toEqual([s.old.address])
  })

  test('one at work before the file goes on, and is not asked', async () => {
    const s = guarded()
    await s.tick()
    expect([await s.bridges(), s.provisioned.length, s.mark()]).toEqual([true, 0, undefined])
  })

  test('one whose record this operator lost, ready or not, is not taken for one from before the file', async () => {
    const s = guarded()
    delete s.acc.oneAuth!.remote
    await s.tick()
    expect(s.mark()).toMatchObject({ held: false, address: s.old.address })
    expect(await s.bridges()).toBe(false)
  })

  test('an owner change: the new one is proven ready only with them, and gets nothing until a read of it says that it holds them', async () => {
    const s = guarded()
    s.sleeve.value = 0n
    s.chain.owners = [B, SIGNER]
    s.chain.ready = false
    await s.tick()
    s.chain.remote = s.next.address
    Object.assign(s.says, { guardian: 'missing', guardians: [FILE] })
    await s.tick()
    expect(s.acc.oneAuth?.ownerMove?.step).toBe('provisioning')
    expect(s.readiness).toEqual([])
    Object.assign(s.says, { guardian: 'held' })
    await s.tick()
    expect(s.readiness.map((r) => r.address)).toEqual([s.next.address])
    s.chain.ready = true
    await s.tick()
    expect(s.acc.oneAuth?.ownerMove).toBeUndefined()
    expect(s.acc.oneAuth?.remote).toMatchObject({ address: s.next.address, ready: true, guardian: { held: false, address: s.next.address } })
    expect(await s.bridges()).toBe(false)
    await s.tick()
    expect(await s.bridges()).toBe(true)
    Object.assign(s.says, { guardian: 'missing' })
    await s.tick()
    expect(await s.bridges()).toBe(false)
  })
})
