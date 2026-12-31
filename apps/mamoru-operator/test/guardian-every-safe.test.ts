import { readFileSync } from 'node:fs'
import { afterEach, describe, expect, setSystemTime, spyOn, test } from 'bun:test'
import { getAddress, isAddressEqual, toHex, type Hex } from 'viem'
import { privateKeyToAccount } from 'viem/accounts'
import type { AccountContext, Address, RemoteSpec } from '@mamoru/domain'
import { address, baseRegistry, monadRegistry } from '@mamoru/registry'
import { liveWmonUsdcMonadV6, POLICIES } from '@mamoru/policy'
import { remoteInput, remoteSafe } from '@mamoru/account/remote'
import { RECOVERY_MODULE, type GuardianFollow } from '@mamoru/account/guardian'
import { backupOwnerChallenge } from '@mamoru/account/backup-owner'
import { accountSetup, counterfactualAddress } from '@mamoru/account/recovery'
import { webAuthnSigner } from '@mamoru/account/safe'
import { ETHEREUM_GUARDIAN_SENDS_A_DAY, HttpError, Operator, type OperatorConfig } from '../src/operator.ts'
import { GUARDIAN_CHANGE_GAS, TURN_MS, type GuardianRelayDeps } from '../src/guardian.ts'
import { RECOVERS_EVERY_SAFE } from '../src/guardian-recovery.ts'
import { guardiansNow } from '../src/recovery-witnesses.ts'
import { RemotePeer, RemotePeerError } from '../src/remote-peer.ts'
import type { Relayer } from '../src/relayer.ts'
import type { AccountState, StateStore } from '../src/state.ts'
import { recoveryModuleCode } from '../../../packages/scenarios/recovery-module/index.ts'
import { approve } from './recovery-fork-world.ts'
import { teamSafe, type TeamSafes } from '@mamoru/account/team-safe'
import { file, holding, live, LONG, TEAM, TEAM_SAFE, world } from './guardian-world.ts'

// otto/mamoru#613 (spec 018 RC-10 to RC-14): one account on Base, Ethereum and Monad, its two operators and the real relays,
// against nodes that keep each Safe's modules and guardians and run the approvals they are sent.

const OWNERS = [address('SafeWebAuthnSharedSigner', baseRegistry)]
const ctx: AccountContext = {
  accountKey: 'k', chainId: 8453, address: counterfactualAddress(accountSetup(OWNERS, 7n, webAuthnSigner(live.x, live.y))), owners: OWNERS, saltNonce: '7',
  passkey: { credentialId: 'unit', x: toHex(live.x, { size: 32 }), y: toHex(live.y, { size: 32 }) },
}
const SPEC: RemoteSpec = { chainId: 143, policyId: liveWmonUsdcMonadV6.policyId, sessionKey: `0x${'11'.repeat(20)}`, validAfter: 1_790_000_000, validUntil: 1_821_536_000, capUsdc: '50000000' }
const REMOTE = remoteSafe(remoteInput(ctx, SPEC, monadRegistry)).address
const monadCtx: AccountContext = { ...ctx, accountKey: 'k@143', chainId: 143, address: REMOTE, remote: SPEC }
const HOME = getAddress(ctx.address) as Address
const STRANGER = getAddress(`0x5a7e${'99'.repeat(18)}`) as Address
const FILE = file.address as Address
/** Another recovery file. */
const OTHER = privateKeyToAccount(`0x5a7e${'42'.repeat(30)}`)

/** STRANGER is a key too: no code there. */
const plain = (a: Address) => (a === STRANGER ? ('0x' as Hex) : recoveryModuleCode(a))

type Chain = ReturnType<typeof world>
type Opts = {
  /** Safes the account has besides its home. */
  sibling?: boolean; remote?: boolean
  /** Whether each operator recovers every Safe. */
  recovers?: boolean; monadRecovers?: boolean
  /** Whether the passkey factory is on Ethereum. Null: it cannot be read. */
  factory?: boolean | null
  /** The same on Monad, where it is not in production yet. */
  monadFactory?: boolean
  on?: { home?: Address[]; sibling?: Address[]; remote?: Address[] }
  /** The team's Safes both operators have. */
  teams?: TeamSafes
}
/** What the operators pulled of /ops: everything a set-up needs is on, for everybody. */
type Flag = 'guardian_recovery' | 'second_passkey_live' | 'approve_any_passkey' | 'team_guardian'

function account(o: Opts = {}) {
  const held = (g?: Address[]) => ({ ...(g ? { held: { [RECOVERY_MODULE]: { ...holding, guardians: g } } } : { on: [] }), ...(o.teams ? { teams: o.teams } : {}) })
  const flags: Record<Flag, boolean> = { guardian_recovery: true, second_passkey_live: true, approve_any_passkey: true, team_guardian: true }
  const scopes = { guardian_recovery: null, approve_any_passkey: null, team_guardian: null, team_safe_trial: [] }
  const chains = {
    home: world({ safe: HOME, owners: OWNERS, codeOf: plain, ...held(o.on?.home) }),
    sibling: world({ safe: HOME, chainId: 1, owners: OWNERS, ...held(o.on?.sibling) }),
    remote: world({ safe: REMOTE, chainId: 143, owners: OWNERS, ...held(o.on?.remote) }),
  }
  // The providers look at the clock of this machine.
  for (const c of Object.values(chains)) c.clock.now = Date.now()
  /** Who confirms what is on each network: two providers, that say the same until a test makes one say something else. */
  const witnesses = { home: [chains.home, chains.home].map((c, i) => ({ operator: `one two`.split(' ')[i]!, client: c.client })), sibling: [chains.sibling, chains.sibling].map((c, i) => ({ operator: `one two`.split(' ')[i]!, client: c.client })), remote: [chains.remote, chains.remote].map((c, i) => ({ operator: `one two`.split(' ')[i]!, client: c.client })) }
  const operator = (c: Chain, chainId: number, over: Partial<OperatorConfig>) => {
    const state = { accounts: {} as Record<string, AccountState> }
    const disk = { saves: 0, full: false, kept: '{}' }
    const save = () => {
      if (disk.full) throw new Error('ENOSPC')
      disk.saves++
      disk.kept = JSON.stringify(state.accounts)
    }
    const relayer = { address: `0x${'7'.repeat(40)}`, send: (tx: { to: Address; data: Hex }, _sent: unknown, _sending: unknown, onSigned?: (hash: Hex, nonce: number) => void, _only?: unknown, turn?: () => Promise<void>) => c.send(tx, onSigned, turn) } as unknown as Relayer
    const cfg = { chainId, registry: chainId === 143 ? monadRegistry : baseRegistry, ...(chainId === 143 ? { chainWrites: [143] } : {}), blockTimeMs: 200, live: true, rpcUrl: '', bundlerUrl: '', policy: POLICIES['conservador-live-v2']!, reviewMs: 1, waitBlockMs: 1, maxWaitBlocks: 1, opsFlags: () => flags, opsScopedFlags: () => scopes, ...(c.teams ? { teamSafe: c.teams } : {}), ...over } as unknown as OperatorConfig
    const start = () => new Operator(cfg, c.client, relayer, { state, save } as unknown as StateStore)
    const op = start()
    const c0 = chainId === 143 ? monadCtx : ctx
    const acc: AccountState = { accountKey: c0.accountKey, ctx: c0, trusted: true, active: true, grants: [], revoked: [], managedTokenIds: [], depositsAfter: '0', historyFromBlock: '0', epoch: 0, ops: [], seq: 0 }
    state.accounts[c0.accountKey] = acc
    return { op, acc, disk, state, start }
  }
  const monad = operator(chains.remote, 143, { homeClient: chains.home.client, recoveryWitnesses: witnesses.remote, recoversEverySafe: o.monadRecovers ?? o.recovers ?? true })
  const down: { monad: boolean; after?: () => void } = { monad: false }
  /** What the home's operator asked of the one on Monad. */
  const toMonad: [string, unknown, AccountContext['approver']][] = []
  const peer = {
    guardianSafe: async (c: AccountContext, about: { role: 'remote' | 'v4-remote'; file: Address | null; team: Address | null }) => {
      if (down.monad) throw new Error('ECONNREFUSED')
      // As it crosses between the two: JSON.
      return JSON.parse(JSON.stringify(await monad.op.guardianSafeHere(c, about)))
    },
    guardian: async (c: AccountContext, phase: string, payload: never) => {
      toMonad.push([phase, payload, c.approver])
      if (down.monad) throw new Error('ECONNREFUSED')
      const call = { prepare: 'prepareGuardian', submit: 'submitGuardian', 'remove/prepare': 'prepareGuardianRemove', remove: 'submitGuardianRemove' }[phase] as 'prepareGuardian'
      const answer = await monad.op[call](c, payload).catch((e: HttpError) => {
        throw new RemotePeerError(e.status, e.code, e.message)
      })
      down.after?.()
      return JSON.parse(JSON.stringify(answer))
    },
  }
  const base = operator(chains.home, 8453, { recoversEverySafe: o.recovers ?? true, recoveryWitnesses: witnesses.home, remotePeers: { 143: peer as unknown as NonNullable<OperatorConfig['remotePeers']>[number] } })
  let busy = false
  /** What each send on Ethereum was let take. */
  const gas: (bigint | undefined)[] = []
  const wired = () => {
    base.op.siblingBackup = { client: chains.sibling.client, relayer: () => `0x${'8'.repeat(40)}`, send: (tx, onSigned, most, turn) => (gas.push(most), chains.sibling.send(tx, onSigned, turn) as never), witnesses: () => witnesses.sibling, busy: async () => busy, forget: () => {}, spendLost: async () => {}, unsettled: async () => null, sentFor: () => !!o.sibling }
    // The passkey factory's code hash is checked on the forks; here it is there, or not.
    factory(base.op, 'guardianRelay', true)
    factory(base.op, 'siblingGuardianRelay', o.factory === undefined ? true : o.factory)
  }
  if (!o.sibling) {
    // No Safe there yet; the modules are.
    const all = chains.sibling.client.getCode
    chains.sibling.client.getCode = (async (a: Parameters<typeof all>[0]) => (isAddressEqual(a.address, HOME) ? undefined : all(a))) as never
  }
  if (o.remote) base.acc.remote = { chainId: 143, address: REMOTE as Hex, spec: SPEC, permissionIds: [] }
  // A file that is there was shown at Mamoru to be the account's.
  if (o.on?.home?.includes(FILE)) base.acc.guardian = { address: FILE, at: '2026-12-01T00:00:00.000Z', proof: { kind: 'file', nonce: '2' } }
  const factory = (op: Operator, relay: 'guardianRelay' | 'siblingGuardianRelay', ready: boolean | null) => ((op as unknown as Record<string, () => { factoryReady: () => Promise<boolean> }>)[relay]!().factoryReady = async () => ready ?? Promise.reject(new Error('HTTP 503')))
  factory(monad.op, 'guardianRelay', o.monadFactory ?? true)
  wired()
  /** The operator of Base starts again, from what its disk has. */
  const restart = () => {
    base.state.accounts = JSON.parse(base.disk.kept) as typeof base.state.accounts
    base.op = base.start()
    base.acc = base.state.accounts['k']!
    wired()
  }
  /** It never stored this account: its person signed up and set nothing going. */
  const forget = () => void delete base.state.accounts['k']
  return { chains, base, monad, down, toMonad, flags, gas, witnesses, restart, forget, busy: (b: boolean) => (busy = b) }
}

/** What is said on the error channel meanwhile. */
function quietly<T>(run: () => T): { out: T; said: string[] } {
  const said: string[] = []
  const spy = spyOn(console, 'error').mockImplementation((...a) => void said.push(a.map(String).join(' ')))
  try {
    return { out: run(), said }
  } finally {
    spy.mockRestore()
  }
}

/** What a request is refused with. Anything that is no refusal is told as it is, and is never one of the codes. */
async function code(p: Promise<unknown>): Promise<string> {
  try {
    await p
  } catch (e) {
    return e instanceof HttpError ? e.code : String(e)
  }
  return 'OK'
}
const body = async (key = file) => {
  const [nonce, issuedAt] = ['n'.repeat(43), new Date().toISOString()]
  const message = backupOwnerChallenge({ account: HOME, backup: key.address, nonce, issuedAt })
  return { guardian: key.address as Address, nonce, issuedAt, proof: { kind: 'recovery-file', address: key.address, message, signature: await key.signMessage({ message }) } }
}
type World = ReturnType<typeof account>
const setHome = async (w: World) => w.base.op.submitGuardian(ctx, approve(live, await w.base.op.prepareGuardian(ctx, await body())))
const setSibling = async (w: World) => w.base.op.submitGuardian(ctx, { ...approve(live, await w.base.op.prepareGuardian(ctx, { chainId: 1 })), chainId: 1 })
const there = { chainId: 143, safe: REMOTE }
const setRemote = async (w: World) => w.base.op.submitGuardian(ctx, { ...approve(live, await w.base.op.prepareGuardian(ctx, there)), ...there })
const guardians = (c: Chain) => c.chain.held.get(RECOVERY_MODULE)!.guardians
type Move = NonNullable<AccountState['guardianMoves']>[number]
/** The moves of guardians that are noted, but when: `by address nonce`, on the home unless it says another. */
const moves = (acc: AccountState | undefined, chainId = 8453) => (acc?.guardianMoves ?? []).filter((m) => m.chainId === chainId).map((m) => `${m.by} ${m.address} ${m.nonce}`)
const move = (by: Move['by'], address: string, nonce: string | bigint, chainId = 8453): Move => ({ chainId, safe: chainId === 143 ? REMOTE : HOME, address: getAddress(address), nonce: String(nonce), at: ago(0), by })
const ago = (ms: number) => new Date(Date.now() - ms).toISOString()
/** The wait of a pass whose last read of the home let it make nothing is over. How long it is has its own tests. */
const waited = (w: World) => void (w.base.op as unknown as { silentHomes: Map<string, unknown> }).silentHomes.clear()
const two = { sibling: true }
const three = { sibling: true, remote: true }
/** A provider that answers one read in its own way, or whose last block is another. */
const saying = (c: Chain, over: { guardians?: Address[]; block?: bigint; age?: number; nonce?: bigint }) =>
  ({
    ...c.client,
    getBlock: async () => ({ number: over.block ?? 1_000n, hash: `0x${'b1'.repeat(32)}`, timestamp: BigInt(Math.floor(Date.now() / 1000) - (over.age ?? 0)) }),
    readContract: async (a: { functionName: string }) => {
      if (over.guardians && a.functionName === 'getGuardians') return over.guardians
      if (over.nonce !== undefined && a.functionName === 'nonce') return over.nonce
      // As it was with them, whatever the Safe has now.
      if (over.nonce !== undefined && over.guardians && a.functionName === 'threshold') return over.guardians.length ? 1n : 0n
      return c.client.readContract(a as never)
    },
  }) as unknown as Chain['client']

/** A provider that shows the Safe as it is only at the block it said, by its hash: asked for its last one, it is another account. */
const pinned = (c: Chain) => {
  const at = (a: { blockHash?: string; requireCanonical?: boolean }) => a.blockHash === `0x${'b1'.repeat(32)}` && a.requireCanonical === true
  const real = saying(c, {})
  return {
    ...real,
    getCode: async (a: object) => (at(a) ? c.client.getCode(a as never) : undefined),
    readContract: async (a: { functionName: string; blockHash?: string }) => (at(a) || a.functionName !== 'getGuardians' ? c.client.readContract(a as never) : []),
  } as unknown as Chain['client']
}

describe('the file on every Safe of the account', () => {
  test('RCS-20, RCS-21: one approval on each network, home first; what is done is read from the chain, and it counts at the last', async () => {
    const w = account(two)
    const seen = async () => (({ file: f, of, prompts, recovers }) => ({ on: f.on, of, state: f.state, left: prompts.file, recovers }))(await w.base.op.guardianSafes(ctx))
    expect(await seen()).toEqual({ on: 0, of: 2, state: 'none', left: 2, recovers: true })
    // Nothing goes on another network while the home has none.
    expect(await code(setSibling(w))).toBe('GUARDIAN_HOME_FIRST')
    expect(await code(setHome(w))).toBe('OK')
    expect(await seen()).toEqual({ on: 1, of: 2, state: 'partial', left: 1, recovers: true })
    expect(await code(setSibling(w))).toBe('OK')
    expect(await seen()).toEqual({ on: 2, of: 2, state: 'set', left: 0, recovers: true })
    expect([guardians(w.chains.home), guardians(w.chains.sibling)]).toEqual([[FILE], [FILE]])
    expect([w.chains.home.sent, w.chains.sibling.sent]).toEqual([[HOME], [HOME]])
    expect(w.gas).toEqual([GUARDIAN_CHANGE_GAS])
  })

  test("the request for another Safe names no guardian: what is prepared is the home's, whatever is sent along", async () => {
    const w = account({ ...two, on: { home: [FILE] } })
    const named = { guardian: STRANGER, team: true, proof: { kind: 'recovery-file', address: STRANGER, message: 'x', signature: '0x' } }
    expect((await w.base.op.prepareGuardian(ctx, { ...named, chainId: 1 })).guardian).toBe(FILE)
  })

  test('RCS-22: a Safe with another guardian is shown and left as it is, and the home takes no file that could not go there', async () => {
    const w = account({ ...two, on: { sibling: [STRANGER] } })
    const refused = await w.base.op.prepareGuardian(ctx, await body()).catch((e: HttpError) => e)
    expect([(refused as HttpError).code, (refused as HttpError).message]).toEqual(['GUARDIAN_BLOCKED', 'Ethereum: Your account has another recovery method here, which Mamoru does not change.'])
    const held = account({ ...two, on: { home: [FILE], sibling: [STRANGER] } })
    expect(await code(setSibling(held))).toBe('GUARDIAN_BLOCKED')
    const a = await held.base.op.guardianSafes(ctx)
    expect(a).toMatchObject({ file: { on: 1, state: 'partial' }, prompts: { file: 0 } })
    expect(a.safes[1]).toMatchObject({ chainId: 1, holdsFile: false, guardians: [{ address: STRANGER, kind: 'other' }], blocked: { code: 'OTHER_GUARDIANS' } })
    expect([w.chains.home.sent, guardians(held.chains.sibling)]).toEqual([[], [STRANGER]])
  })

  test('a network that could not be read, or whose passkey factory could not: said as such, and the home is not set up without knowing', async () => {
    const down = account(two)
    down.chains.sibling.client.getCode = (async () => Promise.reject(new Error('HTTP 503'))) as never
    expect((await down.base.op.guardianSafes(ctx)).safes.map((s) => [s.state, s.ends])).toEqual([['deployed', true], ['not-read', null]])
    const unknown = account({ ...two, factory: null, on: { home: [FILE], sibling: [FILE] } })
    expect((await unknown.base.op.guardianSafes(ctx)).file).toMatchObject({ on: 2, state: 'partial' })
    const none = account({ ...two, factory: null })
    for (const w of [down, none]) {
      expect(await code(setHome(w))).toBe('GUARDIAN_READ_UNAVAILABLE')
      expect(w.chains.home.sent).toEqual([])
    }
  })

  test('RCS-27: refused as today while this operator does not recover every Safe, on every network', async () => {
    expect(RECOVERS_EVERY_SAFE).toBe(false)
    const w = account({ ...two, recovers: false })
    expect([await code(setHome(w)), (await w.base.op.guardianSafes(ctx)).recovers]).toEqual(['GUARDIAN_NOT_OFFERED_REMOTE', false])
    expect(await code(setSibling(account({ ...two, recovers: false, on: { home: [FILE] } })))).toBe('GUARDIAN_NOT_OFFERED_REMOTE')
    // An account with its home only is set up as before, and nothing else is read for it.
    const alone = account({ recovers: false })
    await setHome(alone)
    expect(alone.chains.sibling.asked).toEqual([])
  })

  test('three Safes: the same on Monad, one approval each, and it counts at the third', async () => {
    const w = account(three)
    const seen = async () => (({ file: f, of, prompts, recovers }) => ({ on: f.on, of, state: f.state, left: prompts.file, recovers }))(await w.base.op.guardianSafes(ctx))
    expect(await seen()).toEqual({ on: 0, of: 3, state: 'none', left: 3, recovers: true })
    expect(await code(setRemote(w))).toBe('GUARDIAN_HOME_FIRST')
    for (const [set, on] of [[setHome, 1], [setSibling, 2], [setRemote, 3]] as const) {
      expect([on, await code(set(w))]).toEqual([on, 'OK'])
      expect(await seen()).toEqual({ on, of: 3, state: on === 3 ? 'set' : 'partial', left: 3 - on, recovers: true })
    }
    expect([guardians(w.chains.home), guardians(w.chains.sibling), guardians(w.chains.remote)]).toEqual([[FILE], [FILE], [FILE]])
    expect([w.chains.home.sent, w.chains.sibling.sent, w.chains.remote.sent]).toEqual([[HOME], [HOME], [REMOTE as Address]])
  })

  test('the operator on Monad does not do it, or is of before: not offered. It does not answer: not known, and the home is not set up without knowing', async () => {
    type Peer = { guardianSafe?: () => Promise<unknown> }
    const peer = (w: World) => (w.base.op as unknown as { cfg: { remotePeers: Record<number, Peer> } }).cfg.remotePeers[143]!
    const says = (e: Error) => (w: World) => void (peer(w).guardianSafe = () => Promise.reject(e))
    const cases: [string, Opts, (w: World) => void, string][] = [
      ['it recovers its own Safe only', { monadRecovers: false }, () => {}, 'GUARDIAN_NOT_OFFERED_REMOTE'],
      ['it has no such route', {}, says(new RemotePeerError(404, 'NOT_FOUND', '')), 'GUARDIAN_NOT_OFFERED_REMOTE'],
      ['nothing here asks it', {}, (w) => void delete peer(w).guardianSafe, 'GUARDIAN_NOT_OFFERED_REMOTE'],
      ['no passkey can sign there', { monadFactory: false }, () => {}, 'GUARDIAN_NOT_OFFERED_REMOTE'],
      ['it has one provider of its own', {}, (w) => void w.witnesses.remote.pop(), 'GUARDIAN_NOT_OFFERED_REMOTE'],
      ['nobody answers', {}, (w) => void (w.down.monad = true), 'GUARDIAN_READ_UNAVAILABLE'],
      ['it answers with an error of its own', {}, says(new RemotePeerError(503, 'HTTP_503', '')), 'GUARDIAN_READ_UNAVAILABLE'],
    ]
    for (const [name, o, change, want] of cases) {
      const w = account({ ...three, ...o })
      change(w)
      expect([name, await code(setHome(w)), w.chains.home.sent]).toEqual([name, want, []])
      const safes = await w.base.op.guardianSafes(ctx)
      expect([name, safes.recovers, safes.of]).toEqual([name, name === 'no passkey can sign there', 3])
    }
  })

  test('its policy has Monad and no Safe there is on record: which one it will be is not known, so nothing is set up, and what is there can go', async () => {
    const teams = { current: TEAM_SAFE, beta: null, former: [] }
    const inPolicy = (o: Opts) => {
      const w = account({ ...two, teams, ...o })
      ;(w.base.op as unknown as { remoteSafe: () => boolean }).remoteSafe = () => true
      w.chains.home.chain.owners = [...OWNERS, getAddress(`0x5a7e${'0b'.repeat(18)}`) as Address]
      return w
    }
    const w = inPolicy({})
    expect([await code(setHome(w)), (await w.base.op.guardianSafes(ctx)).recovers]).toEqual(['GUARDIAN_NOT_OFFERED_REMOTE', false])
    expect(((await w.base.op.guardianStatus(ctx)) as { team?: { offered: boolean } }).team?.offered).toBe(false)
    // One that was created with a file is told that it has one while it does, and not once that left it.
    const first = inPolicy({ on: { home: [STRANGER] } })
    first.base.acc.ctx = { ...ctx, guardian: STRANGER }
    const has = await code(setHome(first))
    Object.assign(first.chains.home.chain.held.get(RECOVERY_MODULE)!, { guardians: [], threshold: 0n })
    first.chains.home.chain.nonce += 1n
    await first.base.op.guardianStatus(ctx)
    expect([has, first.base.acc.creationFileLeft, await code(setHome(first))]).toEqual(['GUARDIAN_PRESENT', true, 'GUARDIAN_NOT_OFFERED_REMOTE'])
    // Where not every Safe is recovered yet it is told the same as before that.
    const today = account({ recovers: false })
    today.base.acc.ctx = { ...ctx, guardian: STRANGER }
    today.base.acc.creationFileLeft = true
    expect(await code(setHome(today))).toBe('GUARDIAN_PRESENT')
    expect(((await account({ ...three, teams }).base.op.guardianStatus(ctx)) as { team?: { offered: boolean } }).team?.offered).toBe(true)
    expect(await code(inPolicy({ on: { home: [FILE] } }).base.op.prepareGuardianRemove(ctx, { guardian: FILE }))).toBe('OK')
  })

  test('where a new passkey cannot sign no Safe takes the file, and one that is there does not count: a recovery could not end', async () => {
    expect(await code(setHome(account({ ...two, factory: false })))).toBe('GUARDIAN_NOT_OFFERED_REMOTE')
    expect(await code(setSibling(account({ ...two, factory: false, on: { home: [FILE] } })))).toBe('GUARDIAN_NO_PASSKEY_SIGNER')
    const a = await account({ ...two, factory: false, on: { home: [FILE], sibling: [FILE] } }).base.op.guardianSafes(ctx)
    expect([a.file.on, a.file.state, a.prompts.file, a.uncovered.filter((u) => u.chainId === 1)]).toEqual([1, 'partial', 0, [{ chainId: 1, network: 'Ethereum', reason: 'no-passkey-signer' }]])
  })

  test('beside a module nobody knows a file is no way back: the Safe that has one is not protected, and stops the home', async () => {
    const strange = getAddress(`0x5a7e${'77'.repeat(18)}`) as Address
    const w = account({ ...two, on: { home: [FILE], sibling: [FILE] } })
    w.chains.sibling.chain.modules.push(strange)
    const a = await w.base.op.guardianSafes(ctx)
    expect([a.file.on, a.file.state, a.safes.map((s) => s.ends), a.safes[1]!.blocked?.code]).toEqual([1, 'partial', [true, false], 'UNKNOWN_MODULE'])
    const bare = account(two)
    bare.chains.sibling.chain.modules.push(strange)
    expect([await code(setHome(bare)), bare.chains.home.sent]).toEqual(['GUARDIAN_BLOCKED', []])
  })

  test('nothing is sent on Ethereum while the account moves there, and only the networks it has take an approval', async () => {
    const w = account({ ...two, on: { home: [FILE] } })
    const p = await w.base.op.prepareGuardian(ctx, { chainId: 1 })
    w.busy(true)
    expect(await code(w.base.op.submitGuardian(ctx, { ...approve(live, p), chainId: 1 }))).toBe('GUARDIAN_BUSY')
    w.busy(false)
    // A move that starts while the approval waits for its turn.
    w.chains.sibling.set({ queued: async () => void w.busy(true) })
    expect(await code(w.base.op.submitGuardian(ctx, { ...approve(live, p), chainId: 1 }))).toBe('GUARDIAN_BUSY')
    expect([w.chains.sibling.sent, w.base.acc.ethereumGuardianSends]).toEqual([[], undefined])
    for (const chainId of [143, '143', 10, '1', 0]) expect([chainId, await code(w.base.op.prepareGuardian(ctx, { chainId }))]).toEqual([chainId, 'BAD_REQUEST'])
  })

  test('RC-14 (#648): a file is not put on a Safe where what it signed before can still land, and that is of the network it signed for', async () => {
    const signed = (chainId: number, safe: Address) => [{ chainId, safe, module: RECOVERY_MODULE, recoveryNonce: '0', guardian: FILE, owner: STRANGER, at: '2026-12-29T10:00:00Z' }]
    const w = account({ ...two, on: { home: [FILE] } })
    w.base.acc.recoverySigned = signed(8453, HOME)
    const p = await w.base.op.prepareGuardian(ctx, { chainId: 1 })
    w.base.acc.recoverySigned = signed(1, HOME)
    expect([await code(w.base.op.prepareGuardian(ctx, { chainId: 1 })), await code(w.base.op.submitGuardian(ctx, { ...approve(live, p), chainId: 1 })), w.chains.sibling.sent]).toEqual(['GUARDIAN_SIGNED_BEFORE', 'GUARDIAN_SIGNED_BEFORE', []])
    const m = account({ remote: true, on: { home: [FILE] } })
    m.monad.acc.recoverySigned = signed(143, REMOTE)
    expect([await code(setRemote(m)), m.chains.remote.sent]).toEqual(['GUARDIAN_SIGNED_BEFORE', []])
    delete m.monad.acc.recoverySigned
    expect(await code(setRemote(m))).toBe('OK')
  })

  test('the relayer pays on Ethereum only for a Safe Mamoru knows of there, set-up and removal, and for two changes a day', async () => {
    const none = account({ on: { home: [FILE] } })
    none.chains.sibling.client.getCode = none.chains.home.client.getCode
    none.chains.sibling.chain.held.get(RECOVERY_MODULE)!.guardians = [FILE]
    expect((await none.base.op.guardianSafes(ctx)).safes[1]).toMatchObject({ known: false, state: 'deployed' })
    expect([await code(setSibling(none)), await code(none.base.op.prepareGuardianRemove(ctx, { guardian: FILE, chainId: 1 }))]).toEqual(['GUARDIAN_NOT_OFFERED_REMOTE', 'GUARDIAN_NOT_OFFERED_REMOTE'])
    // One nobody knows of that cannot be read is not shown as a part of the account.
    none.chains.sibling.client.getCode = (async () => Promise.reject(new Error('HTTP 503'))) as never
    expect((await none.base.op.guardianSafes(ctx)).safes.map((s) => s.role)).toEqual(['home'])

    const w = account({ ...two, on: { home: [FILE], sibling: [FILE] } })
    w.chains.sibling.chain.owners = [...OWNERS, STRANGER]
    const remove = async () => w.base.op.submitGuardianRemove(ctx, { ...approve(live, await w.base.op.prepareGuardianRemove(ctx, { guardian: FILE, chainId: 1 })), chainId: 1 })
    const day = new Date().toISOString().slice(0, 10)
    w.chains.sibling.set({ send: 'reverted' })
    expect(await code(remove())).toBe('GUARDIAN_SEND_FAILED')
    expect(w.base.acc.ethereumGuardianSends).toEqual({ day, sent: 1 })
    w.chains.sibling.set({ send: undefined })
    const held = await w.base.op.prepareGuardianRemove(ctx, { guardian: FILE, chainId: 1 })
    w.base.acc.ethereumGuardianSends = { day, sent: ETHEREUM_GUARDIAN_SENDS_A_DAY }
    // Nobody is asked for their passkey for what cannot be sent.
    expect([await code(w.base.op.prepareGuardianRemove(ctx, { guardian: FILE, chainId: 1 })), await code(w.base.op.submitGuardianRemove(ctx, { ...approve(live, held), chainId: 1 }))]).toEqual(['GUARDIAN_BUSY', 'GUARDIAN_BUSY'])
    // One more that went out while this one waited for its turn.
    w.base.acc.ethereumGuardianSends = { day, sent: 1 }
    w.chains.sibling.set({ queued: async () => void (w.base.acc.ethereumGuardianSends = { day, sent: 2 }) })
    expect(await code(remove())).toBe('GUARDIAN_BUSY')
    expect(w.chains.sibling.sent).toHaveLength(1)
    // Another day begins at none; without a disk to count on nothing goes.
    w.chains.sibling.set({ queued: undefined })
    w.base.acc.ethereumGuardianSends = { day: '2026-12-01', sent: 9 }
    w.base.disk.full = true
    expect([await code(remove()), w.base.acc.ethereumGuardianSends, w.chains.sibling.sent.length]).toEqual(['GUARDIAN_SEND_FAILED', { day: '2026-12-01', sent: 9 }, 1])
    w.base.disk.full = false
    await remove()
    expect([w.base.acc.ethereumGuardianSends, guardians(w.chains.sibling)]).toEqual([{ day, sent: 1 }, []])
  })

  test('a Safe that appears on Ethereum between the reads and the send stops the home', async () => {
    const w = account()
    const p = await w.base.op.prepareGuardian(ctx, await body())
    // Not there while the others are read; on its way once the approval is tried out, right before the send.
    const tried = w.chains.home.client.call
    w.chains.home.client.call = (async (...a: Parameters<typeof tried>) => ((w.base.op.siblingStarted = () => true), tried(...a))) as never
    expect(await code(w.base.op.submitGuardian(ctx, approve(live, p)))).toBe('GUARDIAN_BUSY')
    expect([w.chains.home.sent, w.base.acc.guardian]).toEqual([[], undefined])
  })

  test('a Safe on Ethereum that is not made yet does not stop the home; the file goes there once it is', async () => {
    const w = account(two)
    w.chains.sibling.client.getCode = (async () => undefined) as never
    expect((await w.base.op.guardianSafes(ctx)).safes[1]).toMatchObject({ known: true, state: 'not-deployed', blocked: { code: 'NOT_CREATED' } })
    expect(await code(setHome(w))).toBe('OK')
    // The file of its creation will be there from the first block: it has not left a Safe that is not made.
    const made = account({ ...two, on: { home: [STRANGER] } })
    made.base.acc.ctx = { ...ctx, guardian: STRANGER }
    made.chains.sibling.client.getCode = (async () => undefined) as never
    expect((await made.base.op.guardianSafes(ctx)).safes[1]!.blocked?.code).toBe('NOT_CREATED')
  })

  test('an operator of Monad from before says nothing of where a recovery can end: not read, so nothing is called done', async () => {
    const w = account({ ...three, on: { home: [FILE], sibling: [FILE], remote: [FILE] } })
    const peer = (w.base.op as unknown as { cfg: OperatorConfig }).cfg.remotePeers![143] as unknown as { guardianSafe: (...a: unknown[]) => Promise<{ safe: { ends?: unknown } }> }
    const real = peer.guardianSafe
    peer.guardianSafe = async (...a) => (({ safe: { ends: _, ...safe }, ...r }) => ({ ...r, safe }))(await real(...a))
    const a = await w.base.op.guardianSafes(ctx)
    expect([a.safes.map((s) => s.ends), a.file.state]).toEqual([[true, true, null], 'partial'])
  })

  test("the team's Safe on a Safe that is not the account's does not take the offer away", async () => {
    const w = account({ teams: { current: TEAM_SAFE, beta: null, former: [] }, on: { sibling: [TEAM] } })
    w.chains.sibling.client.getCode = w.chains.home.client.getCode
    await w.base.op.guardianStatus(ctx)
    const a = await w.base.op.guardianSafes(ctx)
    expect([a.safes[1]!.known, a.safes[1]!.guardians.length, a.team.offered]).toEqual([false, 1, true])
  })

  test('a Safe on Ethereum that only a move of the account made counts as one of its Safes, with the switch off too', async () => {
    const w = account({ ...two, recovers: false })
    expect(await code(setHome(w))).toBe('GUARDIAN_NOT_OFFERED_REMOTE')
  })

  test("the team's Safe joins a file that every Safe holds, and a Safe of the owner's own is not offered beside another one of the account", async () => {
    const w = account({ ...two, teams: { current: TEAM_SAFE, beta: null, former: [] }, on: { home: [FILE], sibling: [FILE] } })
    const asked = w.base.op.prepareGuardian(ctx, { team: true })
    expect(await code(asked)).toBe('OK')
    expect((await asked).guardians).toEqual([TEAM])
    // Another Safe of the team is on one of them alone: there it would be one Mamoru does not know what to do with.
    const former = teamSafe([`0x${'31'.repeat(20)}`, `0x${'32'.repeat(20)}`])
    const x = account({ ...two, teams: { current: TEAM_SAFE, beta: null, former: [former] }, on: { home: [FILE], sibling: [FILE, former.address] } })
    expect(await code(x.base.op.prepareGuardian(ctx, { team: true }))).toBe('GUARDIAN_BLOCKED')
    const own = { guardian: STRANGER, proof: { kind: 'safe' } }
    expect(await code(w.base.op.prepareGuardian(ctx, own))).toBe('GUARDIAN_NOT_OFFERED_REMOTE')
  })
})

describe('what goes from the home to Ethereum', () => {
  const both = { current: TEAM_SAFE, beta: null, former: [] }
  const home = { ...two, on: { home: [FILE] } }

  test('a key nobody has shown to be of the account goes nowhere, and neither does the file beside it', async () => {
    for (const on of [[STRANGER], [FILE, STRANGER]]) {
      const w = account({ ...two, on: { home: on } })
      expect([on, await code(setSibling(w))]).toEqual([on, 'GUARDIAN_BLOCKED'])
      const a = await w.base.op.guardianSafes(ctx)
      expect(a.safes[0]).toMatchObject({ holdsFile: false, blocked: { code: 'OTHER_GUARDIANS' } })
      expect(a.file.state === 'set').toBe(false)
      expect(w.chains.sibling.sent).toEqual([])
    }
    // A file whose record was lost is one that is only found there.
    const lost = account(home)
    delete lost.base.acc.guardian
    expect(await code(setSibling(lost))).toBe('GUARDIAN_BLOCKED')
  })

  test('a home that has a recovery waiting, its module off or two needed gives nothing to the others', async () => {
    const h = (w: World) => w.chains.home.chain.held.get(RECOVERY_MODULE)!
    const cases: [string, (w: World) => void, string][] = [
      ['a recovery', (w) => (h(w).request = { executeAfter: 1_800_000_000n, newOwners: [STRANGER] }), 'RECOVERY_PENDING'],
      ['the module off', (w) => (w.chains.home.chain.modules = w.chains.home.chain.modules.filter((m) => m !== RECOVERY_MODULE)), 'GUARDIAN_BLOCKED'],
      ['two needed', (w) => (h(w).threshold = 2n), 'GUARDIAN_BLOCKED'],
    ]
    for (const [name, change, want] of cases) {
      const w = account(home)
      change(w)
      expect([name, await code(setSibling(w))]).toEqual([name, want])
    }
  })

  test('what the home holds is what two independent providers show: one alone, one of them twice, an old block and a read from before a move say nothing', async () => {
    const cases: [string, (w: World) => void, string][] = [
      ['both', () => {}, 'OK'],
      ['they differ', (w) => (w.witnesses.home[1]!.client = saying(w.chains.home, { guardians: [STRANGER] })), 'GUARDIAN_READ_UNAVAILABLE'],
      ['two of three', (w) => w.witnesses.home.push({ operator: 'three', client: saying(w.chains.home, { guardians: [] }) }), 'OK'],
      ['two against two', (w) => w.witnesses.home.push(...['three', 'four'].map((operator) => ({ operator, client: saying(w.chains.home, { guardians: [] }) }))), 'GUARDIAN_READ_UNAVAILABLE'],
      ['what is there only without a block', (w) => (w.witnesses.home = w.witnesses.home.map((x) => ({ ...x, client: pinned(w.chains.home) }))), 'OK'],
      ['two keys of one', (w) => (w.witnesses.home[1]!.operator = 'one'), 'GUARDIAN_NOT_OFFERED_REMOTE'],
      ['two keys of one that differ, and another', (w) => w.witnesses.home.push({ operator: 'one', client: saying(w.chains.home, { guardians: [] }) }), 'GUARDIAN_READ_UNAVAILABLE'],
      ['an old block', (w) => (w.witnesses.home[1]!.client = saying(w.chains.home, { age: 90 })), 'GUARDIAN_READ_UNAVAILABLE'],
      // The home of this world is at nonce 3.
      ['at the nonce of a move', (w) => void (w.base.acc.guardianMoves = [move('setup', FILE, 3n)]), 'GUARDIAN_READ_UNAVAILABLE'],
      ['past the nonce of a move', (w) => void (w.base.acc.guardianMoves = [move('setup', FILE, 2n)]), 'OK'],
      ['at the nonce of a move on another Safe', (w) => void (w.base.acc.guardianMoves = [move('setup', FILE, 3n, 1)]), 'OK'],
    ]
    for (const [name, change, want] of cases) {
      const w = account(home)
      change(w)
      ;(w.base.op as unknown as { cfg: OperatorConfig }).cfg.recoveryWitnesses = w.witnesses.home
      expect([name, await code(setSibling(w))]).toEqual([name, name === 'two keys of one' ? 'GUARDIAN_READ_UNAVAILABLE' : want])
      expect([name, w.chains.sibling.sent.length]).toEqual([name, want === 'OK' ? 1 : 0])
    }
    // With too few of them on either network the file is not offered to an account with a Safe there: it could not get to it.
    for (const net of ['home', 'sibling'] as const) {
      const w = account(two)
      w.witnesses[net].pop()
      expect([net, await code(setHome(w)), (await w.base.op.guardianSafes(ctx)).recovers]).toEqual([net, 'GUARDIAN_NOT_OFFERED_REMOTE', false])
    }
  })

  test('the nonce of each set-up that ran is kept, for no provider to show what was before it', async () => {
    const w = account({ ...two, teams: { current: TEAM_SAFE, beta: null, former: [] } })
    const [home, sibling] = [w.chains.home.chain.nonce, w.chains.sibling.chain.nonce]
    await setHome(w)
    expect([moves(w.base.acc), moves(w.base.acc, 1)]).toEqual([[`setup ${FILE} ${home}`], []])
    await setSibling(w)
    expect([moves(w.base.acc), moves(w.base.acc, 1)]).toEqual([[`setup ${FILE} ${home}`], [`setup ${FILE} ${sibling}`]])
    // The team's Safe beside it is of no list of files, and has one too.
    await w.base.op.submitGuardian(ctx, { ...approve(live, await w.base.op.prepareGuardian(ctx, { team: true })), team: TEAM })
    expect(moves(w.base.acc)).toEqual([`setup ${FILE} ${home}`, `setup ${getAddress(TEAM)} ${home + 1n}`])
    expect(moves(JSON.parse(w.base.disk.kept).k)).toEqual(moves(w.base.acc))
  })

  test('approved, and the file left the home before it was sent: nothing is sent, also when it left while the approval waited for its turn', async () => {
    const w = account(home)
    const p = await w.base.op.prepareGuardian(ctx, { chainId: 1 })
    const had = w.base.acc.guardian
    const gone = (g: Address[]) => void (w.chains.home.chain.held.get(RECOVERY_MODULE)!.guardians = g)
    w.chains.sibling.set({ queued: async () => gone([]) })
    expect(await code(w.base.op.submitGuardian(ctx, { ...approve(live, p), chainId: 1 }))).toBe('GUARDIAN_HOME_FIRST')
    // The account has no file any more. Here it has it again.
    expect(w.base.acc.guardian).toBeUndefined()
    w.base.acc.guardian = had
    gone([FILE])
    const q = await w.base.op.prepareGuardian(ctx, { chainId: 1 })
    gone([STRANGER])
    expect(await code(w.base.op.submitGuardian(ctx, { ...approve(live, q), chainId: 1 }))).toBe('GUARDIAN_BLOCKED')
    expect([w.chains.sibling.sent, w.base.acc.ethereumGuardianSends]).toEqual([[], undefined])
    // Another file of the account in its place.
    gone([OTHER.address as Address])
    w.base.acc.guardian = { address: OTHER.address, at: 'then', proof: { kind: 'file', nonce: '4' } }
    expect(await code(w.base.op.submitGuardian(ctx, { ...approve(live, q), chainId: 1 }))).toBe('GUARDIAN_STALE')
    expect(await code(w.base.op.submitGuardian(ctx, { ...approve(live, q), prepareId: 'x', chainId: 1 }))).toBe('PREPARE_NOT_FOUND')
  })

  test('RC-50: any of the three flags off stops the send there too, and never a removal', async () => {
    for (const flag of ['guardian_recovery', 'second_passkey_live', 'approve_any_passkey'] as const) {
      const w = account(home)
      const p = await w.base.op.prepareGuardian(ctx, { chainId: 1 })
      w.flags[flag] = false
      expect([flag, await code(w.base.op.submitGuardian(ctx, { ...approve(live, p), chainId: 1 }))]).toEqual([flag, 'GUARDIAN_NOT_OFFERED'])
      expect(w.chains.sibling.sent).toEqual([])
    }
  })

  test('the record of the home is not touched by what lands on another Safe', async () => {
    const w = account(home)
    const was = { ...w.base.acc.guardian }
    const done = await setSibling(w)
    expect([done.chainId, w.base.acc.guardian, w.base.acc.creationFileLeft]).toEqual([1, was as never, undefined])
  })

  test("the team's Safe goes with the file, and where one of the two is, only the other is asked for", async () => {
    const w = account({ ...two, teams: both, on: { home: [FILE, TEAM], sibling: [FILE] } })
    const p = await w.base.op.prepareGuardian(ctx, { chainId: 1 })
    expect(p.guardians).toEqual([TEAM])
    // The app says at the send which one this account can take: without it, nothing of the team.
    const signed = { ...approve(live, p), chainId: 1 }
    expect(await code(w.base.op.submitGuardian(ctx, signed))).toBe('TEAM_NOT_OFFERED')
    expect((await w.base.op.submitGuardian(ctx, { ...signed, team: TEAM })).state).toBe('done')
    const a = await w.base.op.guardianSafes(ctx)
    expect([a.file, a.team]).toEqual([{ address: FILE, on: 2, state: 'set', removing: null }, { offered: false, address: TEAM, on: 2, state: 'set', keys: 2, counts: true }])
    expect(guardians(w.chains.sibling).toSorted()).toEqual([FILE, TEAM].toSorted())
    expect((await account({ ...two, teams: both, on: { home: [FILE, TEAM], sibling: [TEAM] } }).base.op.prepareGuardian(ctx, { chainId: 1 })).guardians).toEqual([FILE])
  })

  test("a Safe of the team that is not offered any more stays where it is, and the file goes without it", async () => {
    const before = { current: null, beta: null, former: [TEAM_SAFE] }
    const w = account({ ...two, teams: before, on: { home: [FILE, TEAM] } })
    expect((await w.base.op.prepareGuardian(ctx, { chainId: 1 })).guardians).toEqual([FILE])
    expect(await code(setSibling(account({ ...two, teams: before, on: { home: [TEAM] } })))).toBe('TEAM_NOT_OFFERED')
    expect((await w.base.op.guardianSafes(ctx)).team).toEqual({ offered: false, address: TEAM, on: 1, state: 'partial', keys: 1, counts: false })
    // Switched off while the approval waited.
    const late = account({ ...two, teams: both, on: { home: [FILE, TEAM] } })
    const p = await late.base.op.prepareGuardian(ctx, { chainId: 1 })
    late.flags.team_guardian = false
    expect(await code(late.base.op.submitGuardian(ctx, { ...approve(live, p), chainId: 1, team: TEAM }))).toBe('GUARDIAN_STALE')
    expect(late.chains.sibling.sent).toEqual([])
    // And while the home is read: the file goes alone.
    const between = account({ ...two, teams: both, on: { home: [FILE, TEAM] } })
    for (const x of between.witnesses.home) {
      const real = x.client
      x.client = { ...real, getBlock: (async (...a: Parameters<typeof real.getBlock>) => ((between.flags.team_guardian = false), real.getBlock(...a))) as never } as typeof real
    }
    expect((await between.base.op.prepareGuardian(ctx, { chainId: 1 })).guardians).toEqual([FILE])
  })

  test('an account made with its file: once that one is off, a new file takes its place everywhere, and with the switch off none is recorded', async () => {
    const w = account({ ...two, on: { home: [STRANGER], sibling: [STRANGER] } })
    w.base.acc.ctx = { ...ctx, guardian: STRANGER }
    for (const c of [w.chains.home, w.chains.sibling]) c.chain.owners = [...OWNERS, getAddress(`0x5a7e${'0b'.repeat(18)}`) as Address]
    expect((await w.base.op.guardianSafes(ctx)).file).toMatchObject({ address: STRANGER, on: 2, state: 'set' })
    const off = async (chainId: number) => w.base.op.submitGuardianRemove(ctx, { ...approve(live, await w.base.op.prepareGuardianRemove(ctx, { guardian: STRANGER, chainId })), chainId })
    await off(8453)
    expect((await w.base.op.guardianSafes(ctx)).file).toEqual({ address: STRANGER, on: 1, state: 'partial', removing: STRANGER })
    // A new one waits until the old one is off everywhere.
    expect(await code(setHome(w))).toBe('GUARDIAN_BLOCKED')
    await off(1)
    expect((await w.base.op.guardianSafes(ctx)).file).toEqual({ address: null, on: 0, state: 'none', removing: null })
    expect(await code(setHome(w))).toBe('OK')
    expect(w.base.acc.guardian).toMatchObject({ address: FILE, proof: { kind: 'file' } })
    expect(await code(setSibling(w))).toBe('OK')
    expect((await w.base.op.guardianSafes(ctx)).file).toEqual({ address: FILE, on: 2, state: 'set', removing: null })

    for (const [recovers, want] of [[true, OTHER.address], [false, undefined]] as const) {
      const x = account({ recovers, on: { home: [OTHER.address as Address] } })
      x.base.acc.ctx = { ...ctx, guardian: STRANGER }
      await x.base.op.guardianStatus(ctx)
      expect([recovers, x.base.acc.creationFileLeft, x.base.acc.guardian?.address]).toEqual([recovers, true, want])
    }
  })
})

// The app asks its rule for a removal about the guardian the approval names, before it passes it on.
test('an approval of a removal that names another guardian than the prepared one is not sent, on any Safe; the same one goes with its own', async () => {
  const w = account({ sibling: true, remote: true, on: { home: [FILE], sibling: [FILE], remote: [FILE] } })
  const safes = [
    [w.base.op, ctx, 'home', {}],
    [w.base.op, ctx, 'sibling', { chainId: 1 }],
    [w.monad.op, monadCtx, 'remote', {}],
  ] as const
  for (const [op, who, name, there] of safes) {
    w.chains[name].chain.owners = [...OWNERS, getAddress(`0x5a7e${'0b'.repeat(18)}`) as Address]
    const p = await op.prepareGuardianRemove(who, { guardian: FILE, ...there })
    const send = (guardian: unknown) => op.submitGuardianRemove(who, { ...approve(live, p), ...there, guardian } as never)
    for (const guardian of [STRANGER, 'x', null, 7]) expect([name, guardian, await code(send(guardian))]).toEqual([name, guardian, 'GUARDIAN_STALE'])
    expect(w.chains[name].sent).toEqual([])
    expect(await send(FILE.toLowerCase())).toMatchObject({ state: 'done', action: 'remove' })
  }
})

// Spec 018 RC-13, RC-40: the Safe on Ethereum starts from the account's own set-up, so with the file of its creation.
describe('what a Safe made on Ethereum starts with', () => {
  const created = (o: Opts = {}) => {
    const w = account(o)
    w.base.acc.ctx = { ...ctx, guardian: STRANGER }
    ;(w.base.op as unknown as { oneAuthOnly: () => boolean }).oneAuthOnly = () => true
    return w
  }
  const starts = (w: World, at = { made: false, nonce: 0n }) => w.base.op.siblingGuardians(w.base.acc.ctx, at)
  /** Two providers and this operator's own find no Safe there. */
  const unmade = (w: World, net: 'home' | 'sibling' = 'home') => {
    for (const c of new Set([w.chains[net].client, ...w.witnesses[net].map((x) => x.client)])) {
      const real = c.getCode
      c.getCode = (async (a: Parameters<typeof real>[0]) => (isAddressEqual(a.address, HOME) ? undefined : real(a))) as never
    }
  }
  /** What a set-up changes there. */
  const change = (add: Address[], drop: Address[] = []): GuardianFollow => ({ module: RECOVERY_MODULE, enable: false, drop: drop.map((guardian) => ({ prev: getAddress(`0x${'0'.repeat(39)}1`) as Address, guardian, threshold: 1 })), add })
  const plainAccount = (o: Opts = {}) => {
    const w = account(o)
    ;(w.base.op as unknown as { oneAuthOnly: () => boolean }).oneAuthOnly = () => true
    return w
  }

  test('no operator recovers every Safe yet: made only while the home has what that set-up creates', async () => {
    expect([await starts(created({ recovers: false, on: { home: [STRANGER] } })), await starts(plainAccount({ recovers: false }))]).toEqual([null, null])
    // Its file left the home: the set-up would give it back its power there.
    const left = created({ recovers: false, on: { home: [] } })
    expect(await code(starts(left))).toBe('SIBLING_NOT_OFFERED')
    // Another one took its place, or is beside it.
    for (const home of [[FILE], [FILE, STRANGER]]) expect([home, await code(starts(created({ recovers: false, on: { home } })))]).toEqual([home, 'SIBLING_NOT_OFFERED'])
    // Set up after an account made with none.
    expect(await code(starts(plainAccount({ recovers: false, on: { home: [FILE] } })))).toBe('SIBLING_NOT_OFFERED')
  })

  test('a home that cannot be read is no home with nothing in it: later, not made', async () => {
    for (const recovers of [false, true]) {
      const w = created({ recovers, on: { home: [STRANGER] } })
      w.chains.home.client.getCode = (async () => Promise.reject(new Error('ECONNREFUSED'))) as never
      expect([recovers, await code(starts(w))]).toEqual([recovers, 'SIBLING_UNAVAILABLE'])
    }
    // What is on record is not there yet: its set-up is on its way, or that node is behind.
    const late = plainAccount({ on: { home: [] } })
    late.base.acc.guardian = { address: FILE, at: '2026-12-01T00:00:00.000Z', pending: { nonce: '3' } }
    expect(await code(starts(late))).toBe('SIBLING_UNAVAILABLE')
    // Nor is a home that no node finds. The Safe on Ethereum is not asked for it.
    unmade(late)
    let asked = 0
    for (const x of [late.chains.sibling, ...late.witnesses.sibling]) {
      const client = x.client as unknown as Record<string, (...a: unknown[]) => unknown>
      for (const [name, call] of Object.entries(client)) if (typeof call === 'function') client[name] = (...a) => (asked++, call(...a))
    }
    expect([await code(starts(late)), asked]).toEqual(['SIBLING_UNAVAILABLE', 0])
  })

  test('until then what stops it is what stopped it before, for one that is there too', async () => {
    const there = created({ ...two, recovers: false, on: { home: [], sibling: [STRANGER] } })
    expect([await code(starts(there)), await code(starts(there, { made: true, nonce: 3n }))]).toEqual(['SIBLING_NOT_OFFERED', 'SIBLING_FILE_THERE'])
    there.chains.sibling.chain.modules = []
    expect(await starts(there, { made: true, nonce: 3n })).toBeNull()
    // One with a file set up since is not in scope before every Safe is recovered.
    const since = [false, true].map((recovers) => plainAccount({ recovers, on: { home: [FILE] } }))
    expect(since.map((w) => w.base.op.siblingInScope(w.base.acc.ctx))).toEqual([false, true])
  })

  test('every Safe is recovered: with two recovery modules on, at home or there, nothing starts, and the home is not taken for one its file left', async () => {
    for (const net of ['home', 'sibling'] as const) {
      const w = created({ ...two, on: { home: [], sibling: [] } })
      w.chains[net].chain.modules = [...w.chains[net].chain.modules, LONG]
      w.chains[net].chain.held.set(LONG, { ...holding, guardians: [STRANGER] } as never)
      expect([net, await code(starts(w, { made: true, nonce: 3n }))]).toEqual([net, 'SIBLING_NOT_OFFERED'])
      expect([w.base.acc.creationFileLeft, w.base.acc.creationFileUnsure]).toEqual(net === 'home' ? [undefined, { nonce: '3' }] : [true, undefined])
    }
  })

  test('every Safe is recovered: one that is there has the file that left the home taken off it, in the same transaction', async () => {
    const w = created({ ...two, on: { home: [], sibling: [STRANGER] } })
    expect((await starts(w, { made: true, nonce: 3n }))?.drop.map((d) => d.guardian)).toEqual([STRANGER])
    // On disk too: the next one that asks may be another process.
    expect([w.base.acc.creationFileLeft, JSON.parse(w.base.disk.kept).k.creationFileLeft]).toEqual([true, true])
    // With the module of the home off the file can do nothing there, though the list keeps it.
    const off = created({ on: { home: [STRANGER] } })
    off.chains.home.chain.modules = []
    expect([await code(starts(off)), off.base.acc.creationFileLeft]).toEqual(['SIBLING_NOT_OFFERED', true])
  })

  test('every Safe is recovered: nothing starts out of scope, nor from a home that is not there and had lost its file', async () => {
    const out = plainAccount({ on: { home: [FILE] } })
    ;(out.base.op as unknown as { oneAuthOnly: () => boolean }).oneAuthOnly = () => false
    expect(await code(starts(out))).toBe('SIBLING_NOT_OFFERED')
    const none = created({ on: { home: [] } })
    for (const c of [none.chains.home.client, ...none.witnesses.home.map((x) => x.client)]) c.getCode = (async () => undefined) as never
    expect(await code(starts(none))).toBe('OK')
    none.base.acc.creationFileUnsure = { nonce: '3' }
    expect(await code(starts(none))).toBe('SIBLING_UNAVAILABLE')
    delete none.base.acc.creationFileUnsure
    none.base.acc.creationFileLeft = true
    expect(await code(starts(none))).toBe('SIBLING_UNAVAILABLE')
  })

  test('every Safe is recovered: a file that left the Safe on Ethereum is not put back there, with the home made or not, and one node does not say that it is there', async () => {
    const at = { made: true, nonce: 3n }
    for (const home of ['made', 'not made']) {
      const w = created({ ...two, on: { home: [STRANGER], sibling: [] } })
      if (home === 'not made') unmade(w)
      expect([home, await code(starts(w, at)), w.base.acc.filesHad]).toEqual([home, 'SIBLING_NOT_OFFERED', undefined])
      // This operator's own node is behind, and shows it: it needs nothing there, and two others say that it left.
      const own = w.chains.sibling.client
      for (const x of w.witnesses.sibling) x.client = { ...own }
      const real = own.readContract
      own.readContract = (async (a: { functionName: string }) => (a.functionName === 'getGuardians' ? [STRANGER] : real(a as never))) as never
      expect([home, (await code(starts(w, at))) === 'OK']).toEqual([home, false])
      const there = created({ ...two, on: { home: [STRANGER], sibling: [STRANGER] } })
      if (home === 'not made') unmade(there)
      expect([home, await starts(there, at)]).toEqual([home, null])
    }
  })

  test('every Safe is recovered: while a doubt about the home stays, what an older read shows of it is not known', async () => {
    const w = created({ on: { home: [STRANGER] } })
    for (const [nonce, want] of [['5', 'SIBLING_UNAVAILABLE'], ['3', 'SIBLING_UNAVAILABLE'], ['2', 'OK']] as const) {
      w.chains.home.chain.nonce = 3n
      w.base.acc.creationFileUnsure = { nonce }
      expect([nonce, await code(starts(w)), w.base.acc.creationFileUnsure as unknown]).toEqual([nonce, want, want === 'OK' ? undefined : { nonce }])
    }
    expect([w.base.acc.creationFileLeft, w.base.disk.saves]).toEqual([undefined, 1])
  })

  test('every Safe is recovered: one that is there and that no node finds is not read, and is not taken for one that starts anew', async () => {
    const w = created({ on: { home: [] } })
    expect((await starts(w))?.drop.map((d) => d.guardian)).toEqual([STRANGER])
    expect(await code(starts(w, { made: true, nonce: 0n }))).toBe('SIBLING_UNAVAILABLE')
    // Found, it is as it is: what the file asked for in between is there.
    const asked = created({ ...two, on: { home: [], sibling: [STRANGER] } })
    const held = asked.chains.sibling.chain.held.get(RECOVERY_MODULE)!
    asked.chains.sibling.chain.held.set(RECOVERY_MODULE, { ...held, request: { approvals: 1n, newThreshold: 1n, executeAfter: 9_999_999_999n, newOwners: [FILE] } } as never)
    expect(await code(starts(asked, { made: true, nonce: 3n }))).toBe('SIBLING_NOT_OFFERED')
  })

  test('what a read says of the file of the creation is on disk, or it is not known and the next read says it again', async () => {
    const kept = (w: World) => (({ creationFileLeft: left, creationFileUnsure: unsure }) => ({ left, unsure }))(JSON.parse(w.base.disk.kept).k ?? {})
    const now = (w: World) => ({ left: w.base.acc.creationFileLeft, unsure: w.base.acc.creationFileUnsure })
    const several = (w: World) => {
      w.chains.home.chain.modules = [...w.chains.home.chain.modules, LONG]
      w.chains.home.chain.held.set(LONG, { ...holding, guardians: [STRANGER] } as never)
    }
    const cases: [string, Address[], (w: World) => void, ReturnType<typeof now>, ReturnType<typeof now>, string][] = [
      ['it left', [], () => {}, { left: undefined, unsure: undefined }, { left: true, unsure: undefined }, 'OK'],
      ['it may have left', [], several, { left: undefined, unsure: undefined }, { left: undefined, unsure: { nonce: '3' } }, 'SIBLING_NOT_OFFERED'],
      ['it did not', [STRANGER], (w) => void (w.base.acc.creationFileUnsure = { nonce: '1' }), { left: undefined, unsure: { nonce: '1' } }, { left: undefined, unsure: undefined }, 'OK'],
    ]
    for (const [name, home, change, before, after, want] of cases)
      for (const recovers of [true, false]) {
        const w = created({ recovers, on: { home } })
        w.chains.home.chain.nonce = 3n
        change(w)
        w.base.disk.full = true
        const spy = spyOn(console, 'error').mockImplementation(() => {})
        const full = await code(starts(w))
        spy.mockRestore()
        expect([name, recovers, full, now(w)]).toEqual([name, recovers, recovers ? 'SIBLING_UNAVAILABLE' : 'GUARDIAN_READ_UNAVAILABLE', before])
        w.base.disk.full = false
        // Until every operator recovers every Safe one whose file left is not made there at all.
        expect([name, recovers, await code(starts(w)), now(w), kept(w)]).toEqual([name, recovers, recovers || name === 'it did not' ? want : 'SIBLING_NOT_OFFERED', after, after])
      }
  })

  test('every Safe is recovered: what Ethereum cannot say, or cannot take, stops it', async () => {
    const at = { made: true, nonce: 3n }
    const both = { current: TEAM_SAFE, beta: null, former: [] }
    const says = async (o: Opts, change: (w: World) => void = () => {}, plainOne = true) => {
      const w = (plainOne ? plainAccount : created)({ ...two, ...o })
      change(w)
      return code(starts(w, at))
    }
    const file = { on: { home: [FILE] } }
    const team = { teams: both, on: { home: [FILE, TEAM] } }
    const answers = (address: string, code: () => unknown) => (w: World) => {
      const real = w.chains.sibling.client.getCode
      w.chains.sibling.client.getCode = (async (a: Parameters<typeof real>[0]) => (isAddressEqual(a.address, address as Address) ? code() : real(a))) as never
    }
    expect([await says(file), await says(team)]).toEqual(['OK', 'OK'])
    expect([
      ['that Safe is not read', await says(file, answers(HOME, () => Promise.reject(new Error('ECONNREFUSED'))))],
      ['no signer of a new passkey there', await says({ ...file, factory: false })],
      ['nor is that read', await says({ ...file, factory: null })],
      ['the module there has other code', await says(file, answers(RECOVERY_MODULE, () => '0x6001'))],
      ["the team's Safe has a module there", await says(team, (w) => void w.chains.sibling.team!.modules.push(STRANGER))],
      ["the team's Safe is not offered to it", await says({ ...team, teams: { current: null, beta: null, former: [TEAM_SAFE] } })],
      // An address that no Safe of that network can have for a guardian.
      ['not one that can be there', await says({ on: { home: [LONG] } }, (w) => void (w.base.acc.guardian = { address: LONG, at: '', proof: { kind: 'file', nonce: '2' } }))],
    ]).toEqual([
      ['that Safe is not read', 'SIBLING_UNAVAILABLE'],
      ['no signer of a new passkey there', 'SIBLING_NOT_OFFERED'],
      ['nor is that read', 'SIBLING_UNAVAILABLE'],
      ['the module there has other code', 'SIBLING_UNAVAILABLE'],
      ["the team's Safe has a module there", 'SIBLING_NOT_OFFERED'],
      ["the team's Safe is not offered to it", 'SIBLING_NOT_OFFERED'],
      ['not one that can be there', 'SIBLING_NOT_OFFERED'],
    ])
    // With nothing to put there the passkey's signer is not asked for.
    expect(await says({ on: { home: [] }, factory: null })).toBe('OK')
  })

  test('every Safe is recovered: the set-up leaves it with the guardians of the home, no more and no less', async () => {
    const drop = { prev: getAddress(`0x${'0'.repeat(39)}1`), guardian: STRANGER }
    expect(await starts(created({ on: { home: [STRANGER] } }))).toBeNull()
    expect(await starts(created({ on: { home: [] } }))).toEqual({ module: RECOVERY_MODULE, enable: false, drop: [{ ...drop, threshold: 0 }], add: [] })
    // A home without the file it was created with, and with another one proved to be of the account.
    const other = created({ on: { home: [FILE] } })
    expect(await starts(other)).toEqual({ module: RECOVERY_MODULE, enable: false, drop: [{ ...drop, threshold: 1 }], add: [FILE] })
    expect(await starts(plainAccount({ on: { home: [FILE] } }))).toEqual({ module: RECOVERY_MODULE, enable: true, drop: [], add: [FILE] })
    // One that nobody proved is not copied, and the Safe is not made without it either.
    const unknown = plainAccount({ on: { home: [STRANGER] } })
    expect(await code(starts(unknown))).toBe('SIBLING_NOT_OFFERED')
  })

  test('what the home has is not left to one provider, and a file that left that Safe does not come back with its set-up', async () => {
    const w = plainAccount({ on: { home: [FILE] } })
    w.witnesses.home[1]!.client = saying(w.chains.home, { guardians: [] })
    expect(await code(starts(w))).toBe('SIBLING_UNAVAILABLE')
    // Until every Safe is recovered nothing is added there, and it is the one node of today.
    const today = plainAccount({ recovers: false })
    today.witnesses.home.length = 0
    expect(await starts(today)).toBeNull()

    const left = plainAccount({ ...two, on: { home: [FILE] } })
    left.base.acc.filesHad = [{ address: FILE, chainId: 1, safe: HOME }]
    expect(await code(starts(left))).toBe('SIBLING_NOT_OFFERED')
  })

  test('a file whose set-up was sent there goes again with the same nonce, and not once that Safe is past it', async () => {
    const w = plainAccount({ ...two, on: { home: [FILE] } })
    w.base.op.siblingGuardiansSent('k', change([FILE]), 3n)
    const sent = [{ address: FILE, chainId: 1, safe: HOME, sent: '3' }]
    expect([w.base.acc.filesHad, JSON.parse(w.base.disk.kept).k?.filesHad]).toEqual([sent, sent])
    // The same one: that Safe runs it once, and nobody else is asked.
    const others = w.witnesses.sibling.splice(0)
    expect(await starts(w, { made: true, nonce: 3n }).then((f) => f?.add, (e: HttpError) => e.code)).toEqual([FILE])
    expect(await code(starts(w, { made: true, nonce: 4n }))).toBe('SIBLING_UNAVAILABLE')
    w.witnesses.sibling.push(...others)
    w.chains.sibling.chain.nonce += 1n
    expect(await code(starts(w, { made: true, nonce: 4n }))).toBe('SIBLING_NOT_OFFERED')
  })

  test('what is not on disk is not sent, nor for an account that is not known here', () => {
    const w = plainAccount({ on: { home: [FILE] } })
    w.base.disk.full = true
    expect(() => w.base.op.siblingGuardiansSent('k', change([FILE]), 0n)).toThrow('ENOSPC')
    expect(w.base.acc.filesHad).toBeUndefined()
    expect(() => w.base.op.siblingGuardiansSent('another', change([FILE]), 0n)).toThrow('not known here')
    // Nothing is added: there is nothing to keep.
    w.base.op.siblingGuardiansSent('k', change([]), 0n)
    expect(w.base.disk.saves).toBe(0)
  })

  test('once that set-up ran, the Safe has had what it put there, from the nonce that it spent', async () => {
    const w = plainAccount({ on: { home: [FILE] } })
    w.base.op.siblingGuardiansSent('k', change([FILE]), 4n)
    expect(moves(w.base.acc, 1)).toEqual([])
    w.base.op.siblingGuardiansSet('k', change([FILE]))
    expect([w.base.acc.filesHad, moves(w.base.acc, 1)]).toEqual([[{ address: FILE, chainId: 1, safe: HOME }], [`setup ${FILE} 4`]])
    w.base.op.siblingGuardiansSet('another', change([FILE]))
    // Told again on each pass while its row waits: nothing is written for it.
    const { saves } = w.base.disk
    for (let i = 0; i < 3; i++) w.base.op.siblingGuardiansSet('k', change([FILE]))
    expect([w.base.disk.saves, moves(w.base.acc, 1)]).toEqual([saves, [`setup ${FILE} 4`]])
  })

  test('what that set-up did is on disk, or it is not told as kept; the file it takes off is on the list too, and its removal is noted before it is sent', async () => {
    const [mine, there] = [{ address: FILE, chainId: 1, safe: HOME }, { address: STRANGER, chainId: 1, safe: HOME }]
    const w = created({ on: { home: [FILE] } })
    const disk = () => ((k: AccountState) => [k.filesHad, moves(k, 1)])(JSON.parse(w.base.disk.kept).k ?? {})
    w.base.disk.full = true
    expect(() => w.base.op.siblingGuardiansSent('k', change([FILE], [STRANGER]), 0n)).toThrow('ENOSPC')
    expect([w.base.acc.filesHad, moves(w.base.acc, 1)]).toEqual([undefined, []])
    w.base.disk.full = false
    w.base.op.siblingGuardiansSent('k', change([FILE], [STRANGER]), 0n)
    // On that Safe until it runs.
    const sent = [[there, { ...mine, sent: '0' }], [`removal ${STRANGER} 0`]]
    expect(disk()).toEqual(sent)
    w.base.disk.full = true
    expect(() => w.base.op.siblingGuardiansSet('k', change([FILE], [STRANGER]))).toThrow('ENOSPC')
    expect([w.base.acc.filesHad, moves(w.base.acc, 1)]).toEqual(sent)
    w.base.disk.full = false
    w.base.op.siblingGuardiansSet('k', change([FILE], [STRANGER]))
    expect(disk()).toEqual([[{ ...there, gone: true }, mine], [`removal ${STRANGER} 0`, `setup ${FILE} 0`]])
  })
})

describe('taking it off', () => {
  const on = { home: [FILE], sibling: [FILE] }
  const off = {
    home: async (w: World, guardian: Address = FILE) => w.base.op.submitGuardianRemove(ctx, approve(live, await w.base.op.prepareGuardianRemove(ctx, { guardian }))),
    sibling: async (w: World, guardian: Address = FILE) => w.base.op.submitGuardianRemove(ctx, { ...approve(live, await w.base.op.prepareGuardianRemove(ctx, { guardian, chainId: 1 })), chainId: 1 }),
  }
  const SECOND = getAddress(`0x5a7e${'0b'.repeat(18)}`) as Address
  // Each Safe keeps a second signer, or taking off its last way back would be refused.
  const removable = (o: Opts = {}) => {
    const w = account({ ...two, on, ...o })
    for (const c of Object.values(w.chains)) c.chain.owners = [...OWNERS, SECOND]
    return w
  }
  const fileOf = async (w: World) => (await w.base.op.guardianSafes(ctx)).file
  const outside = (c: Chain, g: Address[]) => (Object.assign(c.chain.held.get(RECOVERY_MODULE)!, { guardians: g, threshold: g.length ? 1n : 0n }), (c.chain.nonce += 1n))
  const unread = (w: World) => {
    const real = w.chains.sibling.client.getCode
    w.chains.sibling.client.getCode = (async () => Promise.reject(new Error('HTTP 503'))) as never
    return () => (w.chains.sibling.client.getCode = real)
  }

  test('RCS-24: not removed while one Safe still holds it or cannot be read; it goes on from there', async () => {
    const w = removable()
    await off.home(w)
    const back = unread(w)
    expect(await fileOf(w)).toEqual({ address: null, on: 0, state: 'partial', removing: null })
    back()
    expect(await fileOf(w)).toEqual({ address: FILE, on: 1, state: 'partial', removing: FILE })
    // It was seen there: from now on a read that fails does not hide it.
    const again = unread(w)
    expect(await fileOf(w)).toEqual({ address: FILE, on: 0, state: 'partial', removing: FILE })
    again()
    await off.sibling(w)
    expect(await fileOf(w)).toEqual({ address: null, on: 0, state: 'none', removing: null })
    unread(w)
    expect((await fileOf(w)).removing).toBeNull()
  })

  test('a removal that fails takes nothing off, and one made elsewhere is seen; the home that cannot be read says nothing of it', async () => {
    const w = removable()
    w.chains.home.set({ send: 'reverted' })
    expect(await code(off.home(w))).toBe('GUARDIAN_SEND_FAILED')
    expect(await fileOf(w)).toEqual({ address: FILE, on: 2, state: 'set', removing: null })
    outside(w.chains.home, [])
    expect(await fileOf(w)).toMatchObject({ on: 1, state: 'partial', removing: FILE })
    w.chains.home.client.getCode = (async () => Promise.reject(new Error('HTTP 503'))) as never
    expect((await fileOf(w)).removing).toBeNull()
  })

  test('the file of its creation that left the home before anybody looked is still being taken off; one nobody showed to be its file is not', async () => {
    const w = removable({ on: { home: [], sibling: [STRANGER] } })
    w.base.acc.ctx = { ...ctx, guardian: STRANGER }
    expect(w.base.acc.filesHad).toBeUndefined()
    expect((await fileOf(w)).removing).toBe(STRANGER)
    const x = removable({ on: { home: [STRANGER], sibling: [STRANGER] } })
    await x.base.op.guardianSafes(ctx)
    outside(x.chains.home, [])
    expect([x.base.acc.filesHad?.length, (await fileOf(x)).removing]).toEqual([2, null])
  })

  test('two files, one after the other: each is looked for until no Safe has it', async () => {
    const w = removable({ on: { home: [OTHER.address as Address], sibling: [OTHER.address as Address] } })
    w.base.acc.guardian = { address: OTHER.address, at: 'then', proof: { kind: 'file', nonce: '2' } }
    await w.base.op.guardianSafes(ctx)
    outside(w.chains.home, [])
    await w.base.op.guardianStatus(ctx)
    outside(w.chains.home, [FILE])
    w.base.acc.guardian = { address: FILE, at: 'then', proof: { kind: 'file', nonce: '3' } }
    expect(await fileOf(w)).toEqual({ address: FILE, on: 1, state: 'partial', removing: OTHER.address as Address })
    await off.home(w)
    expect((await fileOf(w)).removing).toBe(OTHER.address as Address)
    await off.sibling(w, OTHER.address as Address)
    expect(await fileOf(w)).toEqual({ address: null, on: 0, state: 'none', removing: null })
    expect(w.base.acc.filesHad).toHaveLength(3)
    for (const key of [file, OTHER]) expect(await code(w.base.op.prepareGuardian(ctx, await body(key)))).toBe('GUARDIAN_FILE_USED')
  })

  test('the last way back into one Safe stays there while the home holds it; one that the home does not hold any more goes, and so does one nobody knows', async () => {
    const w = removable()
    w.chains.sibling.chain.owners = [...OWNERS]
    expect(await code(off.sibling(w))).toBe('GUARDIAN_LAST_METHOD')
    await off.home(w)
    expect(await code(off.sibling(w))).toBe('OK')
    expect(await fileOf(w)).toEqual({ address: null, on: 0, state: 'none', removing: null })
    // The file it was created with, the same: whoever has a file that was lost and taken off at home could still recover this one.
    const y = removable({ on: { home: [STRANGER], sibling: [STRANGER] } })
    y.base.acc.ctx = { ...ctx, guardian: STRANGER }
    y.chains.sibling.chain.owners = [...OWNERS]
    expect(await code(off.sibling(y, STRANGER))).toBe('GUARDIAN_LAST_METHOD')
    await off.home(y, STRANGER)
    expect(await code(off.sibling(y, STRANGER))).toBe('OK')
    const x = removable({ on: { home: [FILE], sibling: [STRANGER] } })
    x.chains.sibling.chain.owners = [...OWNERS]
    expect(await code(off.sibling(x, STRANGER))).toBe('OK')
  })

  // Ethereum through the operator of the home, which has a record; Monad through its own, which has none.
  const THERE = [['sibling', { chainId: 1 }], ['remote', there]] as const
  const Y = OTHER.address as Address
  const last = (o: Opts, net: 'sibling' | 'remote', signers = [...OWNERS]) => {
    const w = account({ ...three, teams: { current: TEAM_SAFE, beta: null, former: [] }, ...o })
    w.chains[net].chain.owners = signers
    return w
  }
  /** What the home's recovery module holds from now on. */
  const homeHolds = (w: World, g: Address[]) => {
    const module = w.chains.home.chain.held.get(RECOVERY_MODULE)
    if (!module) throw new Error('that home has no recovery module')
    Object.assign(module, { guardians: g, threshold: g.length ? 1n : 0n })
  }
  const asks = (w: World, at: object, guardian: Address) => w.base.op.prepareGuardianRemove(ctx, { ...at, guardian })
  const sends = (w: World, at: object, p: Awaited<ReturnType<typeof asks>>) => w.base.op.submitGuardianRemove(ctx, { ...approve(live, p), ...at })

  test('on either network the home alone says what is a way back there, for the team as for a file: what it holds stays while it is the last one, and nothing else does', async () => {
    const [OK, LAST] = ['OK', 'GUARDIAN_LAST_METHOD']
    const cases: [string, Address[], Address[], Address, string, AccountState['guardian']?][] = [
      ['the team, with a file left on the home', [FILE], [TEAM], TEAM, OK],
      ['the team, with that file beside it', [FILE], [TEAM, FILE], TEAM, OK],
      ['the team, with nobody left on the home', [], [TEAM], TEAM, OK],
      ['a file changed for another, on record', [Y], [FILE], FILE, OK, { address: Y, at: 'then', proof: { kind: 'file', nonce: '2' } }],
      ['a file changed for another that is on record with no proof', [Y], [FILE], FILE, OK, { address: Y, at: 'then' }],
      ['a file changed for another, with the first one still on record', [Y], [FILE], FILE, OK, { address: FILE, at: 'then', proof: { kind: 'file', nonce: '2' } }],
      ['a file taken off outside Mamoru, on record still', [], [FILE], FILE, OK, { address: FILE, at: 'then', proof: { kind: 'file', nonce: '2' } }],
      ['a file, with the team left on both', [TEAM], [FILE, TEAM], FILE, OK],
      ['the team that the home has, beside a file that left it', [TEAM], [FILE, TEAM], TEAM, LAST],
      ['the file that the home has, beside the team that left it', [FILE], [FILE, TEAM], FILE, LAST],
      ['the file that the home has', [FILE], [FILE], FILE, LAST],
      ['the team that the home has', [TEAM], [TEAM], TEAM, LAST],
      ['the new file, with the first one still on record', [Y], [Y], Y, LAST, { address: FILE, at: 'then', proof: { kind: 'file', nonce: '2' } }],
      ['one of two that the home has', [FILE, TEAM], [FILE, TEAM], FILE, OK],
      ['the team beside a file whose record has no proof', [Y, TEAM], [Y, TEAM], TEAM, OK, { address: Y, at: 'then' }],
      ['one of two keys that the home has: the other may be nobody\'s', [FILE, STRANGER], [FILE, STRANGER], FILE, LAST],
      ['one of two keys that the home has, alone there', [FILE, STRANGER], [FILE], FILE, LAST],
    ]
    for (const [net, at] of THERE)
      for (const [name, home, held, goes, want, record] of cases) {
        const w = last({ on: { home, [net]: held } }, net)
        if (record) w.base.acc.guardian = record
        const p = asks(w, at, goes)
        expect([net, name, await code(p)]).toEqual([net, name, want])
        if (want !== OK) continue
        expect([net, name, await code(sends(w, at, await p)), guardians(w.chains[net])]).toEqual([net, name, OK, held.filter((g) => g !== goes)])
      }
    // One that the home keeps with the module off has no power there: it is not the one that stays.
    for (const [net, at] of THERE) {
      const w = last({ on: { home: [FILE], [net]: [FILE] } }, net)
      w.chains.home.chain.modules = w.chains.home.chain.modules.filter((m) => m !== RECOVERY_MODULE)
      expect([net, await code(asks(w, at, FILE))]).toEqual([net, OK])
    }
    // On the home itself what is known of each one decides: the one nobody knows goes, and the account's own stays.
    const w = account({ ...two, on: { home: [FILE, STRANGER] } })
    expect([await code(asks(w, {}, STRANGER)), await code(asks(w, {}, FILE))]).toEqual([OK, LAST])
  })

  test('with the home not read nobody knows whether it is the last one, whoever stays beside it: with one signer there, try again; with two it goes', async () => {
    for (const [net, at] of THERE)
      for (const [home, held, goes] of [[[], [FILE], FILE], [[FILE], [TEAM], TEAM], [[FILE], [FILE], FILE], [[FILE], [FILE, Y], FILE], [[FILE], [Y, FILE], Y], [[FILE], [FILE, TEAM], FILE], [[FILE], [FILE, TEAM], TEAM], [[FILE, TEAM], [FILE, TEAM], FILE]] as [Address[], Address[], Address][]) {
        const w = last({ on: { home, [net]: held } }, net)
        const real = w.chains.home.client.getCode
        // Of the home alone: what the team's Safe is on Base is still read.
        const says = (of: World, answer: () => Promise<undefined>) => void (of.chains.home.client.getCode = (async (a: Parameters<typeof real>[0]) => (isAddressEqual(a.address, HOME) ? answer() : real(a))) as never)
        const [down, up] = [() => says(w, () => Promise.reject(new Error('HTTP 503'))), () => void (w.chains.home.client.getCode = real)]
        const why = (p: Promise<unknown>) => p.then(() => 'OK', (e: HttpError) => `${e.status} ${e.code}: ${e.message}`)
        const UNREAD = '503 GUARDIAN_READ_UNAVAILABLE: your Safe on Base could not be read just now: nothing changed, try again in a minute'
        down()
        expect([net, await why(asks(w, at, goes))]).toEqual([net, UNREAD])
        // Nor is it known from a node that has no Safe there.
        says(w, async () => undefined)
        expect([net, await why(asks(w, at, goes))]).toEqual([net, UNREAD])
        up()
        // One that was approved while the home held none of them, and is sent now: not read, no; read, by what the home holds, and that approval is still good.
        homeHolds(w, [])
        const p = await asks(w, at, goes)
        homeHolds(w, home)
        down()
        expect([net, held, await why(sends(w, at, p)), w.chains[net].sent]).toEqual([net, held, UNREAD, []])
        up()
        const stays = home.includes(goes) && !held.some((g) => g !== goes && home.includes(g))
        expect([net, held, await code(sends(w, at, p))]).toEqual([net, held, stays ? 'GUARDIAN_LAST_METHOD' : 'OK'])
        const x = last({ on: { home, [net]: held } }, net, [...OWNERS, SECOND])
        says(x, () => Promise.reject(new Error('HTTP 503')))
        expect([net, held, await code(asks(x, at, goes).then((p) => sends(x, at, p))), guardians(x.chains[net])]).toEqual([net, held, 'OK', held.filter((g) => g !== goes)])
      }
    // One of the team's that does not count goes, whatever is not known of the home.
    for (const [net, at] of THERE) {
      const w = last({ on: { home: [FILE], [net]: [FILE, TEAM] }, teams: { current: null, beta: null, former: [TEAM_SAFE] } }, net)
      const real = w.chains.home.client.getCode
      w.chains.home.client.getCode = (async (a: Parameters<typeof real>[0]) => (isAddressEqual(a.address, HOME) ? Promise.reject(new Error('HTTP 503')) : real(a))) as never
      expect([net, await code(asks(w, at, FILE)), await code(asks(w, at, TEAM).then((p) => sends(w, at, p))), guardians(w.chains[net])]).toEqual([net, 'GUARDIAN_READ_UNAVAILABLE', 'OK', [FILE]])
    }
    // With two recovery modules on the home, what the second one holds was not read: it is not said to be of a minute. Nor does the team's Safe stay by what
    // the first one holds.
    for (const [net, at] of THERE)
      for (const [home, held] of [[[], [FILE]], [[FILE], [FILE, Y]], [[FILE], [FILE, TEAM]], [[FILE, TEAM], [FILE, TEAM]]] as [Address[], Address[]][]) {
        const with_ = (signers: Address[]) => {
          const w = last({ on: { home, [net]: held } }, net, signers)
          const { chain } = w.chains.home
          const one = [...chain.modules]
          chain.held.set(LONG, { ...holding, guardians: [FILE] } as never)
          return { w, two: (on: boolean) => void (chain.modules = on ? [...one, LONG] : one), on: () => [RECOVERY_MODULE, LONG].filter((m) => chain.modules.includes(m)).length }
        }
        const { w, two, on } = with_([...OWNERS])
        two(true)
        expect([net, held, on(), await code(asks(w, at, FILE))]).toEqual([net, held, 2, 'GUARDIAN_LAST_METHOD'])
        two(false)
        homeHolds(w, [])
        const p = await asks(w, at, FILE)
        two(true)
        homeHolds(w, home)
        expect([net, held, await code(sends(w, at, p)), w.chains[net].sent]).toEqual([net, held, 'GUARDIAN_LAST_METHOD', []])
        const x = with_([...OWNERS, SECOND])
        x.two(true)
        expect([net, held, await code(asks(x.w, at, FILE).then((q) => sends(x.w, at, q))), guardians(x.w.chains[net])]).toEqual([net, held, 'OK', held.filter((g) => g !== FILE)])
      }
  })

  const THIRD = getAddress(`0x5a7e${'0c'.repeat(18)}`) as Address
  // otto/mamoru#671: the home took a signer off and still opens. The other Safe would be left with one, so what else opens it is asked, of the home too.
  const signers = (o: Opts, net: 'sibling' | 'remote') => {
    const w = last(o, net, [SECOND, ...OWNERS])
    // What says that a signer change landed is a block some way under the head.
    Object.assign(w.chains[net].client, { getBlockNumber: async () => 10_000n, getTransactionCount: async () => 1 })
    const [op, who, at] = net === 'sibling' ? [w.base.op, ctx, { chainId: 1 }] as const : [w.monad.op, monadCtx, {}] as const
    const asks = () => op.prepareBackupOwner(who, { ...at, remove: SECOND, intendedOwners: OWNERS } as never)
    const sends = (p: Awaited<ReturnType<typeof asks>>) => op.submitBackupOwner(who, { ...approve(live, p), ...at, namedRemove: SECOND } as never)
    const held = (g: Address[]) => void Object.assign(w.chains.home.chain.held.get(RECOVERY_MODULE)!, { guardians: g, threshold: g.length ? 1n : 0n })
    /** What the read of the recovery on the home does: its owners are read apart. */
    const real = w.chains.home.client.getCode
    const home = (says: 'read' | 'down' | 'none') => void (w.chains.home.client.getCode = says === 'read' ? real : ((async (a: Parameters<typeof real>[0]) => (!isAddressEqual(a.address, HOME) ? real(a) : says === 'none' ? undefined : Promise.reject(new Error('HTTP 503')))) as never))
    return { w, asks, sends, held, home, left: () => w.chains[net].chain.owners }
  }

  test('otto/mamoru#671: a signer goes from another Safe only while a way back stays that the home has now, whatever the record says of it', async () => {
    const [OK, LAST] = ['OK', 'SIGNER_LAST_METHOD']
    const cases: [string, Address[], Address[], string, AccountState['guardian']?][] = [
      ['a file that the home has', [FILE], [FILE], OK],
      ['the team that the home has', [TEAM], [TEAM], OK],
      ['both', [FILE, TEAM], [FILE, TEAM], OK],
      ['the file of the home, beside the team that left it', [FILE], [FILE, TEAM], OK],
      ['nothing', [FILE], [], LAST],
      ['a file that left the home, on record still', [], [FILE], LAST, { address: FILE, at: 'then', proof: { kind: 'file', nonce: '2' } }],
      ['a file changed for another', [Y], [FILE], LAST, { address: FILE, at: 'then', proof: { kind: 'file', nonce: '2' } }],
      ['the new file, with the first one still on record', [Y], [Y], OK, { address: FILE, at: 'then', proof: { kind: 'file', nonce: '2' } }],
      ['the team that left the home, with a file there', [FILE], [TEAM], LAST],
      ['the team that left the home, with nobody there', [], [TEAM], LAST],
      ["two keys that the home has: either may be nobody's", [FILE, STRANGER], [FILE, STRANGER], LAST],
    ]
    for (const net of ['sibling', 'remote'] as const)
      for (const [name, home, there, want, record] of cases) {
        const s = signers({ on: { home, [net]: there } }, net)
        if (record) for (const acc of [s.w.base.acc, s.w.monad.acc]) acc.guardian = record
        const p = s.asks()
        expect([net, name, await code(p)]).toEqual([net, name, want])
        if (want === OK) {
          // What the home holds when it is sent decides, and not what it held when it was asked for.
          s.held([])
          expect([net, name, await code(s.sends(await p)), s.w.chains[net].sent]).toEqual([net, name, LAST, []])
          s.held(home)
          expect([net, name, await code(s.asks().then(s.sends)), s.left()]).toEqual([net, name, OK, OWNERS])
        }
      }
  })

  test('otto/mamoru#671: with the home not read it is "not now", and with two ways to sign left nobody has to know', async () => {
    const why = (p: Promise<unknown>) => p.then(() => 'OK', (e: HttpError) => `${e.status} ${e.code}`)
    const UNREAD = '503 BACKUP_READ_UNAVAILABLE'
    for (const net of ['sibling', 'remote'] as const)
      for (const says of ['down', 'none'] as const) {
        const s = signers({ on: { home: [FILE], [net]: [FILE] } }, net)
        const p = await s.asks()
        s.home(says)
        expect([net, says, await why(s.asks())]).toEqual([net, says, UNREAD])
        s.home('read')
        const q = await s.asks()
        s.home(says)
        expect([net, says, await why(s.sends(q)), s.w.chains[net].sent]).toEqual([net, says, UNREAD, []])
        expect(p.safeTxHash).toBe(q.safeTxHash)
        // Two are left: it goes.
        const two = signers({ on: { home: [FILE], [net]: [FILE] } }, net)
        two.w.chains[net].chain.owners = [SECOND, THIRD, ...OWNERS]
        two.w.chains.home.chain.owners = [THIRD, ...OWNERS]
        two.home(says)
        const at = net === 'sibling' ? { chainId: 1 } : {}
        const [op, who] = net === 'sibling' ? [two.w.base.op, ctx] : [two.w.monad.op, monadCtx]
        const r = op.prepareBackupOwner(who, { ...at, remove: SECOND, intendedOwners: [THIRD, ...OWNERS] } as never)
        expect([net, says, await why(r)]).toEqual([net, says, 'OK'])
      }
    // An add takes no way in off anything: the recovery of the home is not asked about, so it can be down.
    for (const net of ['sibling', 'remote'] as const) {
      const s = signers({ on: { home: [FILE], [net]: [FILE] } }, net)
      s.w.chains[net].chain.owners = [...OWNERS]
      s.w.chains.home.chain.owners = [THIRD, ...OWNERS]
      const code = spyOn(s.w.chains.home.client, 'getCode')
      const [op, who, at] = net === 'sibling' ? [s.w.base.op, ctx, { chainId: 1 }] as const : [s.w.monad.op, monadCtx, {}] as const
      const added = await why(op.prepareBackupOwner(who, { ...at, backup: THIRD, intendedOwners: [THIRD, ...OWNERS] } as never))
      expect([net, added, code.mock.calls.length]).toEqual([net, 'OK', 0])
    }
    // Two recovery modules on the home: what the second one holds was not read, so none there is the one that stays.
    for (const net of ['sibling', 'remote'] as const) {
      const s = signers({ on: { home: [FILE], [net]: [FILE] } }, net)
      const { chain } = s.w.chains.home
      chain.held.set(LONG, { ...holding, guardians: [FILE] } as never)
      chain.modules = [...chain.modules, LONG]
      expect([net, await code(s.asks())]).toEqual([net, 'SIGNER_LAST_METHOD'])
    }
  })

  test('nothing is taken off until the list is on disk; what is on it already goes with a full disk too, and a restart knows of it', async () => {
    const w = removable()
    w.base.disk.full = true
    expect([await code(off.home(w)), w.base.acc.filesHad, w.chains.home.sent]).toEqual(['GUARDIAN_SEND_FAILED', undefined, []])
    // Seen, and only in memory: that is not on disk either.
    await w.base.op.guardianStatus(ctx)
    expect([await code(off.home(w)), w.base.acc.filesHad?.length, w.chains.home.sent]).toEqual(['GUARDIAN_SEND_FAILED', 1, []])
    w.base.disk.full = false
    await w.base.op.guardianStatus(ctx)
    w.base.disk.full = true
    expect([await code(off.home(w)), guardians(w.chains.home)]).toEqual(['OK', []])
    w.base.disk.full = false
    w.restart()
    expect((await fileOf(w)).removing).toBe(FILE)
    expect(await code(w.base.op.prepareGuardian(ctx, await body()))).toBe('GUARDIAN_FILE_USED')
    expect(await code(off.sibling(w))).toBe('OK')
    expect(await code(w.base.op.prepareGuardian(ctx, await body()))).toBe('GUARDIAN_FILE_USED')
  })

  test('refused as today while the recovery on every Safe is not there', async () => {
    const w = removable({ recovers: false })
    w.base.op.siblingStarted = () => true
    expect(await code(off.home(w))).toBe('GUARDIAN_NOT_OFFERED_REMOTE')
    // A Safe there that a withdrawal made and no set-up of Mamoru's: the gate did not know of it before either, and it is not changed here.
    const made = removable({ recovers: false })
    expect([await code(off.home(made)), guardians(made.chains.home), guardians(made.chains.sibling)]).toEqual(['OK', [], [FILE]])
  })

  test('RECOVERS_EVERY_SAFE cannot go true while the removal gate asks otherChainSafe', () => {
    const src = readFileSync(new URL('../src/operator.ts', import.meta.url), 'utf8')
    const from = src.indexOf('  private guardianRemoveGate(')
    const gate = src.slice(from, src.indexOf('\n  }\n', from)).replace(/^\s*\/\/.*$/gm, '')
    expect(gate).toContain("'GUARDIAN_NOT_OFFERED_REMOTE'")
    expect(RECOVERS_EVERY_SAFE && gate.includes('otherChainSafe')).toBe(false)
  })
})

describe('RCS-28: a file that was on a Safe of the account and left it', () => {
  const off = async (w: World, chainId = 8453) => w.base.op.submitGuardianRemove(ctx, { ...approve(live, await w.base.op.prepareGuardianRemove(ctx, { guardian: FILE, chainId })), chainId })
  const held = (o: Opts = {}) => {
    const w = account({ on: { home: [FILE] }, ...o })
    for (const c of Object.values(w.chains)) c.chain.owners = [...OWNERS, STRANGER]
    return w
  }
  const outside = (c: Chain, g: Address[], txs = 1n) => (Object.assign(c.chain.held.get(RECOVERY_MODULE)!, { guardians: g, threshold: g.length ? 1n : 0n }), (c.chain.nonce += txs))

  test('it never goes on again, on an account with one Safe too, and whether or not the others are recovered; a new one does', async () => {
    for (const recovers of [true, false]) {
      const w = held({ recovers })
      await off(w)
      expect([recovers, await code(w.base.op.prepareGuardian(ctx, await body()))]).toEqual([recovers, 'GUARDIAN_FILE_USED'])
      expect((await w.base.op.prepareGuardian(ctx, await body(OTHER))).guardian).toBe(OTHER.address)
      expect(w.base.acc.filesHad).toEqual([{ address: FILE, chainId: 8453, safe: HOME, gone: true }])
    }
  })

  test('taken off outside Mamoru, after it was seen on the Safe: the same', async () => {
    const w = held()
    await w.base.op.guardianStatus(ctx)
    outside(w.chains.home, [])
    expect(await code(setHome(w))).toBe('GUARDIAN_FILE_USED')
    // One that was only found there is on the list too.
    const x = held({ on: { home: [STRANGER] } })
    await x.base.op.guardianStatus(ctx)
    expect(x.base.acc.filesHad).toEqual([{ address: STRANGER, chainId: 8453, safe: HOME, found: true }])
  })

  test('sent, and its module already off at the first look: it came with its nonce, and it left before that look', async () => {
    const w = held()
    w.base.acc.filesHad = [{ address: FILE, chainId: 8453, safe: HOME, sent: '3' }]
    ;(w.base.op as unknown as { noteHome(acc: AccountState, r: object): boolean }).noteHome(w.base.acc, { guardians: [FILE], moduleEnabled: false, nonce: 6n })
    expect([w.base.acc.filesHad, moves(w.base.acc)]).toEqual([[{ address: FILE, chainId: 8453, safe: HOME, gone: true }], [`setup ${FILE} 3`, `look ${FILE} 5`]])
  })

  test('off while the approval waited: not sent, on Base and on Ethereum', async () => {
    const w = account()
    const p = await w.base.op.prepareGuardian(ctx, await body())
    w.base.acc.filesHad = [{ address: FILE, chainId: 8453, safe: HOME }]
    expect([await code(w.base.op.submitGuardian(ctx, approve(live, p))), w.chains.home.sent]).toEqual(['GUARDIAN_FILE_USED', []])
    for (const when of ['before', 'queued']) {
      const e = account({ ...two, on: { home: [FILE] } })
      const q = await e.base.op.prepareGuardian(ctx, { chainId: 1 })
      const note = () => void (e.base.acc.filesHad = [{ address: FILE, chainId: 1, safe: HOME }])
      if (when === 'before') note()
      else e.chains.sibling.set({ queued: async () => note() })
      expect([when, await code(e.base.op.submitGuardian(ctx, { ...approve(live, q), chainId: 1 })), e.chains.sibling.sent]).toEqual([when, 'GUARDIAN_FILE_USED', []])
    }
  })

  test('what another request changed while this one waited for its turn is read again under the lock, right before the send', async () => {
    // Taken off this Safe, or a guardian that this file could not go beside on the other one.
    const change: [string, string, (w: World) => void][] = [
      ['the file', 'GUARDIAN_FILE_USED', (w) => void (w.base.acc.filesHad = [{ address: FILE, chainId: 8453, safe: HOME }])],
      ['the file on Ethereum', 'GUARDIAN_FILE_USED', (w) => void (w.base.acc.filesHad = [{ address: FILE, chainId: 1, safe: HOME }])],
      ['the other Safe', 'GUARDIAN_BLOCKED', (w) => outside(w.chains.sibling, [STRANGER])],
    ]
    for (const [name, want, now] of change) {
      const w = account(two)
      const p = await w.base.op.prepareGuardian(ctx, await body())
      w.chains.home.set({ queued: async () => now(w) })
      expect([name, await code(w.base.op.submitGuardian(ctx, approve(live, p))), w.chains.home.sent, w.base.acc.guardian]).toEqual([name, want, [], undefined])
    }
  })

  test('what is asked in its turn has a time: when nobody answers, nothing is sent and the others go on, and it never takes the lock of the account again', async () => {
    // Whatever each of them reads and however often it is tried, for no longer than this.
    expect(TURN_MS).toBeLessThanOrEqual(10_000)
    for (const net of [8453, 1] as const) {
      const w = account({ ...two, on: net === 1 ? { home: [FILE] } : {} })
      const [here, relay] = net === 1 ? ([w.chains.sibling, 'siblingGuardianRelay'] as const) : ([w.chains.home, 'guardianRelay'] as const)
      const { deps } = (w.base.op as unknown as Record<string, () => { deps: GuardianRelayDeps }>)[relay]!()
      expect(deps.turnMs).toBeUndefined()
      const lock = spyOn(w.base.op, 'ownerSetLock')
      const send = async () => {
        const p = await w.base.op.prepareGuardian(ctx, net === 1 ? { chainId: 1 } : await body())
        lock.mockClear()
        const late = new Promise<string>((ok) => setTimeout(() => ok('still waiting'), 3_000))
        return Promise.race([code(w.base.op.submitGuardian(ctx, { ...approve(live, p), chainId: net })), late])
      }
      const never = () => new Promise<never>(() => {})
      const [read, busy] = [w.chains.sibling.client.getCode, w.base.op.siblingBackup!.busy]
      deps.turnMs = 30
      // From its turn on: the node this operator reads Ethereum with.
      here.set({ queued: async () => void (net === 1 ? (w.base.op.siblingBackup!.busy = never) : (w.chains.sibling.client.getCode = never as never)) })
      expect([net, await send(), here.sent, w.base.acc.guardian?.address, w.base.acc.filesHad, lock.mock.calls.length]).toEqual([net, 'GUARDIAN_READ_UNAVAILABLE', [], net === 1 ? FILE : undefined, undefined, 1])
      here.set({ queued: undefined })
      w.chains.sibling.client.getCode = read
      w.base.op.siblingBackup!.busy = busy
      deps.turnMs = undefined
      expect([net, await send(), here.sent.length, lock.mock.calls.length]).toEqual([net, 'OK', 1, 1])
    }
  })

  test('what answers once the time of the turn is over changes nothing, and what had not been asked by then is not', async () => {
    for (const net of [8453, 1] as const) {
      const w = account({ ...two, on: net === 1 ? { home: [FILE] } : {} })
      const [here, relay] = net === 1 ? ([w.chains.sibling, 'siblingGuardianRelay'] as const) : ([w.chains.home, 'guardianRelay'] as const)
      ;(w.base.op as unknown as Record<string, () => { deps: GuardianRelayDeps }>)[relay]!().deps.turnMs = 30
      const p = await w.base.op.prepareGuardian(ctx, net === 1 ? { chainId: 1 } : await body())
      let [asked, answered, home] = [0, 0, 0]
      const late = <T,>(run: () => T) => async () => {
        asked++
        await new Promise((ok) => setTimeout(ok, 90))
        answered++
        return run()
      }
      for (const x of w.witnesses.home) {
        const real = x.client
        x.client = { ...real, getBlock: (async () => (home++, real.getBlock())) as never } as typeof real
      }
      const read = w.chains.sibling.client.getCode
      let before = -1
      here.set({
        queued: async () => {
          // The home was read here for the approval on Ethereum, by the same providers that its turn would ask.
          ;[before, home] = [home, 0]
          if (net === 1) w.base.op.siblingBackup!.busy = late(() => false)
          else w.chains.sibling.client.getCode = (async (a: Parameters<typeof read>[0]) => late(() => read(a))()) as never
        },
      })
      expect([net, await code(w.base.op.submitGuardian(ctx, { ...approve(live, p), chainId: net })), asked > 0, answered, before > 0]).toEqual([net, 'GUARDIAN_READ_UNAVAILABLE', true, 0, net === 1])
      const [then, saves] = [JSON.stringify(w.base.acc), w.base.disk.saves]
      // Free for the next one at once.
      w.base.op.ownerSetLock('k')!()
      await new Promise((ok) => setTimeout(ok, 400))
      expect([net, answered > 0, home, here.sent, JSON.stringify(w.base.acc), w.base.disk.saves]).toEqual([net, true, 0, [], then, saves])
    }
  })

  test('a removal that nobody holds is not known, on either network', async () => {
    const w = account({ ...two, on: { home: [FILE], sibling: [FILE] } })
    // Also where the file could not be taken off: what is asked is not known to be about it.
    w.base.acc.remote = { chainId: 143, address: REMOTE as Hex, spec: SPEC, permissionIds: [] }
    for (const chainId of [8453, 1]) for (const prepareId of ['x', undefined]) expect([chainId, await code(w.base.op.submitGuardianRemove(ctx, { prepareId, chainId } as never))]).toEqual([chainId, 'PREPARE_NOT_FOUND'])
  })

  test('one that left Ethereum alone does not go back there, and is not set up at home for it to be left out', async () => {
    const w = held({ ...two, on: { home: [FILE], sibling: [FILE] } })
    await off(w, 1)
    expect((await w.base.op.guardianSafes(ctx)).safes[1]!.blocked?.code).toBe('FILE_USED')
    expect(await code(w.base.op.prepareGuardian(ctx, { chainId: 1 }))).toBe('GUARDIAN_FILE_USED')
    const h = account(two)
    h.base.acc.filesHad = [{ address: FILE, chainId: 1, safe: HOME }]
    expect([await code(setHome(h)), h.chains.home.sent]).toEqual(['GUARDIAN_FILE_USED', []])
    // The node this operator reads says that it is there still: two others say not.
    const l = account({ ...two, on: { sibling: [FILE] } })
    l.base.acc.filesHad = [{ address: FILE, chainId: 1, safe: HOME }]
    const real = l.witnesses.sibling.map((x) => x.client)
    for (const x of l.witnesses.sibling) x.client = saying(l.chains.sibling, { guardians: [] })
    expect(await code(setHome(l))).toBe('GUARDIAN_FILE_USED')
    // It is there by all of them: what is missing is the home, and it can go on from there.
    l.witnesses.sibling.forEach((x, i) => (x.client = real[i]!))
    expect(await code(setHome(l))).toBe('OK')
  })

  test('what the list has of a file stays as it is when it is sent again', () => {
    const w = account(two)
    const op = w.base.op as unknown as { noteSent(a: AccountState, chainId: number, safe: string, file: string, nonce: bigint): void }
    for (const [chainId, nonce] of [[8453, 3n], [8453, 5n], [1, 7n]] as const) op.noteSent(w.base.acc, chainId, HOME, FILE, nonce)
    expect(w.base.acc.filesHad).toEqual([{ address: FILE, chainId: 8453, safe: HOME, sent: '3' }, { address: FILE, chainId: 1, safe: HOME, sent: '7' }])
  })

  test('that it is still there is not taken from one provider: without two that agree nothing is prepared', async () => {
    for (const net of ['home', 'sibling'] as const) {
      const w = account({ ...two, on: net === 'home' ? {} : { home: [FILE] } })
      w.base.acc.filesHad = [{ address: FILE, chainId: net === 'home' ? 8453 : 1, safe: HOME }]
      const set = () => (net === 'home' ? setHome(w) : setSibling(w))
      const real = w.witnesses[net][1]!.client
      w.witnesses[net][1]!.client = saying(w.chains[net], { guardians: [FILE] })
      expect([net, await code(set())]).toEqual([net, 'GUARDIAN_READ_UNAVAILABLE'])
      w.witnesses[net][1]!.client = real
      expect([net, await code(set())]).toEqual([net, 'GUARDIAN_FILE_USED'])
      expect(w.chains[net].sent).toEqual([])
    }
  })

  /** What a set-up does on the chain, for a send whose answer never comes. */
  const lands = (c: Chain, ...on: Address[]) => c.set({ send: 'lost', landing: () => outside(c, on) })
  const answers = (c: Chain) => c.set({ send: undefined, landing: undefined })
  const sentAt = (nonce: string, chainId = 8453, address: Address = FILE) => ({ address, chainId, safe: HOME, sent: nonce })

  test('a set-up that never left can be sent again, on either Safe, and no other provider is asked for it', async () => {
    const refused = account()
    refused.chains.home.set({ send: 'refused' })
    expect([await code(setHome(refused)), refused.base.acc.filesHad]).toEqual(['GUARDIAN_SEND_FAILED', undefined])
    for (const [net, chainId] of [['home', 8453], ['sibling', 1]] as const) {
      const w = account(net === 'home' ? {} : { ...two, on: { home: [FILE] } })
      w.witnesses[net].length = 0
      const set = () => (net === 'home' ? setHome(w) : setSibling(w))
      for (const send of ['lost', 'reverted'] as const) {
        w.chains[net].set({ send })
        expect([net, send, await code(set())]).toEqual([net, send, send === 'lost' ? 'GUARDIAN_UNKNOWN' : 'GUARDIAN_SEND_FAILED'])
        // A read that does not show it says nothing of it either.
        await w.base.op.guardianSafes(ctx)
        await w.base.op.guardianStatus(ctx)
        expect(w.base.acc.filesHad?.filter((f) => f.sent)).toEqual([sentAt('3', chainId)])
        // It outlives a start.
        expect((JSON.parse(w.base.disk.kept) as typeof w.base.state.accounts).k?.filesHad?.filter((f) => f.sent)).toEqual([sentAt('3', chainId)])
        w.restart()
      }
      delete w.base.acc.ethereumGuardianSends
      answers(w.chains[net])
      expect([net, await code(set()), guardians(w.chains[net])]).toEqual([net, 'OK', [FILE]])
      // Seen there, it is on the list as any other.
      expect(w.base.acc.filesHad?.filter((f) => f.chainId === chainId)).toEqual([{ address: FILE, chainId, safe: HOME }])
    }
  })

  test('one that ran is a file the Safe has had, though nobody read it there: a lost answer, an unread Safe, a restart, on either Safe', async () => {
    for (const [net, chainId] of [['home', 8453], ['sibling', 1]] as const) {
      for (const how of ['lost', 'unread', 'restart'] as const) {
        const w = account(net === 'home' ? {} : { ...two, on: { home: [FILE] } })
        const c = w.chains[net]
        const set = () => (net === 'home' ? setHome(w) : setSibling(w))
        const real = c.client.getCode
        if (how === 'unread') c.set({ landing: () => void (c.client.getCode = (async () => Promise.reject(new Error('HTTP 503'))) as never) })
        else lands(c, FILE)
        expect([net, how, await code(set())]).toEqual([net, how, how === 'unread' ? 'OK' : 'GUARDIAN_UNKNOWN'])
        c.client.getCode = real
        answers(c)
        expect([guardians(c), w.base.acc.filesHad?.filter((f) => f.chainId === chainId)]).toEqual([[FILE], [sentAt('3', chainId)]])
        // Taken off elsewhere before anybody looked at it.
        outside(c, [])
        if (how === 'restart') w.restart()
        expect([net, how, await code(set()), guardians(c)]).toEqual([net, how, 'GUARDIAN_FILE_USED', []])
        // Off the home, and with no other Safe that has it, it is the account's file no more.
        expect([net, (await w.base.op.guardianSafes(ctx)).safes.find((s) => s.chainId === chainId)!.blocked?.code]).toEqual([net, net === 'home' ? undefined : 'FILE_USED'])
      }
    }
  })

  test('a file that is there while the team is set up beside it stays on the list as one the Safe has had', async () => {
    const w = account({ ...two, teams: { current: TEAM_SAFE, beta: null, former: [] }, on: { home: [FILE, TEAM], sibling: [FILE] } })
    await w.base.op.guardianSafes(ctx)
    const had = [8453, 1].map((chainId) => ({ address: FILE, chainId, safe: HOME }))
    expect(w.base.acc.filesHad).toEqual(had)
    w.chains.sibling.set({ send: 'lost' })
    const p = await w.base.op.prepareGuardian(ctx, { chainId: 1 })
    expect([await code(w.base.op.submitGuardian(ctx, { ...approve(live, p), chainId: 1, team: TEAM })), w.base.acc.filesHad]).toEqual(['GUARDIAN_UNKNOWN', had])
  })

  test('whether it ran is not taken from one provider: without two that say the same nonce nothing is prepared', async () => {
    const w = account()
    w.chains.home.set({ send: 'lost' })
    expect(await code(setHome(w))).toBe('GUARDIAN_UNKNOWN')
    answers(w.chains.home)
    w.chains.home.chain.nonce += 1n
    const real = w.witnesses.home[1]!.client
    w.witnesses.home[1]!.client = { ...real, readContract: async (a: { address: string; functionName: string }) => (a.functionName === 'nonce' && a.address === HOME ? 3n : real.readContract(a as never)) } as unknown as Chain['client']
    expect(await code(setHome(w))).toBe('GUARDIAN_READ_UNAVAILABLE')
    w.witnesses.home[1]!.client = real
    expect(await code(setHome(w))).toBe('GUARDIAN_FILE_USED')
  })

  test('the Safe went on without that set-up: it may have been it, so a new file is asked for', async () => {
    const w = account()
    w.chains.home.set({ send: 'lost' })
    expect(await code(setHome(w))).toBe('GUARDIAN_UNKNOWN')
    w.chains.home.chain.nonce += 1n
    answers(w.chains.home)
    expect(await code(setHome(w))).toBe('GUARDIAN_FILE_USED')
    expect((await w.base.op.prepareGuardian(ctx, await body(OTHER))).guardian).toBe(OTHER.address)
  })

  test('one file sent after another in the same place: whichever of them ran, both are asked for no more once they are gone', async () => {
    const w = account()
    w.chains.home.set({ send: 'lost' })
    expect(await code(setHome(w))).toBe('GUARDIAN_UNKNOWN')
    lands(w.chains.home, FILE)
    expect(await code(w.base.op.submitGuardian(ctx, approve(live, await w.base.op.prepareGuardian(ctx, await body(OTHER)))))).toBe('GUARDIAN_UNKNOWN')
    // The record names the second alone, and the first is the one that is there.
    expect([w.base.acc.guardian?.address, w.base.acc.filesHad]).toEqual([OTHER.address, [sentAt('3'), sentAt('3', 8453, OTHER.address as Address)]])
    outside(w.chains.home, [])
    answers(w.chains.home)
    w.restart()
    expect(await code(setHome(w))).toBe('GUARDIAN_FILE_USED')
    expect(await code(w.base.op.prepareGuardian(ctx, await body(OTHER)))).toBe('GUARDIAN_FILE_USED')
  })

  test('a file whose module was turned off has left that Safe: nothing gives it its power back', async () => {
    const off = (c: Chain) => ((c.chain.modules = c.chain.modules.filter((m) => m !== RECOVERY_MODULE)), (c.chain.nonce += 1n))
    // The Safe keeps it on the list of a module that is off, and that alone stops every set-up there, or of the home for another one.
    const h = held()
    await h.base.op.guardianStatus(ctx)
    off(h.chains.home)
    expect(await code(setHome(h))).toBe('GUARDIAN_BLOCKED')
    await h.base.op.guardianStatus(ctx)
    expect([await code(setHome(h)), h.chains.home.sent, h.base.acc.filesHad]).toEqual(['GUARDIAN_KEPT', [], [{ address: FILE, chainId: 8453, safe: HOME, gone: true }]])
    const s = held({ ...two, on: { home: [FILE], sibling: [FILE] } })
    off(s.chains.sibling)
    expect([await code(setSibling(s)), s.chains.sibling.sent]).toEqual(['GUARDIAN_BLOCKED', []])
    const seen = await s.base.op.guardianSafes(ctx)
    expect([seen.safes[1]!.blocked?.code, s.base.acc.filesHad]).toEqual(['MODULE_STATE', [{ address: FILE, chainId: 8453, safe: HOME }, { address: FILE, chainId: 1, safe: HOME, gone: true }]])
    // Off at the home, the other Safe is where it still has its power: it is being taken off from there.
    const t = held({ ...two, on: { home: [FILE], sibling: [FILE] } })
    delete t.base.acc.guardian
    off(t.chains.home)
    t.base.acc.filesHad = [{ address: FILE, chainId: 8453, safe: HOME }]
    expect((await t.base.op.guardianSafes(ctx)).file).toMatchObject({ address: FILE, removing: FILE })
    off(t.chains.sibling)
    expect((await t.base.op.guardianSafes(ctx)).file.removing).toBeNull()
    // On again, with that same list, it has what it had.
    s.chains.sibling.chain.modules.unshift(RECOVERY_MODULE)
    expect((await s.base.op.guardianSafes(ctx)).safes[1]!.blocked).toBeNull()
    expect(s.base.acc.filesHad?.[1]).toEqual({ address: FILE, chainId: 1, safe: HOME })
    // The operator's own node shows a Safe that never had one; two others show the module off, with the file on its list.
    for (const net of ['home', 'sibling'] as const) {
      const w = account({ ...two, on: net === 'home' ? {} : { home: [FILE] } })
      w.base.acc.filesHad = [{ address: FILE, chainId: net === 'home' ? 8453 : 1, safe: HOME }]
      const real = w.witnesses[net][0]!.client
      const shows = (on: boolean) => ({ ...real, readContract: async (a: { functionName: string; args?: readonly unknown[] }) => (a.functionName === 'getGuardians' ? [FILE] : a.functionName === 'threshold' ? 1n : a.functionName === 'isModuleEnabled' ? on && a.args![0] === RECOVERY_MODULE : real.readContract(a as never)) }) as unknown as Chain['client']
      w.witnesses[net][0]!.client = shows(false)
      const set = () => (net === 'home' ? setHome(w) : setSibling(w))
      // That one of them says that it is on is two answers, not one.
      w.witnesses[net][1]!.client = shows(true)
      expect([net, await code(set())]).toEqual([net, 'GUARDIAN_READ_UNAVAILABLE'])
      w.witnesses[net][1]!.client = shows(false)
      expect([net, await code(set()), w.chains[net].sent]).toEqual([net, 'GUARDIAN_FILE_USED', []])
    }
  })

  test('the list says of each Safe what was last seen on it, and whose a file is as soon as that is shown', async () => {
    const at = (chainId: number, more: object = {}, address: Address = FILE) => ({ address, chainId, safe: HOME, ...more })
    const w = held({ ...two, on: { home: [FILE], sibling: [FILE] } })
    const seen = async () => (await w.base.op.guardianSafes(ctx), w.base.acc.filesHad)
    expect(await seen()).toEqual([at(8453), at(1)])
    // Listed and still there: nothing is said against it.
    expect((await w.base.op.guardianSafes(ctx)).safes.map((s) => s.blocked)).toEqual([null, null])
    outside(w.chains.sibling, [])
    // One of its modules says that a recovery waits, and another does not answer: the file may be on that one.
    const client = w.chains.sibling.client as unknown as { readContract: (a: { address: Address; functionName: string }) => Promise<unknown> }
    const real = client.readContract
    client.readContract = async (a) => {
      if (a.functionName !== 'getRecoveryRequest') return real(a)
      if (a.address !== RECOVERY_MODULE) throw new Error('HTTP 429')
      return { guardiansApprovalCount: 1n, newThreshold: 1n, executeAfter: 9n, newOwners: [STRANGER] }
    }
    expect([await seen(), (await w.base.op.guardianSafes(ctx)).safes.map((s) => s.partly)]).toEqual([[at(8453), at(1)], [undefined, true]])
    client.readContract = real
    expect(await seen()).toEqual([at(8453), at(1, { gone: true })])
    outside(w.chains.sibling, [FILE])
    expect(await seen()).toEqual([at(8453), at(1)])
    // Off the home and put back by somebody: it was the account's, and it still is one of its files.
    outside(w.chains.home, [])
    await w.base.op.guardianStatus(ctx)
    outside(w.chains.home, [FILE])
    await w.base.op.guardianStatus(ctx)
    expect([w.base.acc.guardian?.proof, w.base.acc.filesHad]).toEqual([undefined, [at(8453), at(1)]])
    // One that was only found, until its owner shows whose it is.
    const x = held({ on: { home: [STRANGER] } })
    await x.base.op.guardianStatus(ctx)
    expect(x.base.acc.filesHad).toEqual([at(8453, { found: true }, STRANGER)])
    x.base.acc.guardian = { address: STRANGER, at: 'then', proof: { kind: 'file', nonce: '2' } }
    await x.base.op.guardianStatus(ctx)
    expect(x.base.acc.filesHad).toEqual([at(8453, {}, STRANGER)])
    // A removal of one of two that does not run says nothing of the other.
    const y = held({ on: { home: [FILE, OTHER.address as Address] } })
    await y.base.op.guardianStatus(ctx)
    const both = structuredClone(y.base.acc.filesHad)
    y.chains.home.set({ send: 'reverted' })
    y.base.op.guardianStatus = async () => Promise.reject(new Error('not read after it'))
    expect(await code(y.base.op.submitGuardianRemove(ctx, approve(live, await y.base.op.prepareGuardianRemove(ctx, { guardian: OTHER.address }))))).toBe('GUARDIAN_SEND_FAILED')
    expect([both?.length, y.base.acc.filesHad]).toEqual([2, both])
  })

  test('a start with a full disk lists the files all the same, and says that they are not on it', () => {
    const w = held()
    w.base.acc.active = false
    w.base.disk.full = true
    let said: string[] = []
    expect(() => void ({ said } = quietly(() => w.base.op.resume()))).not.toThrow()
    expect([said.filter((l) => l.includes('[alert]') && l.includes('not on their list on disk')).length, w.base.acc.filesHad?.length]).toEqual([1, 1])
  })

  test('what an account made with its file or the records of before say of it counts too', async () => {
    const made = account()
    made.base.acc.ctx = { ...ctx, guardian: FILE }
    made.base.acc.creationFileLeft = true
    expect(await code(setHome(made))).toBe('GUARDIAN_FILE_USED')

    const w = account({ sibling: true })
    w.base.acc.active = false
    w.base.acc.guardian = { address: OTHER.address, at: 'then', proof: { kind: 'file', nonce: '2' } }
    w.base.acc.guardianRecovery = { chainId: 8453, safe: HOME, guardian: FILE } as unknown as AccountState['guardianRecovery']
    w.base.acc.guardianRecoveryDone = { chainId: 1, safe: HOME, guardian: STRANGER } as unknown as AccountState['guardianRecovery']
    w.base.op.resume()
    const listed = () => w.base.acc.filesHad?.map((f) => [f.address, f.chainId])
    expect(listed()).toEqual([[OTHER.address, 8453], [FILE, 8453], [STRANGER, 1]])
    expect(w.base.disk.saves).toBe(1)
    w.base.op.resume()
    expect([listed()?.length, w.base.disk.saves]).toEqual([3, 1])
    // One that is still on its way is on it with the nonce of its set-up, and the team's Safe is no file.
    const p = account({ teams: { current: TEAM_SAFE, beta: null, former: [] }, on: { home: [TEAM] } })
    p.base.acc.active = false
    p.base.acc.guardian = { address: FILE, at: 'then', pending: { nonce: '9' }, proof: { kind: 'file', nonce: '9' } }
    p.base.op.resume()
    await p.base.op.guardianStatus(ctx)
    expect(p.base.acc.filesHad).toEqual([sentAt('9')])
    const t = account({ teams: { current: TEAM_SAFE, beta: null, former: [] } })
    t.base.acc.active = false
    t.base.acc.guardian = { address: TEAM, at: 'then', pending: { nonce: '9' } }
    t.base.op.resume()
    expect([t.base.acc.filesHad, t.base.disk.saves]).toEqual([undefined, 0])
  })

  test('a record that cannot be read keeps only its own account off the list: the others are on it, and the engines start', () => {
    const w = held()
    w.base.acc.active = false
    const bad = { ...structuredClone(w.base.acc), accountKey: 'bad', guardian: { address: 'not one', at: '' } } as unknown as AccountState
    w.base.state.accounts = { bad, k: w.base.acc }
    let said: string[] = []
    expect(() => void ({ said } = quietly(() => w.base.op.resume()))).not.toThrow()
    expect([said.filter((l) => l.includes('[alert] the recovery files on record of bad')).length, w.base.acc.filesHad?.length, w.base.disk.saves]).toEqual([1, 1, 1])
  })

  test('nothing is sent while the list of a start is not on disk', async () => {
    const w = held()
    w.base.acc.active = false
    w.base.disk.full = true
    quietly(() => w.base.op.resume())
    const p = await w.base.op.prepareGuardianRemove(ctx, { guardian: FILE })
    expect([await code(w.base.op.submitGuardianRemove(ctx, approve(live, p))), w.chains.home.sent]).toEqual(['GUARDIAN_SEND_FAILED', []])
    w.base.disk.full = false
    expect([await code(off(w)), JSON.parse(w.base.disk.kept).k.filesHad]).toEqual(['OK', [{ address: FILE, chainId: 8453, safe: HOME, gone: true }]])
  })
})

describe('an account this operator never stored', () => {
  const SECOND = getAddress(`0x5a7e${'0b'.repeat(18)}`) as Address
  const absent = (o: Opts = {}) => {
    const w = account({ on: { home: [FILE] }, ...o })
    for (const c of Object.values(w.chains)) c.chain.owners = [...OWNERS, SECOND]
    w.forget()
    return w
  }
  const off = async (w: World, chainId = 8453) => w.base.op.submitGuardianRemove(ctx, { ...approve(live, await w.base.op.prepareGuardianRemove(ctx, { guardian: FILE, chainId })), chainId })

  test('the file it takes off is on its list, and the account in the store, before it is sent: a restart refuses that file', async () => {
    const w = absent()
    expect([await code(off(w)), guardians(w.chains.home)]).toEqual(['OK', []])
    w.restart()
    expect(w.base.acc?.filesHad).toMatchObject([{ address: FILE, chainId: 8453, safe: HOME }])
    expect(await code(setHome(w))).toBe('GUARDIAN_FILE_USED')
    expect(moves(w.base.acc)).toEqual([`two ${FILE} 3`])
  })

  test('the file it sets up is on record after a restart, so no Safe is made elsewhere without it', async () => {
    const w = absent({ on: {} })
    expect(await code(setHome(w))).toBe('OK')
    w.restart()
    expect(w.base.acc?.guardian).toMatchObject({ address: FILE, proof: { kind: 'file' } })
    expect(w.base.op.guardianBlocksRemote('k')).toContain('has a recovery guardian on Base')
  })

  test('the two changes a day on Ethereum are counted over a restart', async () => {
    const w = absent({ sibling: true, on: { home: [FILE], sibling: [FILE] } })
    const day = new Date().toISOString().slice(0, 10)
    w.chains.sibling.set({ send: 'reverted' })
    for (const sent of [1, 2]) {
      expect([sent, await code(off(w, 1))]).toEqual([sent, 'GUARDIAN_SEND_FAILED'])
      w.restart()
      expect([sent, w.base.acc?.ethereumGuardianSends, w.base.acc?.filesHad?.map((f) => f.chainId)]).toEqual([sent, { day, sent }, [1]])
    }
    expect([await code(off(w, 1)), w.chains.sibling.sent.length]).toEqual(['GUARDIAN_BUSY', 2])
  })

  test('without a disk to write it on nothing is sent, on any network, and nothing of it stays in memory', async () => {
    for (const [name, o, send] of [['set-up', { on: {} }, setHome], ['removal', {}, off], ['Ethereum', { sibling: true, on: { home: [FILE], sibling: [FILE] } }, (w: World) => off(w, 1)]] as [string, Opts, (w: World) => Promise<unknown>][]) {
      const w = absent(o)
      w.base.disk.full = true
      expect([name, await code(send(w)), w.chains.home.sent, w.chains.sibling.sent, Object.keys(w.base.state.accounts)]).toEqual([name, 'GUARDIAN_SEND_FAILED', [], [], []])
      w.base.disk.full = false
      expect([name, await code(send(w)), Object.keys(w.base.state.accounts)]).toEqual([name, 'OK', ['k']])
    }
  })

  test('stored by another request while the approval was tried out: nothing is sent, and that record is not touched', async () => {
    const w = absent({ on: {} })
    const p = await w.base.op.prepareGuardian(ctx, await body())
    const tried = w.chains.home.client.call
    w.chains.home.client.call = (async (...a: Parameters<typeof tried>) => (w.base.op.account(ctx), tried(...a))) as never
    expect([await code(w.base.op.submitGuardian(ctx, approve(live, p))), w.chains.home.sent]).toEqual(['GUARDIAN_BUSY', []])
    expect([w.base.state.accounts['k']?.guardian, Object.keys(w.base.state.accounts)]).toEqual([undefined, ['k']])
    // It is that account from then on.
    expect([await code(setHome(w)), w.base.state.accounts['k']?.guardian?.address]).toEqual(['OK', FILE])
    // The same Safe, by another name.
    const x = absent({ on: {} })
    const q = await x.base.op.prepareGuardian(ctx, await body())
    const real = x.chains.home.client.call
    x.chains.home.client.call = (async (...a: Parameters<typeof real>) => (x.base.op.account({ ...ctx, accountKey: 'j' }), real(...a))) as never
    expect([await code(x.base.op.submitGuardian(ctx, approve(live, q))), x.chains.home.sent, Object.keys(x.base.state.accounts)]).toEqual(['ACCOUNT_MISMATCH', [], ['j']])
  })

  test("it is stored when the team's Safe is what is taken off, which is no file and on no list", async () => {
    const w = absent({ teams: { current: TEAM_SAFE, beta: null, former: [] }, on: { home: [FILE, TEAM] } })
    expect(await code(w.base.op.submitGuardianRemove(ctx, approve(live, await w.base.op.prepareGuardianRemove(ctx, { guardian: TEAM }))))).toBe('OK')
    w.restart()
    expect(Object.keys(w.base.state.accounts)).toEqual(['k'])
  })

  test('a read of it stores nothing and writes nothing', async () => {
    const w = absent()
    expect((await w.base.op.guardianStatus(ctx)).state).toBe('deployed')
    await w.base.op.guardianSafes(ctx)
    expect([Object.keys(w.base.state.accounts), w.base.disk.saves]).toEqual([[], 0])
  })
})

// RC-14: another Safe of the account is made from the same set-up, creation file included.
describe('no Safe is made elsewhere for an account whose creation file left its home', () => {
  const FIRST = STRANGER
  type Inside = { oneAuthOnly: () => boolean; onV4: () => boolean; v4PolicyOf: () => object }
  const created = (o: Opts = {}) => {
    const w = account({ on: { home: [FIRST] }, ...o })
    w.base.acc.ctx = { ...ctx, guardian: FIRST }
    w.chains.home.chain.owners = [...OWNERS, getAddress(`0x5a7e${'0b'.repeat(18)}`) as Address]
    const op = () => w.base.op as unknown as Inside & { cfg: OperatorConfig }
    /** Whether the chain was asked which Safe V4 has on Monad: only for an account whose file could go there. */
    const asked = { remote: false }
    const read = w.chains.home.client.readContract
    w.chains.home.client.readContract = (async (a: { functionName: string }) => ((asked.remote ||= a.functionName === 'remoteOf'), read(a as never))) as never
    const inside = () => {
      op().cfg.oneAuth = { policy: STRANGER } as unknown as NonNullable<OperatorConfig['oneAuth']>
      op().oneAuthOnly = () => true
      op().onV4 = () => true
      op().v4PolicyOf = () => ({ remoteBuckets: [{}] })
    }
    inside()
    return { ...w, inside, asked }
  }
  const offered = async (w: ReturnType<typeof created>) => {
    w.asked.remote = false
    // No Safe there for it in this test, so it is never offered in the end.
    expect(await code(w.base.op.prepareRemoteGuardianFor(ctx))).toBe('REMOTE_GUARDIAN_NOT_OFFERED')
    return { ethereum: (await code(w.base.op.siblingMayStart(w.base.acc.ctx, false))) === 'OK', monad: w.base.op.guardianBlocksRemote('k', w.base.acc.ctx)?.includes('left its Safe on Base') ?? false, remote: w.asked.remote }
  }
  const OPEN = { ethereum: true, monad: false, remote: true }

  test('with every Safe recovered the one on Monad takes what the home holds, also of an account that was created without a file', async () => {
    for (const [recovers, asks] of [[true, true], [false, false]] as const) {
      const w = created({ recovers, on: { home: [FILE] } })
      w.base.acc.ctx = ctx
      await code(w.base.op.prepareRemoteGuardianFor(ctx))
      expect([recovers, w.asked.remote]).toEqual([recovers, asks])
    }
  })

  // With every Safe recovered the one on Monad that follows a V4 home takes what the home holds, which that file is not.
  const SHUT = (recovers = true) => ({ ethereum: false, monad: !recovers, remote: false })
  const off = async (w: World) => w.base.op.submitGuardianRemove(ctx, approve(live, await w.base.op.prepareGuardianRemove(ctx, { guardian: FIRST })))

  test('taken off through Mamoru or outside of it, whether or not every Safe is recovered, and after a restart', async () => {
    for (const recovers of [true, false]) {
      const w = created({ recovers })
      // An account that reaches Monad by its policy alone gives none up through Mamoru: its owner did it elsewhere.
      expect([recovers, await offered(w)]).toEqual([recovers, OPEN])
      Object.assign(w.chains.home.chain.held.get(RECOVERY_MODULE)!, { guardians: [], threshold: 0n })
      w.chains.home.chain.nonce += 1n
      await w.base.op.guardianStatus(ctx)
      expect([recovers, await offered(w)]).toEqual([recovers, SHUT(recovers)])
      w.restart()
      w.inside()
      expect([recovers, await offered(w)]).toEqual([recovers, SHUT(recovers)])
    }
  })

  test('from its removal on, also when the Safe cannot be read after it: nothing is made with it, and that it left is what two providers say', async () => {
    const w = created()
    ;(w.base.op as unknown as Inside).v4PolicyOf = () => ({})
    const real = w.chains.home.client.getCode
    w.chains.home.set({ landing: () => void (w.chains.home.client.getCode = (async () => Promise.reject(new Error('HTTP 503'))) as never) })
    const done = await off(w)
    expect([done.state, done.status.state]).toEqual(['done', 'not-read'])
    // The receipt is the word of one node.
    expect(w.base.acc.creationFileLeft).toBeUndefined()
    w.restart()
    w.inside()
    expect((await offered(w)).ethereum).toBe(false)
    w.chains.home.client.getCode = real
    expect([await code(w.base.op.siblingMayStart(w.base.acc.ctx, false)), await offered(w), w.base.acc.creationFileLeft]).toEqual(['SIBLING_NOT_OFFERED', SHUT(), true])
  })

  test('a removal that did not run leaves it as it was', async () => {
    const w = created()
    ;(w.base.op as unknown as Inside).v4PolicyOf = () => ({})
    w.chains.home.set({ send: 'reverted' })
    expect([await code(off(w)), w.base.acc.creationFileLeft]).toEqual(['GUARDIAN_SEND_FAILED', undefined])
    // Nor does one that takes off what is beside it.
    const x = created({ on: { home: [FIRST, OTHER.address as Address] } })
    expect(await code(x.base.op.submitGuardianRemove(ctx, approve(live, await x.base.op.prepareGuardianRemove(ctx, { guardian: OTHER.address }))))).toBe('OK')
    expect([guardians(x.chains.home), await offered(x)]).toEqual([[FIRST], OPEN])
  })

  test('RC-13: from before its removal is sent until the home is past it, no Safe on Monad is signed for or made by a read that still shows it', async () => {
    const v4 = { ...monadCtx, remote: { ...SPEC, policyId: 'one-auth-v4-remote', home: HOME, homeDomain: 6 } } as unknown as AccountContext
    // The file of the creation, and one that was set since.
    for (const first of [true, false]) {
      const w = first ? created() : created({ on: { home: [FILE] } })
      if (!first) w.base.acc.ctx = ctx
      const file = first ? FIRST : FILE
      const may = (step: 'create' | 'sign') => (waited(w), w.base.op.remoteMayStart('k', v4, step).then((r) => r, (e: HttpError) => e.code))
      const remove = async () => code(w.base.op.submitGuardianRemove(ctx, approve(live, await w.base.op.prepareGuardianRemove(ctx, { guardian: file }))))
      expect([first, await may('create'), await may('sign')]).toEqual([first, [file], [file]])
      let disk = ''
      // It is out, and nobody knows what became of it.
      w.chains.home.set({ send: 'lost', landing: () => void (disk = w.base.disk.kept) })
      expect([first, await remove()]).toEqual([first, 'GUARDIAN_UNKNOWN'])
      const kept = JSON.parse(disk).k as AccountState
      const note = [`removal ${file} 3`]
      expect([first, moves(kept), kept.creationFileUnsure, kept.creationFileLeft]).toEqual([first, note, undefined, undefined])
      const shut = async () => expect([first, await may('create'), await may('sign')]).toEqual([first, 'GUARDIAN_READ_UNAVAILABLE', 'GUARDIAN_READ_UNAVAILABLE'])
      await shut()
      // A look at the home that still shows it, and the next process, say the same.
      await w.base.op.guardianStatus(ctx)
      await shut()
      w.restart()
      w.inside()
      await shut()
      // It asks nobody to wait: the same removal is approved and sent again, with the same nonce.
      expect([first, await remove(), moves(w.base.acc)]).toEqual([first, 'GUARDIAN_UNKNOWN', note])
      await shut()
      // Something else spent that nonce, and the file is there: it did not go. By two providers that nonce is spent, so what was sent runs no more.
      w.chains.home.chain.nonce = 4n
      expect([first, await may('create'), await may('sign'), w.base.acc.creationFileUnsure, moves(w.base.acc)]).toEqual([first, [file], [file], undefined, [`two ${file} 3`]])
      // Sent again, and it goes.
      w.chains.home.set({ send: undefined, landing: undefined })
      expect([first, await remove(), await may('create'), w.base.acc.creationFileLeft, w.base.acc.creationFileUnsure]).toEqual([first, 'OK', [], first ? true : undefined, undefined])
    }
    // A full disk stops no removal of a file that is on the list there: until the next save it is known in memory.
    const full = created()
    await full.base.op.guardianStatus(ctx)
    full.chains.home.set({ send: 'lost' })
    const p = approve(live, await full.base.op.prepareGuardianRemove(ctx, { guardian: FIRST }))
    full.base.disk.full = true
    const left = [`removal ${FIRST} 3`]
    expect([await code(full.base.op.submitGuardianRemove(ctx, p)), moves(full.base.acc)]).toEqual(['GUARDIAN_UNKNOWN', left])
    full.base.disk.full = false
    await full.base.op.guardianStatus(ctx)
    expect(moves(JSON.parse(full.base.disk.kept).k)).toEqual(left)
    // Refused by this operator with the transaction signed and not sent: nothing left, and there is no note of it.
    const none = created({ on: { home: [FIRST] } })
    const q = approve(live, await none.base.op.prepareGuardianRemove(ctx, { guardian: FIRST }))
    none.base.disk.full = true
    expect([await code(none.base.op.submitGuardianRemove(ctx, q)) === 'OK', guardians(none.chains.home), moves(none.base.acc)]).toEqual([false, [FIRST], []])
  })

  test('RC-13: a guardian that left the home is on no other Safe by a read from before that, whoever took it off and whatever a look at the account changed since', async () => {
    const v4 = { ...monadCtx, remote: { ...SPEC, policyId: 'one-auth-v4-remote', home: HOME, homeDomain: 6 } } as unknown as AccountContext
    const may = (w: World, step: 'create' | 'sign') => (waited(w), w.base.op.remoteMayStart('k', v4, step).then((r) => r, (e: HttpError) => e.code))
    // The file of the creation, one that was set since, and the team's Safe beside each of them.
    const cases = [
      ['the creation', [FIRST], FIRST],
      ['one set since', [FILE], FILE],
      ['the team', [FIRST, TEAM], TEAM],
      ['the team beside one set since', [FILE, TEAM], TEAM],
    ] as const
    for (const [name, home, goes] of cases)
      for (const how of ['through Mamoru', 'elsewhere'] as const) {
        const at = [name, how]
        const stays = home.filter((g) => g !== goes)
        const w = created({ teams: { current: TEAM_SAFE, beta: null, former: [] }, on: { home: [...home] }, sibling: true })
        if (!home.includes(FIRST)) {
          w.base.acc.ctx = ctx
          w.base.acc.guardian = { address: FILE, at: '2026-12-01T00:00:00.000Z', proof: { kind: 'file', nonce: '0' } }
        }
        await w.base.op.guardianStatus(ctx)
        const mine = w.chains.home
        // Two independent providers that are one transaction behind this operator's own node, for all that follows.
        const old = { nonce: mine.chain.nonce, guardians: [...home] }
        if (how === 'through Mamoru') {
          mine.set({ send: 'lost' })
          expect([at, await code(w.base.op.submitGuardianRemove(ctx, approve(live, await w.base.op.prepareGuardianRemove(ctx, { guardian: goes }))))]).toEqual([at, 'GUARDIAN_UNKNOWN'])
        }
        const behind = saying(mine, old)
        const now = w.witnesses.home.map((x) => x.client)
        for (const x of w.witnesses.home) x.client = behind
        Object.assign(mine.chain.held.get(RECOVERY_MODULE)!, { guardians: stays, threshold: stays.length ? 1n : 0n })
        mine.chain.nonce += 1n
        // The person looks at the account: the record follows what this node shows, more than once.
        for (let i = 0; i < 2; i++) await w.base.op.guardianStatus(ctx)
        await w.base.op.guardianSafes(ctx).catch(() => {})
        w.restart()
        w.inside()
        // Written once: by the removal that Mamoru sent, or by the first look of this node alone.
        const note = [...(how === 'elsewhere' ? [] : ['removal']), 'look'].map((by) => `${by} ${getAddress(goes)} 3`)
        // The team's Safe beside the file of the creation goes on record at the first look, by two providers.
        const first = goes === TEAM && home.includes(FIRST) ? [`two ${getAddress(TEAM)} 2`] : []
        expect([at, moves(w.base.acc)]).toEqual([at, [...first, ...note]])
        for (const x of w.witnesses.home) x.client = behind
        expect([at, await may(w, 'create'), await may(w, 'sign')]).toEqual([at, 'GUARDIAN_READ_UNAVAILABLE', 'GUARDIAN_READ_UNAVAILABLE'])
        expect([at, await code(w.base.op.siblingGuardians({ accountKey: 'k' }, { made: false, nonce: 0n }))]).toEqual([at, 'SIBLING_UNAVAILABLE'])
        expect([at, await code(setSibling(w)), w.chains.sibling.sent]).toEqual([at, 'GUARDIAN_READ_UNAVAILABLE', []])
        // They have caught up, and what goes is what stayed.
        w.witnesses.home.forEach((x, i) => (x.client = now[i]!))
        expect([at, await may(w, 'create')]).toEqual([at, stays])
        // That it left is of two providers from here on, the removal that was sent is one of them, and the record of it is over. The team's Safe beside a file on record has no more than the list of what is there.
        expect([at, moves(w.base.acc), w.base.acc.guardian?.address === goes, w.base.acc.teamGuardians, w.base.acc.creationFileLeft]).toEqual([at, [`look ${getAddress(goes)} 3`, ...(goes === TEAM && !first.length && how === 'elsewhere' ? [] : [`two ${getAddress(goes)} 3`])], false, goes === TEAM ? undefined : w.base.acc.teamGuardians, goes === FIRST ? true : undefined])
      }
  })

  test('the key of a new Safe on Monad: the home is read only for a mix that needs one, and only for the file that it would be made with', async () => {
    const left = (address: string, nonce: string) => ({ guardianMoves: [move('removal', address, nonce)] })
    const cases: [string, { recovers?: boolean }, Partial<AccountState>, needs: boolean, want: string, bare?: boolean][] = [
      ['a removal on its way', { recovers: false }, left(FIRST, '3'), true, 'GUARDIAN_READ_UNAVAILABLE'],
      ['a doubt written before its nonce was', { recovers: false }, { creationFileUnsure: { nonce: '3' } }, true, 'GUARDIAN_READ_UNAVAILABLE'],
      // Providers that find no Safe at home are behind: that ends no doubt, and is no refusal for good.
      ['a doubt, and no Safe at home', { recovers: false }, { creationFileUnsure: { nonce: '1' } }, true, 'GUARDIAN_READ_UNAVAILABLE', true],
      ['a removal of another', { recovers: false }, left(OTHER.address, '3'), true, 'OK'],
      ['a mix that stays on Base', { recovers: false }, { ...left(FIRST, '3'), creationFileUnsure: { nonce: '3' } }, false, 'OK'],
      // That one is made with what the home holds then, which is read when it is made.
      ['every Safe is recovered', {}, left(FIRST, '3'), true, 'OK'],
    ]
    for (const [name, o, acc, needs, want, bare] of cases) {
      const w = created({ ...o, on: { home: [FIRST] } })
      if (bare) for (const c of [w.chains.home.client, ...w.witnesses.home.map((x) => x.client)]) c.getCode = (async () => undefined) as never
      const op = w.base.op as unknown as { v4RemoteBinding(a: AccountState): Promise<unknown>; v4PolicyOf(a: unknown): unknown; cfg: OperatorConfig }
      op.v4PolicyOf = () => ({ remoteBuckets: needs ? [{ chainId: 143 }] : [] })
      ;(op.cfg.remotePeers![143] as { key: unknown }).key = async () => STRANGER
      Object.assign(w.base.acc, acc)
      expect([name, await code(op.v4RemoteBinding(w.base.acc))]).toEqual([name, want])
    }
  })

  test('RC-13: until every Safe is recovered too, a file whose removal was sent goes on no new Safe, and no key of one is signed for, until the home is past it', async () => {
    const v4 = { ...monadCtx, guardian: FIRST, remote: { ...SPEC, policyId: 'one-auth-v4-remote', home: HOME, homeDomain: 6 } } as unknown as AccountContext
    for (const ends of ['it left', 'it did not'] as const) {
      const w = created({ recovers: false, on: { home: [FIRST] } })
      const op = w.base.op as unknown as { v4RemoteBinding(a: AccountState): Promise<unknown>; v4PolicyOf(a: unknown): unknown; cfg: OperatorConfig }
      // Sent from an account whose mix stayed on Base.
      op.v4PolicyOf = () => ({})
      w.chains.home.set({ send: 'lost' })
      expect(await code(off(w))).toBe('GUARDIAN_UNKNOWN')
      op.v4PolicyOf = () => ({ remoteBuckets: [{ chainId: 143 }] })
      ;(op.cfg.remotePeers![143] as { key: unknown }).key = async () => STRANGER
      const says = async () => [await code(op.v4RemoteBinding(w.base.acc)), await code(w.base.op.remoteMayStart('k', v4, 'create')), await code(w.base.op.siblingMayStart(ctx, false))]
      expect([ends, await says()]).toEqual([ends, ['GUARDIAN_READ_UNAVAILABLE', 'GUARDIAN_READ_UNAVAILABLE', 'SIBLING_UNAVAILABLE']])
      // One that is there has what it has, and its money goes on: nothing is read for it.
      const reads = w.witnesses.home.splice(0)
      w.base.acc.oneAuth = { remote: { domain: 15, address: REMOTE as Hex, sessionKey: STRANGER, ready: true } } as unknown as AccountState['oneAuth']
      expect([ends, await code(op.v4RemoteBinding(w.base.acc)), await code(w.base.op.remoteMayStart('k', v4, 'create'))]).toEqual([ends, 'OK', 'OK'])
      delete w.base.acc.oneAuth
      w.witnesses.home.push(...reads)
      if (ends === 'it left') Object.assign(w.chains.home.chain.held.get(RECOVERY_MODULE)!, { guardians: [], threshold: 0n })
      w.chains.home.chain.nonce = 4n
      expect([ends, await says(), w.base.acc.creationFileLeft]).toEqual([ends, ends === 'it left' ? ['REMOTE_NOT_OFFERED', 'REMOTE_GUARDIAN_NOT_OFFERED', 'SIBLING_NOT_OFFERED'] : ['OK', 'OK', 'OK'], ends === 'it left' ? true : undefined])
    }
  })

  test('one taken off elsewhere, which nobody here has read, stops the one on Ethereum too: the home is read when it is made', async () => {
    const make = (w: World) => code(w.base.op.siblingMayStart(w.base.acc.ctx, false))
    const gone = (w: World) => void Object.assign(w.chains.home.chain.held.get(RECOVERY_MODULE)!, { guardians: [], threshold: 0n })
    for (const recovers of [true, false]) {
      const w = created({ recovers })
      expect([await make(w), w.base.disk.saves]).toEqual(['OK', 0])
      gone(w)
      // Until then nothing here says that it left.
      expect([w.base.op.siblingInScope(w.base.acc.ctx), await make(w)]).toEqual([true, 'SIBLING_NOT_OFFERED'])
      expect([w.base.acc.creationFileLeft, JSON.parse(w.base.disk.kept).k.creationFileLeft]).toEqual([true, true])
      w.restart()
      w.inside()
      expect([await offered(w), await make(w)]).toEqual([SHUT(recovers), 'SIBLING_NOT_OFFERED'])
    }
    // Its module is off: the file is on its list and can do nothing there, and in a new Safe it could.
    const off = created()
    off.chains.home.chain.modules = []
    expect(await make(off)).toBe('SIBLING_NOT_OFFERED')
    // A home that is not made yet starts with it.
    const early = created()
    for (const c of [early.chains.home.client, ...early.witnesses.home.map((x) => x.client)]) c.getCode = (async () => undefined) as never
    expect([await make(early), early.base.acc.creationFileLeft]).toEqual(['OK', undefined])
  })

  test('until every Safe is recovered, a Safe on Monad that is known to be there keeps what it had, and one on the record alone is not made', async () => {
    const w = created({ recovers: false })
    w.base.acc.creationFileLeft = true
    const v4 = { ...monadCtx, guardian: FIRST, remote: { ...SPEC, policyId: 'one-auth-v4-remote', home: HOME, homeDomain: 6 } } as unknown as AccountContext
    // The Safe itself, another of the account's (an owner change makes a new one), and the key a new one starts with.
    const blocks = () => [v4, { ...v4, address: STRANGER }, w.base.acc.ctx].map((c) => w.base.op.guardianBlocksRemote('k', c)?.includes('left its Safe on Base') ?? false)
    const remote = (r: object) => void (w.base.acc.oneAuth = { remote: { domain: 15, address: REMOTE as Hex, sessionKey: STRANGER, ready: false, ...r } } as unknown as AccountState['oneAuth'])
    const [NONE, THERE] = [[true, true, true], [false, true, false]]
    expect(blocks()).toEqual(NONE)
    // On the record, and nobody said that it is there; or the word is about another one.
    for (const r of [{}, { guardian: { held: false, at: '', address: REMOTE } }, { guardian: { held: true, at: '', address: STRANGER } }, { guardian: { held: true, at: '' } }]) {
      remote(r)
      expect([r, blocks()]).toEqual([r, NONE])
    }
    for (const r of [{ ready: true }, { guardian: { held: true, at: '', address: REMOTE.toUpperCase().replace('0X', '0x') } }]) {
      remote(r)
      expect([r, blocks()]).toEqual([r, THERE])
    }
    delete w.base.acc.oneAuth
    w.base.acc.remote = { chainId: 143, address: REMOTE as Hex, spec: SPEC, permissionIds: [] }
    expect(blocks()).toEqual(NONE)
    w.base.acc.remote.ready = true
    expect(blocks()).toEqual(THERE)
    // Nor is the passkey asked to give that file its power there.
    w.asked.remote = false
    expect([await code(w.base.op.prepareRemoteGuardianFor(ctx)), w.asked.remote]).toEqual(['REMOTE_GUARDIAN_NOT_OFFERED', false])
  })

  test('an owner change that waits for a Safe on Monad that is not made says so, and so does an approval that needs one: nobody is told to try again', async () => {
    const w = created({ recovers: false, sibling: true, on: { home: [], sibling: [] } })
    const move = (step: string) => void (w.base.acc.oneAuth = { ownerMove: { owners: OWNERS, step, at: '', updatedAt: '' } } as unknown as AccountState['oneAuth'])
    const asked = [() => w.base.op.prepareGuardianRemove(ctx, {} as never), () => w.base.op.prepareBackupOwner(ctx, {} as never), () => w.base.op.prepareBackupOwner(ctx, { chainId: 1, intendedOwners: OWNERS } as never)]
    const says = async () => {
      const said: string[] = []
      for (const f of asked) said.push(await f().then(() => 'OK', (e: HttpError) => (e.message.includes('try again') ? 'again' : e.message.includes('no new Safe on Monad') ? 'why' : e.message)))
      return said
    }
    for (const [left, step, want] of [[true, 'draining', 'again'], [true, 'registering', 'why'], [true, 'provisioning', 'why']] as const) {
      w.base.acc.creationFileLeft = left
      move(step)
      expect([left, step, await says()]).toEqual([left, step, asked.map(() => want)])
    }
    // Any other account's goes on by itself, and so does this one's where that Safe is made without the file: with every Safe recovered.
    const every = created()
    every.base.acc.creationFileLeft = true
    for (const { base } of [account(), every]) {
      base.acc.oneAuth = w.base.acc.oneAuth
      await expect(base.op.prepareGuardianRemove(ctx, {} as never)).rejects.toThrow('try again later')
    }
    // The session key of a new Safe there, for an approval at home whose mix reaches Monad.
    const op = w.base.op as unknown as { v4RemoteBinding(a: AccountState): Promise<unknown>; v4PolicyOf(a: unknown): unknown; cfg: OperatorConfig }
    const buckets = { remoteBuckets: [{ chainId: 143 }] as unknown[] }
    op.v4PolicyOf = () => buckets
    let keys = 0
    ;(op.cfg.remotePeers![143] as { key: unknown }).key = async () => (keys++, STRANGER)
    const key = () => op.v4RemoteBinding(w.base.acc).then(() => 'OK', (e: HttpError) => `${e.status} ${e.code}`)
    delete w.base.acc.oneAuth
    w.base.acc.creationFileLeft = true
    expect([await key(), keys]).toEqual(['409 REMOTE_NOT_OFFERED', 0])
    // One that is there keeps its own, and a mix that stays on Base asks for none.
    w.base.acc.oneAuth = { remote: { domain: 15, address: REMOTE as Hex, sessionKey: STRANGER, ready: true } } as unknown as AccountState['oneAuth']
    expect([await key(), keys]).toEqual(['OK', 1])
    delete w.base.acc.oneAuth
    buckets.remoteBuckets = []
    expect([await key(), keys]).toEqual(['OK', 2])
  })

  test('a Safe on Ethereum that is there and Mamoru does not run yet: not while the file that left the home has power there', async () => {
    const world = (home: Address[], sibling: Address[]) => created({ sibling: true, on: { home, sibling } })
    const start = (w: World) => code(w.base.op.siblingMayStart(ctx, true))
    // Taken off here or elsewhere, whether or not a mark was left.
    for (const marked of [true, false]) {
      const w = world([], [FIRST])
      if (marked) w.base.acc.creationFileLeft = true
      expect([marked, await start(w), w.base.acc.creationFileLeft]).toEqual([marked, 'SIBLING_FILE_THERE', true])
      // It says what was not done. Nothing here takes that file off yet, so nobody is sent to do it.
      await expect(w.base.op.siblingMayStart(ctx, true)).rejects.toThrow(/^Mamoru did not start on Ethereum for your account, and nothing was changed there$/)
      // It can do nothing there with its module off, nor once it is taken off.
      w.chains.sibling.chain.modules = []
      expect([marked, await start(w)]).toEqual([marked, 'OK'])
      const off = world([], [OTHER.address as Address])
      if (marked) off.base.acc.creationFileLeft = true
      expect([marked, await start(off)]).toEqual([marked, 'OK'])
    }
    // Whether it is there is what BridgeOut saw, and it gets here.
    const boot = readFileSync(new URL('../src/boot.ts', import.meta.url), 'utf8')
    for (const line of ['bo.siblingGuardians = (account, at) => operator.siblingGuardians(account, at)', 'bo.siblingGuardiansSent = (accountKey, change, nonce) => operator.siblingGuardiansSent(accountKey, change, nonce)', 'bo.siblingGuardiansSet = (accountKey, change) => operator.siblingGuardiansSet(accountKey, change)']) expect(boot).toContain(line)
    // With two recovery modules on, what the second one holds is on no read: it could be that file.
    const both = world([], [])
    both.chains.sibling.chain.modules = [...both.chains.sibling.chain.modules, LONG]
    both.chains.sibling.chain.held.set(LONG, { ...holding, guardians: [FIRST] } as never)
    expect([await start(both), both.base.acc.creationFileLeft]).toEqual(['SIBLING_FILE_THERE', true])
    const home = world([], [])
    home.chains.home.chain.modules = [...home.chains.home.chain.modules, LONG]
    home.chains.home.chain.held.set(LONG, { ...holding, guardians: [FIRST] } as never)
    // Nor is it known that it left the home.
    expect([await start(home), home.base.acc.creationFileLeft, home.base.acc.creationFileUnsure]).toEqual(['SIBLING_NOT_OFFERED', undefined, { nonce: '3' }])
    // Once it is known to have left, the home is not read again.
    const known = world([], [FIRST])
    known.base.acc.creationFileLeft = true
    known.witnesses.home.length = 0
    expect([await start(known), await code(known.base.op.siblingMayStart(ctx, false))]).toEqual(['SIBLING_FILE_THERE', 'SIBLING_NOT_OFFERED'])
    // The home has it: it goes on as before, and Ethereum is not read.
    const has = world([FIRST], [FIRST])
    has.witnesses.sibling.length = 0
    expect([await start(has), has.base.acc.creationFileLeft]).toEqual(['OK', undefined])
    // What is there is said by two providers, and one that does not see that Safe yet says nothing.
    for (const unread of [
      (w: World) => void w.witnesses.sibling.pop(),
      (w: World) => void (w.witnesses.sibling[1]!.client = saying(w.chains.sibling, { guardians: [] })),
      (w: World) => void [w.chains.sibling.client, ...w.witnesses.sibling.map((x) => x.client)].map((c) => (c.getCode = (async () => undefined) as never)),
    ]) {
      const w = world([], [OTHER.address as Address])
      w.base.acc.creationFileLeft = true
      unread(w)
      expect(await start(w)).toBe('SIBLING_UNAVAILABLE')
    }
  })

  test('a home that two providers show from before any of the guardians that left it, or as not made yet, starts nothing on Ethereum', async () => {
    const left = (...of: [string, string][]) => ({ guardianMoves: of.map(([address, nonce]) => move('removal', address, nonce)) })
    const bare = (w: World) => void [w.chains.home.client, ...w.witnesses.home.map((x) => x.client)].map((c) => (c.getCode = (async () => undefined) as never))
    const cases: [string, Partial<AccountState>, want: string, World?: (w: World) => void][] = [
      ['past each of them', left([OTHER.address, '1'], [STRANGER, '2']), 'OK'],
      ['not past the last', left([OTHER.address, '1'], [STRANGER, '3']), 'SIBLING_UNAVAILABLE'],
      ['not past the first', left([OTHER.address, '3'], [STRANGER, '1']), 'SIBLING_UNAVAILABLE'],
      ['not made, and nothing left it', {}, 'OK', bare],
      ['not made, and one left it', left([OTHER.address, '1']), 'SIBLING_UNAVAILABLE', bare],
    ]
    for (const [name, acc, want, change] of cases) {
      const w = created()
      Object.assign(w.base.acc, acc)
      change?.(w)
      expect([name, await code(w.base.op.siblingMayStart(ctx, false))]).toEqual([name, want])
    }
    // The nonce is of the home: the Safe on Ethereum has its own.
    const w = created({ sibling: true, on: { home: [], sibling: [OTHER.address as Address] } })
    Object.assign(w.base.acc, { creationFileLeft: true, ...left([FIRST, '99']) })
    expect(await code(w.base.op.siblingMayStart(ctx, true))).toBe('OK')
  })

  test('two recovery modules on at home, and the file is not on the one that is read: none is made on Monad either, until the home settles it', async () => {
    const v4 = { ...monadCtx, guardian: FIRST, remote: { ...SPEC, policyId: 'one-auth-v4-remote', home: HOME, homeDomain: 6 } } as unknown as AccountContext
    const start = (w: World) => code(w.base.op.siblingMayStart(ctx, false))
    const monad = (w: World) => [v4, w.base.acc.ctx].map((c) => w.base.op.guardianBlocksRemote('k', c)?.includes('is not known to be on its Safe on Base') ?? false)
    const unsure = async () => {
      // With every Safe recovered it is asked before each one is made (remoteMayStart).
      const w = created({ recovers: false, on: { home: [] } })
      w.chains.home.chain.modules = [...w.chains.home.chain.modules, LONG]
      w.chains.home.chain.held.set(LONG, { ...holding, guardians: [OTHER.address as Address] } as never)
      expect([monad(w), await start(w), monad(w)]).toEqual([[false, false], 'SIBLING_NOT_OFFERED', [true, true]])
      return w
    }
    const w = await unsure()
    // Asked again it is the same, and nothing is written for it.
    const saves = w.base.disk.saves
    expect([await start(w), w.base.disk.saves]).toEqual(['SIBLING_NOT_OFFERED', saves])
    // It is no mark that it left, and the next process knows it too.
    expect([w.base.acc.creationFileLeft, JSON.parse(w.base.disk.kept).k?.creationFileUnsure]).toEqual([undefined, { nonce: '3' }])
    w.restart()
    w.inside()
    expect(monad(w)).toEqual([true, true])
    // No key of a new one is asked for, no file is signed for it, and an owner change that waits for it says so.
    w.asked.remote = false
    expect([await code(w.base.op.prepareRemoteGuardianFor(ctx)), w.asked.remote]).toEqual(['REMOTE_GUARDIAN_NOT_OFFERED', false])
    const op = w.base.op as unknown as { v4RemoteBinding(a: AccountState): Promise<unknown>; v4PolicyOf(a: unknown): unknown; cfg: OperatorConfig }
    op.v4PolicyOf = () => ({ remoteBuckets: [{ chainId: 143 }] })
    ;(op.cfg.remotePeers![143] as { key: unknown }).key = async () => STRANGER
    expect(await code(op.v4RemoteBinding(w.base.acc))).toBe('REMOTE_NOT_OFFERED')
    w.base.acc.oneAuth = { ownerMove: { owners: OWNERS, step: 'registering', at: '', updatedAt: '' } } as unknown as AccountState['oneAuth']
    await expect(w.base.op.prepareGuardianRemove(ctx, {} as never)).rejects.toThrow('no new Safe on Monad')
    // One that is known to be there keeps what it had.
    w.base.acc.oneAuth = { remote: { domain: 15, address: REMOTE as Hex, sessionKey: STRANGER, ready: true } } as unknown as AccountState['oneAuth']
    expect([monad(w), await code(op.v4RemoteBinding(w.base.acc))]).toEqual([[false, false], 'OK'])
    // Both ask the home again, and go on once it has the file.
    for (const ask of ['signs', 'key'] as const) {
      const x = await unsure()
      const o = x.base.op as unknown as typeof op
      o.v4PolicyOf = op.v4PolicyOf
      ;(o.cfg.remotePeers![143] as { key: unknown }).key = async () => STRANGER
      x.chains.home.chain.modules = [LONG]
      x.chains.home.chain.held.set(LONG, { ...holding, guardians: [FIRST] } as never)
      x.chains.home.chain.nonce = 4n
      x.asked.remote = false
      const did = ask === 'key' ? await code(o.v4RemoteBinding(x.base.acc)) : (await code(x.base.op.prepareRemoteGuardianFor(ctx)), x.asked.remote)
      expect([ask, did, x.base.acc.creationFileUnsure]).toEqual([ask, ask === 'key' ? 'OK' : true, undefined])
    }
    // A home that no node finds is no word on it.
    const lost = await unsure()
    // By a process that has not asked them yet: one that did goes by its own node, until the home does something.
    lost.restart()
    lost.inside()
    const at = lost.base.op as unknown as typeof op
    at.v4PolicyOf = op.v4PolicyOf
    for (const x of lost.witnesses.home) x.client = { ...x.client, getCode: async () => undefined } as never
    expect([await code(at.v4RemoteBinding(lost.base.acc)), await code(lost.base.op.prepareRemoteGuardianFor(ctx)), lost.base.acc.creationFileUnsure, lost.base.acc.creationFileLeft]).toEqual(['GUARDIAN_READ_UNAVAILABLE', 'GUARDIAN_READ_UNAVAILABLE', { nonce: '3' }, undefined])
    // A doubt beside the mark that it left is none: it is refused with no read, and nobody is told to try again.
    const both = await unsure()
    both.base.acc.creationFileLeft = true
    const inside = both.base.op as unknown as typeof op
    inside.v4PolicyOf = op.v4PolicyOf
    both.witnesses.home.length = 0
    expect([await code(inside.v4RemoteBinding(both.base.acc)), await code(both.base.op.prepareRemoteGuardianFor(ctx))]).toEqual(['REMOTE_NOT_OFFERED', 'REMOTE_GUARDIAN_NOT_OFFERED'])
    // A read of the home that cannot be had settles nothing.
    const w2 = await unsure()
    const real = w2.witnesses.home.splice(1)
    expect([await start(w2), monad(w2)]).toEqual(['SIBLING_UNAVAILABLE', [true, true]])
    w2.witnesses.home.push(...real)
    // The second one is off, and the file is not there: it left, and that stays.
    w2.chains.home.chain.modules = w2.chains.home.chain.modules.filter((m) => m !== LONG)
    expect([await start(w2), w2.base.acc.creationFileUnsure, w2.base.acc.creationFileLeft, JSON.parse(w2.base.disk.kept).k?.creationFileLeft]).toEqual(['SIBLING_NOT_OFFERED', undefined, true, true])
    // The file is there: both are made again, and the disk has it so.
    const w3 = await unsure()
    w3.chains.home.chain.modules = [LONG]
    w3.chains.home.chain.held.set(LONG, { ...holding, guardians: [FIRST] } as never)
    // Read before the second one went on, and answered after: it is no word on what is there now.
    const key3 = w3.base.op as unknown as typeof op
    key3.v4PolicyOf = op.v4PolicyOf
    for (const nonce of [2n, 3n]) {
      w3.chains.home.chain.nonce = nonce
      expect([nonce, await start(w3), monad(w3), w3.base.acc.creationFileUnsure]).toEqual([nonce, 'SIBLING_UNAVAILABLE', [true, true], { nonce: '3' }])
      // A later one can end it: each says to try again, and none that there is no such Safe for the account.
      expect([nonce, await code(key3.v4RemoteBinding(w3.base.acc)), await code(w3.base.op.prepareRemoteGuardianFor(ctx)), await code(w3.base.op.remoteMayStart('k', v4, 'create'))]).toEqual([nonce, 'GUARDIAN_READ_UNAVAILABLE', 'GUARDIAN_READ_UNAVAILABLE', 'GUARDIAN_READ_UNAVAILABLE'])
    }
    // Nor are two providers that see no Safe there.
    const there = w3.chains.home.client.getCode
    const see = (f: unknown) => void [w3.chains.home.client, ...w3.witnesses.home.map((x) => x.client)].map((c) => (c.getCode = f as never))
    see(async () => undefined)
    expect([await start(w3), monad(w3)]).toEqual(['SIBLING_UNAVAILABLE', [true, true]])
    see(there)
    w3.chains.home.chain.nonce = 4n
    // One that was written before its nonce was kept ends as well.
    for (const doubt of [w3.base.acc.creationFileUnsure, true]) {
      w3.base.acc.creationFileUnsure = doubt as AccountState['creationFileUnsure']
      expect([await start(w3), monad(w3), w3.base.acc.creationFileLeft, JSON.parse(w3.base.disk.kept).k?.creationFileUnsure]).toEqual(['OK', [false, false], undefined, undefined])
    }
  })

  test('what the home holds is said by two providers, or it is not made and nothing is marked', async () => {
    for (const other of [(w: World) => void w.witnesses.home.pop(), (w: World) => void (w.witnesses.home[1]!.client = saying(w.chains.home, { guardians: [] }))]) {
      const w = created()
      other(w)
      expect([await code(w.base.op.siblingMayStart(w.base.acc.ctx, false)), w.base.acc.creationFileLeft]).toEqual(['SIBLING_UNAVAILABLE', undefined])
    }
  })

  test('an account created with no file is asked nothing, and one that has a file since is given none', async () => {
    const w = created({ on: {}, recovers: false })
    w.base.acc.ctx = ctx
    w.witnesses.home.length = 0
    expect(await code(w.base.op.siblingMayStart(ctx, false))).toBe('OK')
    w.base.acc.guardian = { address: FILE, at: '2026-12-01T00:00:00.000Z' }
    expect(await code(w.base.op.siblingMayStart(ctx, false))).toBe('SIBLING_NOT_OFFERED')
    expect(await code(w.base.op.siblingMayStart({ ...ctx, accountKey: 'another' }, false))).toBe('SIBLING_NOT_OFFERED')
  })
})

describe('the Safe on Monad through the operator of the home', () => {
  const refused = async (p: Promise<unknown>) => p.then(() => 'OK', (e: HttpError) => `${e.status} ${e.code}: ${e.message}`)

  test('set up and taken off there with the approval alone, and the same rules as asked directly', async () => {
    const w = account({ ...three, on: { sibling: [FILE] } })
    for (const c of Object.values(w.chains)) c.chain.owners = [...OWNERS, STRANGER]
    expect(await code(setRemote(w))).toBe('GUARDIAN_HOME_FIRST')
    await setHome(w)
    expect(await setRemote(w)).toMatchObject({ state: 'done', action: 'setup', chainId: 143, safe: REMOTE })
    expect(guardians(w.chains.remote)).toEqual([FILE])
    expect((await w.base.op.guardianSafes(ctx)).file).toMatchObject({ on: 3, state: 'set' })
    // What the browser sent for the other operator is its approval; no address of a guardian, and the network is not passed on.
    expect(w.toMonad.map(([phase, p]) => [phase, Object.keys(p as object).filter((k) => ['chainId', 'safe', 'guardian', 'prepareId'].includes(k))])).toEqual([['prepare', []], ['submit', ['prepareId']]])
    // With them, what the home holds.
    expect(w.toMonad.map(([, p]) => (p as { home: unknown }).home)).toEqual([[FILE], [FILE]])
    const p = await w.base.op.prepareGuardianRemove(ctx, { ...there, guardian: FILE })
    expect(await w.base.op.submitGuardianRemove(ctx, { ...approve(live, p), ...there })).toMatchObject({ state: 'done', action: 'remove', chainId: 143 })
    expect([guardians(w.chains.remote), guardians(w.chains.home)]).toEqual([[], [FILE]])
  })

  test('the passkey of this request is the one named there, not one of an earlier request', async () => {
    const w = account({ ...three, on: { home: [FILE] } })
    const approver = { x: toHex(8n, { size: 32 }), y: toHex(9n, { size: 32 }) }
    await w.base.op.prepareGuardian({ ...ctx, approver }, there).catch(() => {})
    await w.base.op.prepareGuardian(ctx, there)
    expect(w.toMonad.map(([, , a]) => a)).toEqual([approver, undefined])
  })

  test('only a Safe the account has there, and only while every Safe is recovered and no owner is moving', async () => {
    const w = account({ ...three, on: { home: [FILE] } })
    for (const safe of [STRANGER, HOME, 7, null]) expect([safe, await code(w.base.op.prepareGuardian(ctx, { chainId: 143, safe }))]).toEqual([safe, 'BAD_REQUEST'])
    // With one there it need not be named.
    expect((await w.base.op.prepareGuardian(ctx, { chainId: 143 })).safe).toBe(REMOTE)
    const home = account({ sibling: true, on: { home: [FILE] } })
    expect(await code(home.base.op.prepareGuardian(ctx, { chainId: 143 }))).toBe('BAD_REQUEST')
    expect(home.toMonad).toEqual([])
    const p = await w.base.op.prepareGuardian(ctx, there)
    w.base.acc.oneAuth = { ownerMove: { owners: [], step: 'draining', at: '', updatedAt: '' } }
    expect(await code(w.base.op.submitGuardian(ctx, { ...approve(live, p), ...there }))).toBe('GUARDIAN_BUSY')
    const off = account({ ...three, recovers: false, on: { home: [FILE] } })
    expect(await code(off.base.op.prepareGuardian(ctx, there))).toBe('GUARDIAN_NOT_OFFERED_REMOTE')
    expect([w.chains.remote.sent, off.toMonad]).toEqual([[], []])
  })

  test('a removal too: another Safe is refused at the prepare and at the send, and its operator is not asked', async () => {
    const w = account({ ...three, on: { home: [FILE], sibling: [FILE], remote: [FILE] } })
    w.chains.remote.chain.owners = [...OWNERS, STRANGER]
    const p = await w.base.op.prepareGuardianRemove(ctx, { ...there, guardian: FILE })
    const asked = w.toMonad.length
    for (const safe of [STRANGER, HOME, 7, null]) expect([safe, await code(w.base.op.prepareGuardianRemove(ctx, { chainId: 143, safe, guardian: FILE })), await code(w.base.op.submitGuardianRemove(ctx, { ...approve(live, p), chainId: 143, safe } as never))]).toEqual([safe, 'BAD_REQUEST', 'BAD_REQUEST'])
    expect([w.toMonad.length, w.chains.remote.sent]).toEqual([asked, []])
    await w.base.op.submitGuardianRemove(ctx, { ...approve(live, p), ...there })
    expect(guardians(w.chains.remote)).toEqual([])
  })

  test('no owner is changed on the home while it is sent there, and what holds the owners holds it', async () => {
    const w = account({ ...three, on: { home: [FILE] } })
    const p = await w.base.op.prepareGuardian(ctx, there)
    const held = w.base.op.ownerSetLock('k')!
    expect(await code(w.base.op.submitGuardian(ctx, { ...approve(live, p), ...there }))).toBe('GUARDIAN_BUSY')
    held()
    let free: unknown = 'not asked'
    w.down.after = () => void (free = w.base.op.ownerSetLock('k'))
    await w.base.op.submitGuardian(ctx, { ...approve(live, p), ...there })
    expect(free).toBeNull()
    delete w.down.after
    // And it is free again, after a refusal too.
    expect(await code(w.base.op.submitGuardian(ctx, { ...approve(live, p), ...there }))).toBe('PREPARE_NOT_FOUND')
    w.base.op.ownerSetLock('k')!()
  })

  test('the file is named by the operator of the home, which knows whose it is; the one on Monad takes no other and reads the home too', async () => {
    // Nobody has shown whose key this is: the one on Monad is not even asked.
    for (const on of [[STRANGER], [FILE, STRANGER]]) {
      const w = account({ ...three, on: { home: on } })
      expect([on, await code(setRemote(w)), w.toMonad.length]).toEqual([on, 'GUARDIAN_BLOCKED', 0])
    }
    const teams = { current: TEAM_SAFE, beta: null, former: [] }
    const w = account({ ...three, teams, on: { home: [FILE] } })
    const direct = (home: unknown) => code(w.monad.op.prepareGuardian(monadCtx, { home } as never))
    expect([await direct(undefined), await direct('x'), await direct([FILE, 7])]).toEqual(Array(3).fill('GUARDIAN_NOT_OFFERED_REMOTE'))
    // Another file, one that the home has not, one less, and one more than what is seen from there.
    expect([await direct([STRANGER]), await direct([]), await direct([TEAM]), await direct([FILE, TEAM]), await direct([FILE])]).toEqual(['GUARDIAN_BLOCKED', 'GUARDIAN_BLOCKED', 'GUARDIAN_BLOCKED', 'GUARDIAN_STALE', 'OK'])
    guardians(w.chains.home).length = 0
    guardians(w.chains.home).push(TEAM)
    expect([await direct([FILE]), await direct([FILE, TEAM]), await direct([TEAM])]).toEqual(['GUARDIAN_STALE', 'GUARDIAN_STALE', 'OK'])
    expect(w.chains.remote.sent).toEqual([])
  })

  test('what the home holds is said by two providers, at the prepare and at the send, or nothing is asked there', async () => {
    const w = account({ ...three, on: { home: [FILE] } })
    const real = w.witnesses.home[1]!.client
    w.witnesses.home[1]!.client = saying(w.chains.home, { guardians: [] })
    expect([await code(w.base.op.prepareGuardian(ctx, there)), w.toMonad.length]).toEqual(['GUARDIAN_READ_UNAVAILABLE', 0])
    w.witnesses.home[1]!.client = real
    const p = await w.base.op.prepareGuardian(ctx, there)
    w.witnesses.home.pop()
    expect([await code(w.base.op.submitGuardian(ctx, { ...approve(live, p), ...there })), w.toMonad.length, w.chains.remote.sent]).toEqual(['GUARDIAN_READ_UNAVAILABLE', 1, []])
  })

  test('while it is not known whether the file of the creation left the home, it goes on no other Safe', async () => {
    const w = account({ ...three, on: { home: [FILE] } })
    w.base.acc.ctx = { ...w.base.acc.ctx, guardian: FILE }
    w.base.acc.creationFileUnsure = { nonce: String(w.chains.home.chain.nonce) }
    for (const chainId of [1, 143]) expect([chainId, await code(w.base.op.prepareGuardian(ctx, { chainId })), w.toMonad.length]).toEqual([chainId, 'GUARDIAN_READ_UNAVAILABLE', 0])
    w.chains.home.chain.nonce += 1n
    // A later one shows it there. The Safe on Ethereum was made with that file and is without it, so it left there.
    expect([await code(w.base.op.prepareGuardian(ctx, { chainId: 143 })), await code(w.base.op.prepareGuardian(ctx, { chainId: 1 })), !!w.base.acc.creationFileUnsure]).toEqual(['OK', 'GUARDIAN_FILE_USED', false])
  })

  test('approved, and the home changed before it was sent, or while it was tried out there: nothing is sent', async () => {
    const w = account({ ...three, on: { home: [FILE] } })
    const p = await w.base.op.prepareGuardian(ctx, there)
    const send = () => code(w.base.op.submitGuardian(ctx, { ...approve(live, p), ...there }))
    // The approval is tried out right before the last look at the home.
    const tried = w.chains.remote.client.call
    w.chains.remote.client.call = (async (...a: Parameters<typeof tried>) => ((guardians(w.chains.home).length = 0), tried(...a))) as never
    expect([await send(), w.chains.remote.sent, guardians(w.chains.home)]).toEqual(['GUARDIAN_HOME_FIRST', [], []])
    expect(await send()).toBe('GUARDIAN_HOME_FIRST')
    const flagged = account({ ...three, on: { home: [FILE] } })
    const q = await flagged.base.op.prepareGuardian(ctx, there)
    flagged.flags.guardian_recovery = false
    expect([await code(flagged.base.op.submitGuardian(ctx, { ...approve(live, q), ...there })), flagged.chains.remote.sent]).toEqual(['GUARDIAN_NOT_OFFERED', []])
  })

  test("RC-14: a file taken off there goes on that Safe no more, by that operator's own list and two providers of its chain", async () => {
    const w = account({ ...three, on: { home: [FILE], remote: [FILE] } })
    w.chains.remote.chain.owners = [...OWNERS, STRANGER]
    const p = await w.base.op.prepareGuardianRemove(ctx, { ...there, guardian: FILE })
    // It cannot be written down: nothing is sent.
    w.monad.disk.full = true
    expect([await code(w.base.op.submitGuardianRemove(ctx, { ...approve(live, p), ...there })), w.chains.remote.sent, w.monad.acc.filesHad]).toEqual(['GUARDIAN_SEND_FAILED', [], undefined])
    w.monad.disk.full = false
    const again = await w.base.op.prepareGuardianRemove(ctx, { ...there, guardian: FILE })
    expect(await code(w.base.op.submitGuardianRemove(ctx, { ...approve(live, again), ...there }))).toBe('OK')
    expect(w.monad.acc.filesHad).toMatchObject([{ address: FILE, chainId: 143, safe: REMOTE, gone: true }])
    expect(JSON.parse(w.monad.disk.kept)['k@143'].filesHad).toHaveLength(1)
    expect([moves(w.monad.acc, 143), w.monad.acc.guardian]).toEqual([[`removal ${FILE} 3`], undefined])
    expect(await code(setRemote(w))).toBe('GUARDIAN_FILE_USED')
    expect((await w.base.op.guardianSafes(ctx)).safes.find((s) => s.chainId === 143)!.blocked?.code).toBe('FILE_USED')
    // One provider that still shows it lets nothing by.
    w.witnesses.remote[1]!.client = saying(w.chains.remote, { guardians: [FILE] })
    expect(await code(setRemote(w))).toBe('GUARDIAN_READ_UNAVAILABLE')
    // And no new set-up of it starts on the home of an account that would leave Monad without it.
    const fresh = account(three)
    fresh.monad.acc.filesHad = [{ address: FILE, chainId: 143, safe: REMOTE }]
    expect([await code(setHome(fresh)), fresh.chains.home.sent]).toEqual(['GUARDIAN_FILE_USED', []])
  })

  test('RCS-24: taken off everywhere, one by one, also when its operator does not answer meanwhile; the last way back stays', async () => {
    const w = account({ ...three, on: { home: [FILE], sibling: [FILE], remote: [FILE] } })
    for (const c of Object.values(w.chains)) c.chain.owners = [...OWNERS, STRANGER]
    const off = async (o: object) => w.base.op.submitGuardianRemove(ctx, { ...approve(live, await w.base.op.prepareGuardianRemove(ctx, { ...o, guardian: FILE })), ...o })
    const left = async () => (await w.base.op.guardianSafes(ctx)).file
    expect(await left()).toMatchObject({ on: 3, state: 'set' })
    await off({})
    await off({ chainId: 1 })
    w.down.monad = true
    expect(await left()).toEqual({ address: FILE, on: 0, state: 'partial', removing: FILE })
    w.down.monad = false
    expect(await left()).toEqual({ address: FILE, on: 1, state: 'partial', removing: FILE })
    // The last way in there does not hold it: the home does not have it any more. While the home has it, it stays, and while that is not read nobody knows.
    w.chains.remote.chain.owners = [...OWNERS]
    const real = w.chains.home.client.getCode
    const removal = await w.base.op.prepareGuardianRemove(ctx, { ...there, guardian: FILE })
    for (const [home, want] of [['not read', 'GUARDIAN_READ_UNAVAILABLE'], ['has it', 'GUARDIAN_LAST_METHOD']] as const) {
      if (home === 'not read') w.chains.home.client.getCode = (async () => Promise.reject(new Error('HTTP 503'))) as never
      else Object.assign(w.chains.home.chain.held.get(RECOVERY_MODULE)!, { guardians: [FILE], threshold: 1n })
      expect([home, await code(w.monad.op.prepareGuardianRemove(monadCtx, { safe: REMOTE, guardian: FILE }))]).toEqual([home, want])
      w.chains.home.client.getCode = real
    }
    Object.assign(w.chains.home.chain.held.get(RECOVERY_MODULE)!, { guardians: [], threshold: 0n })
    await w.base.op.submitGuardianRemove(ctx, { ...approve(live, removal), ...there })
    expect(await left()).toEqual({ address: null, on: 0, state: 'none', removing: null })
  })

  test("the team's Safe goes there beside the file, or alone where the file is; one that is not offered any more stays on the home", async () => {
    const teams = { current: TEAM_SAFE, beta: null, former: [] }
    const w = account({ ...three, teams, on: { home: [FILE, TEAM], remote: [TEAM] } })
    expect((await w.base.op.prepareGuardian(ctx, there)).guardians).toEqual([FILE])
    expect(await code(setRemote(w))).toBe('OK')
    const x = account({ ...three, teams, on: { home: [FILE, TEAM], remote: [FILE] } })
    const p = await x.base.op.prepareGuardian(ctx, there)
    expect(p.guardians).toEqual([TEAM])
    const signed = { ...approve(live, p), ...there }
    expect(await code(x.base.op.submitGuardian(ctx, signed))).toBe('TEAM_NOT_OFFERED')
    expect(await code(x.base.op.submitGuardian(ctx, { ...signed, team: TEAM } as never))).toBe('OK')
    const before = account({ ...three, teams: { current: null, beta: null, former: [TEAM_SAFE] }, on: { home: [FILE, TEAM] } })
    expect((await before.base.op.prepareGuardian(ctx, there)).guardians).toEqual([FILE])
  })

  test('a refusal comes back in its own words; no answer is not known when it was sent, and nothing when it was asked', async () => {
    const w = account({ ...three, on: { home: [FILE], remote: [STRANGER] } })
    expect(await refused(w.base.op.prepareGuardian(ctx, there))).toStartWith('409 GUARDIAN_BLOCKED: nothing can be set up here')
    const u = account({ ...three, on: { home: [FILE] } })
    const p = await u.base.op.prepareGuardian(ctx, there)
    const send = () => u.base.op.submitGuardian(ctx, { ...approve(live, p), ...there })
    const peer = (u.base.op as unknown as { cfg: OperatorConfig }).cfg.remotePeers![143] as unknown as { guardian: (...a: unknown[]) => Promise<unknown> }
    const own = 'was sent and is not confirmed yet, and the approval is used up'
    const cases: [string, () => Promise<unknown>, string][] = [
      ['no answer', () => Promise.reject(new Error('timeout')), '503 GUARDIAN_UNKNOWN'],
      ['a page of the network between', () => Promise.reject(new RemotePeerError(502, 'HTTP_502', 'x')), '503 GUARDIAN_UNKNOWN'],
      ['a 503 of the network between', () => Promise.reject(new RemotePeerError(503, 'HTTP_503', 'Service Unavailable')), '503 GUARDIAN_UNKNOWN'],
      ['a 503 with no words of its own', () => Promise.reject(new RemotePeerError(503, 'HTTP_503', '')), '503 GUARDIAN_UNKNOWN'],
      ['its own 503', () => Promise.reject(new RemotePeerError(503, 'GUARDIAN_UNKNOWN', own)), `503 GUARDIAN_UNKNOWN: ${own}`],
      ['its own 502', () => Promise.reject(new RemotePeerError(502, 'GUARDIAN_SEND_FAILED', own)), `502 GUARDIAN_SEND_FAILED: ${own}`],
      ['an error it did not expect', () => Promise.reject(new RemotePeerError(500, 'OPERATOR_ERROR', 'something went wrong')), '503 GUARDIAN_UNKNOWN'],
      ['its own refusal', () => Promise.reject(new RemotePeerError(409, 'GUARDIAN_STALE', own)), `409 GUARDIAN_STALE: ${own}`],
      ['another Safe', async () => ({ state: 'done', chainId: 143, safe: STRANGER }), '503 GUARDIAN_UNKNOWN'],
      ['another network', async () => ({ state: 'done', chainId: 1, safe: REMOTE }), '503 GUARDIAN_UNKNOWN'],
      ['nothing', async () => null, '503 GUARDIAN_UNKNOWN'],
    ]
    for (const [name, answer, says] of cases) {
      peer.guardian = answer
      const said = await refused(send())
      expect([name, said]).toEqual([name, expect.stringContaining(says)])
      // After the approval was claimed there, every refusal says that it is used up.
      expect([name, said.includes('used up')]).toEqual([name, true])
      const asked = await refused(u.base.op.prepareGuardian(ctx, there))
      if (says.endsWith('GUARDIAN_UNKNOWN')) expect([name, asked]).toEqual([name, expect.stringContaining('503 REMOTE_UNAVAILABLE: Mamoru on Monad is not reachable right now: nothing was prepared')])
    }
  })
})

describe('what the operator of the other network answers', () => {
  const answer = (body: unknown, status = 200) => new RemotePeer(143, 'http://127.0.0.1:1', 's', async () => new Response(JSON.stringify(body), { status })).guardianSafe(monadCtx, { role: 'remote', file: null, team: null })

  test('it is asked with what the home has, and its answer comes back as it is', async () => {
    const asked: string[] = []
    const said = { safe: { safe: REMOTE, chainId: 143, role: 'remote', guardians: [] }, recovers: 'yes' }
    const peer = new RemotePeer(143, 'http://127.0.0.1:1', 's', async (url, init) => (asked.push(`${init.method} ${new URL(url).pathname.split('/').at(-1)} ${init.body as string}`), Response.json(said)))
    // The guard that keeps a second Safe from a home with a file is for creating one: this only reads.
    peer.guard = async () => Promise.reject(new Error('refused'))
    expect(await peer.guardianSafe(monadCtx, { role: 'remote', file: FILE, team: STRANGER })).toEqual({ safe: said.safe as never, recovers: false })
    expect(asked).toEqual([`POST guardian-safe ${JSON.stringify({ role: 'remote', file: FILE, team: STRANGER })}`])
  })

  test('one that does not say what the Safe holds is an error, never an empty Safe; an older one has no such route', async () => {
    for (const [b, s] of [[null, 200], [{}, 200], [{ safe: { safe: 'x', guardians: [] } }, 200], [{ code: 'NOT_FOUND' }, 404]] as const) await expect(answer(b, s)).rejects.toThrow()
  })

  test('a guardian there: the same routes as asked directly, no guard, and its code and words on a refusal', async () => {
    const asked: string[] = []
    let answer = () => Response.json({ state: 'done' })
    const peer = new RemotePeer(143, 'http://127.0.0.1:1', 's', async (url, init) => (asked.push(`${init.method} ${new URL(url).pathname.split('/').slice(4).join('/')} ${init.body as string}`), answer()))
    peer.guard = async () => Promise.reject(new Error('refused'))
    for (const phase of ['prepare', 'submit', 'remove/prepare', 'remove'] as const) expect(await peer.guardian(monadCtx, phase, { phase }).catch(String)).toEqual({ state: 'done' })
    expect(asked).toEqual(['POST guardian/prepare {"phase":"prepare"}', 'POST guardian {"phase":"submit"}', 'POST guardian/remove/prepare {"phase":"remove/prepare"}', 'POST guardian/remove {"phase":"remove"}'])
    answer = () => Response.json({ code: 'GUARDIAN_STALE', error: 'used up' }, { status: 409 })
    await expect(peer.guardian(monadCtx, 'submit', {})).rejects.toMatchObject({ status: 409, code: 'GUARDIAN_STALE', message: 'used up' })
    answer = () => new Response('<html>', { status: 502 })
    await expect(peer.guardian(monadCtx, 'submit', {})).rejects.toMatchObject({ status: 502, code: 'HTTP_502', message: '' })
  })

  test('one that does not say whether it recovers is not known, and a home with one provider sends nothing there', async () => {
    const w = account({ remote: true })
    const peer = (w.base.op as unknown as { cfg: OperatorConfig }).cfg.remotePeers![143] as unknown as { guardianSafe: (...a: unknown[]) => Promise<{ recovers?: boolean }> }
    const real = peer.guardianSafe
    expect((await w.base.op.guardianSafes(ctx)).recovers).toBe(true)
    peer.guardianSafe = async (...a) => (({ recovers: _, ...r }) => r)(await real(...a))
    expect(await code(setHome(w))).toBe('GUARDIAN_READ_UNAVAILABLE')
    peer.guardianSafe = real
    w.witnesses.home.pop()
    expect([(await w.base.op.guardianSafes(ctx)).recovers, await code(setHome(w))]).toEqual([false, 'GUARDIAN_NOT_OFFERED_REMOTE'])
  })

  test("an answer about another Safe is not taken for the account's", async () => {
    const w = account({ sibling: true, remote: true })
    const peer = (w.base.op as unknown as { cfg: OperatorConfig }).cfg.remotePeers![143] as unknown as { guardianSafe: (...a: unknown[]) => Promise<{ safe: { safe: string } }> }
    const real = peer.guardianSafe
    peer.guardianSafe = async (...a) => (({ safe, ...r }) => ({ ...r, safe: { ...safe, safe: STRANGER } }))(await real(...a))
    expect((await w.base.op.guardianSafes(ctx)).safes[2]).toMatchObject({ safe: REMOTE, state: 'not-read' })
  })
})

// RC-14: what this operator's own node alone says of the home is one word. It can make the account wait, with an end, and nothing of it lasts.
describe('one node that is wrong about the home', () => {
  afterEach(() => void setSystemTime())
  const v4 = { ...monadCtx, remote: { ...SPEC, policyId: 'one-auth-v4-remote', home: HOME, homeDomain: 6 } } as unknown as AccountContext
  const FAR = 1_000_000_000n
  const both = { current: TEAM_SAFE, beta: null, former: [] }
  type Says = { nonce?: bigint; guardians?: Address[]; modules?: Address[] }
  /** `says`: what the home's own node answers in place of what is there. The two providers go on showing what is. `at`: the time, from the start. */
  const alone = (w: World) => {
    const start = Date.now()
    const { client } = w.chains.home
    const real = { ...client }
    let says: Says = {}
    for (const x of w.witnesses.home) x.client = { ...real } as typeof client
    client.readContract = (async (a: { address: Address; functionName: string }) => {
      if (says.nonce !== undefined && a.functionName === 'nonce' && isAddressEqual(a.address, HOME)) return says.nonce
      if (says.guardians && a.functionName === 'getGuardians') return says.guardians
      if (says.guardians && a.functionName === 'threshold') return says.guardians.length ? 1n : 0n
      if (says.modules && a.functionName === 'getModulesPaginated') return [says.modules, '0x0000000000000000000000000000000000000001']
      return real.readContract(a as never)
    }) as never
    const at = (ms: number) => {
      setSystemTime(new Date(start + ms))
      for (const c of Object.values(w.chains)) c.clock.now = Date.now()
    }
    at(0)
    const inside = () => void Object.assign(w.base.op, { onV4: () => true, v4PolicyOf: () => ({}) })
    inside()
    return { at, say: (s: Says) => void (says = s), restart: () => (w.restart(), inside()) }
  }
  /** The file and the team's Safe, on the one on Ethereum. */
  const setBoth = async (w: World) => w.base.op.submitGuardian(ctx, { ...approve(live, await w.base.op.prepareGuardian(ctx, { chainId: 1 })), chainId: 1, team: TEAM })
  /** The person opens the panel. */
  const look = async (w: World) => (await w.base.op.guardianStatus(ctx), await w.base.op.guardianSafes(ctx))
  const waits = (w: World) => void (w.chains.home.chain.held.get(RECOVERY_MODULE)!.request = { newOwners: [STRANGER], executeAfter: BigInt(Math.floor(Date.now() / 1000) + 60) })
  const cancel = async (w: World) => w.base.op.submitCancelRecovery(ctx, approve(live, await w.base.op.prepareCancelRecovery(ctx)))
  const off = async (w: World, guardian: Address = FILE) => w.base.op.submitGuardianRemove(ctx, approve(live, await w.base.op.prepareGuardianRemove(ctx, { guardian })))
  const may = (w: World, step: 'create' | 'sign' = 'create') => (waited(w), w.base.op.remoteMayStart('k', v4, step).then((r) => r, (e: HttpError) => e.code))
  const withFile = (o: Opts = {}) => account({ sibling: true, teams: both, on: { home: [FILE, TEAM] }, ...o })

  test('one answer with a nonce far ahead and no guardian: the account waits two minutes to set up elsewhere, and never to cancel or to remove, also after a restart', async () => {
    for (const restart of [false, true])
      for (const [when, ms, setUp] of [['at once', 0, 'GUARDIAN_READ_UNAVAILABLE'], ['before the two minutes', 119_000, 'GUARDIAN_READ_UNAVAILABLE'], ['after them', 120_000, 'OK'], ['much later', 86_400_000, 'OK']] as const) {
        const now = async () => {
          const w = withFile()
          const node = alone(w)
          await look(w)
          const was = structuredClone(w.base.acc.guardian)
          node.say({ nonce: FAR, guardians: [] })
          await look(w)
          node.say({})
          // Whose that file is does not depend on it.
          expect([w.base.acc.guardian, moves(w.base.acc)]).toEqual([was, [`look ${getAddress(TEAM)} ${FAR - 1n}`, `look ${FILE} ${FAR - 1n}`]])
          if (restart) node.restart()
          node.at(ms)
          return w
        }
        const at = [restart, when]
        const a = await now()
        expect([at, await code(setBoth(a)), await may(a)]).toEqual([at, setUp, setUp === 'OK' ? [FILE, TEAM] : setUp])
        const b = await now()
        waits(b)
        expect([at, await code(cancel(b)), b.chains.home.chain.held.get(RECOVERY_MODULE)!.request]).toEqual([at, 'OK', null])
        const c = await now()
        expect([at, await code(off(c, TEAM)), guardians(c.chains.home)]).toEqual([at, 'OK', [FILE]])
        // And on the same account, one after the other.
        const d = await now()
        waits(d)
        expect([at, await code(cancel(d)), await code(off(d, TEAM)), await code(setBoth(d))]).toEqual([at, 'OK', 'OK', setUp])
      }
  })

  test('a node that goes on being wrong, looked at every 20 seconds for ten minutes: the account waits for the first two, and for none after', async () => {
    // The same answer each time, one with a higher nonce each time, one that is a nonce ahead, and one that is wrong every other time.
    // That last one says each time that the guardian came back: it starts another wait, and at the end of each of them a read passes.
    const ways: [string, (i: number) => Says, waits: (i: number) => boolean][] = [
      ['the same', () => ({ nonce: FAR, guardians: [] }), (i) => i < 6],
      ['a higher one each time', (i) => ({ nonce: FAR + BigInt(i), guardians: [] }), (i) => i < 6],
      ['one ahead', () => ({ nonce: 4n, guardians: [] }), (i) => i < 6],
      ['every other time', (i) => (i % 2 ? {} : { nonce: FAR, guardians: [] }), (i) => i % 8 < 6],
    ]
    for (const [way, says, waiting] of ways)
      for (const restart of [false, true]) {
        const w = withFile()
        const node = alone(w)
        await look(w)
        const first = Date.now()
        for (let i = 0; i <= 30; i++) {
          node.at(i * 20_000)
          node.say(says(i))
          await look(w)
          if (restart && i % 5 === 4) node.restart()
          const want = waiting(i) ? 'GUARDIAN_READ_UNAVAILABLE' : 'OK'
          expect([way, i, await code(w.base.op.prepareGuardian(ctx, { chainId: 1 })), await may(w)]).toEqual([way, i, want, waiting(i) ? want : [FILE, TEAM]])
          // Whichever was said since, it is of the first time.
          if (way !== 'every other time') expect([way, i, w.base.acc.guardianMoves!.map((g) => [g.by, Date.parse(g.at) - first])]).toEqual([way, i, [['look', 0], ['look', 0]]])
        }
        node.say({})
        node.at(3_600_000)
        expect([way, await code(setBoth(w)), await code(off(w, TEAM))]).toEqual([way, 'OK', 'OK'])
      }
  })

  test('a time that is still to come, or a clock that was set back: it counts as of now, once', async () => {
    const day = 86_400_000
    for (const name of ['removal', 'setup', 'look', 'two'] as const) {
      const w = withFile()
      const node = alone(w)
      w.base.acc.guardianMoves = [{ ...move(name, STRANGER, FAR), at: ago(-day) }]
      await w.base.op.guardianStatus(ctx)
      // None of them is asked for a cancel.
      waits(w)
      expect([name, await code(cancel(w))]).toEqual([name, 'OK'])
      const steps: [number, string][] = [[0, 'GUARDIAN_READ_UNAVAILABLE'], [100_000, 'GUARDIAN_READ_UNAVAILABLE'], [120_000, 'OK'], [600_000, 'OK']]
      for (const [ms, want] of steps) {
        node.at(ms)
        expect([name, ms, await code(w.base.op.prepareGuardian(ctx, { chainId: 1 }))]).toEqual([name, ms, want])
        // What is on disk is the time that was taken.
        node.restart()
      }
    }
    // One of an hour ago stays of an hour ago beside it.
    const both = withFile()
    alone(both)
    const hour = ago(3_600_000)
    both.base.acc.guardianMoves = [{ ...move('look', STRANGER, FAR), at: hour }, { ...move('two', STRANGER, FAR), at: ago(-day) }]
    expect([await may(both), both.base.acc.guardianMoves.map((m) => m.at === hour)]).toEqual(['GUARDIAN_READ_UNAVAILABLE', [true, false]])
    // And of the set-up of the one on record: it was a moment ago, and never more than that.
    const w = withFile()
    const node = alone(w)
    Object.assign(w.base.acc, { guardian: { address: OTHER.address, at: ago(-day), proof: { kind: 'file', nonce: String(FAR) } }, guardianMoves: [{ ...move('setup', OTHER.address, FAR), at: ago(-day) }] })
    for (const [ms, stays] of [[0, true], [119_000, true], [120_000, false]] as const) {
      node.at(ms)
      await may(w)
      expect([ms, w.base.acc.guardian?.address === OTHER.address]).toEqual([ms, stays])
    }
  })

  test('the block of a receipt, however far ahead, makes no read wait: what counts is the nonce that the set-up spent', async () => {
    for (const net of ['home', 'sibling'] as const) {
      const w = withFile(net === 'home' ? { on: {} } : {})
      const node = alone(w)
      const c = w.chains[net]
      const { send } = c
      const spent = c.chain.nonce
      c.send = async (...a: Parameters<typeof send>) => send(...a).then((r) => ({ ...r, receipt: { ...r.receipt, blockNumber: FAR } }))
      expect([net, await code(net === 'home' ? setHome(w) : setBoth(w))]).toEqual([net, 'OK'])
      c.send = send
      const target = net === 'home' ? 'home' : 'sibling'
      const read = () => (w.base.op as unknown as { guardiansConfirmed: (a: AccountState, t: string) => Promise<unknown> }).guardiansConfirmed(w.base.acc, target)
      for (const ms of [0, 60_000, 600_000]) {
        node.at(ms)
        expect([net, ms, await code(read())]).toEqual([net, ms, 'OK'])
        node.restart()
      }
      // Two that are behind it are not taken, for the two minutes that they can be.
      node.at(0)
      for (const x of w.witnesses[net]) x.client = saying(c, { nonce: spent, guardians: [] })
      expect([net, (await code(read())) === 'OK']).toEqual([net, false])
    }
  })

  test('that the file of the creation left, or may have, is kept by no answer of one node, nor by the receipt of its removal', async () => {
    const v4Made = { ...v4, guardian: STRANGER } as AccountContext
    const cases: [string, Says][] = [
      ['gone', { nonce: FAR, guardians: [] }],
      ['another in its place', { nonce: FAR, guardians: [FILE] }],
      ['its module off', { nonce: FAR, modules: [] }],
      ['two modules on', { nonce: FAR, guardians: [], modules: [RECOVERY_MODULE, LONG] }],
    ]
    for (const recovers of [true, false])
      for (const [name, says] of cases) {
        const w = account({ recovers, on: { home: [STRANGER] } })
        const node = alone(w)
        w.base.acc.ctx = { ...ctx, guardian: STRANGER }
        node.say(says)
        for (let i = 0; i < 2; i++) await look(w)
        const marks = () => [w.base.acc.creationFileLeft, w.base.acc.creationFileUnsure, moves(w.base.acc).some((m) => !m.startsWith('look'))]
        expect([recovers, name, marks()]).toEqual([recovers, name, [undefined, undefined, false]])
        node.say({})
        node.at(120_000)
        await look(w)
        expect([recovers, name, marks(), w.base.op.guardianBlocksRemote('k', v4Made), await w.base.op.remoteMayStart('k', v4Made, 'create').catch(String), w.base.acc.guardian]).toEqual([recovers, name, [undefined, undefined, false], null, [STRANGER], undefined])
      }
    // Its removal ran by this node, and two providers show that it is there.
    const w = account({ on: { home: [STRANGER] } })
    const node = alone(w)
    w.base.acc.ctx = { ...ctx, guardian: STRANGER }
    w.chains.home.chain.owners = [...OWNERS, getAddress(`0x5a7e${'0b'.repeat(18)}`) as Address]
    w.chains.home.set({ landing: () => node.say({ guardians: [], nonce: 4n }) })
    const { send } = w.chains.home
    w.chains.home.send = async (...a: Parameters<typeof send>) => {
      const held = w.chains.home.chain.held.get(RECOVERY_MODULE)!
      const was = { ...held }
      const r = await send(...a)
      Object.assign(held, was)
      w.chains.home.chain.nonce = 5n
      return r
    }
    expect([await code(off(w, STRANGER)), w.base.acc.creationFileLeft, moves(w.base.acc)]).toEqual(['OK', undefined, [`look ${STRANGER} 3`, `two ${STRANGER} 3`]])
  })

  test('a removal that was sent with a nonce that the home never had holds nothing for good, and the next one, with the right nonce, counts', async () => {
    const w = withFile()
    const node = alone(w)
    await look(w)
    node.say({ nonce: FAR })
    w.chains.home.set({ send: 'lost' })
    expect([await code(off(w)), moves(w.base.acc)]).toEqual(['GUARDIAN_UNKNOWN', [`removal ${FILE} ${FAR}`]])
    node.say({})
    expect(await may(w)).toBe('GUARDIAN_READ_UNAVAILABLE')
    node.restart()
    node.at(120_000)
    expect(await may(w)).toEqual([FILE, TEAM])
    // Sent again, and it can still run: for as long as that is so nothing is made with it, however long that takes.
    expect([await code(off(w)), moves(w.base.acc)]).toEqual(['GUARDIAN_UNKNOWN', [`removal ${FILE} ${FAR}`, `removal ${FILE} 3`]])
    for (const ms of [120_000, 86_400_000]) {
      node.at(ms)
      expect([ms, await may(w), await may(w, 'sign'), await code(setSibling(w))]).toEqual([ms, ...Array<string>(3).fill('GUARDIAN_READ_UNAVAILABLE')])
    }
    Object.assign(w.chains.home.chain.held.get(RECOVERY_MODULE)!, { guardians: [TEAM] })
    w.chains.home.chain.nonce = 4n
    expect([await may(w), w.base.acc.guardian]).toEqual([[TEAM], { address: getAddress(TEAM), at: expect.any(String) }])
  })

  /** How many times the two providers of the home are asked. */
  const counted = (w: World) => {
    const asked = { times: 0 }
    for (const x of w.witnesses.home) {
      const { getBlock } = x.client
      x.client = { ...x.client, getBlock: (async (a: never) => (asked.times++, getBlock(a))) as never }
    }
    return asked
  }
  /** Two providers that are where the home was, one transaction behind this operator's own node. Answers what puts them back. */
  const behind = (w: World, was: { nonce: bigint; guardians: Address[] }) => {
    const now = w.witnesses.home.map((x) => x.client)
    for (const x of w.witnesses.home) x.client = saying(w.chains.home, was)
    return () => w.witnesses.home.forEach((x, i) => (x.client = now[i]!))
  }

  /** Nobody but this operator's own node answers for the home. Answers what makes them answer again. */
  const silent = (w: World) => {
    const now = w.witnesses.home.map((x) => x.client)
    for (const x of w.witnesses.home)
      x.client = {
        ...x.client,
        getBlock: (async (a: never) => {
          await (x.client as unknown as { asked?: (a: never) => unknown }).asked?.(a)
          throw new Error('HTTP 503')
        }) as never,
      }
    return () => w.witnesses.home.forEach((x, i) => (x.client = now[i]!))
  }
  /** Every request that a Safe elsewhere comes from, for an account with none, and what each is told. With the constant off, as today. */
  const elsewhere = async (w: World) => {
    const { op, acc } = w.base
    Object.assign(op, { oneAuthOnly: () => true })
    const monad = (c: AccountContext, step: Parameters<Operator['remoteMayStart']>[2]) => op.remoteMayStart('k', c, step).then((r) => r ?? 'OK', (e: HttpError) => e.code)
    return {
      v4: await monad(v4, 'create'), designC: await monad(monadCtx, 'create'), key: await monad(acc.ctx, 'key'), waits: await monad(v4, 'ask'), move: await monad(v4, 'move'),
      offered: op.siblingInScope(acc.ctx), ethereum: await op.siblingGuardians({ accountKey: 'k' }, { made: false, nonce: 0n }).then((r) => r ?? 'OK', (e: HttpError) => e.code),
    }
  }
  const everywhere = (monad: string, ethereum: string) => ({ v4: monad, designC: monad, key: monad, waits: monad, move: monad, offered: ethereum === 'OK', ethereum })
  const NOWHERE = everywhere('GUARDIAN_READ_UNAVAILABLE', 'SIBLING_UNAVAILABLE')
  const REFUSED = everywhere('REMOTE_GUARDIAN_NOT_OFFERED', 'SIBLING_NOT_OFFERED')
  const ANYWHERE = everywhere('OK', 'OK')
  /** A request for a Safe on Monad that would hold no guardian: with every Safe recovered it is the one that waits for what is on the home. */
  const designC = async (w: World, step: 'create' | 'move' = 'create') => w.base.op.remoteMayStart('k', monadCtx, step).then((r) => r ?? 'OK', (e: HttpError) => e.code)
  const UNREAD = 'GUARDIAN_READ_UNAVAILABLE'
  const REFUSES = 'REMOTE_GUARDIAN_NOT_OFFERED'
  /** An account that has no Safe elsewhere, and whose record says nothing. */
  const bare = (o: Opts = {}) => {
    const w = account(o)
    const node = alone(w)
    return { w, node, says: () => node.say({ guardians: [STRANGER], modules: [RECOVERY_MODULE] }), shown: () => w.base.acc.guardianMoves?.map((m) => [m.by, m.address, !!m.settled]) }
  }

  test('RC-14: a guardian that this node alone shows and that no record names keeps a Safe elsewhere that would not hold it from being made until two providers answer, also after a restart', async () => {
    for (const restart of [false, true])
      for (const is of ['there', 'made up'] as const) {
        const { w, node, says, shown } = bare({ on: { home: is === 'there' ? [STRANGER] : [] } })
        const answer = silent(w)
        if (is === 'made up') says()
        // One look, and nobody opens the panel after it.
        await w.base.op.guardianStatus(ctx)
        node.say({})
        const at = [restart, is]
        for (const ms of [0, 119_000, 120_000, 86_400_000]) {
          if (restart) node.restart()
          node.at(ms)
          expect([at, ms, w.base.acc.guardian, shown(), await designC(w), await designC(w, 'move')]).toEqual([at, ms, undefined, [['found', STRANGER, false]], UNREAD, UNREAD])
        }
        answer()
        node.at(2 * 86_400_000)
        if (restart) node.restart()
        expect([at, await designC(w)]).toEqual([at, is === 'there' ? REFUSES : 'OK'])
        // One that is there is on record, and on the list no more: once it left, the next one is another.
        const kept = () => (JSON.parse(w.base.disk.kept) as Record<string, AccountState>).k!
        expect([at, kept().guardian, kept().guardianMoves!.map((m) => `${m.by}${m.settled ? ' settled' : ''}`)]).toEqual([at, is === 'there' ? { address: STRANGER, at: expect.any(String) } : undefined, is === 'there' ? ['two'] : ['found settled']])
      }
  })

  test('RC-14: two providers that are from before that guardian do not end it; the first ones that can not be do', async () => {
    const { w, node, shown } = bare({ on: { home: [] } })
    const { chain } = w.chains.home
    const back = behind(w, { nonce: chain.nonce, guardians: [] })
    Object.assign(chain.held.get(RECOVERY_MODULE)!, { guardians: [STRANGER], threshold: 1n })
    chain.nonce += 1n
    await w.base.op.guardianStatus(ctx)
    for (const ms of [0, 60_000, 119_000]) {
      node.at(ms)
      waited(w)
      expect([ms, await designC(w), shown()]).toEqual([ms, UNREAD, [['found', STRANGER, false]]])
    }
    back()
    await w.base.op.guardianStatus(ctx)
    expect([await designC(w), w.base.acc.guardian?.address, shown()]).toEqual([REFUSES, STRANGER, [['two', STRANGER, false]]])
  })

  test('RC-14: while they are silent a pass asks them again after twice the time, up to an hour, and a look at any time', async () => {
    const { w, node, says } = bare({ on: { home: [] } })
    const asked = counted(w)
    for (const x of w.witnesses.home) Object.assign(x.client, { asked: x.client.getBlock })
    const answer = silent(w)
    says()
    await w.base.op.guardianStatus(ctx)
    asked.times = 0
    const tries: number[] = []
    // Each minute, for a day.
    for (let i = 0; i < 1_440; i++) {
      node.at(i * 60_000)
      const was = asked.times
      expect(await designC(w)).toBe('GUARDIAN_READ_UNAVAILABLE')
      if (asked.times > was) tries.push(i)
    }
    expect([tries.slice(0, 8), tries.length, asked.times]).toEqual([[0, 1, 3, 7, 14, 28, 55, 109], 30, 2 * 30])
    // A clock that was set back does not hold them off for longer than that.
    node.at(0)
    const was = asked.times
    await designC(w)
    expect(asked.times - was).toBe(2)
    // A person who looks asks at once, and one answer ends it: the next one that is found starts from the first minute.
    answer()
    await w.base.op.guardianStatus(ctx)
    expect(await designC(w)).toBe('OK')
    node.say({})
    await w.base.op.guardianStatus(ctx)
    silent(w)
    says()
    await w.base.op.guardianStatus(ctx)
    asked.times = 0
    for (const ms of [0, 60_000]) {
      node.at(ms)
      await designC(w)
    }
    expect(asked.times).toBe(4)
  })

  test('RC-14: a node that goes on showing one that is not there holds the account for the first two minutes, however far ahead it says to be', async () => {
    for (const nonce of [undefined, FAR]) {
      const { w, node, shown } = bare({ on: { home: [] } })
      node.say({ guardians: [STRANGER], modules: [RECOVERY_MODULE], ...(nonce ? { nonce } : {}) })
      for (let ms = 0; ms <= 600_000; ms += 20_000) {
        node.at(ms)
        await look(w)
        expect([nonce, ms, await designC(w)]).toEqual([nonce, ms, nonce && ms < 120_000 ? UNREAD : 'OK'])
      }
      expect([w.base.acc.guardian, shown()]).toEqual([undefined, [['found', STRANGER, true]]])
      // Not shown any more: that one is over, and the next time is another one.
      node.say({})
      await look(w)
      expect(shown() ?? []).toEqual([])
      silent(w)
      node.say({ guardians: [STRANGER], modules: [RECOVERY_MODULE] })
      await look(w)
      expect([shown(), await designC(w)]).toEqual([[['found', STRANGER, false]], UNREAD])
    }
  })

  test('RC-14: one that took the place of the one on record, one on the other of two modules, and one found while a Safe elsewhere was being made', async () => {
    // The set-up on record never ran, and somebody put another one there with a later nonce.
    const other = bare({ on: { home: [STRANGER] } })
    const { chain } = other.w.chains.home
    other.w.base.acc.guardian = { address: FILE, at: ago(0), pending: { nonce: String(chain.nonce) } }
    const was = { nonce: chain.nonce + 1n, guardians: [] as Address[] }
    chain.nonce += 2n
    await other.w.base.op.guardianStatus(ctx)
    expect([other.w.base.acc.guardian?.address, other.shown()]).toEqual([STRANGER, [['two', FILE, false], ['two', STRANGER, false]]])
    const late = bare({ on: { home: [STRANGER] } })
    late.w.base.acc.guardian = { address: FILE, at: ago(0), pending: { nonce: String(was.nonce - 1n) } }
    late.w.chains.home.chain.nonce += 2n
    const back = behind(late.w, was)
    await late.w.base.op.guardianStatus(ctx)
    expect([late.w.base.acc.guardian?.address, late.shown(), await designC(late.w)]).toEqual([FILE, [['found', STRANGER, false]], REFUSES])
    back()
    await late.w.base.op.guardianStatus(ctx)
    expect([late.w.base.acc.guardian?.address, await designC(late.w)]).toEqual([STRANGER, REFUSES])

    // Two modules on: they show the guardians of one, so what this node shows is not known, until the home does something.
    const { w, node, says, shown } = bare({ on: { home: [] } })
    const home = w.chains.home.chain
    home.modules = [RECOVERY_MODULE, LONG]
    home.held.set(LONG, { ...holding, guardians: [OTHER.address as Address] } as never)
    says()
    for (let i = 0; i < 5; i++) {
      node.at(i * 60_000)
      await w.base.op.guardianStatus(ctx)
      expect([i, shown(), await designC(w)]).toEqual([i, [['found', STRANGER, false]], REFUSES])
    }
    home.modules = [RECOVERY_MODULE]
    home.nonce += 1n
    waited(w)
    expect([await designC(w), shown()]).toEqual(['OK', [['found', STRANGER, true]]])

    // It was seen, and the Safe on Monad that had been asked for came: two providers that show it put it on record.
    const raced = bare({ on: { home: [STRANGER] } })
    const answer = silent(raced.w)
    await raced.w.base.op.guardianStatus(ctx)
    raced.w.base.acc.remote = { chainId: 143, address: REMOTE as Hex, spec: SPEC, permissionIds: [] }
    answer()
    await raced.w.base.op.guardianStatus(ctx)
    expect(raced.w.base.acc.guardian?.address).toBe(STRANGER)
    // Until every Safe is recovered, nothing is noted of an account that has one already, and its Safes go on.
    const runs = bare({ recovers: false, remote: true, on: { home: [STRANGER] } })
    silent(runs.w)
    await runs.w.base.op.guardianStatus(ctx)
    expect([runs.w.base.acc.guardian, runs.shown() ?? [], (await elsewhere(runs.w)).designC]).toEqual([undefined, [], 'OK'])
  })

  // Each case where an operator from before this one makes no Safe elsewhere because of a guardian (otto/mamoru#512, #508), whatever the two
  // providers do: with the constant off none of them may open. The requests of an owner to Monad and to Ethereum are the ones of `elsewhere`.
  const lost = async (w: World, body: Record<string, unknown>) => {
    w.chains.home.set({ send: 'lost' })
    const p = approve(live, await w.base.op.prepareGuardian(ctx, body))
    expect(await code(w.base.op.submitGuardian(ctx, { ...p, ...(body.team ? { team: TEAM } : {}) }))).toBe('GUARDIAN_UNKNOWN')
  }
  const onRecord = (guardian: AccountState['guardian']) => (w: World) => void (w.base.acc.guardian = guardian)
  const has = (w: World, guardians: Address[]) => {
    const { chain } = w.chains.home
    chain.modules = [RECOVERY_MODULE]
    chain.held.set(RECOVERY_MODULE, { ...holding, nonce: 0n, request: null, guardians, threshold: guardians.length ? 1n : 0n } as never)
    chain.nonce += 1n
  }
  const seen = async (w: World) => void (await w.base.op.guardianStatus(ctx))
  const CASES: [string, Opts, (w: World) => unknown][] = [
    ['a set-up that was sent and is not known to have run', {}, async (w) => lost(w, await body())],
    ['the same, looked at while the Safe is at its nonce', {}, async (w) => (await lost(w, await body()), seen(w))],
    ['the same, of the team alone', { teams: both }, (w) => lost(w, { team: true })],
    ['a set-up that ran', {}, setHome],
    ['one that ran late, and is seen', {}, async (w) => (await lost(w, await body()), has(w, [FILE]), seen(w))],
    ['one that never ran, with another one there', {}, async (w) => (await lost(w, await body()), has(w, [STRANGER]), seen(w))],
    ['the file on record', { on: { home: [FILE] } }, seen],
    ["the team's Safe on record", { teams: both, on: { home: [TEAM] } }, (w) => (onRecord({ address: TEAM, at: '' })(w), seen(w))],
    ['one that was found, on record', { on: { home: [STRANGER] } }, (w) => (onRecord({ address: STRANGER, at: '' })(w), seen(w))],
    ['one on record that this node does not show, at the nonce of its set-up', { on: { home: [] } }, (w) => (onRecord({ address: FILE, at: '', proof: { kind: 'file', nonce: String(w.chains.home.chain.nonce) } })(w), silent(w), seen(w))],
    ['a lost record', { on: { home: [STRANGER] } }, seen],
    ['a lost record, and only the answer to a cancel shows that guardian', { on: { home: [STRANGER] } }, async (w) => {
      Object.assign(w.chains.home.chain.held.get(RECOVERY_MODULE)!, { request: { approvals: 1n, newThreshold: 1n, executeAfter: 9_999_999_999n, newOwners: [OTHER.address] } })
      expect((await cancel(w)).state).toBe('done')
    }],
    ["a lost record of the team's Safe", { teams: both, on: { home: [TEAM] } }, seen],
    ['a lost record of both', { teams: both, on: { home: [TEAM, STRANGER] } }, seen],
    ['the file taken off here, and the team stays', { teams: both, on: { home: [FILE, TEAM] } }, (w) => off(w)],
    ['the team taken off here, and the file stays', { teams: both, on: { home: [FILE, TEAM] } }, (w) => off(w, TEAM)],
    ['the one on record taken off elsewhere, with another one there', { on: { home: [FILE] } }, (w) => (has(w, [STRANGER]), seen(w))],
    ['the one on record taken off elsewhere, and none there', { on: { home: [FILE] } }, async (w) => (has(w, []), await seen(w), seen(w))],
    ['the same, one that was found', { on: { home: [STRANGER] } }, async (w) => (onRecord({ address: STRANGER, at: '' })(w), has(w, []), seen(w))],
  ]
  test('off, the same as before or stricter: a home with a guardian that its set-up at creation does not have gets no Safe elsewhere', async () => {
    for (const [name, o, does] of CASES)
      for (const answers of ['they answer', 'they are silent', 'they fall silent', 'they are behind'] as const)
        for (const restart of [false, true]) {
          const w = account({ recovers: false, ...o })
          const node = alone(w)
          const { chain } = w.chains.home
          const was = { nonce: chain.nonce, guardians: [...(chain.held.get(RECOVERY_MODULE)?.guardians ?? [])] as Address[] }
          if (answers === 'they are silent') silent(w)
          if (answers === 'they are behind') behind(w, was)
          await does(w)
          if (answers === 'they fall silent') silent(w)
          if (restart) node.restart()
          const at = [name, answers, restart]
          const got = await elsewhere(w)
          expect([at, Object.entries(got).filter(([, r]) => ![false, 'REMOTE_GUARDIAN_NOT_OFFERED', 'GUARDIAN_READ_UNAVAILABLE', 'SIBLING_NOT_OFFERED', 'SIBLING_UNAVAILABLE'].includes(r as never))]).toEqual([at, []])
          // Nor is a file kept for one there.
          expect([at, await code(w.base.op.prepareRemoteGuardianFor(ctx))]).toEqual([at, 'REMOTE_GUARDIAN_NOT_OFFERED'])
        }
  })

  test('a removal sent from here whose answer was lost: off, the record stays as before; with every Safe recovered it goes once two providers past it do not show that guardian, and a pass asks them', async () => {
    for (const recovers of [false, true])
      for (const [is, ends] of [['silent', false], ['behind', false], ['it ran', true], ['it never ran', false]] as const)
        for (const restart of [false, true]) {
          const w = account({ recovers, on: { home: [FILE] } })
          const node = alone(w)
          const { chain } = w.chains.home
          chain.owners = [...OWNERS, getAddress(`0x5a7e${'0b'.repeat(18)}`) as Address]
          await seen(w)
          const was = chain.nonce
          w.chains.home.set({ send: 'lost' })
          expect(await code(off(w))).toBe('GUARDIAN_UNKNOWN')
          const answer = is === 'silent' ? silent(w) : is === 'behind' ? behind(w, { nonce: was, guardians: [FILE] }) : () => {}
          if (is === 'it never ran') chain.nonce += 1n
          else has(w, [])
          if (restart) node.restart()
          const at = [recovers, is, restart]
          if (!recovers) {
            await seen(w)
            expect([at, w.base.acc.guardian?.address, await elsewhere(w)]).toEqual([at, FILE, REFUSED])
            continue
          }
          // Nobody looks at the account.
          const says = await designC(w)
          expect([at, says, w.base.acc.guardian?.address]).toEqual([at, ends ? 'OK' : is === 'it never ran' ? REFUSES : UNREAD, ends ? undefined : FILE])
          if (ends || is === 'it never ran') continue
          if (!restart) answer()
          else for (const x of w.witnesses.home) x.client = saying(w.chains.home, {})
          node.at(3_600_000)
          expect([at, await designC(w), w.base.acc.guardian]).toEqual([at, 'OK', undefined])
        }
  })

  test('off, the same as before: the panel of the Safes moves nothing of the record, and what was found while every Safe was recovered refuses nothing', async () => {
    const w = account({ recovers: false, on: { home: [FILE] } })
    alone(w)
    const pending = { address: FILE, at: '', pending: { nonce: '2' }, proof: { kind: 'file' as const, nonce: '2' } }
    onRecord(pending)(w)
    await w.base.op.guardianSafes(ctx)
    expect(w.base.acc.guardian).toEqual(pending)
    await seen(w)
    expect(w.base.acc.guardian).toEqual({ address: FILE, at: expect.any(String), proof: pending.proof })
    const back = account({ recovers: false })
    alone(back)
    const before = await elsewhere(back)
    back.base.acc.guardianMoves = [{ ...move('found', STRANGER, 2n), at: ago(3_600_000) }]
    expect([before.designC, await elsewhere(back)]).toEqual(['OK', before])
  })

  test('off, the same as before: one on record that somebody took off outside Mamoru stays there without its proof until another one is there or its owner takes that off', async () => {
    const { w } = bare({ recovers: false, on: { home: [FILE] } })
    const asked = counted(w)
    const { at } = w.base.acc.guardian!
    has(w, [])
    for (let i = 0; i < 3; i++) {
      await seen(w)
      expect([w.base.acc.guardian, await elsewhere(w)]).toEqual([{ address: FILE, at }, REFUSED])
    }
    // Another one takes its place, and that is the one that the owner can take off here.
    has(w, [STRANGER])
    await seen(w)
    expect(w.base.acc.guardian).toEqual({ address: STRANGER, at: expect.any(String) })
    w.chains.home.chain.owners = [...OWNERS, getAddress(`0x5a7e${'0b'.repeat(18)}`) as Address]
    expect([await code(off(w, STRANGER)), w.base.acc.guardian, await elsewhere(w)]).toEqual(['OK', undefined, ANYWHERE])
    // One node says it, and nobody else is asked.
    expect(asked.times).toBe(0)
    // With every Safe recovered what two providers do not show is not there.
    const all = account({ on: { home: [FILE] } })
    alone(all)
    has(all, [])
    await seen(all)
    expect(all.base.acc.guardian).toBeUndefined()
  })

  test('RC-14: each guardian that is shown is another one, whatever was said of the first, and one that left and came back is too', async () => {
    const { w, node, says, shown } = bare({ on: { home: [] } })
    says()
    await w.base.op.guardianStatus(ctx)
    expect([shown(), await designC(w)]).toEqual([[['found', STRANGER, true]], 'OK'])
    silent(w)
    node.say({ guardians: [STRANGER, FILE], modules: [RECOVERY_MODULE] })
    await w.base.op.guardianStatus(ctx)
    expect([shown(), await designC(w)]).toEqual([[['found', STRANGER, true], ['found', FILE, false]], UNREAD])

    // Two providers confirmed it. It left and came back with nobody looking, and the two do not answer, or are from while it was gone.
    for (const they of ['silent', 'behind'] as const) {
      const again = bare({ on: { home: [STRANGER] } })
      const { chain } = again.w.chains.home
      await seen(again.w)
      expect([they, again.w.base.acc.guardian?.address, again.shown()]).toEqual([they, STRANGER, [['two', STRANGER, false]]])
      has(again.w, [])
      again.node.at(3_600_000)
      // A pass of another request reads it gone.
      waited(again.w)
      await again.w.base.op.remoteMayStart('k', v4, 'create')
      expect([they, again.w.base.acc.guardian, again.shown()]).toEqual([they, undefined, [['two', STRANGER, false]]])
      const gone = chain.nonce
      has(again.w, [STRANGER])
      if (they === 'silent') silent(again.w)
      else behind(again.w, { nonce: gone, guardians: [] })
      await seen(again.w)
      expect([they, again.shown()?.slice(-1), await designC(again.w)]).toEqual([they, [['found', STRANGER, false]], UNREAD])
    }
  })

  test('RC-14: this node shows ever new ones: eight of them are kept, one that two providers denied makes room, and the account waits for as long as none did', async () => {
    const { w, node, shown } = bare({ on: { home: [] } })
    const key = (i: number) => getAddress(`0x5a7e${(0x10 + i).toString(16).repeat(18)}`) as Address
    const answer = silent(w)
    for (let i = 0; i < 40; i++) {
      node.at(i * 1_000)
      node.say({ guardians: Array.from({ length: i + 1 }, (_, k) => key(k)), modules: [RECOVERY_MODULE] })
      await seen(w)
      expect([i, shown()]).toEqual([i, Array.from({ length: Math.min(i + 1, 8) }, (_, k) => ['found', key(k), false])])
    }
    expect(await designC(w)).toBe(UNREAD)
    answer()
    node.at(3_600_000)
    await seen(w)
    // The two deny the ones that are kept, so those that were over the limit take their place in the next look, and are asked for too.
    expect([shown(), await designC(w)]).toEqual([[0, 1, 2, 3, 4, 5, 6, 7].map((i) => ['found', key(i), true]), 'OK'])
    const quiet = silent(w)
    await seen(w)
    quiet()
    expect([shown(), await designC(w), shown()?.map(([, , settled]) => settled)]).toEqual([[8, 9, 10, 11, 12, 13, 14, 15].map((i) => ['found', key(i), false]), 'OK', Array<boolean>(8).fill(true)])
    silent(w)
    node.say({ guardians: Array.from({ length: 9 }, (_, k) => key(k)), modules: [RECOVERY_MODULE] })
    await seen(w)
    expect([shown(), await designC(w)]).toEqual([[0, 1, 2, 3, 4, 5, 6, 7].map((i) => ['found', key(i), false]), UNREAD])
  })

  test('eight that were found keep no other move off the list, and what two providers say of them leaves the others as they are', async () => {
    const { w } = bare({ on: { home: [STRANGER] } })
    const keys = [STRANGER, ...Array.from({ length: 7 }, (_, i) => getAddress(`0x5a7e${(0x10 + i).toString(16).repeat(18)}`) as Address)]
    const old = { at: ago(3_600_000) }
    w.base.acc.guardianMoves = [...keys.map((k) => ({ ...move('found', k, 2n), ...old })), { ...move('removal', STRANGER, 10n), ...old }, { ...move('look', FILE, 0n), ...old }]
    ;(w.base.op as unknown as { noteMove(acc: AccountState, chainId: number, g: string, nonce: bigint, by: string): void }).noteMove(w.base.acc, 8453, FILE, 1n, 'removal')
    expect(moves(w.base.acc).slice(8)).toEqual([`removal ${STRANGER} 10`, `look ${FILE} 0`, `removal ${FILE} 1`])
    // What they denied goes once a look does not show it either.
    for (let i = 0; i < 2; i++) await seen(w)
    expect([w.base.acc.guardian?.address, moves(w.base.acc)]).toEqual([STRANGER, [`removal ${STRANGER} 10`, `look ${FILE} 0`, `two ${FILE} 1`, `two ${STRANGER} 2`]])
    expect(w.base.acc.guardianMoves!.some((m) => m.settled)).toBe(false)
  })

  test("the team's Safe beside a file on record is a move from the moment it is sent, on disk too", async () => {
    for (const recovers of [true, false]) {
      const w = account({ recovers, teams: both, on: { home: [FILE] } })
      alone(w)
      await lost(w, { team: true })
      const kept = [`setup ${getAddress(TEAM)} 3`]
      expect([recovers, w.base.acc.guardian?.address, moves(w.base.acc), moves((JSON.parse(w.base.disk.kept) as Record<string, AccountState>).k)]).toEqual([recovers, FILE, kept, kept])
    }
  })

  test('off, the same as before: an account created with its file gets one on Monad that carries that file, and no other', async () => {
    const FOREIGN = { ...v4, guardian: OTHER.address } as AccountContext
    const made = { ...v4, guardian: STRANGER } as AccountContext
    for (const silence of [false, true]) {
      const w = account({ recovers: false, on: { home: [STRANGER] } })
      alone(w)
      const { op, acc } = w.base
      acc.ctx = { ...ctx, guardian: STRANGER }
      if (silence) silent(w)
      const ask = (c: AccountContext) => op.remoteMayStart('k', c, 'create').then((r) => r ?? 'OK', (e: HttpError) => e.code)
      const no = 'REMOTE_GUARDIAN_NOT_OFFERED'
      expect([silence, await ask(made), await ask(v4), await ask(FOREIGN), await ask(monadCtx), await ask({ ...acc.ctx, accountKey: 'other' }), await ask({ ...acc.ctx, address: STRANGER }), op.guardianBlocksRemote('k') !== null]).toEqual([silence, silence ? 'GUARDIAN_READ_UNAVAILABLE' : [STRANGER], no, no, no, no, no, true])
      Object.assign(op, { onV4: () => false })
      expect([silence, await ask(made), await ask(acc.ctx)]).toEqual([silence, no, no])
      // One set up later beside it, which is on record.
      Object.assign(op, { onV4: () => true, oneAuthOnly: () => true })
      acc.guardian = { address: TEAM, at: '' }
      expect([silence, await ask(made), await ask(acc.ctx), op.siblingInScope(ctx)]).toEqual([silence, no, no, false])
    }
  })

  test('nothing asks two providers by itself for a guardian that is on record, or that they denied, and neither does a look', async () => {
    for (const recovers of [true, false])
      for (const [name, invented] of [['made up', true], ['there', false]] as const) {
        const { w, node, says } = bare({ recovers, on: { home: invented ? [] : [STRANGER] } })
        const asked = counted(w)
        if (invented) says()
        await w.base.op.guardianStatus(ctx)
        // Off, one node says it.
        const once = recovers ? 2 : 0
        expect([recovers, name, asked.times]).toEqual([recovers, name, once])
        for (let i = 0; i < 10; i++) {
          node.at(i * 60_000)
          await w.base.op.tickGuardianRecoveries()
          await designC(w)
          await seen(w)
        }
        expect([recovers, name, asked.times]).toEqual([recovers, name, once])
      }
    // The file of the creation, once it is known to have left.
    const { w } = bare({ on: { home: [] } })
    w.base.acc.ctx = { ...ctx, guardian: STRANGER }
    const asked = counted(w)
    for (const times of [2, 2, 2]) {
      await seen(w)
      expect([w.base.acc.creationFileLeft, asked.times]).toEqual([true, times])
    }
  })

  test('the same guardian taken off another Safe of the account, or another one off the home, is not the one on record going off: nothing is asked', async () => {
    for (const [name, of, says] of [['it', move('removal', FILE, 0n), 1], ['elsewhere', move('removal', FILE, 0n, 1), 0], ['another one', move('removal', STRANGER, 0n), 0]] as const) {
      const { w } = bare({ on: { home: [FILE] } })
      const asked = counted(w)
      onRecord({ address: FILE, at: '' })(w)
      w.base.acc.guardianMoves = [{ ...of, at: ago(3_600_000) }]
      expect([name, await designC(w), asked.times / 2]).toEqual([name, REFUSES, says])
    }
  })

  test('two Safes of an account on one network: what moved on each is written down apart', () => {
    const w = account()
    const at = [REMOTE, OTHER.address as Address]
    type Inside = { noteFiles(acc: AccountState, chainId: number, safe: string, there: string[], o: object): boolean; noteMove(acc: AccountState, chainId: number, g: string, nonce: bigint, by: string, safe: string): void }
    const op = w.monad.op as unknown as Inside
    w.base.acc.filesHad = at.map((safe) => ({ address: FILE, chainId: 143, safe, sent: '3' }))
    for (const safe of at) op.noteFiles(w.base.acc, 143, safe, [FILE], { whole: true, nonce: 4n })
    for (const safe of at) op.noteFiles(w.base.acc, 143, safe, [], { whole: true, nonce: 5n })
    for (const safe of at) op.noteMove(w.base.acc, 143, FILE, 6n, 'removal', safe)
    expect(w.base.acc.guardianMoves!.map((m) => [m.by, m.safe, m.nonce])).toEqual([['setup', '3'], ['look', '4'], ['removal', '6']].flatMap(([by, nonce]) => at.map((safe) => [by!, safe, nonce!])))
  })

  test('off: the record that ends with a removal is off the disk too when the Safe could not be read after it, and the file of the creation is known to have left at once', async () => {
    const w = account({ recovers: false, on: { home: [FILE] } })
    alone(w)
    w.chains.home.chain.owners = [...OWNERS, getAddress(`0x5a7e${'0b'.repeat(18)}`) as Address]
    const relay = (w.base.op as unknown as { guardianRelay(): { submit(...a: unknown[]): Promise<object> } }).guardianRelay()
    const { submit } = relay
    relay.submit = async (...a) => ({ ...(await submit.apply(relay, a)), status: { state: 'not-read' }, remaining: '0' })
    expect([await code(off(w)), w.base.acc.guardian, (JSON.parse(w.base.disk.kept) as Record<string, AccountState>).k!.guardian]).toEqual(['OK', undefined, undefined])
    const made = account({ recovers: false, on: { home: [STRANGER] } })
    alone(made)
    made.chains.home.chain.owners = w.chains.home.chain.owners
    made.base.acc.ctx = { ...ctx, guardian: STRANGER }
    expect([await code(off(made, STRANGER)), made.base.acc.creationFileLeft]).toEqual(['OK', true])
  })

  test('a home is asked by a pass after twice the time each time, whatever it says, and by its owner whenever they ask', async () => {
    const v4Made = { ...v4, guardian: STRANGER } as AccountContext
    const two = (w: World, held: Address[]) => {
      const { chain } = w.chains.home
      chain.modules = [RECOVERY_MODULE, LONG]
      chain.held.set(RECOVERY_MODULE, { ...holding, nonce: 0n, request: null, guardians: held } as never)
      chain.held.set(LONG, { ...holding, guardians: [OTHER.address as Address] } as never)
    }
    const pass = (w: World) => code(w.base.op.remoteMayStart('k', v4Made, 'create'))
    // Each read takes two seconds, and the next one is of the next pass.
    const BACKS = [0, 1, 3, 7, 14, 28, 55]
    const ways: [string, recovers: boolean, prepare: (w: World) => unknown, ask: (w: World) => Promise<string>, want: string, asks: readonly number[] | 'each'][] = [
      ['the pass of the recoveries', true, (w) => two(w, []), (w) => w.base.op.tickGuardianRecoveries().then(() => 'OK'), 'OK', []],
      ['two modules on, the file in doubt', false, (w) => two(w, []), pass, REFUSES, BACKS],
      ['two modules on, every Safe recovered', true, (w) => two(w, []), pass, 'GUARDIAN_BLOCKED', BACKS],
      ['the same, with the file there', true, (w) => two(w, [STRANGER]), pass, 'GUARDIAN_BLOCKED', BACKS],
      ['nobody answers, and no doubt is known, off', false, silent, pass, UNREAD, BACKS],
      ['nobody answers, and no doubt is known, on', true, silent, pass, UNREAD, BACKS],
      // Its operator has not made it yet, for a reason of its own.
      ['one that can be made, off', false, () => {}, pass, 'OK', BACKS],
      ['one that can be made, on', true, () => {}, pass, 'OK', BACKS],
      ['the owner signs for it', true, (w) => two(w, []), (w) => code(w.base.op.remoteMayStart('k', v4Made, 'sign')), 'GUARDIAN_BLOCKED', 'each'],
      ['the owner moves to V4', false, (w) => (two(w, []), (w.base.acc.creationFileUnsure = { nonce: '0' })), (w) => code(w.base.op.remoteMayStart('k', v4Made, 'move')), REFUSES, 'each'],
      ['the owner sets up another file', true, (w) => two(w, []), async (w) => code(w.base.op.prepareGuardian(ctx, await body())), 'GUARDIAN_PRESENT', 'each'],
      ['the owner looks', true, (w) => two(w, []), (w) => w.base.op.guardianStatus(ctx).then(() => 'OK'), 'OK', 'each'],
    ]
    for (const [name, recovers, prepare, ask, want, asks] of ways) {
      const w = account({ recovers, on: { home: [STRANGER] } })
      const node = alone(w)
      const asked = counted(w)
      for (const x of w.witnesses.home) Object.assign(x.client, { asked: x.client.getBlock })
      w.base.acc.ctx = { ...ctx, guardian: STRANGER }
      prepare(w)
      let from = 0
      for (const x of w.witnesses.home) {
        const { getBlock } = x.client
        x.client = { ...x.client, getBlock: (async (a: never) => (node.at(from + 2_000), getBlock(a))) as never }
      }
      // Each minute, for an hour and a half.
      const at: number[] = []
      for (let i = 0; i < 90; i++) {
        from = i * 60_000
        node.at(from)
        const was = asked.times
        const says = await ask(w)
        if (asked.times > was) at.push(i)
        expect([name, i, says]).toEqual([name, i, asked.times > was || !asks.length ? want : UNREAD])
      }
      expect([name, at]).toEqual([name, asks === 'each' ? Array.from({ length: 90 }, (_, i) => i) : [...asks]])
    }
  })

  test('what its owner starts is asked for by the next pass, though one that asked before was to wait an hour', async () => {
    for (const recovers of [true, false]) {
      const w = account({ recovers, on: { home: [STRANGER] } })
      const node = alone(w)
      const made = { ...v4, guardian: STRANGER } as AccountContext
      w.base.acc.ctx = { ...ctx, guardian: STRANGER }
      const op = w.base.op as unknown as { v4RemoteBinding(a: AccountState): Promise<unknown>; cfg: OperatorConfig }
      ;(op.cfg.remotePeers![143] as { key: unknown }).key = async () => STRANGER
      const pass = () => code(w.base.op.remoteMayStart('k', made, 'create'))
      for (let i = 0; i < 64; i++) (node.at(i * 60_000), await pass())
      expect([recovers, await pass(), await code(op.v4RemoteBinding(w.base.acc)), await pass()]).toEqual([recovers, UNREAD, 'OK', 'OK'])
    }
  })

  test('a pass that settles the doubt for one of its steps reads again for the next one, with no wait between them', async () => {
    const w = account({ recovers: false, on: { home: [STRANGER] } })
    alone(w)
    const asked = counted(w)
    const made = { ...ctx, guardian: STRANGER }
    Object.assign(w.base.acc, { ctx: made, creationFileUnsure: { nonce: '0' } })
    w.chains.home.chain.nonce = 1n
    const may = (c: AccountContext, step: 'key' | 'create') => code(w.base.op.remoteMayStart('k', c, step))
    expect([await may(made, 'key'), w.base.acc.creationFileUnsure, await may({ ...v4, guardian: STRANGER } as AccountContext, 'create'), asked.times / 2]).toEqual(['OK', undefined, 'OK', 2])
  })

  test('a removal that landed is answered as one, also when what its status says cannot be written down', async () => {
    const w = account({ on: { home: [FILE] } })
    alone(w)
    w.chains.home.chain.owners = [...OWNERS, getAddress(`0x5a7e${'0b'.repeat(18)}`) as Address]
    ;(w.base.op as unknown as { noteStatus: () => void }).noteStatus = () => {
      throw new Error('not one of ours')
    }
    expect([await code(off(w)), w.chains.home.chain.held.get(RECOVERY_MODULE)!.guardians]).toEqual(['OK', []])
  })

  test('a look says that something is to be written for each thing it changes, by itself; and of a Safe that follows a home it notes nothing that is of homes', () => {
    type Inside = { noteHome(a: AccountState, r: object): boolean }
    const w = account({ on: { home: [] } })
    alone(w)
    const { acc } = w.base
    const listed = { address: STRANGER, chainId: 8453, safe: HOME, found: true as const }
    const says = (guardians: Address[], nonce = 3n) => (w.base.op as unknown as Inside).noteHome(acc, { guardians, moduleEnabled: true, nonce })
    acc.filesHad = [listed]
    expect([says([STRANGER]), moves(acc), acc.filesHad, says([STRANGER])]).toEqual([true, [`found ${STRANGER} 2`], [listed], false])
    // They denied it, and it is not shown any more.
    Object.assign(acc, { guardianMoves: acc.guardianMoves!.map((m) => ({ ...m, settled: true as const })), filesHad: [{ ...listed, gone: true }] })
    expect([says([]), moves(acc), says([])]).toEqual([true, [], false])
    // One whose set-up is on its way was never there.
    acc.guardian = { address: FILE, at: '', pending: { nonce: '3' } }
    expect([says([]), acc.filesHad!.map((f) => f.address)]).toEqual([false, [STRANGER]])
    const m = w.monad.acc
    m.ctx = { ...m.ctx, guardian: FILE }
    ;(w.monad.op as unknown as Inside).noteHome(m, { guardians: [STRANGER], moduleEnabled: true, nonce: 3n })
    expect([moves(m), m.filesHad?.map((f) => f.address)]).toEqual([[], [STRANGER]])
  })

  test('a removal that goes with the enable of Ethereum is on disk before it, also of a file that was on the list', () => {
    const w = account({ sibling: true })
    w.base.acc.filesHad = [{ address: FILE, chainId: 1, safe: HOME, found: true }]
    w.base.op.siblingGuardiansSent('k', { add: [], drop: [{ guardian: FILE }] } as never, 4n)
    expect(moves((JSON.parse(w.base.disk.kept) as Record<string, AccountState>).k, 1)).toEqual([`removal ${FILE} 4`])
  })

  test('two providers are asked for the file of the creation only where that can change the answer', async () => {
    const created = (o: Opts, moved?: AccountState['guardianMoves']) => {
      const w = account({ on: { home: [STRANGER] }, ...o })
      alone(w)
      w.base.acc.ctx = { ...ctx, guardian: STRANGER }
      if (moved) w.base.acc.guardianMoves = moved
      const op = w.base.op as unknown as { v4RemoteBinding(a: AccountState): Promise<unknown>; v4PolicyOf(a: unknown): unknown; cfg: OperatorConfig }
      ;(op.cfg.remotePeers![143] as { key: unknown }).key = async () => STRANGER
      const asked = counted(w)
      return { w, says: async (p: Promise<unknown>) => [await code(p), asked.times / 2], key: () => ((op.v4PolicyOf = () => ({ remoteBuckets: [{ chainId: 143 }] })), op.v4RemoteBinding(w.base.acc)) }
    }
    // The team's Safe goes beside it, whatever became of that one.
    const team = created({ teams: both })
    const file = created({ teams: both })
    expect([await team.says(team.w.base.op.prepareGuardian(ctx, { team: true })), await file.says(file.w.base.op.prepareGuardian(ctx, await body()))]).toEqual([['OK', 0], ['GUARDIAN_PRESENT', 1]])
    // A start: it is known to have left; it moved on another Safe; it moved on the home.
    const left = created({ recovers: false })
    left.w.base.acc.creationFileLeft = true
    const at = { at: ago(3_600_000) }
    const elsewhere = created({ recovers: false }, [{ ...move('look', STRANGER, 0n, 143), ...at }])
    const home = created({ recovers: false }, [{ ...move('look', STRANGER, 0n), ...at }])
    expect([await left.says(left.key()), await elsewhere.says(elsewhere.key()), await home.says(home.key())]).toEqual([['REMOTE_NOT_OFFERED', 0], ['OK', 0], ['OK', 1]])
  })

  test('a change of guardians that is stopped with its transaction signed leaves no note of a removal, and no signer in the hold book', async () => {
    type Store = { store: { save: () => void } }
    /** The disk takes this many saves more. */
    const room = (w: World, saves: number) => {
      const { store } = w.base.op as unknown as Store
      const { save } = store
      store.save = () => {
        if (saves-- <= 0) throw new Error('ENOSPC')
        save()
      }
    }
    const book = { row: 0, counters: {} } as unknown as NonNullable<AccountState['holdBook']>
    const once = account({ recovers: false, on: { home: [STRANGER] } })
    alone(once)
    once.base.acc.holdBook = book
    const q = approve(live, await once.base.op.prepareGuardianRemove(ctx, { guardian: STRANGER }))
    const { store } = once.base.op as unknown as Store
    const { save } = store
    let saves = 0
    store.save = () => {
      if (++saves === 2) throw new Error('ENOSPC')
      save()
    }
    // The disk that failed once has the book as it was.
    expect([(await code(once.base.op.submitGuardianRemove(ctx, q))) === 'OK', (JSON.parse(once.base.disk.kept) as Record<string, AccountState>).k!.holdBook]).toEqual([false, book])
    // The book cannot be written; or it can, and the list of files, which the removal needs, cannot.
    for (const [saves, listed] of [[0, true], [1, false], [2, false]] as const) {
      const w = account({ recovers: false, on: { home: [STRANGER] } })
      alone(w)
      if (listed) await seen(w)
      w.base.acc.holdBook = book
      const p = approve(live, await w.base.op.prepareGuardianRemove(ctx, { guardian: STRANGER }))
      room(w, saves)
      const runs = saves === 2
      expect([saves, (await code(w.base.op.submitGuardianRemove(ctx, p))) === 'OK', guardians(w.chains.home)]).toEqual([saves, runs, runs ? [] : [STRANGER]])
      expect([saves, moves(w.base.acc).filter((m) => m.startsWith('removal')), w.base.acc.holdBook?.signers?.length]).toEqual([saves, runs ? [`removal ${STRANGER} 3`] : [], runs ? 1 : undefined])
    }
  })

  test("the team's Safe beside a file on record is not sent when that cannot be written, and the hold book is as it was", async () => {
    const book = { row: 0, counters: {} } as unknown as NonNullable<AccountState['holdBook']>
    for (const recovers of [true, false])
      // How many writes there is room for: the book takes the first one, when there is a book.
      for (const [name, saves] of [['no book', 0], ['a book', 0], ['a book', 1]] as const) {
        const w = account({ recovers, teams: both, on: { home: [FILE] } })
        alone(w)
        await seen(w)
        if (name === 'a book') w.base.acc.holdBook = book
        const p = approve(live, await w.base.op.prepareGuardian(ctx, { team: true }))
        const { store } = w.base.op as unknown as { store: { save: () => void } }
        const { save } = store
        let room = saves
        store.save = () => {
          if (room-- <= 0) throw new Error('ENOSPC')
          save()
        }
        const { nonce } = w.chains.home.chain
        const was = JSON.stringify([w.base.acc.guardian, w.base.acc.guardianMoves, w.base.acc.holdBook])
        const said = await code(w.base.op.submitGuardian(ctx, { ...p, team: TEAM }))
        expect([recovers, name, saves, said === 'OK', w.chains.home.chain.nonce, guardians(w.chains.home)]).toEqual([recovers, name, saves, false, nonce, [FILE]])
        expect([recovers, name, saves, JSON.stringify([w.base.acc.guardian, w.base.acc.guardianMoves, w.base.acc.holdBook])]).toEqual([recovers, name, saves, was])
        // There is room again: nothing of it is on disk, and the next one goes.
        store.save = save
        await seen(w)
        expect([recovers, name, saves, (JSON.parse(w.base.disk.kept) as Record<string, AccountState>).k!.holdBook]).toEqual([recovers, name, saves, name === 'a book' ? book : undefined])
        const again = approve(live, await w.base.op.prepareGuardian(ctx, { team: true }))
        expect([recovers, name, saves, await code(w.base.op.submitGuardian(ctx, { ...again, team: TEAM }))]).toEqual([recovers, name, saves, 'OK'])
      }
  })

  test('what a status says is written down before two providers are waited for, and undoes nothing of what lands meanwhile', async () => {
    const T = getAddress(TEAM)
    const more = getAddress(`0x5a7e${'0b'.repeat(18)}`) as Address
    /** The first ask of each provider waits until it is let, and then gets no answer; the ones after it are answered. */
    const first = (w: World) => {
      let open!: () => void
      const shut = new Promise<void>((r) => (open = r))
      let asked = false
      for (const x of w.witnesses.home) {
        const { getBlock } = x.client
        let waits = true
        x.client = {
          ...x.client,
          getBlock: (async (a: never) => {
            if (!waits) return getBlock(a)
            waits = false
            asked = true
            await shut
            throw new Error('HTTP 503')
          }) as never,
        }
      }
      return { open, waits: async () => void (await Bun.sleep(1), asked || (await Bun.sleep(50)), expect(asked).toBe(true)) }
    }
    const setUp = async (w: World) => w.base.op.submitGuardian(ctx, approve(live, await w.base.op.prepareGuardian(ctx, await body())))
    const withTeam = async (w: World) => w.base.op.submitGuardian(ctx, { ...approve(live, await w.base.op.prepareGuardian(ctx, { team: true })), team: TEAM })
    /** Off outside Mamoru, which a look sees. */
    const left = (w: World, guardian: Address) => {
      const held = w.chains.home.chain.held.get(RECOVERY_MODULE)!
      held.guardians = held.guardians.filter((g) => !isAddressEqual(g, guardian))
      w.chains.home.chain.nonce += 1n
    }
    type Way = [string, recovers: boolean, created: boolean, home: Address[], one: (w: World) => Promise<unknown>, two: (w: World) => Promise<unknown>, record: string | undefined, there: Address[]]
    const ways: Way[] = []
    for (const recovers of [false, true]) {
      ways.push(["the file of the creation, then the team's", recovers, true, [STRANGER, TEAM], (w) => off(w, STRANGER), (w) => off(w, TEAM), undefined, []])
      ways.push(["a look that misses that file, then the team's", recovers, true, [STRANGER, TEAM], (w) => (left(w, STRANGER), w.base.op.guardianStatus(ctx)), (w) => off(w, TEAM), undefined, []])
      ways.push(["that file, then the team's is set up", recovers, true, [STRANGER], (w) => off(w, STRANGER), withTeam, T, [T]])
    }
    ways.push(['that file, then another one is set up', true, true, [STRANGER], (w) => off(w, STRANGER), setUp, FILE, [FILE]])
    ways.push(["one of two, then the team's", true, false, [STRANGER, TEAM], (w) => off(w, STRANGER), (w) => off(w, TEAM), undefined, []])
    ways.push(['the only one, then another one is set up', true, false, [STRANGER], (w) => off(w, STRANGER), setUp, FILE, [FILE]])
    for (const [name, recovers, created, home, one, two, record, there] of ways) {
      const w = account({ recovers, teams: both, on: { home } })
      alone(w)
      w.chains.home.chain.owners = [...OWNERS, more]
      if (created) w.base.acc.ctx = { ...ctx, guardian: STRANGER }
      await seen(w)
      const held = first(w)
      const old = one(w)
      await held.waits()
      await two(w)
      const now = () => [w.base.acc, (JSON.parse(w.base.disk.kept) as Record<string, AccountState>).k!].map((a) => [a.guardian?.address, a.teamGuardians, a.filesHad?.map((f) => [f.address, !!f.gone]), moves(a)])
      const was = now()
      expect([name, recovers, was[0]![0], guardians(w.chains.home)]).toEqual([name, recovers, record, there])
      held.open()
      await old
      expect([name, recovers, now()]).toEqual([name, recovers, was])
      // Nor does the next look find another one there.
      await seen(w)
      expect([name, recovers, now().map((a) => a.slice(0, 3))]).toEqual([name, recovers, was.map((a) => a.slice(0, 3))])
    }
  })

  test("a look at all the Safes writes down what it saw of the home before it waits for the others", async () => {
    const w = account({ ...two, on: { home: [FILE], sibling: [FILE] } })
    alone(w)
    await look(w)
    const relay = (w.base.op as unknown as { siblingGuardianRelay(): { safeNow: (...a: unknown[]) => Promise<unknown> } }).siblingGuardianRelay()
    const { safeNow } = relay
    let open!: () => void
    const shut = new Promise<void>((r) => (open = r))
    let asked = false
    relay.safeNow = async (...a) => ((asked = true), await shut, safeNow.apply(relay, a))
    const old = w.base.op.guardianSafes(ctx)
    while (!asked) await Bun.sleep(1)
    // It leaves the home meanwhile, and a look sees that.
    has(w, [])
    await seen(w)
    const home = () => w.base.acc.filesHad!.filter((f) => f.chainId === 8453).map((f) => [f.address, !!f.gone])
    expect(home()).toEqual([[FILE, true]])
    open()
    await old
    expect(home()).toEqual([[FILE, true]])
  })

  test('a move of another Safe says nothing of the home, a removal that ran leaves its last nonce, and one that they denied leaves the list once it is there', async () => {
    const at = ago(3_600_000)
    const other = { ...move('look', FILE, 2n), safe: REMOTE, at }
    const w = account({ on: { home: [FILE] } })
    alone(w)
    // They stay as they are: this node shows the first one, not the second, and no removal of the home is waited for.
    const kept = [other, { ...move('found', STRANGER, 2n), safe: REMOTE, at, settled: true as const }, { ...move('removal', FILE, 2n), safe: REMOTE, at }]
    w.base.acc.guardianMoves = [...kept]
    await seen(w)
    expect(w.base.acc.guardianMoves).toEqual(kept)
    expect((w.base.op as unknown as { goingOff(a: AccountState): boolean }).goingOff(w.base.acc)).toBe(false)

    // Two removals of one guardian, the later one first on the list.
    const twice = account({ on: { home: [FILE] } })
    alone(twice)
    twice.base.acc.guardianMoves = [{ ...move('removal', FILE, 2n), at }, { ...move('removal', FILE, 1n), at }]
    expect([await may(twice), moves(twice.base.acc)]).toEqual([[FILE], [`two ${FILE} 2`]])

    const { w: d, node, says, shown } = bare({ on: { home: [] } })
    says()
    await seen(d)
    expect(shown()).toEqual([['found', STRANGER, true]])
    // Denied again: nothing changed, so nothing is written.
    const { store } = d.base.op as unknown as { store: { save: () => void } }
    const { save } = store
    let saves = 0
    store.save = () => (saves++, save())
    expect([await may(d), saves]).toEqual([[], 0])
    node.say({})
    has(d, [STRANGER])
    expect([await may(d), d.base.acc.guardian?.address, shown()]).toEqual([[STRANGER], STRANGER, [['two', STRANGER, false]]])
  })

  test('the lock of the account is free while a removal that landed asks two providers what is left', async () => {
    const w = account({ on: { home: [FILE] } })
    alone(w)
    w.chains.home.chain.owners = [...OWNERS, getAddress(`0x5a7e${'0b'.repeat(18)}`) as Address]
    const p = approve(live, await w.base.op.prepareGuardianRemove(ctx, { guardian: FILE }))
    let open!: () => void
    const shut = new Promise<void>((r) => (open = r))
    let asked = false
    for (const x of w.witnesses.home) {
      const { getBlock } = x.client
      x.client = { ...x.client, getBlock: (async (a: never) => ((asked = true), await shut, getBlock(a))) as never }
    }
    const gone = w.base.op.submitGuardianRemove(ctx, p)
    while (!asked) await Bun.sleep(1)
    const release = w.base.op.ownerSetLock('k')
    expect([guardians(w.chains.home), typeof release]).toEqual([[], 'function'])
    release!()
    open()
    expect([(await gone).state, w.base.acc.guardian]).toEqual(['done', undefined])
  })

  test('a read holds what moved since two minutes before it began, and no block that is still to come counts', async () => {
    // The two minutes end while the providers answer, and what they answer is of before.
    for (const [ms, want] of [[119_000, UNREAD], [120_000, 'OK']] as const) {
      const w = account({ on: { home: [FILE] } })
      const node = alone(w)
      const { nonce } = w.chains.home.chain
      w.base.acc.guardianMoves = [move('two', TEAM, nonce)]
      node.at(ms)
      for (const x of w.witnesses.home) {
        const { getBlock } = x.client
        x.client = { ...x.client, getBlock: (async (a: never) => (node.at(125_000), getBlock(a))) as never }
      }
      const says = await may(w)
      expect([ms, typeof says === 'string' ? says : 'OK']).toEqual([ms, want])
    }
    for (const [age, want] of [[-31, UNREAD], [-29, 'OK'], [60, 'OK'], [62, UNREAD]] as const) {
      const w = account({ on: { home: [FILE] } })
      alone(w).at(0)
      for (const x of w.witnesses.home) x.client = saying(w.chains.home, { age })
      const says = await may(w)
      expect([age, typeof says === 'string' ? says : 'OK']).toEqual([age, want])
      // A fork keeps the time of its own chain.
      expect(await guardiansNow({ client: saying(w.chains.home, { age: 100 * age }), witnesses: 'none' }, HOME, baseRegistry).then((r) => r.kind, String)).toBe('safe')
    }
  })

  test('a removal that two providers show the home past is on the list no more, whether it ran or not, and holds what is from before it for two minutes; one of another Safe says nothing of this one', async () => {
    for (const ran of [true, false]) {
      const w = account({ on: { home: [FILE, STRANGER] } })
      const node = alone(w)
      const { chain } = w.chains.home
      const { nonce } = chain
      w.base.acc.guardianMoves = [move('removal', STRANGER, nonce), { ...move('removal', STRANGER, nonce + 7n), at: ago(3_600_000) }, { ...move('removal', STRANGER, nonce), safe: OTHER.address }]
      expect([ran, await may(w)]).toEqual([ran, UNREAD])
      chain.nonce += 1n
      if (ran) chain.held.get(RECOVERY_MODULE)!.guardians = [FILE]
      expect([ran, await may(w)]).toEqual([ran, ran ? [FILE] : [FILE, STRANGER]])
      const kept = [`removal ${STRANGER} ${nonce + 7n}`, `removal ${STRANGER} ${nonce}`, `two ${STRANGER} ${nonce}`]
      expect([ran, moves(w.base.acc), moves((JSON.parse(w.base.disk.kept) as Record<string, AccountState>).k)]).toEqual([ran, kept, kept])
      const back = behind(w, { nonce, guardians: [FILE, STRANGER] })
      for (const [ms, says] of [[0, UNREAD], [119_000, UNREAD], [120_000, [FILE, STRANGER]]] as const) {
        node.at(ms)
        expect([ran, ms, await may(w)]).toEqual([ran, ms, says as never])
      }
      back()
    }
  })

  test("this operator's own node stands still: a home that had two modules on is known to be right again by the two providers, for whatever its owner does", async () => {
    const v4Made = { ...v4, guardian: STRANGER } as AccountContext
    const w = account({ on: { home: [STRANGER] } })
    const node = alone(w)
    w.base.acc.ctx = { ...ctx, guardian: STRANGER }
    const { chain } = w.chains.home
    const held = chain.held.get(RECOVERY_MODULE)!
    chain.modules = [RECOVERY_MODULE, LONG]
    chain.held.set(LONG, { ...holding, guardians: [OTHER.address as Address] } as never)
    held.guardians = []
    await seen(w)
    const sign = () => w.base.op.remoteMayStart('k', v4Made, 'sign').then((r) => r, (e: HttpError) => e.code)
    expect([w.base.acc.creationFileUnsure, await sign()]).toEqual([{ nonce: String(chain.nonce) }, 'GUARDIAN_BLOCKED'])
    // From here on it says the same for good, and the other one goes off.
    node.say({ nonce: chain.nonce, guardians: [], modules: [RECOVERY_MODULE, LONG] })
    chain.modules = [RECOVERY_MODULE]
    held.guardians = [STRANGER]
    chain.nonce += 1n
    const doubt = { nonce: String(chain.nonce - 1n) }
    for (const [name, asks] of [['a look', () => seen(w)], ['a file', async () => code(w.base.op.prepareGuardian(ctx, await body()))], ['signs', sign]] as const) {
      Object.assign(w.base.acc, { creationFileUnsure: { ...doubt } })
      const says = await asks()
      expect([name, w.base.acc.creationFileUnsure]).toEqual([name, undefined])
      if (name === 'signs') expect(says).toEqual([STRANGER])
    }
  })

  test('a set-up of the team alone whose receipt was never seen: two providers from before it take nothing off, and say nothing of it', async () => {
    const w = account({ sibling: true, teams: both, on: {} })
    const node = alone(w)
    const { chain } = w.chains.home
    const was = { nonce: chain.nonce, guardians: [] as Address[] }
    // It ran, and the answer was lost.
    w.chains.home.set({ send: 'lost' })
    const p = approve(live, await w.base.op.prepareGuardian(ctx, { team: true }))
    expect(await code(w.base.op.submitGuardian(ctx, { ...p, team: TEAM }))).toBe('GUARDIAN_UNKNOWN')
    expect([w.base.acc.guardian!.pending, w.base.acc.guardian!.proof]).toEqual([{ nonce: String(was.nonce) }, undefined])
    const back = behind(w, was)
    chain.modules = [RECOVERY_MODULE]
    chain.held.set(RECOVERY_MODULE, { ...holding, nonce: 0n, request: null, guardians: [TEAM], threshold: 1n } as never)
    chain.nonce += 1n
    // This node shows it: from here on it is on its way no more.
    await look(w)
    const setup = `setup ${getAddress(TEAM)} ${was.nonce}`
    const stands = () => [w.base.acc.guardian?.address, w.base.acc.guardian?.pending, w.base.acc.teamGuardians, moves(w.base.acc)]
    const there = [getAddress(TEAM), undefined, [TEAM.toLowerCase()], [setup]]
    expect(stands()).toEqual(there)
    for (const ms of [0, 60_000, 119_000]) {
      node.at(ms)
      node.restart()
      for (const x of w.witnesses.home) x.client = saying(w.chains.home, was)
      await look(w)
      expect([ms, await may(w), await code(w.base.op.prepareGuardian(ctx, { chainId: 1 })), stands()]).toEqual([ms, 'GUARDIAN_READ_UNAVAILABLE', 'GUARDIAN_READ_UNAVAILABLE', there])
    }
    back()
    expect([await may(w), stands()]).toEqual([[getAddress(TEAM)], there])
    // Once they can not be from before it, what they show is what is: somebody took it off, with nobody looking.
    node.at(3_600_000)
    Object.assign(chain.held.get(RECOVERY_MODULE)!, { guardians: [], threshold: 0n })
    chain.nonce += 1n
    expect([await may(w), w.base.acc.guardian, moves(w.base.acc)]).toEqual([[], undefined, [setup, `two ${getAddress(TEAM)} ${was.nonce + 1n}`]])
    expect((JSON.parse(w.base.disk.kept) as Record<string, AccountState>).k!.guardian).toBeUndefined()
  })

  test('one wrong nonce, and the guardian leaves later: that makes the next reads wait as the first time', async () => {
    // Later: once two providers and this node have shown it there, once this node has, or once it had while the first wait went on, and nobody since.
    for (const between of ['two providers and a look', 'a look', 'a look while it waited'] as const)
      for (const restart of [false, true])
        for (const goes of [FILE, TEAM]) {
          const w = withFile()
          const node = alone(w)
          await look(w)
          node.say({ nonce: FAR, guardians: [] })
          await look(w)
          node.say({})
          const at = [between, restart, goes]
          const waited = between === 'a look while it waited'
          node.at(waited ? 20_000 : 130_000)
          if (between === 'two providers and a look') expect([at, await may(w)]).toEqual([at, [FILE, TEAM]])
          await look(w)
          if (restart) node.restart()
          node.at(waited ? 300_000 : 140_000)
          const { chain } = w.chains.home
          const stays = [FILE, TEAM].filter((g) => g !== goes)
          const back = behind(w, { nonce: chain.nonce, guardians: [FILE, TEAM] })
          // Outside Mamoru, and this node is the first to show it.
          chain.held.get(RECOVERY_MODULE)!.guardians = stays
          chain.nonce += 1n
          await look(w)
          expect([at, await may(w), await code(w.base.op.prepareGuardian(ctx, { chainId: 1 }))]).toEqual([at, 'GUARDIAN_READ_UNAVAILABLE', 'GUARDIAN_READ_UNAVAILABLE'])
          back()
          expect([at, await may(w)]).toEqual([at, stays])
        }
  })

  test('another file for an account that was created with one: only when two providers say that the first one left', async () => {
    const w = account({ on: { home: [STRANGER] } })
    const node = alone(w)
    w.base.acc.ctx = { ...ctx, guardian: STRANGER }
    w.chains.home.chain.owners = [...OWNERS, getAddress(`0x5a7e${'0b'.repeat(18)}`) as Address]
    const set = async () => code(w.base.op.prepareGuardian(ctx, await body()))
    expect(await set()).toBe('GUARDIAN_PRESENT')
    // This node alone does not show it.
    node.say({ guardians: [] })
    expect([await set(), w.base.acc.creationFileLeft]).toEqual(['GUARDIAN_PRESENT', undefined])
    node.say({})
    expect(await code(off(w, STRANGER))).toBe('OK')
    expect([w.base.acc.creationFileLeft, await code(setHome(w)), w.base.acc.guardian?.proof?.kind, (await look(w)).file!.address]).toEqual([true, 'OK', 'file', FILE])
  })
})
