// otto/mamoru#613 (spec 018 RC-13): the Safe on Monad that follows a V4 home holds what the home holds before any money goes to
// it, both sides: the home's operator says what the home holds, by two providers, before one is made; the operator there reads the home
// too, and the home's believes its answer only when it names the home's own.
import { describe, expect, spyOn, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { getAddress, toHex, type Hex } from 'viem'
import { privateKeyToAccount } from 'viem/accounts'
import type { AccountContext, Address } from '@mamoru/domain'
import { address, baseRegistry, monadRegistry } from '@mamoru/registry'
import { oneAuthV4Deployment, ONE_AUTH_V4_REMOTE, POLICIES } from '@mamoru/policy'
import { RECOVERY_MODULE } from '@mamoru/account/guardian'
import { accountSetup, counterfactualAddress } from '@mamoru/account/recovery'
import { webAuthnSigner } from '@mamoru/account/safe'
import { v4RemoteFromSpec } from '@mamoru/account/remote'
import { recoveryModuleCode } from '../../../packages/scenarios/recovery-module/index.ts'
import { HttpError, Operator, type OperatorConfig } from '../src/operator.ts'
import type { Relayer } from '../src/relayer.ts'
import { RemotePeer, RemotePeerError, type RemoteProvision } from '../src/remote-peer.ts'
import type { AccountState, StateStore } from '../src/state.ts'
import { approve } from './recovery-fork-world.ts'
import { file, holding, live, LONG, TEAM, TEAM_SAFE, world, type World } from './guardian-world.ts'

const SIGNER = address('SafeWebAuthnSharedSigner', baseRegistry)
const KEY = '0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d' as const
const SESSION = privateKeyToAccount(KEY).address as Address
const FILE = file.address as Address
const STRANGER = getAddress(`0x5a7e${'99'.repeat(18)}`) as Address
const SIG = `0x${'ab'.repeat(300)}` as Hex
/** Made without a file: the home's guardians came later. */
const ctx: AccountContext = {
  accountKey: 'k', chainId: 8453, address: counterfactualAddress(accountSetup([SIGNER], 7n, webAuthnSigner(live.x, live.y))), owners: [SIGNER], saltNonce: '7',
  passkey: { credentialId: 'unit', x: toHex(live.x, { size: 32 }), y: toHex(live.y, { size: 32 }) },
}
const HOME = getAddress(ctx.address) as Address
const spec = { chainId: 143, policyId: ONE_AUTH_V4_REMOTE, sessionKey: SESSION, validAfter: 0, validUntil: 0, capUsdc: '1000000000', home: HOME, homeDomain: 6 }
const REMOTE = getAddress(v4RemoteFromSpec(ctx, spec, monadRegistry, 8453).address) as Address
const rctx: AccountContext = { ...ctx, accountKey: 'k@143', chainId: 143, address: REMOTE, remote: spec }
const code = (p: Promise<unknown>) => p.then(() => 'OK', (e: unknown) => (e instanceof HttpError ? e.code : String(e)))
const teams = { current: TEAM_SAFE, beta: null, former: [] }
const flags = { opsFlags: () => ({ guardian_recovery: true, second_passkey_live: true, approve_any_passkey: true, team_guardian: true }), opsScopedFlags: () => ({ guardian_recovery: null, approve_any_passkey: null, team_guardian: null, team_safe_trial: [] }) }

const safeWith = (g: Address[] | undefined, o: World): World => ({ owners: [SIGNER], ...(g ? { held: { [RECOVERY_MODULE]: { ...holding, guardians: g } } } : { on: [] }), ...o })
/** No code at `safe`: it is not created. */
const bare = (safe: Address) => (a: Address) => (a === safe ? ('0x' as Hex) : recoveryModuleCode(a))
const record = (c: AccountContext, over: Partial<AccountState> = {}): AccountState => ({ accountKey: c.accountKey, ctx: c, trusted: true, active: true, grants: [], revoked: [], managedTokenIds: [], depositsAfter: '0', historyFromBlock: '0', epoch: 0, ops: [], seq: 0, ...over })

type Side = { op: Operator; accounts: Record<string, AccountState>; state: { remoteGuardianSigs?: Record<string, { guardian: Address; guardians?: Address[] }> }; sent: { to: Address }[] }
function side(chainId: number, { client, teams: teamSafe }: ReturnType<typeof world>, over: Partial<OperatorConfig>, saved: Record<string, unknown> = {}): Side {
  const state = { accounts: {} as Record<string, AccountState>, ...saved }
  const sent: { to: Address }[] = []
  const relayer = { address: `0x${'7'.repeat(40)}`, send: async (tx: { to: Address }) => (sent.push(tx), Promise.reject(new Error('the node took nothing'))) } as unknown as Relayer
  const cfg = { chainId, registry: chainId === 143 ? monadRegistry : baseRegistry, blockTimeMs: 200, live: true, rpcUrl: '', bundlerUrl: '', policy: POLICIES['conservador-live-v2']!, reviewMs: 1, waitBlockMs: 1, maxWaitBlocks: 1, recoversEverySafe: true, teamSafe, ...flags, ...over } as unknown as OperatorConfig
  return { op: new Operator(cfg, client, relayer, { state, save: () => {} } as unknown as StateStore), accounts: state.accounts, state: state as Side['state'], sent }
}

describe('the operator on Monad', () => {
  function monad(o: { home?: Address[]; remote?: Address[]; created?: boolean; running?: boolean; every?: boolean; homeDown?: boolean; asks?: World; there?: World } = {}) {
    const home = world(safeWith(o.home, { safe: HOME, teams, ...(o.homeDown ? { unread: [RECOVERY_MODULE] } : {}), codeOf: (a) => (a === FILE || a === STRANGER ? '0x' : recoveryModuleCode(a)), ...o.asks }))
    const remote = world(safeWith(o.remote, { safe: REMOTE, chainId: 143, teams, ...(o.created === false ? { codeOf: bare(REMOTE) } : {}), ...o.there }))
    const s = side(143, remote, { chainWrites: [143], recoveryWitnesses: 'none', oneAuth: oneAuthV4Deployment(monadRegistry)!, homeClient: home.client, ...(o.every === false ? { recoversEverySafe: false } : {}) }, { remoteKeys: { k: KEY } })
    if (o.running) s.accounts[rctx.accountKey] = record(rctx)
    // The passkey factory's code is checked on the forks.
    ;(s.op as unknown as { guardianRelay(): { factoryReady: () => Promise<boolean> } }).guardianRelay().factoryReady = async () => true
    return { ...s, home, remote }
  }

  test('one that runs says which guardians of the home it holds, whatever the request names', async () => {
    const says = async (o: Parameters<typeof monad>[0], c = rctx) => monad({ running: true, ...o }).op.provision(c)
    expect(await says({ home: [FILE], remote: [FILE] })).toEqual({ state: 'active', address: REMOTE, guardian: 'held', guardians: [FILE] })
    expect(await says({ home: [FILE, TEAM], remote: [TEAM, FILE] })).toMatchObject({ guardian: 'held', guardians: [FILE, TEAM] })
    expect(await says({ home: [FILE, TEAM], remote: [FILE] })).toMatchObject({ guardian: 'missing', guardians: [FILE, TEAM] })
    // Taken off on the home and not there yet, and the other way round.
    expect(await says({ remote: [FILE] })).toMatchObject({ guardian: 'missing', guardians: [] })
    expect(await says({})).toMatchObject({ guardian: 'held', guardians: [] })
    // The file of the creation is what the request says. The home says who is there now.
    expect(await says({ home: [STRANGER], remote: [STRANGER] }, { ...rctx, guardian: FILE })).toMatchObject({ guardian: 'held', guardians: [STRANGER] })
  })

  test('one that runs goes on when its home cannot be read, and says that it does not know', async () => {
    expect(await monad({ running: true, home: [FILE], remote: [FILE], homeDown: true }).op.provision(rctx).catch(String)).toEqual({ state: 'active', address: REMOTE, guardian: 'unknown' })
  })

  test('with the switch off nothing of the home is read, and a remote with no file in its request is run as today', async () => {
    const w = monad({ running: true, every: false, home: [FILE] })
    expect(await w.op.provision(rctx)).toEqual({ state: 'active', address: REMOTE })
    expect(w.home.asked).toEqual([])
    expect(await code(w.op.prepareRemoteGuardianHere(rctx))).toBe('BAD_REQUEST')
  })

  test('RC-13: not created before its owner signed for what the home holds; created bare for a home that is said to have nothing', async () => {
    const w = monad({ home: [FILE], created: false })
    expect(await code(w.op.provision(rctx))).toBe('REMOTE_GUARDIAN_UNSIGNED')
    // The home not read: not created either.
    expect(await code(monad({ home: [FILE], created: false, homeDown: true }).op.provision(rctx))).toBe('GUARDIAN_READ_UNAVAILABLE')
    expect(w.sent).toEqual([])
    const none = monad({ created: false })
    // Its one node finds nothing there: that is no word on it, whoever asked for nothing.
    for (const body of [undefined, {}, { home: FILE }]) expect([body, await code(none.op.provision(rctx, body)), none.sent]).toEqual([body, 'REMOTE_HOME_UNCONFIRMED', []])
    await none.op.provision(rctx, { home: [] }).catch(() => {})
    expect(none.sent.length).toBe(1)
    // A home that this node does not find is not one with nothing.
    const behind = monad({ created: false, asks: { codeOf: bare(HOME) } })
    expect([await code(behind.op.provision(rctx, { home: [] })), behind.sent]).toEqual(['GUARDIAN_READ_UNAVAILABLE', []])
  })

  test('what is signed before it exists adds every guardian of the home, and a signature for others is not used', async () => {
    const w = monad({ home: [FILE, TEAM], created: false })
    const both = { home: [FILE, TEAM] }
    const p = await w.op.prepareRemoteGuardianHere(rctx, both)
    expect(p).toMatchObject({ step: 'presign', guardian: FILE, guardians: [FILE, TEAM], remote: REMOTE })
    await w.op.submitRemoteGuardianHere(rctx, { signature: SIG, safeTxHash: p.safeTxHash, ...both })
    expect(w.state.remoteGuardianSigs![REMOTE.toLowerCase()]).toMatchObject({ guardian: FILE, guardians: [FILE, TEAM] })
    expect(await w.op.prepareRemoteGuardianHere(rctx, both)).toMatchObject({ signed: true, safeTxHash: p.safeTxHash })
    // The same ones, added there in another order: it is the same transaction, and the signature is still good for it.
    w.home.chain.held.get(RECOVERY_MODULE)!.guardians = [TEAM, FILE]
    expect(await w.op.prepareRemoteGuardianHere(rctx, both)).toMatchObject({ signed: true, safeTxHash: p.safeTxHash })
    // The team's was taken off the home since: what was signed adds one too many.
    w.home.chain.held.get(RECOVERY_MODULE)!.guardians = [FILE]
    expect((await w.op.prepareRemoteGuardianHere(rctx, { home: [FILE] })).signed).toBeUndefined()
    expect(await code(w.op.provision(rctx))).toBe('REMOTE_GUARDIAN_UNSIGNED')
    expect(w.sent).toEqual([])
  })

  test('RC-11, RC-12: nothing to sign for a home with none, with one nobody knows, or that could not be read', async () => {
    const asks = (o: Parameters<typeof monad>[0], home: unknown = [FILE]) => code(monad({ created: false, ...o }).op.prepareRemoteGuardianHere(rctx, { home }))
    expect(await asks({})).toBe('GUARDIAN_HOME_FIRST')
    expect(await asks({ home: [FILE, STRANGER] })).toBe('GUARDIAN_BLOCKED')
    expect(await asks({ home: [FILE], homeDown: true })).toBe('GUARDIAN_READ_UNAVAILABLE')
    // The home's operator names another, or none: it is the one that knows whose a file is.
    expect([await asks({ home: [FILE] }), await asks({ home: [FILE] }, [STRANGER]), await asks({ home: [FILE] }, [FILE, TEAM]), await asks({ home: [FILE] }, null)]).toEqual(['OK', 'GUARDIAN_BLOCKED', 'GUARDIAN_STALE', 'GUARDIAN_NOT_OFFERED_REMOTE'])
    // The team's Safe is there and is not offered to this account any more: what its home holds cannot be signed for as a whole.
    const w = monad({ home: [FILE, TEAM], created: false })
    ;(w.op as unknown as { cfg: { opsFlags: () => unknown } }).cfg.opsFlags = () => ({ ...flags.opsFlags(), team_guardian: false })
    expect(await code(w.op.prepareRemoteGuardianHere(rctx, { home: [FILE] }))).toBe('GUARDIAN_STALE')
    expect(await code(w.op.submitRemoteGuardianHere(rctx, { signature: SIG, home: [FILE] }))).toBe('GUARDIAN_STALE')
    expect(w.state.remoteGuardianSigs).toBeUndefined()
    // Or it is not on every network as it should be.
    const bad = monad({ home: [FILE, TEAM], created: false, there: { team: null } })
    const both = { home: [FILE, TEAM] }
    expect([await code(bad.op.prepareRemoteGuardianHere(rctx, both)), await code(bad.op.submitRemoteGuardianHere(rctx, { signature: SIG, ...both }))]).toEqual(['TEAM_NOT_SAFE', 'TEAM_NOT_SAFE'])
  })

  test('one that exists takes the same set-up and removal as any other Safe there', async () => {
    const w = monad({ home: [FILE], running: true })
    ;(w.op as unknown as { relayer: { send: unknown } }).relayer.send = (tx: never, _sent: unknown, _sending: unknown, onSigned?: (hash: Hex, nonce: number) => void) => w.remote.send(tx, onSigned)
    const named = { home: [FILE] } as never
    const p = await w.op.prepareGuardian(rctx, named).catch((e): never => String(e) as never)
    expect(p).toMatchObject({ chainId: 143, safe: REMOTE })
    expect(await w.op.submitGuardian(rctx, { ...approve(live, p), ...(named as object) }).catch(String)).toMatchObject({ state: 'done', chainId: 143, safe: REMOTE })
    // Two a day is for Ethereum, where Mamoru pays for each.
    expect(w.accounts[rctx.accountKey]!.ethereumGuardianSends).toBeUndefined()
    expect(await w.op.provision(rctx)).toMatchObject({ guardian: 'held', guardians: [FILE] })
    const not = monad({ home: [FILE], created: false })
    expect(await code(not.op.prepareGuardian(rctx, named))).toBe('GUARDIAN_SAFE_NOT_DEPLOYED')
    expect(await code(monad({ home: [FILE], running: true, every: false }).op.prepareGuardian(rctx, named))).toBe('GUARDIAN_NOT_OFFERED_REMOTE')
  })

  test('RCS-29: it makes none on the word of its one node of Base: what the home holds has to be named with the request, and be what it sees', async () => {
    const signed = async (o: Parameters<typeof monad>[0] = {}) => {
      const w = monad({ home: [FILE], created: false, ...o })
      await w.op.submitRemoteGuardianHere(rctx, { signature: SIG, home: [FILE] })
      return w
    }
    for (const [name, body] of [['not named', undefined], ['nothing', { home: [] }], ['another', { home: [STRANGER] }], ['one more', { home: [FILE, TEAM] }], ['not a list', { home: FILE }]] as const) {
      const w = await signed()
      expect([name, await code(w.op.provision(rctx, body)), w.sent]).toEqual([name, 'REMOTE_HOME_UNCONFIRMED', []])
    }
    const w = await signed()
    await w.op.provision(rctx, { home: [FILE] }).catch(() => {})
    expect(w.sent.length).toBe(1)
    // It sees a home with none, and the home's operator says that there is a file: none is made without it.
    const none = monad({ created: false })
    expect([await code(none.op.provision(rctx, { home: [FILE] })), none.sent]).toEqual(['REMOTE_HOME_UNCONFIRMED', []])
    // With the switch off the request names nothing, and it is made as today.
    const off = monad({ created: false, every: false })
    await off.op.provision(rctx).catch(() => {})
    expect(off.sent.length).toBe(1)
  })

  test('RC-14: one that exists takes back no file that left it, and what it has is on its list', async () => {
    const w = monad({ home: [FILE], running: true })
    const acc = w.accounts[rctx.accountKey]!
    acc.filesHad = [{ address: FILE, chainId: 143, safe: REMOTE }]
    const body = { home: [FILE] }
    expect([await code(w.op.prepareRemoteGuardianHere(rctx, body)), await code(w.op.submitRemoteGuardianHere(rctx, { ...body, signature: SIG })), w.sent]).toEqual(['GUARDIAN_FILE_USED', 'GUARDIAN_FILE_USED', []])
    const has = monad({ home: [FILE], remote: [FILE], running: true })
    await has.op.provision(rctx)
    expect(has.accounts[rctx.accountKey]!.filesHad).toMatchObject([{ address: FILE, chainId: 143, safe: REMOTE }])
    // Sent there, it is on the list before it goes, with its nonce: this node takes nothing. The same one can go again with that nonce.
    const sends = monad({ home: [FILE], running: true })
    const [at, saves] = [sends.accounts[rctx.accountKey]!, [] as unknown[]]
    ;(sends.op as unknown as { store: { save: () => void } }).store.save = () => void saves.push([sends.sent.length, at.filesHad])
    sends.remote.chain.nonce = 4n
    const submit = async () => code(sends.op.submitRemoteGuardianHere(rctx, { ...body, signature: SIG }))
    const listed = [{ address: FILE, chainId: 143, safe: REMOTE, sent: '4' }]
    expect([await submit(), at.filesHad, saves]).toEqual(['Error: the node took nothing', listed, [[0, listed]]])
    expect(await code(sends.op.prepareRemoteGuardianHere(rctx, body))).toBe('OK')
    // It did not leave with a nonce that is not spent: nothing has to be read for that.
    const { cfg } = sends.op as unknown as { cfg: OperatorConfig }
    const witnesses = cfg.recoveryWitnesses
    cfg.recoveryWitnesses = []
    expect([await code(sends.op.prepareRemoteGuardianHere(rctx, body)), await submit(), sends.sent.length]).toEqual(['OK', 'Error: the node took nothing', 2])
    cfg.recoveryWitnesses = witnesses
    // That nonce went by and the file is not there: it was.
    sends.remote.chain.nonce = 5n
    expect([await submit(), sends.sent.length]).toEqual(['GUARDIAN_FILE_USED', 2])
    // The team's Safe is no file. Whichever comes first, the file is on the list.
    const two = monad({ home: [TEAM, FILE], running: true })
    await two.op.submitRemoteGuardianHere(rctx, { home: [TEAM, FILE], signature: SIG }).catch(() => {})
    expect([two.sent.length, two.accounts[rctx.accountKey]!.filesHad]).toEqual([1, [{ address: FILE, chainId: 143, safe: REMOTE, sent: '3' }]])
    // Once it ran, that Safe has had it, whatever its nonce is.
    const ran = monad({ home: [FILE], running: true })
    ;(ran.op as unknown as { relayer: { send: unknown } }).relayer.send = (tx: never) => ran.remote.send(tx)
    expect([await code(ran.op.submitRemoteGuardianHere(rctx, { ...body, signature: SIG })), ran.accounts[rctx.accountKey]!.filesHad]).toEqual(['OK', [{ address: FILE, chainId: 143, safe: REMOTE }]])
    // Made with what was signed for it: the same, and the account is stored with it.
    const makes = monad({ home: [FILE], created: false })
    await makes.op.submitRemoteGuardianHere(rctx, { ...body, signature: SIG })
    expect([await code(makes.op.provision(rctx, body)), makes.sent.length, makes.accounts[rctx.accountKey]?.filesHad]).toEqual(['Error: the node took nothing', 1, [{ address: FILE, chainId: 143, safe: REMOTE, sent: '0' }]])
    // Made by a request whose answer was lost: it has them, and that is on the list with the account.
    const lost = monad({ home: [FILE], remote: [FILE] })
    const stored = (lost.accounts[rctx.accountKey] = record(rctx, { active: false }))
    await lost.op.provision(rctx, body).catch(() => {})
    expect(stored.filesHad).toEqual([{ address: FILE, chainId: 143, safe: REMOTE, found: true }])
    // There already: nothing to sign, and no second provider is asked for it.
    expect(await has.op.prepareRemoteGuardianHere(rctx, body)).toMatchObject({ step: 'present' })
  })

  test('while not every Safe is recovered no second provider of this network is asked: a set-up that did not go is tried again', async () => {
    for (const running of [true, false]) {
      const w = monad({ home: [FILE], running, every: false, ...(running ? {} : { created: false }) })
      const at = { ...rctx, guardian: FILE }
      w.accounts[rctx.accountKey] = record(at, { active: running, filesHad: [{ address: FILE, chainId: 143, safe: REMOTE }] })
      ;(w.op as unknown as { cfg: OperatorConfig }).cfg.recoveryWitnesses = []
      expect([running, await code(w.op.prepareRemoteGuardianHere(at)), await code(w.op.submitRemoteGuardianHere(at, { signature: SIG })), w.sent.length]).toEqual([running, 'OK', running ? 'Error: the node took nothing' : 'OK', running ? 1 : 0])
    }
  })

  test('what the passkey signed for its creation goes once it is there, with every Safe recovered or not, and a disk that fails costs no answer', async () => {
    const kept = () => ({ [REMOTE.toLowerCase()]: { guardian: FILE, remote: REMOTE, signature: SIG, at: '' } as never })
    const at = { ...rctx, guardian: FILE }
    const runs = (w: ReturnType<typeof monad>) => ((w.op as unknown as { relayer: { send: unknown } }).relayer.send = (tx: never) => w.remote.send(tx))
    for (const every of [true, false])
      for (const full of [false, true]) {
        const name = [every, full]
        const disk = (w: ReturnType<typeof monad>) => {
          ;(w.op as unknown as { store: { save: () => void } }).store.save = () => {
            if (full) throw new Error('ENOSPC')
          }
        }
        // It runs, whether or not it holds them.
        for (const remote of [[FILE], undefined]) {
          const w = monad({ home: [FILE], remote, running: true, every })
          w.state.remoteGuardianSigs = kept()
          disk(w)
          expect([name, await w.op.provision(at).then((r) => r.guardian, String), w.state.remoteGuardianSigs]).toEqual([name, remote ? 'held' : 'missing', {}])
        }
        // It holds them and does not run here yet: also for a request that says nothing of the home, which makes none.
        for (const body of [undefined, { home: [FILE] }]) {
          const w = monad({ home: [FILE], remote: [FILE], every })
          w.state.remoteGuardianSigs = kept()
          disk(w)
          expect([name, body, ['REMOTE_HOME_UNCONFIRMED', 'REMOTE_GUARDIAN_UNSIGNED'].includes(await code(w.op.provision(at, body))), w.state.remoteGuardianSigs]).toEqual([name, body, false, {}])
        }
        // Somebody made it bare: that is what it takes them with, once.
        const bared = monad({ home: [FILE], every })
        bared.remote.chain.nonce = 0n
        bared.state.remoteGuardianSigs = kept()
        runs(bared)
        await bared.op.provision(at, { home: [FILE] }).catch(() => {})
        expect([name, bared.remote.chain.held.get(RECOVERY_MODULE)!.guardians, bared.state.remoteGuardianSigs]).toEqual([name, [FILE], {}])
        // Its owner signed again for the one that is there.
        const again = monad({ home: [FILE], running: true, every })
        again.state.remoteGuardianSigs = kept()
        runs(again)
        expect([name, await code(again.op.submitRemoteGuardianHere(at, { signature: SIG, home: [FILE] })), again.state.remoteGuardianSigs]).toEqual([name, 'OK', {}])
      }
    // Bare, and nobody said what the home holds: it is not used, and stays.
    const w = monad({ home: [FILE] })
    w.remote.chain.nonce = 0n
    w.state.remoteGuardianSigs = kept()
    expect([await code(w.op.provision(at)), w.sent, w.state.remoteGuardianSigs]).toEqual(['REMOTE_HOME_UNCONFIRMED', [], kept()])
  })

  test('a signature that could not be written down is not kept in memory either: its owner is told that it failed', async () => {
    const w = monad({ home: [FILE], created: false })
    const other = { [STRANGER.toLowerCase()]: { guardian: STRANGER } }
    w.state.remoteGuardianSigs = other
    ;(w.op as unknown as { store: { save: () => void } }).store.save = () => {
      throw new Error('ENOSPC')
    }
    expect([await code(w.op.submitRemoteGuardianHere(rctx, { signature: SIG, home: [FILE] })), w.state.remoteGuardianSigs]).toEqual(['Error: ENOSPC', other])
    expect([await code(w.op.provision(rctx, { home: [FILE] })), w.sent]).toEqual(['REMOTE_GUARDIAN_UNSIGNED', []])
  })

  test('RC-14: with a recovery module that did not answer, a file that is not seen is not said to have left', async () => {
    const listed = [{ address: FILE, chainId: 143, safe: REMOTE }]
    // The one that is on answers, and one that is off does not: what waits on it is not known.
    for (const [unread, gone] of [[true, false], [false, true]] as const) {
      const w = monad({ home: [FILE], remote: [], running: true })
      w.accounts[rctx.accountKey]!.filesHad = listed
      const relay = (w.op as unknown as { guardianRelay(): { read: (s: Address) => Promise<object> } }).guardianRelay()
      const real = relay.read.bind(relay)
      relay.read = async (s) => ({ ...(await real(s)), ...(unread ? { modulesNotRead: [LONG] } : {}) })
      const { safe } = await w.op.guardianSafeHere(rctx, { role: 'v4-remote', file: FILE })
      expect([unread, safe.partly, w.accounts[rctx.accountKey]!.filesHad]).toEqual([unread, unread ? true : undefined, gone ? [{ ...listed[0]!, gone: true }] : listed] as never)
    }
  })

  test('what was signed before it exists is told as there, as long as the home holds the same', async () => {
    const w = monad({ home: [FILE, TEAM], created: false })
    const tells = async () => (await w.op.guardianSafeHere(rctx, { role: 'v4-remote', file: FILE, team: TEAM })).safe
    expect(await tells()).toMatchObject({ state: 'not-deployed', guardians: [] })
    await w.op.submitRemoteGuardianHere(rctx, { signature: SIG, home: [FILE, TEAM] })
    expect(await tells()).toMatchObject({ signed: true, guardians: [{ address: FILE, kind: 'file' }, { address: TEAM, kind: 'team' }] })
    // Taken off the home: what was signed is good for nothing now.
    w.home.chain.held.get(RECOVERY_MODULE)!.guardians = [TEAM]
    expect(await tells()).toMatchObject({ guardians: [] })
    expect((await tells()).signed).toBeUndefined()
    // The home not read: it may still be.
    w.home.client.getCode = (async () => Promise.reject(new Error('HTTP 503'))) as never
    expect((await tells()).guardians.length).toBe(2)
    // Made since without it: what is there is what it has, and that signature is no guardian.
    const made = monad({ home: [FILE], running: true })
    made.state.remoteGuardianSigs = { [REMOTE.toLowerCase()]: { guardian: FILE, remote: REMOTE, signature: SIG, at: '' } as never }
    const says = (await made.op.guardianSafeHere(rctx, { role: 'v4-remote', file: FILE })).safe
    expect([says.state, says.guardians, says.signed]).toEqual(['deployed', [], undefined])
  })

  test('RC-14: what a read shows there is on its list, and one whose module is off has left it', async () => {
    const w = monad({ home: [FILE], remote: [FILE], running: true })
    const reads = async () => (await w.op.guardianSafeHere(rctx, { role: 'v4-remote', file: FILE }), w.accounts[rctx.accountKey]!.filesHad)
    expect(await reads()).toEqual([{ address: FILE, chainId: 143, safe: REMOTE, found: true }])
    w.remote.chain.modules = []
    expect(await reads()).toEqual([{ address: FILE, chainId: 143, safe: REMOTE, found: true, gone: true }])
  })
})

describe('the operator of the home', () => {
  type Inside = { guardedRemote(a: AccountState): boolean; homeKnownToHold(a: AccountState): boolean; heldAsHome(a: AccountState, r: RemoteProvision): Promise<boolean | null>; onV4(a: AccountState): boolean; recordGuardian(a: AccountState, s: unknown): boolean; noteMissing(a: AccountState, there: string[], nonce: bigint): boolean; homeKnown(a: AccountState, r: unknown): unknown; monadSafes(a: AccountState): { role: string; safe: Address; ctx: AccountContext | null }[]; v4RemoteTarget(a: AccountState, k: Address, c: bigint, o?: readonly Address[]): { address: Address } }
  function base(o: { home?: Address[]; every?: boolean; down?: boolean; acc?: Partial<AccountState> } = {}) {
    const home = world(safeWith(o.home, { safe: HOME, teams, ...(o.down ? { unread: [RECOVERY_MODULE] } : {}) }))
    const s = side(8453, home, { recoveryWitnesses: 'none', ...(o.every === false ? { recoversEverySafe: false } : {}) })
    const acc = record(ctx, o.acc)
    s.accounts.k = acc
    const i = s.op as unknown as Inside
    i.onV4 = () => true
    return { ...s, acc, i, home }
  }
  const remote = (over: Partial<NonNullable<NonNullable<AccountState['oneAuth']>['remote']>> = {}): AccountState['oneAuth'] => ({ remote: { domain: 15, address: REMOTE as Hex, sessionKey: SESSION, ready: true, capUsd: '1000000000', accountKey: 'k@143', ...over } })
  const on = { address: FILE, at: '' }

  test('which remotes wait for the guardians: one not ready when the home has some, and any that had them once', () => {
    const waits = (acc: Partial<AccountState>, every = true) => {
      const { i, acc: a } = base({ acc, every })
      return i.guardedRemote(a)
    }
    const mark = { held: false, at: '', address: REMOTE as Hex }
    expect(waits({ oneAuth: remote() })).toBe(false)
    expect(waits({ oneAuth: remote({ ready: false }) })).toBe(false)
    // At work before the file: its money goes on until its owner signs there.
    expect(waits({ guardian: on, oneAuth: remote() })).toBe(false)
    expect(waits({ guardian: on, oneAuth: remote({ ready: false }) })).toBe(true)
    expect(waits({ teamGuardians: [TEAM.toLowerCase()], oneAuth: remote({ ready: false }) })).toBe(true)
    expect(waits({ guardian: on, oneAuth: remote({ guardian: mark }) })).toBe(true)
    // Taken off the home: it goes on being compared, or a file left there would open what the home gave up.
    expect(waits({ oneAuth: remote({ guardian: mark }) })).toBe(true)
    expect(waits({ guardian: on, oneAuth: remote({ ready: false }) }, false)).toBe(false)
  })

  test('the file of the creation is one the home holds until it leaves it', () => {
    const { i, acc } = base()
    const holds = (o: Partial<AccountState>) => i.homeKnownToHold({ ...acc, ctx: { ...ctx, guardian: FILE }, ...o })
    expect([holds({}), holds({ creationFileLeft: true }), holds({ creationFileLeft: true, guardian: on }), holds({ creationFileLeft: true, teamGuardians: [TEAM.toLowerCase()] })]).toEqual([true, false, true, true])
  })

  test('its answer counts only when it is about what the home holds as read here', async () => {
    const believes = (o: Parameters<typeof base>[0], r: Partial<Extract<RemoteProvision, { state: 'active' }>>) => {
      const { i, acc } = base(o)
      return i.heldAsHome(acc, { state: 'active', address: REMOTE, ...r })
    }
    expect(await believes({ home: [FILE, TEAM] }, { guardian: 'held', guardians: [TEAM, FILE] })).toBe(true)
    expect(await believes({ home: [FILE, TEAM] }, { guardian: 'held', guardians: [FILE] })).toBe(false)
    expect(await believes({ home: [FILE] }, { guardian: 'held', guardians: [FILE, STRANGER] })).toBe(false)
    expect(await believes({}, { guardian: 'held', guardians: [FILE] })).toBe(false)
    expect(await believes({}, { guardian: 'held', guardians: [] })).toBe(true)
    // One of an older version names none; and the home not read says nothing.
    expect(await believes({ home: [FILE] }, { guardian: 'held' })).toBeNull()
    expect(await believes({ home: [FILE], down: true }, { guardian: 'held', guardians: [FILE] })).toBeNull()
    expect(await believes({ home: [FILE] }, { guardian: 'missing', guardians: [FILE] })).toBe(false)
    expect(await believes({ home: [FILE] }, { guardian: 'unknown' })).toBeNull()
    const { i, acc, home } = base({ home: [FILE] })
    // A home that is not as Mamoru leaves it, where two have to approve: what it holds is not said.
    const says = () => i.heldAsHome(acc, { state: 'active', address: REMOTE, guardian: 'held', guardians: [FILE] })
    expect(await says()).toBe(true)
    home.chain.held.get(RECOVERY_MODULE)!.threshold = 2n
    expect(await says()).toBeNull()
    home.chain.held.get(RECOVERY_MODULE)!.threshold = 1n
    expect(await i.heldAsHome(acc, { state: 'pending', code: 'REMOTE_GUARDIAN_UNSIGNED' })).toBe(false)
    expect(await i.heldAsHome(acc, { state: 'pending', code: 'REMOTE_UNAVAILABLE' })).toBeNull()
    // With the switch off it is the answer alone, as before.
    expect(await believes({ every: false }, { guardian: 'held' })).toBe(true)
  })

  test('a Safe on Monad is not refused to a V4 home with a guardian; a design-C one and any other account are', () => {
    const { op, acc, i } = base({ acc: { guardian: on } })
    expect(op.guardianBlocksRemote('k', ctx)).toBeNull()
    expect(op.guardianBlocksRemote('k', rctx)).toBeNull()
    for (const c of [undefined, { ...ctx, accountKey: 'other' }, { ...ctx, address: STRANGER }, { ...rctx, remote: { ...spec, home: STRANGER } }, { ...rctx, remote: { ...spec, policyId: 'x' } }]) expect(op.guardianBlocksRemote('k', c as AccountContext)).not.toBeNull()
    i.onV4 = () => false
    expect(op.guardianBlocksRemote('k', rctx)).not.toBeNull()
    const off = base({ every: false, acc: { guardian: on } })
    expect(off.op.guardianBlocksRemote('k', rctx)).not.toBeNull()
    expect(acc.guardian).toEqual(on)
  })

  test('the remote an owner move goes to is one of its Safes from when V4 has it', () => {
    const owners = [getAddress(`0x5a7e${'0b'.repeat(18)}`) as Address, SIGNER]
    const { i, acc } = base({ acc: { oneAuth: { ...remote(), capUsd: '1000000000' } } })
    const to = i.v4RemoteTarget(acc, SESSION, 1_000_000_000n, owners).address
    const move = (step: 'registering' | 'provisioning', at: Address = to) => void (acc.oneAuth!.ownerMove = { owners, step, at: '', updatedAt: '', to: { address: at as Hex, accountKey: 'k@143.o1' } } as never)
    move('registering')
    expect(i.monadSafes(acc).map((s) => s.safe)).toEqual([REMOTE])
    move('provisioning')
    expect(i.monadSafes(acc)).toMatchObject([{ safe: REMOTE }, { role: 'v4-remote', safe: getAddress(to), ctx: { accountKey: 'k@143.o1', owners, address: to } }])
    // One that the account's keys do not give is listed, and nothing is asked about it.
    move('provisioning', STRANGER)
    expect(i.monadSafes(acc)[1]).toEqual({ role: 'v4-remote', safe: STRANGER, ctx: null })
    move('provisioning', REMOTE)
    expect(i.monadSafes(acc).length).toBe(1)
  })

  test('a set-up on it through the home: with what its address comes from, and from its send on its money waits', async () => {
    const { op, acc, home } = base({ home: [FILE], acc: { guardian: { ...on, proof: { kind: 'file', nonce: '0' } }, oneAuth: remote() } })
    const asked: string[] = []
    const bodies: unknown[] = []
    const answers: Record<string, object> = { prepare: { action: 'setup' }, submit: { state: 'done' }, 'remove/prepare': { action: 'remove' }, remove: { state: 'done' } }
    const i = op as unknown as { cfg: OperatorConfig; v4RemoteToRead: () => AccountContext }
    i.v4RemoteToRead = () => rctx
    i.cfg.remotePeers = { 143: { guardian: async (_c: AccountContext, phase: string, body: unknown) => (asked.push(phase), bodies.push(body), { chainId: 143, safe: REMOTE, ...answers[phase] }) } } as unknown as OperatorConfig['remotePeers']
    const offer = { chainId: 143, address: REMOTE, spec }
    expect(await op.prepareGuardian(ctx, { chainId: 143 })).toMatchObject({ action: 'setup', offer })
    // What the home holds is for this operator to say, and never for who asks.
    expect(await op.prepareGuardianRemove(ctx, { chainId: 143, guardian: FILE, home: [STRANGER] } as never)).toMatchObject({ action: 'remove', offer })
    await op.prepareGuardian(ctx, { chainId: 143, home: [STRANGER] } as never)
    expect(bodies).toEqual([{ home: [FILE] }, { guardian: FILE }, { home: [FILE] }])
    expect(await op.submitGuardianRemove(ctx, { chainId: 143, prepareId: 'p', home: [STRANGER] } as never)).toEqual({ chainId: 143, safe: REMOTE, state: 'done' } as never)
    expect(bodies.pop()).toEqual({ prepareId: 'p' })
    expect(acc.oneAuth!.remote!.guardian).toBeUndefined()
    const disk: unknown[] = []
    ;(op as unknown as { store: { save: () => void } }).store.save = () => void disk.push(structuredClone(acc.oneAuth!.remote!.guardian))
    expect(await code(op.submitGuardian(ctx, { chainId: 143, prepareId: 'p' } as never))).toBe('OK')
    expect(acc.oneAuth!.remote!.guardian).toMatchObject({ held: false, address: REMOTE })
    expect(disk.at(-1)).toEqual(acc.oneAuth!.remote!.guardian)
    // A mark that is there stays as it was read.
    acc.oneAuth!.remote!.guardian = { held: true, at: 'x', address: REMOTE as Hex }
    expect(await code(op.submitGuardian(ctx, { chainId: 143, prepareId: 'p' } as never))).toBe('OK')
    expect(acc.oneAuth!.remote!.guardian).toMatchObject({ held: true, at: 'x' })
    expect([asked.length, home.sent]).toEqual([6, []])
    // Something else changes the account: what is only asked goes on, what is sent does not. Each lets go of it.
    const release = op.ownerSetLock('k')
    const says = async () => [await code(op.prepareGuardian(ctx, { chainId: 143 })), await code(op.submitGuardian(ctx, { chainId: 143, prepareId: 'p' } as never))]
    expect([!!release, await says()]).toEqual([true, ['OK', 'GUARDIAN_BUSY']])
    release!()
    expect([await says(), await says()]).toEqual([['OK', 'OK'], ['OK', 'OK']])
    // An operator there that does not take them yet.
    i.cfg.remotePeers = { 143: {} } as unknown as OperatorConfig['remotePeers']
    expect(await says()).toEqual(['GUARDIAN_NOT_OFFERED_REMOTE', 'GUARDIAN_NOT_OFFERED_REMOTE'])
  })

  test('RC-13: that the money waits is on disk before the guardians go there, by either way: an answer that is lost, a disk that fails or a restart changes nothing', async () => {
    const answers: [string, () => unknown, stays: boolean][] = [
      ['done', () => ({ chainId: 143, safe: REMOTE, state: 'done' }), true],
      ['about another Safe', () => ({ chainId: 143, safe: STRANGER }), true],
      ['none', () => Promise.reject(new Error('timeout')), true],
      ['not known there', () => Promise.reject(new RemotePeerError(503, 'GUARDIAN_UNKNOWN', 'look again')), true],
      ['did not go through', () => Promise.reject(new RemotePeerError(502, 'GUARDIAN_SEND_FAILED', 'approve again')), true],
      // Of what is between the two: whether it got there is not known.
      ['a 404 with no code', () => Promise.reject(new RemotePeerError(404, 'HTTP_404', 'not found')), true],
      // Refused for what that Safe has: it has a guardian, whoever put it there.
      ...['REMOTE_GUARDIAN_BLOCKED', 'GUARDIAN_BLOCKED', 'GUARDIAN_PRESENT', 'RECOVERY_PENDING'].map((c) => [c, () => Promise.reject(new RemotePeerError(409, c, 'it has one')), true] as [string, () => unknown, boolean]),
      ['not asked', () => Promise.reject(new RemotePeerError(503, 'REMOTE_UNGUARDED', 'nothing was asked')), false],
      ['refused there', () => Promise.reject(new RemotePeerError(409, 'GUARDIAN_STALE', 'approve again')), false],
    ]
    type Way = 'guardian' | 'guardian/remote'
    const at = (way: Way, answer: () => unknown, o: Parameters<typeof base>[0] = {}) => {
      const b = base({ home: [FILE], ...o, acc: { guardian: { ...on, proof: { kind: 'file', nonce: '0' } }, oneAuth: remote(), ...o?.acc } })
      const disk: { mark: unknown; full: boolean } = { mark: 'nothing written', full: false }
      const asked: unknown[] = []
      const ask = async () => (asked.push(disk.mark), answer())
      const inside = b.op as unknown as { cfg: OperatorConfig; v4RemoteToRead: () => AccountContext; remoteGuardianContext: () => Promise<unknown>; store: { save: () => void }; remoteGuardianFresh(a: AccountState): boolean }
      inside.v4RemoteToRead = () => rctx
      inside.cfg.remotePeers = { 143: { guardian: ask } } as unknown as OperatorConfig['remotePeers']
      inside.remoteGuardianContext = async () => ({ ctx: rctx, peer: { remoteGuardian: ask } })
      inside.store.save = () => {
        if (disk.full) throw new Error('ENOSPC')
        disk.mark = structuredClone(b.acc.oneAuth!.remote!.guardian) ?? 'no mark'
      }
      const submit = () => code(way === 'guardian' ? b.op.submitGuardian(ctx, { chainId: 143, prepareId: 'p' } as never) : b.op.submitRemoteGuardianFor(ctx, { signature: SIG }))
      return { ...b, disk, asked, submit, inside, mark: () => b.acc.oneAuth!.remote!.guardian }
    }
    const mark = { held: false, at: expect.any(String), address: REMOTE }
    for (const way of ['guardian', 'guardian/remote'] as const) {
      for (const [name, answer, stays] of answers) {
        const w = at(way, answer)
        // At work from before the file: its money moves.
        expect([way, name, w.inside.remoteGuardianFresh(w.acc)]).toEqual([way, name, true])
        await w.submit()
        expect([way, name, w.asked.length]).toEqual([way, name, 1])
        expect([way, name, w.asked[0], w.disk.mark, w.mark()]).toEqual([way, name, mark, stays ? mark : 'no mark', stays ? mark : undefined])
        // Also once the file is taken off at home.
        delete w.acc.guardian
        expect([way, name, w.inside.remoteGuardianFresh(w.acc)]).toEqual([way, name, !stays])
      }
      // Not on disk: nothing is asked there, and the next try writes it.
      const full = at(way, answers[0]![1])
      full.disk.full = true
      expect([way, await full.submit(), full.asked, full.mark()]).toEqual([way, 'GUARDIAN_READ_UNAVAILABLE', [], undefined])
      full.disk.full = false
      expect([way, await full.submit(), full.asked]).toEqual([way, 'OK', [mark]])
      // One that is there is of what was read: a refusal takes nothing off.
      const had = at(way, answers.at(-1)![1])
      had.acc.oneAuth!.remote!.guardian = { held: true, at: 'x', address: REMOTE as Hex }
      expect([way, await had.submit(), had.mark()]).toEqual([way, 'GUARDIAN_STALE', { held: true, at: 'x', address: REMOTE }])
      // A pass wrote the record of that Safe anew meanwhile, with the mark in it; or read the Safe.
      for (const read of [false, true]) {
        const w = at(way, () => {
          const r = w.acc.oneAuth!.remote!
          w.acc.oneAuth = { ...w.acc.oneAuth, remote: { ...r, ...(read ? { guardian: { held: true, at: 'y', address: REMOTE as Hex } } : {}) } }
          return answers.at(-1)![1]()
        })
        await w.submit()
        expect([way, read, w.mark()]).toEqual([way, read, read ? { held: true, at: 'y', address: REMOTE } : undefined])
      }
    }
    // Refused here by the read of the home, before anything left.
    const guard = at('guardian/remote', () => Promise.reject(new HttpError(503, 'GUARDIAN_READ_UNAVAILABLE', 'x')))
    expect([await guard.submit(), guard.mark()]).toEqual(['GUARDIAN_READ_UNAVAILABLE', undefined])
    // The Safe an owner change goes to is another one, and with not every Safe recovered it goes by the file of the creation alone.
    const moved = at('guardian/remote', answers[0]![1])
    moved.inside.remoteGuardianContext = async () => ({ ctx: { ...rctx, address: STRANGER }, peer: { remoteGuardian: async () => answers[0]![1]() } })
    expect([await moved.submit(), moved.mark()]).toEqual(['OK', undefined])
    const off = at('guardian/remote', answers[0]![1], { every: false })
    expect([await off.submit(), off.mark(), off.disk.mark]).toEqual(['OK', undefined, 'nothing written'])
  })

  test('a file taken off outside Mamoru stops counting as the home\'s, but not from a read right after it was set', () => {
    const none = { state: 'deployed', moduleEnabled: false, guardians: [], nonce: '9' }
    const left = (over: Partial<AccountState>, every = true) => {
      const { i, acc } = base({ acc: over, every })
      i.recordGuardian(acc, none)
      return acc.guardian
    }
    const old = { address: FILE, at: '2026-01-01T00:00:00.000Z' }
    const ago = (ms: number) => new Date(Date.now() - ms).toISOString()
    // From the first read that misses it, however long it was there: that one can be of a node that is behind.
    expect(left({ guardian: old })).toEqual({ ...old, gone: expect.any(String) })
    expect(left({ guardian: { ...old, gone: ago(9 * 60_000) } })).toEqual({ ...old, gone: expect.any(String) })
    expect(left({ guardian: { ...old, gone: ago(11 * 60_000) } })).toBeUndefined()
    expect(left({ guardian: old }, false)).toEqual(old)
    // Until every Safe is recovered it stays for good, so since when is not kept: it would count from then the day they all are.
    expect(left({ guardian: { ...old, proof: { kind: 'file', nonce: '3' } } }, false)).toEqual(old)
    const since0 = { ...old, gone: ago(11 * 60_000) }
    expect(left({ guardian: since0 }, false)).toEqual(since0)
    // The time is of the first one, and a read that shows it there ends it.
    const { i, acc } = base({ acc: { guardian: { ...old, proof: { kind: 'file', nonce: '3' } } } })
    i.recordGuardian(acc, none)
    const since = acc.guardian!.gone
    expect(acc.guardian).toEqual({ ...old, gone: expect.any(String) })
    const spy = spyOn(Date, 'now').mockImplementation(() => Date.parse(since!) + 60_000)
    i.recordGuardian(acc, none)
    spy.mockRestore()
    expect(acc.guardian!.gone).toBe(since!)
    expect([i.recordGuardian(acc, { ...none, moduleEnabled: true, guardians: [FILE] }), acc.guardian]).toEqual([true, old])
  })

  test('RC-14: what a read of the home misses is noted as gone by then: what the home had, and nothing that is elsewhere or was only sent', () => {
    const listed = (o: object) => [{ address: STRANGER, chainId: 8453, safe: HOME, ...o }]
    const cases: [string, Partial<AccountState>, string[], nonce?: bigint][] = [
      ['nothing on record', {}, []],
      ['the one on record', { guardian: on }, [FILE]],
      ['one whose set-up is on its way', { guardian: { ...on, pending: { nonce: '9' } } }, []],
      ['the team', { teamGuardians: [TEAM.toLowerCase()] }, [TEAM]],
      ['one of the list', { filesHad: listed({}) }, [STRANGER]],
      ['one that the list says is gone', { filesHad: listed({ gone: true }) }, []],
      ['one that was only sent', { filesHad: listed({ sent: '4' }) }, []],
      ['one of another Safe', { filesHad: listed({ chainId: 1 }) }, []],
      ['the file of the creation', { ctx: { ...ctx, guardian: FILE } }, [FILE]],
      ['one that is known to have left', { ctx: { ...ctx, guardian: FILE }, creationFileLeft: true }, []],
      ['a home that did nothing yet', { guardian: on }, [], 0n],
      // The operator on Monad: what its Safe has is no home's.
      ['a Safe that follows a home', { ctx: rctx, guardian: on }, []],
    ]
    for (const [name, acc, want, nonce] of cases) {
      const w = base({ acc })
      expect([name, w.i.noteMissing(w.acc, [], nonce ?? 5n), w.acc.guardiansLeft]).toEqual([name, want.length > 0, want.length ? want.map((address) => ({ address, nonce: '4' })) : undefined])
    }
    // Those that are there are not; each one that goes has its own, and a later read raises it and never lowers it.
    const w = base({ acc: { guardian: on, teamGuardians: [TEAM.toLowerCase()] } })
    expect([w.i.noteMissing(w.acc, [FILE, TEAM], 5n), w.acc.guardiansLeft]).toEqual([false, undefined])
    w.i.noteMissing(w.acc, [FILE], 5n)
    w.acc.teamGuardians = undefined
    for (const [nonce, file, changed] of [[7n, '6', true], [6n, '6', false], [7n, '6', false], [8n, '7', true]] as const)
      expect([nonce, w.i.noteMissing(w.acc, [], nonce), w.acc.guardiansLeft]).toEqual([nonce, changed, [{ address: TEAM, nonce: '4' }, { address: FILE, nonce: file }]])
    // The nonce of a doubt goes with it when an older read of one node ends it.
    const old = base({ acc: { ctx: { ...ctx, guardian: FILE }, creationFileUnsure: { nonce: '8' } } })
    old.i.recordGuardian(old.acc, { state: 'deployed', moduleEnabled: true, guardians: [], nonce: '5' })
    expect([old.acc.creationFileLeft, old.acc.creationFileUnsure, old.acc.guardiansLeft]).toEqual([true, undefined, [{ address: FILE, nonce: '8' }]])
  })

  test('RC-14: with a doubt about the file of the creation, a read of the home that is not past it says nothing of what that holds', () => {
    const w = base({ acc: { ctx: { ...ctx, guardian: FILE }, creationFileUnsure: { nonce: '5' } } })
    const read = (nonce: bigint) => ({ kind: 'safe', guardians: [FILE], moduleEnabled: true, module: RECOVERY_MODULE, recoveryModulesOn: [RECOVERY_MODULE], guardianThreshold: 1n, requests: [], nonce })
    expect([w.i.homeKnown(w.acc, read(5n)), w.i.homeKnown(w.acc, read(6n)), w.acc.creationFileUnsure]).toEqual(['not-read', read(6n), undefined])
  })

  test('RC-13: of two approvals for the Safe on Monad one is out at a time, by either way: what is refused takes off no mark that another one needs', async () => {
    const stale = () => Promise.reject(new RemotePeerError(409, 'GUARDIAN_STALE', 'approve again'))
    for (const second of ['guardian', 'guardian/remote'] as const)
      for (const first of ['guardian', 'guardian/remote'] as const) {
        const b = base({ home: [FILE], acc: { guardian: { ...on, proof: { kind: 'file', nonce: '0' } }, oneAuth: remote() } })
        let open!: () => void
        const out = new Promise<void>((r) => (open = r))
        const asked: string[] = []
        const ask = async () => {
          asked.push('')
          if (asked.length > 1) return stale()
          await out
          return { chainId: 143, safe: REMOTE, state: 'done' }
        }
        const inside = b.op as unknown as { cfg: OperatorConfig; v4RemoteToRead: () => AccountContext; remoteGuardianContext: () => Promise<unknown> }
        inside.v4RemoteToRead = () => rctx
        inside.cfg.remotePeers = { 143: { guardian: ask } } as unknown as OperatorConfig['remotePeers']
        inside.remoteGuardianContext = async () => ({ ctx: rctx, peer: { remoteGuardian: ask } })
        const send = (way: string) => code(way === 'guardian' ? b.op.submitGuardian(ctx, { chainId: 143, prepareId: 'p' } as never) : b.op.submitRemoteGuardianFor(ctx, { signature: SIG }))
        const one = send(first)
        while (!asked.length) await Bun.sleep(1)
        expect([first, second, await send(second), asked.length]).toEqual([first, second, 'GUARDIAN_BUSY', 1])
        open()
        // It landed, and what comes after it is refused there: the money waits.
        expect([first, second, await one, await send(second), asked.length, b.acc.oneAuth!.remote!.guardian]).toEqual([first, second, 'OK', 'GUARDIAN_STALE', 2, { held: false, at: expect.any(String), address: REMOTE }])
        expect([first, second, !!b.op.ownerSetLock('k')]).toEqual([first, second, true])
      }
    // With not every Safe recovered there is no mark, and nothing waits for another.
    const today = base({ every: false, acc: { oneAuth: remote() } })
    ;(today.op as unknown as { remoteGuardianContext: () => Promise<unknown> }).remoteGuardianContext = async () => ({ ctx: rctx, peer: { remoteGuardian: async () => ({}) } })
    expect([!!today.op.ownerSetLock('k'), await code(today.op.submitRemoteGuardianFor(ctx, { signature: SIG }))]).toEqual([true, 'OK'])
  })
})

// RC-14, RCS-29: whoever asks for it, the request goes through RemotePeer.
describe('before a Safe is made on Monad, two providers say what the home holds', () => {
  const made: AccountContext = { ...ctx, address: counterfactualAddress(accountSetup([SIGNER], 7n, webAuthnSigner(live.x, live.y), baseRegistry, [], FILE)), guardian: FILE }
  const madeSpec = { ...spec, home: getAddress(made.address) as Address }
  const there: AccountContext = { ...made, accountKey: 'k@143', chainId: 143, address: v4RemoteFromSpec(made, madeSpec, monadRegistry, 8453).address, remote: madeSpec }
  /** Both operators and the client between them, as boot joins them. `created`: the file came with the account; else it was set later. */
  function pair(o: { home?: Address[]; every?: boolean; created?: boolean; none?: boolean } = {}) {
    const [mine, at] = o.created === false || o.none ? [ctx, rctx] : [made, there]
    const remoteSafe = getAddress(at.address) as Address
    const home = world(safeWith(o.home ?? [FILE], { safe: getAddress(mine.address) as Address, teams, codeOf: (a) => (a === FILE || a === STRANGER ? '0x' : recoveryModuleCode(a)) }))
    home.clock.now = Date.now()
    const remote = world(safeWith(undefined, { safe: remoteSafe, chainId: 143, teams, codeOf: bare(remoteSafe) }))
    const every = o.every === false ? { recoversEverySafe: false } : {}
    let reads = 0
    const provider = (operator: string) => ({ operator, client: { ...home.client, getBlock: (a: object) => (reads++, home.client.getBlock(a as never)) } as unknown as typeof home.client })
    const witnesses = [provider('one'), provider('two')]
    const m = side(143, remote, { chainWrites: [143], recoveryWitnesses: 'none', oneAuth: oneAuthV4Deployment(monadRegistry)!, homeClient: home.client, ...every }, { remoteKeys: { k: KEY } })
    const b = side(8453, home, { recoveryWitnesses: witnesses, ...every })
    const saves = { n: 0 }
    ;(b.op as unknown as { store: { save: () => void } }).store.save = () => void saves.n++
    const acc = record(mine, o.created === false ? { guardian: { address: FILE, at: '', proof: { kind: 'file', nonce: '0' } } } : {})
    b.accounts.k = acc
    ;(b.op as unknown as { onV4: () => boolean }).onV4 = () => true
    const asked: [string, unknown][] = []
    let runs = false
    /** What waits on the way there, and on the way back, by route. */
    const slow: { there: Record<string, Promise<void>>; back: Record<string, Promise<void>> } = { there: {}, back: {} }
    const peer = new RemotePeer(143, 'http://127.0.0.1:1', 's', async (url, init) => {
      const [route, body] = [new URL(url).pathname.split('/').slice(4).join('/'), JSON.parse(init.body as string)]
      const c = JSON.parse(Buffer.from((init.headers as Record<string, string>)['x-mamoru-account']!, 'base64url').toString()) as AccountContext
      asked.push([route, body])
      const call = { provision: () => (runs ? { state: 'active', address: remoteSafe, guardian: 'held', guardians: [FILE] } : m.op.provision(c, body)), 'remote-guardian/prepare': () => m.op.prepareRemoteGuardianHere(c, body), 'remote-guardian': () => m.op.submitRemoteGuardianHere(c, body), 'remote-key': () => ({ sessionKey: SESSION }) }[route]!
      // Only the request that finds it there waits.
      const wait = async (on: Record<string, Promise<void>>) => {
        const held = on[route!]
        delete on[route!]
        await held
      }
      await wait(slow.there)
      const answer = await (async (): Promise<unknown> => call())().then(
        (r) => Response.json(r),
        (e) => (e instanceof HttpError ? Response.json({ code: e.code, error: e.message }, { status: e.status }) : Response.json({ code: 'OPERATOR_ERROR' }, { status: 500 })),
      )
      await wait(slow.back)
      return answer
    })
    peer.guard = (k, c, step) => b.op.remoteMayStart(k, c, step)
    ;(b.op as unknown as { remoteGuardianContext: () => Promise<unknown> }).remoteGuardianContext = async () => ({ ctx: at, peer })
    const read = async (p: () => Promise<unknown>) => ((reads = 0), [await p().then((r) => (r as { code?: string }).code ?? (r as { state?: string }).state ?? 'OK', (e) => (e instanceof HttpError ? e.code : String(e))), reads] as [string, number])
    return { b, m, acc, peer, home, witnesses, asked, slow, saves, read, run: () => (runs = true), at, remoteSafe, sign: () => b.op.submitRemoteGuardianFor(acc.ctx, { signature: SIG }), prepare: () => b.op.prepareRemoteGuardianFor(acc.ctx) }
  }
  const gone = (w: ReturnType<typeof pair>) => void Object.assign(w.home.chain.held.get(RECOVERY_MODULE)!, { guardians: [], threshold: 0n })

  test('the file is there: read before the passkey signs and before one can be made, and not while asking makes none', async () => {
    for (const o of [{ every: false }, {}, { created: false }]) {
      const w = pair(o)
      const provision = () => w.peer.provision(w.at)
      expect([o, await w.read(provision)]).toEqual([o, ['REMOTE_GUARDIAN_UNSIGNED', 2]])
      // It waits for its owner: asked again at every pass, and it makes none.
      expect([o, await w.read(provision)]).toEqual([o, ['REMOTE_GUARDIAN_UNSIGNED', 0]])
      expect([o, await w.read(w.prepare)]).toEqual([o, ['OK', 2]])
      expect([o, await w.read(w.sign)]).toEqual([o, ['OK', 2]])
      // Signed: from here a request can make it.
      const [, reads] = await w.read(provision)
      expect([o, reads, w.m.sent.length]).toEqual([o, 2, 1])
      w.run()
      let says: unknown
      expect((await w.read(async () => (says = await provision())))[1]).toBe(2)
      expect(says).toEqual({ state: 'active', address: w.remoteSafe, guardian: 'held', guardians: [FILE] })
      expect(await w.read(provision)).toEqual(['active', 0])
      // What the home holds goes with each request it was read for: before every Safe is recovered, with the one that can make it.
      const [home, named] = [{ home: [FILE] }, o.every === false ? {} : { home: [FILE] }]
      expect(w.asked).toEqual([['provision', home], ['provision', {}], ['remote-guardian/prepare', named], ['remote-guardian', { signature: SIG, ...named }], ['provision', home], ['provision', home], ['provision', {}]])
    }
  })

  test('an answer that it waits for its owner, from before a signature that crossed it, does not count: the next request can make it, and the home is read', async () => {
    const gate = () => {
      let open!: () => void
      return { shut: new Promise<void>((r) => (open = r)), open: () => open() }
    }
    for (const every of [true, false])
      for (const crossed of ['signed while the answer comes back', 'asked while the signature is on its way', 'asked while the signature comes back'] as const) {
        const w = pair({ every })
        const g = gate()
        const provision = () => w.peer.provision(w.at)
        if (crossed === 'signed while the answer comes back') {
          w.slow.back.provision = g.shut
          const old = provision()
          await w.sign()
          g.open()
          expect([every, crossed, await old]).toEqual([every, crossed, { state: 'pending', code: 'REMOTE_GUARDIAN_UNSIGNED' }])
        } else {
          // Its answer, from before the signature got there, is read before that of the signature, or after it.
          const last = gate()
          w.slow.there['remote-guardian'] = g.shut
          const signed = w.sign()
          while (!w.asked.length) await Bun.sleep(1)
          if (crossed === 'asked while the signature comes back') w.slow.back.provision = last.shut
          const old = provision()
          if (crossed === 'asked while the signature is on its way') await old
          else while (w.asked.length < 2) await Bun.sleep(1)
          // It has been answered there by now.
          await Bun.sleep(5)
          g.open()
          await signed
          last.open()
          expect([every, crossed, await old]).toEqual([every, crossed, { state: 'pending', code: 'REMOTE_GUARDIAN_UNSIGNED' }])
        }
        const [, reads] = await w.read(provision)
        expect([every, crossed, reads, w.asked.at(-1), w.m.sent.length]).toEqual([every, crossed, 2, ['provision', { home: [FILE] }], 1])
      }
    // One that left as if nothing could come of it, and got there after the signature: refused there, and asked again as one that can.
    for (const every of [true, false]) {
      const w = pair({ every })
      await w.peer.provision(w.at)
      const g = gate()
      w.slow.there.provision = g.shut
      const asks = w.read(() => w.peer.provision(w.at))
      while (w.asked.length < 2) await Bun.sleep(1)
      await w.sign()
      g.open()
      expect([every, (await asks)[0], w.asked[1], w.m.sent]).toEqual([every, 'REMOTE_HOME_UNCONFIRMED', ['provision', {}], []])
      const [, reads] = await w.read(() => w.peer.provision(w.at))
      expect([every, reads, w.asked.at(-1), w.m.sent.length]).toEqual([every, 2, ['provision', { home: [FILE] }], 1])
    }
  })

  test('once the signature was answered, that it waits for another one counts again: nothing is read at every pass', async () => {
    const w = pair()
    await w.sign()
    w.home.chain.held.get(RECOVERY_MODULE)!.guardians = [FILE, TEAM]
    const provision = () => w.peer.provision(w.at)
    expect([await w.read(provision), await w.read(provision), w.m.sent]).toEqual([['REMOTE_GUARDIAN_UNSIGNED', 2], ['REMOTE_GUARDIAN_UNSIGNED', 0], []])
  })

  test('a kept signature makes nothing for a request that does not say what the home holds, with every Safe recovered or not', async () => {
    for (const every of [true, false])
      for (const [name, body] of [['nothing', undefined], ['no list', { home: FILE }], ['another', { home: [STRANGER] }], ['none', { home: [] }]] as const) {
        const w = pair({ every })
        await w.sign()
        expect([every, name, await code(w.m.op.provision(w.at, body)), w.m.sent]).toEqual([every, name, 'REMOTE_HOME_UNCONFIRMED', []])
        // It is still there for one that does.
        await w.m.op.provision(w.at, { home: [FILE] }).catch(() => {})
        expect([every, name, w.m.sent.length]).toEqual([every, name, 1])
      }
  })

  /** Ready by the word of the home's operator: it is there. */
  const known = (w: ReturnType<typeof pair>, ready = true) => void (w.acc.oneAuth = { remote: { domain: 15, address: w.remoteSafe, sessionKey: STRANGER, ready } } as unknown as AccountState['oneAuth'])

  test('one that is known to be there is asked about with no read of the home, also right after a restart: two providers that do not agree stop nothing', async () => {
    for (const every of [true, false])
      for (const change of [(w: ReturnType<typeof pair>) => void w.witnesses.pop(), gone]) {
        const w = pair({ every })
        known(w)
        change(w)
        w.run()
        let says: unknown
        expect([every, await w.read(async () => (says = await w.peer.provision(w.at)))]).toEqual([every, ['active', 0]])
        expect([every, says, w.asked]).toEqual([every, { state: 'active', address: w.remoteSafe, guardian: 'held', guardians: [FILE] }, [['provision', {}]]])
        expect([every, w.acc.creationFileLeft]).toEqual([every, undefined])
      }
    // On the record alone, or another one of the account: it may not be made yet.
    for (const w of [pair({ every: false }), pair()]) {
      known(w, false)
      w.witnesses.pop()
      expect([(await w.read(() => w.peer.provision(w.at)))[0], w.asked]).toEqual(['GUARDIAN_READ_UNAVAILABLE', []])
      known(w)
      w.acc.oneAuth!.remote!.address = STRANGER as Hex
      expect([(await w.read(() => w.peer.provision(w.at)))[0], w.asked]).toEqual(['GUARDIAN_READ_UNAVAILABLE', []])
    }
  })

  test('with every Safe recovered no node alone makes one without the file: a request that says nothing makes none, and one that can says what the home holds, nothing too', async () => {
    const bareAgain = async (w: ReturnType<typeof pair>) => {
      // The one node of Base that the operator there has is behind: it shows the home as it was before the file.
      const old = world(safeWith([], { safe: getAddress(w.acc.ctx.address) as Address, teams }))
      ;(w.m.op as unknown as { cfg: OperatorConfig }).cfg.homeClient = old.client
      return w.read(() => w.peer.provision(w.at))
    }
    const w = pair({ created: false })
    expect(await w.read(() => w.peer.provision(w.at))).toEqual(['REMOTE_GUARDIAN_UNSIGNED', 2])
    expect([await bareAgain(w), w.asked.at(-1), w.m.sent]).toEqual([['REMOTE_HOME_UNCONFIRMED', 0], ['provision', {}], []])
    // Asked again as one that can make it: the two do not see the same.
    expect([await bareAgain(w), w.asked.at(-1), w.m.sent]).toEqual([['REMOTE_HOME_UNCONFIRMED', 2], ['provision', { home: [FILE] }], []])
    // A home with none on record: read too, and said.
    const none = pair({ none: true, home: [] })
    expect([(await none.read(() => none.peer.provision(none.at)))[1], none.asked, none.m.sent.length]).toEqual([2, [['provision', { home: [] }]], 1])
    // Somebody put one there outside Mamoru: no bare one is made.
    const found = pair({ none: true, home: [STRANGER] })
    expect([await found.read(() => found.peer.provision(found.at)), found.asked, found.m.sent]).toEqual([['REMOTE_GUARDIAN_UNSIGNED', 2], [['provision', { home: [STRANGER] }]], []])
  })

  test('with nobody to say whether one may be there, nothing is asked', async () => {
    const w = pair()
    w.peer.guard = null
    for (const go of [() => w.peer.provision(w.at), () => w.peer.key(made), () => w.peer.remoteGuardian(w.at, 'prepare'), () => w.peer.remoteGuardian(w.at, 'submit')]) expect(await go().then(() => 'asked', (e: RemotePeerError) => [e.status, e.code] as unknown)).toEqual([503, 'REMOTE_UNGUARDED'])
    expect(w.asked).toEqual([])
    // The kind of request gets to the one who reads the home.
    expect(readFileSync(new URL('../src/boot.ts', import.meta.url), 'utf8')).toContain('peer.guard = (accountKey, ctx, step) => operator.remoteMayStart(accountKey, ctx, step)')
  })

  test('a file taken off outside Mamoru, which left no mark: nothing is signed or made with it, and the mark is on disk', async () => {
    for (const door of ['prepare', 'sign', 'provision'] as const) {
      const w = pair({ every: false })
      await w.sign()
      w.asked.length = 0
      gone(w)
      const go = () => (door === 'provision' ? w.peer.provision(w.at) : w[door]())
      expect([door, (await w.read(go))[0]]).toEqual([door, 'REMOTE_GUARDIAN_NOT_OFFERED'])
      expect([door, w.acc.creationFileLeft, w.saves.n > 0, w.asked, w.m.sent]).toEqual([door, true, true, [], []])
      expect([door, w.acc.guardiansLeft]).toEqual([door, [{ address: FILE, nonce: String(w.home.chain.nonce - 1n) }]])
      // Known now: not read again, and no key is asked for one.
      expect([door, await w.read(go), await w.read(() => w.peer.key(made)), w.asked]).toEqual([door, ['REMOTE_GUARDIAN_NOT_OFFERED', 0], ['REMOTE_GUARDIAN_NOT_OFFERED', 0], []])
    }
    // Its module off is the same: the file can do nothing there, and in a new Safe it could.
    const off = pair({ every: false })
    off.home.chain.modules = []
    expect([(await off.read(off.prepare))[0], off.acc.creationFileLeft]).toEqual(['REMOTE_GUARDIAN_NOT_OFFERED', true])
    // The person is told that there is none to sign for, and not of Safes and providers.
    expect(await off.prepare().then(() => '', (e: Error) => e.message)).toBe('your account has no Safe on another network that takes the recovery file now')
  })

  test('that it left is for good: a second recovery module at home is no doubt any more, and nothing is written', async () => {
    const w = pair()
    known(w, false)
    w.acc.creationFileLeft = true
    w.home.chain.modules = [...w.home.chain.modules, LONG]
    gone(w)
    expect([await w.read(() => w.peer.provision(w.at)), w.acc.creationFileUnsure, w.acc.creationFileLeft, w.saves.n]).toEqual([['GUARDIAN_BLOCKED', 2], undefined, true, 0])
  })

  test('an account that was created without a file has none that left', async () => {
    const w = pair({ created: false, home: [TEAM] })
    delete w.acc.guardian
    w.acc.teamGuardians = [TEAM]
    await w.peer.provision(w.at)
    expect([w.asked, w.acc.creationFileLeft]).toEqual([[['provision', { home: [TEAM] }]], undefined])
  })

  test('with every Safe recovered one is made with what the home holds now, which that file is not', async () => {
    const w = pair()
    await w.sign()
    gone(w)
    await w.peer.provision(w.at)
    expect([w.acc.creationFileLeft, w.asked.at(-1), w.m.sent.length]).toEqual([true, ['provision', { home: [] }], 1])
    // The signature with the file was not used: the bare Safe is what was sent. It is good for nothing any more, and is not kept.
    expect(w.m.state.remoteGuardianSigs).toEqual({})
  })

  test('RC-14: what the passkey signed goes once two providers say that the home holds something else, before anything is made', async () => {
    const [others, [key]] = [{ [STRANGER.toLowerCase()]: { guardian: STRANGER } }, [there.address.toLowerCase()]]
    const after = async (home: Address[], ask: (w: ReturnType<typeof pair>) => Promise<unknown>, disk: 'ok' | 'full' = 'ok') => {
      const w = pair()
      await w.sign()
      const mine = w.m.state.remoteGuardianSigs![key!]!
      w.m.state.remoteGuardianSigs = { [key!]: mine, ...others }
      w.home.chain.held.get(RECOVERY_MODULE)!.guardians = home
      const saved: unknown[] = []
      ;(w.m.op as unknown as { store: { save: () => void } }).store.save = () => {
        if (disk === 'full') throw new Error('ENOSPC')
        saved.push([w.m.sent.length, Object.keys(w.m.state.remoteGuardianSigs!)])
      }
      await ask(w).catch(() => {})
      return [Object.keys(w.m.state.remoteGuardianSigs!).includes(key!) ? 'kept' : 'gone', saved[0] ?? null, w.m.sent.length]
    }
    const provision = (w: ReturnType<typeof pair>) => w.peer.provision(w.at)
    // Another one took its place: the owner signs for that one, and nothing is made until then.
    expect(await after([STRANGER], provision)).toEqual(['gone', [0, [STRANGER.toLowerCase()]], 0])
    expect(await after([FILE, TEAM], provision)).toEqual(['gone', [0, [STRANGER.toLowerCase()]], 0])
    expect((await after([STRANGER], provision, 'full')).slice(1)).toEqual([null, 0])
    // Still the home's, it is what makes the Safe. On the word of one node, or not read at all, it stays.
    expect((await after([FILE], provision))[0]).toBe('kept')
    expect((await after([STRANGER], (w) => w.m.op.provision(there)))[0]).toBe('kept')
    expect((await after([FILE], (w) => w.m.op.provision(there, { home: [STRANGER] })))[0]).toBe('kept')
  })

  test('two recovery modules on at home: what the second one holds is on no read, so nothing is signed or made, and the file is not said to have left', async () => {
    for (const every of [true, false]) {
      const w = pair({ every })
      w.home.chain.modules = [...w.home.chain.modules, LONG]
      w.home.chain.held.set(LONG, { ...holding, guardians: [FILE] } as never)
      gone(w)
      for (const go of [w.prepare, w.sign, () => w.peer.provision(w.at)]) expect([every, (await w.read(go))[0]]).toEqual([every, every ? 'GUARDIAN_BLOCKED' : 'REMOTE_GUARDIAN_NOT_OFFERED'])
      expect([every, w.asked, w.acc.creationFileLeft, w.acc.creationFileUnsure]).toEqual([every, [], undefined, { nonce: '3' }])
    }
  })

  test('that doubt ends here too: each of them reads the home again, and goes on once a later read shows the file there', async () => {
    for (const door of ['prepare', 'sign', 'provision'] as const) {
      const w = pair({ every: false })
      if (door === 'provision') await w.sign()
      w.asked.length = 0
      const go = () => (door === 'provision' ? w.peer.provision(w.at) : w[door]())
      const on = w.home.chain.modules
      const file = { ...w.home.chain.held.get(RECOVERY_MODULE)! }
      w.home.chain.modules = [...on, LONG]
      gone(w)
      expect([door, (await w.read(go))[0], w.asked]).toEqual([door, 'REMOTE_GUARDIAN_NOT_OFFERED', []])
      // The same block again: nothing changed.
      expect([door, await w.read(go), w.asked]).toEqual([door, ['REMOTE_GUARDIAN_NOT_OFFERED', 2], []])
      w.home.chain.modules = on
      Object.assign(w.home.chain.held.get(RECOVERY_MODULE)!, file)
      w.home.chain.nonce += 1n
      expect([door, (await w.read(go))[1], w.asked.length, w.acc.creationFileUnsure]).toEqual([door, 2, 1, undefined])
    }
  })

  test('an account of today is not held for good by a doubt: whatever is asked for it reads the home, and goes on from when that is past it', async () => {
    const { home: _, homeDomain: __, ...plainSpec } = spec
    const may = (w: ReturnType<typeof pair>, step: 'ask' | 'key' | 'create' | 'move', at = w.at) => w.b.op.remoteMayStart('k', at, step).then(() => ({}))
    const doors: [string, (w: ReturnType<typeof pair>) => Promise<unknown>, string][] = [
      // It waits for its owner, by the last answer there: at every pass, and nothing else asks for it.
      ['ask', (w) => w.peer.provision(w.at), 'REMOTE_GUARDIAN_UNSIGNED'],
      ['key', (w) => w.peer.key(w.acc.ctx), 'OK'],
      ['sign', (w) => w.sign(), 'OK'],
      ['create', (w) => may(w, 'create'), 'OK'],
      ['move', (w) => may(w, 'move'), 'OK'],
    ]
    for (const [door, go, then] of doors) {
      const w = pair({ every: false })
      if (door === 'ask') await w.peer.provision(w.at)
      w.asked.length = 0
      const nonce = w.home.chain.nonce
      w.acc.creationFileUnsure = { nonce: String(nonce) }
      // No read is later than the doubt: that is said, and it is not that there is none for the account.
      expect([door, await w.read(() => go(w)), w.asked, w.acc.creationFileUnsure]).toEqual([door, ['GUARDIAN_READ_UNAVAILABLE', 2], [], { nonce: String(nonce) }])
      // Something else spent that nonce, and the file is there.
      w.home.chain.nonce = nonce + 1n
      expect([door, await w.read(() => go(w)), w.acc.creationFileUnsure, w.acc.creationFileLeft]).toEqual([door, [then, 2], undefined, undefined])
      if (door === 'ask' || door === 'key') expect([door, (await w.read(() => go(w)))[1]]).toEqual([door, 0])
    }
    // It ended with the file gone: refused, and no more is read for it.
    for (const [door, go] of doors) {
      const w = pair({ every: false })
      if (door === 'ask') await w.peer.provision(w.at)
      w.asked.length = 0
      w.acc.creationFileUnsure = { nonce: String(w.home.chain.nonce) }
      gone(w)
      w.home.chain.nonce += 1n
      expect([door, await w.read(() => go(w)), await w.read(() => go(w)), w.asked, w.acc.creationFileLeft]).toEqual([door, ['REMOTE_GUARDIAN_NOT_OFFERED', 2], ['REMOTE_GUARDIAN_NOT_OFFERED', 0], [], true])
      // An older read shows it there again, and two agree on it: that is from before.
      w.home.chain.held.get(RECOVERY_MODULE)!.guardians = [FILE]
      w.home.chain.nonce -= 1n
      w.acc.creationFileLeft = undefined
      expect([door, w.acc.guardiansLeft, (await w.read(() => may(w, 'create')))[0]]).toEqual([door, [{ address: FILE, nonce: String(w.home.chain.nonce) }], 'GUARDIAN_READ_UNAVAILABLE'])
    }
    // The money of one that is there never stopped for it, and nothing is read.
    const there = pair({ every: false })
    known(there)
    there.acc.creationFileUnsure = { nonce: '99' }
    there.run()
    for (const step of ['ask', 'key', 'create', 'move'] as const) expect([step, await there.read(() => may(there, step))]).toEqual([step, ['OK', 0]])
    expect((await there.read(() => there.peer.provision(there.at)))[0]).toBe('active')
    // One of the account's own there (design C) is refused as before, once the doubt ended.
    const own = pair({ every: false })
    own.acc.creationFileUnsure = { nonce: '0' }
    own.home.chain.nonce = 4n
    expect((await own.read(() => may(own, 'move', { ...own.at, remote: { ...plainSpec, policyId: 'monad-wmon-usdc-v6' } } as never)))[0]).toBe('REMOTE_GUARDIAN_NOT_OFFERED')
  })

  test('while it is not known whether that file left the home, it goes on no Safe that is there, by a read that may be from before', async () => {
    for (const door of ['prepare', 'sign', 'provision'] as const) {
      const w = pair()
      known(w, door !== 'provision')
      w.acc.creationFileUnsure = { nonce: String(w.home.chain.nonce) }
      const go = () => (door === 'provision' ? w.peer.provision(w.at) : w[door]())
      expect([door, (await w.read(go))[0], w.asked, w.acc.creationFileUnsure]).toEqual([door, 'GUARDIAN_READ_UNAVAILABLE', [], { nonce: String(w.home.chain.nonce) }])
      // A later one shows it there.
      w.home.chain.nonce += 1n
      expect([door, await w.read(go), w.asked.length, !!w.acc.creationFileUnsure]).toEqual([door, [door === 'provision' ? 'REMOTE_GUARDIAN_UNSIGNED' : 'OK', 2], 1, false])
    }
  })

  test('a doubt that ends says nothing of a Safe that would not take the file: it is refused as before', async () => {
    // One of the account's own there (design C) is made with none.
    const { home: _, homeDomain: __, ...plainSpec } = spec
    for (const every of [true, false]) {
      const w = pair({ every })
      w.acc.creationFileUnsure = { nonce: '0' }
      w.home.chain.nonce = 4n
      const own = { ...w.at, remote: { ...plainSpec, policyId: 'monad-wmon-usdc-v6' } } as never
      expect([every, await w.read(() => w.b.op.remoteMayStart('k', own, 'create')), !!w.acc.creationFileUnsure]).toEqual([every, ['REMOTE_GUARDIAN_NOT_OFFERED', 2], false])
    }
  })

  test('a doubt beside the mark that it left is none: the home is read as it is', async () => {
    for (const door of ['prepare', 'provision'] as const) {
      const w = pair({ home: [TEAM] })
      Object.assign(w.acc, { creationFileLeft: true, creationFileUnsure: { nonce: String(w.home.chain.nonce) } })
      expect([door, (await w.read(() => (door === 'provision' ? w.peer.provision(w.at) : w[door]())))[0], w.asked.length]).toEqual([door, door === 'provision' ? 'REMOTE_GUARDIAN_UNSIGNED' : 'OK', 1])
      // While not every Safe is recovered the mark alone refuses, and nothing is read for it.
      const today = pair({ every: false })
      Object.assign(today.acc, { creationFileLeft: true, creationFileUnsure: { nonce: '0' } })
      expect([door, await today.read(() => (door === 'provision' ? today.peer.provision(today.at) : today[door]())), today.asked]).toEqual([door, ['REMOTE_GUARDIAN_NOT_OFFERED', 0], []])
    }
  })

  test('a home with less than its record is not read: no Safe is made by it', async () => {
    const w = pair({ created: false })
    await w.sign()
    w.asked.length = 0
    gone(w)
    expect([(await w.read(() => w.peer.provision(w.at)))[0], w.asked, w.m.sent]).toEqual(['GUARDIAN_READ_UNAVAILABLE', [], []])
  })

  test('a Safe that is there keeps what it has: with every Safe not recovered yet, the passkey does not put on it a file that left the home', async () => {
    const w = pair({ every: false })
    w.acc.oneAuth = { remote: { domain: 15, address: w.remoteSafe, sessionKey: STRANGER, ready: true } } as unknown as AccountState['oneAuth']
    gone(w)
    for (const go of [w.prepare, w.sign]) expect([(await w.read(go))[0], w.asked]).toEqual(['REMOTE_GUARDIAN_NOT_OFFERED', []])
    expect(w.acc.creationFileLeft).toBe(true)
    // It is asked on for the rest: nothing is made with that file.
    expect([(await w.read(() => w.peer.provision(w.at)))[0], w.asked]).toEqual(['REMOTE_GUARDIAN_UNSIGNED', [['provision', {}]]])
  })

  test('two providers that do not say the same, or one: 503, nothing is asked there and nothing is marked', async () => {
    for (const o of [{ every: false }, {}]) {
      for (const change of [(w: ReturnType<typeof pair>) => void w.witnesses.pop(), (w: ReturnType<typeof pair>) => void (w.witnesses[1]!.client = { ...w.home.client, readContract: async (a: { functionName: string }) => (a.functionName === 'getGuardians' ? [] : w.home.client.readContract(a as never)) } as never)]) {
        const w = pair(o)
        change(w)
        for (const go of [w.prepare, w.sign, () => w.peer.provision(w.at)]) expect((await w.read(go))[0]).toBe('GUARDIAN_READ_UNAVAILABLE')
        expect([w.asked, w.acc.creationFileLeft]).toEqual([[], undefined])
      }
    }
    // A home that is not there: a V4 home exists, so they are behind.
    const none = pair()
    for (const x of none.witnesses) x.client = { ...x.client, getCode: async () => undefined } as never
    expect([(await none.read(none.prepare))[0], none.acc.creationFileLeft]).toEqual(['GUARDIAN_READ_UNAVAILABLE', undefined])
  })

  test('the passkey signs only for a file that was shown to be the account\'s, and for all that the home holds', async () => {
    const found = pair({ home: [FILE, STRANGER] })
    expect([(await found.read(found.prepare))[0], found.asked]).toEqual(['GUARDIAN_BLOCKED', []])
    const team = pair({ home: [FILE, TEAM] })
    ;(team.b.op as unknown as { cfg: { opsFlags: () => unknown } }).cfg.opsFlags = () => ({ ...flags.opsFlags(), team_guardian: false })
    expect([(await team.read(team.prepare))[0], team.asked]).toEqual(['GUARDIAN_STALE', []])
  })

  test('for an account with no file the home is read only where every Safe is recovered, and never for the session key; an answer that settles nothing is asked with a read again', async () => {
    // Whether or not its remote was to hold some.
    for (const [every, reads, says] of [[true, 2, { home: [] }], [false, 0, {}]] as const)
      for (const marked of [false, true]) {
        const plain = pair({ none: true, every })
        gone(plain)
        if (marked) plain.acc.oneAuth = { remote: { domain: 15, address: plain.remoteSafe, sessionKey: SESSION, guardian: { held: false, at: '', address: plain.remoteSafe } } } as unknown as AccountState['oneAuth']
        expect([every, marked, (await plain.read(() => plain.peer.provision(rctx)))[1], plain.asked]).toEqual([every, marked, reads, [['provision', says]]])
        expect([every, await plain.read(() => plain.peer.key(ctx))]).toEqual([every, ['OK', 0]])
      }
    // One of its own there (design C) follows no home: it is made with none, and nothing is said of the home.
    const own = pair({ none: true })
    gone(own)
    const { home: _, homeDomain: __, ...plainSpec } = spec
    expect([await own.b.op.remoteMayStart('k', { ...rctx, remote: { ...plainSpec, policyId: 'monad-wmon-usdc-v6' } } as never, 'create').catch((e: HttpError) => e.code)]).toEqual([null])
    const w = pair({ every: false })
    expect(await w.read(() => w.peer.key(made))).toEqual(['OK', 0])
    await w.peer.provision(w.at)
    // Its operator is out for a moment: whether it could make one is not known any more.
    ;(w.m.op as unknown as { provision: () => Promise<never> }).provision = () => Promise.reject(new HttpError(503, 'CHAIN_UNSUPPORTED', 'x'))
    expect(await w.read(() => w.peer.provision(w.at))).toEqual(['CHAIN_UNSUPPORTED', 0])
    expect(await w.read(() => w.peer.provision(w.at))).toEqual(['CHAIN_UNSUPPORTED', 2])
  })
})
