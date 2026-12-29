import { describe, expect, test } from 'bun:test'
import { getAddress, toHex, type Hex } from 'viem'
import { privateKeyToAccount } from 'viem/accounts'
import type { AccountContext, Address, RemoteSpec } from '@mamoru/domain'
import { address, baseRegistry, monadRegistry } from '@mamoru/registry'
import { liveWmonUsdcMonadV6, POLICIES } from '@mamoru/policy'
import { remoteInput, remoteSafe } from '@mamoru/account/remote'
import { RECOVERY_MODULE } from '@mamoru/account/guardian'
import { backupOwnerChallenge } from '@mamoru/account/backup-owner'
import { accountSetup, counterfactualAddress } from '@mamoru/account/recovery'
import { webAuthnSigner } from '@mamoru/account/safe'
import { HttpError, Operator, type OperatorConfig } from '../src/operator.ts'
import { GUARDIAN_CHANGE_GAS } from '../src/guardian.ts'
import { RECOVERS_EVERY_SAFE } from '../src/guardian-recovery.ts'
import { RemotePeer } from '../src/remote-peer.ts'
import type { Relayer } from '../src/relayer.ts'
import type { AccountState, StateStore } from '../src/state.ts'
import { recoveryModuleCode } from '../../../packages/scenarios/recovery-module/index.ts'
import { approve } from './recovery-fork-world.ts'
import type { TeamSafes } from '@mamoru/account/team-safe'
import { file, holding, live, TEAM, TEAM_SAFE, world } from './guardian-world.ts'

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
  /** The passkey factory is on Monad. */
  factory?: boolean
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
  const operator = (c: Chain, chainId: number, over: Partial<OperatorConfig>) => {
    const state = { accounts: {} as Record<string, AccountState> }
    const disk = { saves: 0, full: false }
    const save = () => {
      if (disk.full) throw new Error('ENOSPC')
      disk.saves++
    }
    const relayer = { address: `0x${'7'.repeat(40)}`, send: (tx: { to: Address; data: Hex }, _sent: unknown, _sending: unknown, onSigned?: (hash: Hex, nonce: number) => void) => c.send(tx, onSigned) } as unknown as Relayer
    const cfg = { chainId, registry: chainId === 143 ? monadRegistry : baseRegistry, ...(chainId === 143 ? { chainWrites: [143] } : {}), blockTimeMs: 200, live: true, rpcUrl: '', bundlerUrl: '', policy: POLICIES['conservador-live-v2']!, reviewMs: 1, waitBlockMs: 1, maxWaitBlocks: 1, opsFlags: () => flags, opsScopedFlags: () => scopes, ...(c.teams ? { teamSafe: c.teams } : {}), ...over } as unknown as OperatorConfig
    const op = new Operator(cfg, c.client, relayer, { state, save } as unknown as StateStore)
    const c0 = chainId === 143 ? monadCtx : ctx
    const acc: AccountState = { accountKey: c0.accountKey, ctx: c0, trusted: true, active: true, grants: [], revoked: [], managedTokenIds: [], depositsAfter: '0', historyFromBlock: '0', epoch: 0, ops: [], seq: 0 }
    state.accounts[c0.accountKey] = acc
    return { op, acc, disk }
  }
  const monad = operator(chains.remote, 143, { homeClient: chains.home.client, recoversEverySafe: o.monadRecovers ?? o.recovers ?? true })
  const down = { monad: false }
  const peer = {
    guardianSafe: async (c: AccountContext, about: { role: 'remote' | 'v4-remote'; file: Address | null; team: Address | null }) => {
      if (down.monad) throw new Error('ECONNREFUSED')
      // As it crosses between the two: JSON.
      return JSON.parse(JSON.stringify(await monad.op.guardianSafeHere(c, about)))
    },
  }
  const base = operator(chains.home, 8453, { recoversEverySafe: o.recovers ?? true, remotePeers: { 143: peer as unknown as NonNullable<OperatorConfig['remotePeers']>[number] } })
  let busy = false
  /** What each send on Ethereum was let take. */
  const gas: (bigint | undefined)[] = []
  base.op.siblingBackup = { client: chains.sibling.client, relayer: () => `0x${'8'.repeat(40)}`, send: (tx, onSigned, most) => (gas.push(most), chains.sibling.send(tx, onSigned) as never), busy: async () => busy, forget: () => {}, spendLost: async () => {}, unsettled: async () => null, sentFor: () => !!o.sibling }
  if (!o.sibling) chains.sibling.client.getCode = (async () => undefined) as never
  if (o.remote) base.acc.remote = { chainId: 143, address: REMOTE as Hex, spec: SPEC, permissionIds: [] }
  // A file that is there was shown at Mamoru to be the account's.
  if (o.on?.home?.includes(FILE)) base.acc.guardian = { address: FILE, at: '2026-12-01T00:00:00.000Z', proof: { kind: 'file', nonce: '2' } }
  // The passkey factory's code hash is checked on the forks; here it is there, or not.
  const factory = (op: Operator, relay: 'guardianRelay' | 'siblingGuardianRelay', ready: boolean) => ((op as unknown as Record<string, () => { factoryReady: () => Promise<boolean> }>)[relay]!().factoryReady = async () => ready)
  factory(base.op, 'guardianRelay', true)
  factory(base.op, 'siblingGuardianRelay', true)
  factory(monad.op, 'guardianRelay', o.factory ?? true)
  return { chains, base, monad, down, flags, gas, busy: (b: boolean) => (busy = b) }
}

async function code(p: Promise<unknown>): Promise<string> {
  try {
    await p
  } catch (e) {
    if (e instanceof HttpError) return e.code
    throw e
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
const setRemote = async (w: World) => w.monad.op.submitGuardian(monadCtx, approve(live, await w.monad.op.prepareGuardian(monadCtx, {})))
const guardians = (c: Chain) => c.chain.held.get(RECOVERY_MODULE)!.guardians
const three = { sibling: true, remote: true }

describe('the file on every Safe of the account', () => {
  test('RCS-20, RCS-21: one approval on each network, home first; what is done is read from the chain, and it counts at the third', async () => {
    const w = account(three)
    const seen = async () => (({ file: f, of, prompts, recovers }) => ({ on: f.on, of, state: f.state, left: prompts.file, recovers }))(await w.base.op.guardianSafes(ctx))
    expect(await seen()).toEqual({ on: 0, of: 3, state: 'none', left: 3, recovers: true })
    // Nothing goes on another network while the home has none.
    expect(await code(setSibling(w))).toBe('GUARDIAN_HOME_FIRST')
    expect(await code(setRemote(w))).toBe('GUARDIAN_HOME_FIRST')
    await setHome(w)
    expect(await seen()).toEqual({ on: 1, of: 3, state: 'partial', left: 2, recovers: true })
    expect((await setSibling(w)).chainId).toBe(1)
    expect(await seen()).toEqual({ on: 2, of: 3, state: 'partial', left: 1, recovers: true })
    expect((await setRemote(w)).chainId).toBe(143)
    expect(await seen()).toEqual({ on: 3, of: 3, state: 'set', left: 0, recovers: true })
    expect([guardians(w.chains.home), guardians(w.chains.sibling), guardians(w.chains.remote)]).toEqual([[FILE], [FILE], [FILE]])
    expect([w.chains.home.sent, w.chains.sibling.sent, w.chains.remote.sent]).toEqual([[HOME], [HOME], [REMOTE as Address]])
    expect(w.gas).toEqual([GUARDIAN_CHANGE_GAS])
  })

  test("the request for another Safe names no guardian: what is prepared is the home's, whatever is sent along", async () => {
    const w = account({ ...three, on: { home: [FILE] } })
    const named = { guardian: STRANGER, team: true, proof: { kind: 'recovery-file', address: STRANGER, message: 'x', signature: '0x' } }
    expect((await w.base.op.prepareGuardian(ctx, { ...named, chainId: 1 })).guardian).toBe(FILE)
    expect((await w.monad.op.prepareGuardian(monadCtx, named)).guardian).toBe(FILE)
  })

  test('RCS-22: a Safe with another guardian is shown and left as it is; the others are set up', async () => {
    const w = account({ ...three, on: { sibling: [STRANGER] } })
    await setHome(w)
    await setRemote(w)
    expect(await code(setSibling(w))).toBe('GUARDIAN_BLOCKED')
    const a = await w.base.op.guardianSafes(ctx)
    expect(a).toMatchObject({ file: { on: 2, state: 'partial' }, prompts: { file: 0 } })
    expect(a.safes[1]).toMatchObject({ chainId: 1, holdsFile: false, guardians: [{ address: STRANGER, kind: 'other' }], blocked: { code: 'OTHER_GUARDIANS' } })
    expect(guardians(w.chains.sibling)).toEqual([STRANGER])
  })

  test('a network that could not be read: said as such, and the home is not set up without knowing', async () => {
    const w = account(three)
    w.down.monad = true
    expect((await w.base.op.guardianSafes(ctx)).safes.map((s) => s.state)).toEqual(['deployed', 'deployed', 'not-read'])
    expect(await code(setHome(w))).toBe('GUARDIAN_READ_UNAVAILABLE')
    expect(w.chains.home.sent).toEqual([])
  })

  test('RCS-27: refused as today while one operator does not recover every Safe, on every network', async () => {
    expect(RECOVERS_EVERY_SAFE).toBe(false)
    for (const o of [{ recovers: false }, { monadRecovers: false }, { monadRecovers: true, recovers: false }]) {
      const w = account({ ...three, ...o })
      expect([o, await code(setHome(w)), (await w.base.op.guardianSafes(ctx)).recovers]).toEqual([o, 'GUARDIAN_NOT_OFFERED_REMOTE', false])
    }
    const w = account({ ...three, recovers: false, on: { home: [FILE] } })
    expect([await code(setSibling(w)), await code(setRemote(w))]).toEqual(['GUARDIAN_NOT_OFFERED_REMOTE', 'GUARDIAN_NOT_OFFERED_REMOTE'])
    // An account with its home only is set up as before, and nothing else is read for it.
    const alone = account({ recovers: false })
    await setHome(alone)
    expect(alone.chains.sibling.asked).toEqual([])
  })

  test('where a new passkey cannot sign no Safe takes the file: a recovery could not end there', async () => {
    const w = account({ ...three, factory: false })
    expect(await code(setHome(w))).toBe('GUARDIAN_NOT_OFFERED_REMOTE')
    const late = account({ ...three, factory: false, on: { home: [FILE], sibling: [FILE] } })
    expect(await code(setRemote(late))).toBe('GUARDIAN_NO_PASSKEY_SIGNER')
    const a = await late.base.op.guardianSafes(ctx)
    expect([a.file.state, a.prompts.file, a.uncovered]).toEqual(['partial', 0, [{ chainId: 143, network: 'Monad', reason: 'no-passkey-signer' }]])
  })

  test('nothing is sent on Ethereum while the account moves there, and only the networks it has take an approval', async () => {
    const w = account({ ...three, on: { home: [FILE] } })
    const p = await w.base.op.prepareGuardian(ctx, { chainId: 1 })
    w.busy(true)
    expect(await code(w.base.op.submitGuardian(ctx, { ...approve(live, p), chainId: 1 }))).toBe('GUARDIAN_BUSY')
    expect(w.chains.sibling.sent).toEqual([])
    for (const chainId of [143, 10, '1', 0]) expect([chainId, await code(w.base.op.prepareGuardian(ctx, { chainId }))]).toEqual([chainId, 'BAD_REQUEST'])
  })

  test('a Safe that appears on Ethereum between the reads and the send stops the home', async () => {
    const w = account({ remote: true })
    const p = await w.base.op.prepareGuardian(ctx, await body())
    // Not there while the others are read; on its way once the approval is tried out, right before the send.
    const tried = w.chains.home.client.call
    w.chains.home.client.call = (async (...a: Parameters<typeof tried>) => ((w.base.op.siblingStarted = () => true), tried(...a))) as never
    expect(await code(w.base.op.submitGuardian(ctx, approve(live, p)))).toBe('GUARDIAN_BUSY')
    expect([w.chains.home.sent, w.base.acc.guardian]).toEqual([[], undefined])
  })
})

describe('what goes from the home to the others', () => {
  const both = { current: TEAM_SAFE, beta: null, former: [] }
  const home = { ...three, on: { home: [FILE] } }

  test('a key nobody has shown to be of the account goes nowhere, and neither does the file beside it', async () => {
    for (const on of [[STRANGER], [FILE, STRANGER]]) {
      const w = account({ ...three, on: { home: on } })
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
    // The operator of Monad knows no record: of two keys it takes none, nor a contract.
    expect(await code(setRemote(account({ ...three, on: { home: [FILE, STRANGER] } })))).toBe('GUARDIAN_BLOCKED')
    const contract = account(home)
    const code_ = contract.chains.home.client.getCode
    contract.chains.home.client.getCode = (async (a: { address: Address }) => (a.address === FILE ? '0x6000' : code_(a))) as never
    expect(await code(setRemote(contract))).toBe('GUARDIAN_BLOCKED')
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
      expect([name, await code(setSibling(w)), await code(setRemote(w))]).toEqual([name, want, want])
    }
  })

  test('approved, and the file left the home before it was sent: nothing is sent, on Ethereum and on Monad', async () => {
    const w = account(home)
    const [eth, monad] = [await w.base.op.prepareGuardian(ctx, { chainId: 1 }), await w.monad.op.prepareGuardian(monadCtx, {})]
    w.chains.home.chain.held.get(RECOVERY_MODULE)!.guardians = [STRANGER]
    expect(await code(w.monad.op.submitGuardian(monadCtx, approve(live, monad)))).toBe('GUARDIAN_STALE')
    expect(await code(w.base.op.submitGuardian(ctx, { ...approve(live, eth), chainId: 1 }))).toBe('GUARDIAN_BLOCKED')
    expect([w.chains.sibling.sent, w.chains.remote.sent]).toEqual([[], []])
  })

  test('RC-50: any of the three flags off stops the send there too, and never a removal', async () => {
    for (const flag of ['guardian_recovery', 'second_passkey_live', 'approve_any_passkey'] as const) {
      const w = account(home)
      const p = await w.base.op.prepareGuardian(ctx, { chainId: 1 })
      const m = await w.monad.op.prepareGuardian(monadCtx, {})
      w.flags[flag] = false
      expect([flag, await code(w.base.op.submitGuardian(ctx, { ...approve(live, p), chainId: 1 })), await code(w.monad.op.submitGuardian(monadCtx, approve(live, m)))]).toEqual([flag, 'GUARDIAN_NOT_OFFERED', 'GUARDIAN_NOT_OFFERED'])
      expect([w.chains.sibling.sent, w.chains.remote.sent]).toEqual([[], []])
    }
  })

  test('the record of the home is not touched by what lands on another Safe', async () => {
    const w = account(home)
    const was = { ...w.base.acc.guardian }
    const done = await setSibling(w)
    expect([done.chainId, w.base.acc.guardian, w.base.acc.creationFileLeft]).toEqual([1, was as never, undefined])
    await setRemote(w)
    expect(w.monad.acc.guardian).toBeUndefined()
  })

  test("the team's Safe goes with the file, and where one of the two is, only the other is asked for", async () => {
    const on = { home: [FILE, TEAM], sibling: [FILE], remote: [TEAM] }
    const w = account({ ...three, teams: both, on })
    const p = await w.base.op.prepareGuardian(ctx, { chainId: 1 })
    expect(p.guardians).toEqual([TEAM])
    // The app says at the send which one this account can take: without it, nothing of the team.
    const signed = { ...approve(live, p), chainId: 1 }
    expect(await code(w.base.op.submitGuardian(ctx, signed))).toBe('TEAM_NOT_OFFERED')
    expect((await w.base.op.submitGuardian(ctx, { ...signed, team: TEAM })).state).toBe('done')
    expect((await w.monad.op.prepareGuardian(monadCtx, {})).guardians).toEqual([FILE])
    await setRemote(w)
    const a = await w.base.op.guardianSafes(ctx)
    expect([a.file, a.team]).toEqual([{ address: FILE, on: 3, state: 'set', removing: null }, { offered: false, address: TEAM, on: 3, state: 'set', keys: 2, counts: true }])
    expect(guardians(w.chains.sibling).toSorted()).toEqual([FILE, TEAM].toSorted())
  })

  test("a Safe of the team that is not offered any more stays where it is, and the file goes without it", async () => {
    const before = { current: null, beta: null, former: [TEAM_SAFE] }
    const w = account({ ...three, teams: before, on: { home: [FILE, TEAM] } })
    expect((await w.base.op.prepareGuardian(ctx, { chainId: 1 })).guardians).toEqual([FILE])
    expect((await w.monad.op.prepareGuardian(monadCtx, {})).guardians).toEqual([FILE])
    expect(await code(setSibling(account({ ...three, teams: before, on: { home: [TEAM] } })))).toBe('TEAM_NOT_OFFERED')
    expect((await w.base.op.guardianSafes(ctx)).team).toEqual({ offered: false, address: TEAM, on: 1, state: 'partial', keys: 1, counts: false })
    // Switched off while the approval waited.
    const late = account({ ...three, teams: both, on: { home: [FILE, TEAM] } })
    const p = await late.base.op.prepareGuardian(ctx, { chainId: 1 })
    late.flags.team_guardian = false
    expect(await code(late.base.op.submitGuardian(ctx, { ...approve(live, p), chainId: 1, team: TEAM }))).toBe('GUARDIAN_STALE')
    expect(late.chains.sibling.sent).toEqual([])
  })

  test('an account made with its file: once that one is off, a new file takes its place everywhere', async () => {
    const w = account({ sibling: true, on: { home: [STRANGER], sibling: [STRANGER] } })
    w.base.acc.ctx = { ...ctx, guardian: STRANGER }
    for (const c of [w.chains.home, w.chains.sibling]) c.chain.owners = [...OWNERS, getAddress(`0x5a7e${'0b'.repeat(18)}`) as Address]
    expect((await w.base.op.guardianSafes(ctx)).file).toMatchObject({ address: STRANGER, on: 2, state: 'set' })
    const off = async (chainId: number) => w.base.op.submitGuardianRemove(ctx, { ...approve(live, await w.base.op.prepareGuardianRemove(ctx, { guardian: STRANGER, chainId })), chainId })
    await off(8453)
    expect((await w.base.op.guardianSafes(ctx)).file).toEqual({ address: STRANGER, on: 1, state: 'partial', removing: STRANGER })
    await off(1)
    expect((await w.base.op.guardianSafes(ctx)).file).toEqual({ address: null, on: 0, state: 'none', removing: null })
    await setHome(w)
    expect(w.base.acc.guardian).toMatchObject({ address: FILE, proof: { kind: 'file' } })
    await setSibling(w)
    expect((await w.base.op.guardianSafes(ctx)).file).toEqual({ address: FILE, on: 2, state: 'set', removing: null })
  })
})

describe('taking it off', () => {
  const on = { home: [FILE], sibling: [FILE], remote: [FILE] }
  const off = {
    home: async (w: World) => w.base.op.submitGuardianRemove(ctx, approve(live, await w.base.op.prepareGuardianRemove(ctx, { guardian: FILE }))),
    sibling: async (w: World) => w.base.op.submitGuardianRemove(ctx, { ...approve(live, await w.base.op.prepareGuardianRemove(ctx, { guardian: FILE, chainId: 1 })), chainId: 1 }),
    remote: async (w: World) => w.monad.op.submitGuardianRemove(monadCtx, approve(live, await w.monad.op.prepareGuardianRemove(monadCtx, { guardian: FILE }))),
  }
  // Each Safe keeps a second signer, or taking off its last way back would be refused.
  const removable = (o: Opts = {}) => {
    const w = account({ ...three, on, ...o })
    for (const c of Object.values(w.chains)) c.chain.owners = [...OWNERS, STRANGER]
    return w
  }

  test('RCS-24: not removed while one Safe still holds it or cannot be read; it goes on from there', async () => {
    const w = removable()
    await off.home(w)
    await off.sibling(w)
    w.down.monad = true
    expect((await w.base.op.guardianSafes(ctx)).file).toEqual({ address: FILE, on: 0, state: 'partial', removing: FILE })
    w.down.monad = false
    expect((await w.base.op.guardianSafes(ctx)).file).toEqual({ address: FILE, on: 1, state: 'partial', removing: FILE })
    await off.remote(w)
    expect((await w.base.op.guardianSafes(ctx)).file).toEqual({ address: null, on: 0, state: 'none', removing: null })
    expect(w.base.acc.guardianRemoved).toBeUndefined()
  })

  test('the last way back into one Safe stays there, also while the file is going from the others', async () => {
    const w = removable()
    w.chains.sibling.chain.owners = [...OWNERS]
    w.chains.remote.chain.owners = [...OWNERS]
    await off.home(w)
    expect([await code(off.sibling(w)), await code(off.remote(w))]).toEqual(['GUARDIAN_LAST_METHOD', 'GUARDIAN_LAST_METHOD'])
  })

  test('a removal that cannot be written down is not sent', async () => {
    const w = removable()
    const p = await w.base.op.prepareGuardianRemove(ctx, { guardian: FILE })
    w.base.disk.full = true
    expect(await code(w.base.op.submitGuardianRemove(ctx, approve(live, p)))).toBe('GUARDIAN_SEND_FAILED')
    expect([w.chains.home.sent, w.base.acc.guardianRemoved]).toEqual([[], undefined])
  })

  test('refused as today while the recovery on every Safe is not there', async () => {
    expect(await code(off.home(removable({ recovers: false })))).toBe('GUARDIAN_NOT_OFFERED_REMOTE')
  })
})

describe('RCS-28: a file that signed a recovery which can still be sent', () => {
  const signed = (chainId: number, safe: string, nonce = '0') => ({ chainId, safe, module: RECOVERY_MODULE, guardian: FILE, nonce })

  test('it does not go on that Safe again, and goes once that nonce is spent', async () => {
    const w = account(three)
    w.base.acc.recoverySigned = [signed(8453, HOME), signed(1, HOME)]
    expect((await w.base.op.guardianSafes(ctx)).safes[0]!.blocked).toBeNull()
    expect(await code(setHome(w))).toBe('GUARDIAN_FILE_USED')
    w.chains.home.chain.held.get(RECOVERY_MODULE)!.nonce = 1n
    await setHome(w)
    expect(w.base.acc.recoverySigned).toEqual([signed(1, HOME)])
    expect(await code(setSibling(w))).toBe('GUARDIAN_FILE_USED')
    expect((await w.base.op.guardianSafes(ctx)).safes[1]!.blocked?.code).toBe('FILE_USED')
    w.chains.sibling.chain.held.get(RECOVERY_MODULE)!.nonce = 1n
    await setSibling(w)
    expect(w.base.acc.recoverySigned).toBeUndefined()
  })

  test('an account with one Safe too, whether or not the others are recovered: the same file no, another one yes, and the same once the nonce moved', async () => {
    for (const recovers of [true, false]) {
      const w = account({ on: {}, recovers })
      w.base.acc.recoverySigned = [signed(8453, HOME)]
      expect([recovers, await code(w.base.op.prepareGuardian(ctx, await body()))]).toEqual([recovers, 'GUARDIAN_FILE_USED'])
      expect((await w.base.op.prepareGuardian(ctx, await body(OTHER))).guardian).toBe(OTHER.address)
      w.chains.home.chain.held.get(RECOVERY_MODULE)!.nonce = 1n
      const p = await w.base.op.prepareGuardian(ctx, await body())
      expect([p.guardian, w.base.acc.recoverySigned]).toEqual([FILE, undefined])
      // It signed one since the approval was asked for.
      w.base.acc.recoverySigned = [signed(8453, HOME, '1')]
      expect([recovers, await code(w.base.op.submitGuardian(ctx, approve(live, p))), w.chains.home.sent]).toEqual([recovers, 'GUARDIAN_FILE_USED', []])
    }
  })

  test('one that signed while the approval waited is not sent either', async () => {
    const w = account({ ...three, on: { home: [FILE] } })
    const p = await w.base.op.prepareGuardian(ctx, { chainId: 1 })
    w.base.acc.recoverySigned = [signed(1, HOME)]
    expect(await code(w.base.op.submitGuardian(ctx, { ...approve(live, p), chainId: 1 }))).toBe('GUARDIAN_FILE_USED')
    const h = account(three)
    const q = await h.base.op.prepareGuardian(ctx, await body())
    h.base.acc.recoverySigned = [signed(8453, HOME)]
    expect(await code(h.base.op.submitGuardian(ctx, approve(live, q)))).toBe('GUARDIAN_FILE_USED')
    expect([w.chains.sibling.sent, h.chains.home.sent]).toEqual([[], []])
  })

  test('the operator of each Safe keeps its own; a nonce that cannot be read keeps the file out', async () => {
    const w = account({ ...three, on: { home: [FILE] } })
    w.monad.acc.recoverySigned = [signed(143, REMOTE)]
    expect(await code(setRemote(w))).toBe('GUARDIAN_FILE_USED')
    expect((await w.base.op.guardianSafes(ctx)).safes.find((s) => s.chainId === 143)!.blocked?.code).toBe('FILE_USED')
  })
})

describe('what the operator of the other network answers', () => {
  const answer = (body: unknown, status = 200) => new RemotePeer(143, 'http://127.0.0.1:1', 's', async () => new Response(JSON.stringify(body), { status })).guardianSafe(monadCtx, { role: 'remote', file: null, team: null })

  test('it is asked with what the home has, and its answer comes back as it is', async () => {
    const asked: string[] = []
    const said = { safe: { safe: REMOTE, chainId: 143, role: 'remote', guardians: [] }, recovers: 'yes' }
    const peer = new RemotePeer(143, 'http://127.0.0.1:1', 's', async (url, init) => (asked.push(`${init.method} ${new URL(url).pathname.split('/').at(-1)} ${init.body as string}`), Response.json(said)))
    // The guard that keeps a second Safe from a home with a file is for creating one: this only reads.
    peer.guard = () => 'refused'
    expect(await peer.guardianSafe(monadCtx, { role: 'remote', file: FILE, team: STRANGER })).toEqual({ safe: said.safe as never, recovers: false })
    expect(asked).toEqual([`POST guardian-safe ${JSON.stringify({ role: 'remote', file: FILE, team: STRANGER })}`])
  })

  test('one that does not say what the Safe holds is an error, never an empty Safe; an older one has no such route', async () => {
    for (const [b, s] of [[null, 200], [{}, 200], [{ safe: { safe: 'x', guardians: [] } }, 200], [{ code: 'NOT_FOUND' }, 404]] as const) await expect(answer(b, s)).rejects.toThrow()
  })

  test("an answer about another Safe is not taken for the account's", async () => {
    const w = account(three)
    const peer = (w.base.op as unknown as { cfg: OperatorConfig }).cfg.remotePeers![143] as unknown as { guardianSafe: (...a: unknown[]) => Promise<{ safe: { safe: string } }> }
    const real = peer.guardianSafe
    peer.guardianSafe = async (...a) => (({ safe, ...r }) => ({ ...r, safe: { ...safe, safe: STRANGER } }))(await real(...a))
    expect((await w.base.op.guardianSafes(ctx)).safes[2]).toMatchObject({ safe: REMOTE, state: 'not-read' })
  })
})
