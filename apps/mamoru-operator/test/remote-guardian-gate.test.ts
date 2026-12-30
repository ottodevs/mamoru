// otto/mamoru#508: the home side of the V4 remote's guardian: which accounts may get a Safe on Monad, the context the
// remote's operator gets, and the bridge rule (nothing goes to a remote that did not hold the guardian at the last read).
import { describe, expect, test } from 'bun:test'
import { getAddress, toHex, type Hex, type PublicClient } from 'viem'
import type { AccountContext, Address } from '@mamoru/domain'
import { address, baseRegistry, monadRegistry } from '@mamoru/registry'
import { oneAuthV4Deployment, ONE_AUTH_V4_REMOTE, POLICIES } from '@mamoru/policy'
import { accountSetup, counterfactualAddress } from '@mamoru/account/recovery'
import { webAuthnSigner } from '@mamoru/account/safe'
import { v4RemoteFromSpec } from '@mamoru/account/remote'
import { privateKeyToAccount } from 'viem/accounts'
import { HttpError } from '../src/operator.ts'
import { PASSKEY_SCALARS, SoftwarePasskey } from '../../../packages/scenarios/webauthn/index.ts'
import { Operator, type OperatorConfig } from '../src/operator.ts'
import { RemotePeer } from '../src/remote-peer.ts'
import type { Relayer } from '../src/relayer.ts'
import type { AccountState, StateStore } from '../src/state.ts'

const SIGNER = address('SafeWebAuthnSharedSigner', baseRegistry)
const passkey = new SoftwarePasskey(PASSKEY_SCALARS.a1)
const FILE = getAddress('0x00000000000000000000000000000000000f11e0') as Address
const SESSION = getAddress('0x00000000000000000000000000000000005e55e5') as Address
const ctx: AccountContext = {
  accountKey: 'k',
  chainId: 8453,
  address: counterfactualAddress(accountSetup([SIGNER], 7n, webAuthnSigner(passkey.x, passkey.y), baseRegistry, [], FILE)),
  owners: [SIGNER],
  saltNonce: '7',
  passkey: { credentialId: 'unit', x: toHex(passkey.x, { size: 32 }), y: toHex(passkey.y, { size: 32 }) },
  guardian: FILE,
}

type Internals = {
  onV4: (acc: AccountState) => boolean
  enginePolicyOf: (acc: AccountState) => unknown
  v4RemoteTarget: (acc: AccountState, sessionKey: Address, capUsd: bigint) => { address: Address; spec: AccountContext['remote'] } | null
  remoteOf: (acc: AccountState) => { remote?: unknown }
  recordRemoteGuardian: (acc: AccountState, remote: Hex, held: boolean) => void
  remoteGuardianCtx: (acc: AccountState, accountKey: string, address: Address, spec: NonNullable<AccountContext['remote']>) => AccountContext
  startLoop: (acc: AccountState) => void
  cfg: OperatorConfig
}

function operator(onV4 = true) {
  const state = { accounts: {} as Record<string, AccountState> }
  const store = { state, save: () => {} } as unknown as StateStore
  const cfg = { chainId: 8453, recoversEverySafe: false, registry: baseRegistry, blockTimeMs: 2_000, live: true, rpcUrl: '', bundlerUrl: '', policy: POLICIES['conservador-live-v2']!, reviewMs: 1, waitBlockMs: 1, maxWaitBlocks: 1 } as OperatorConfig
  const op = new Operator(cfg, {} as PublicClient, { address: SIGNER } as unknown as Relayer, store)
  const acc: AccountState = { accountKey: ctx.accountKey, ctx, trusted: true, active: true, grants: [], revoked: [], managedTokenIds: [], depositsAfter: '0', historyFromBlock: '0', epoch: 0, ops: [], seq: 0 }
  state.accounts[ctx.accountKey] = acc
  const i = op as unknown as Internals
  i.onV4 = () => onV4
  const loops: string[] = []
  i.startLoop = (a) => loops.push(a.accountKey)
  return { op, acc, i, loops }
}

describe('remote guardian, home side (#508)', () => {
  test('per request: the home key and a V4 remote context with the same guardian pass; any other Safe of the account is refused', async () => {
    const v4 = operator(true)
    const spec = { chainId: 143, policyId: 'one-auth-v4-remote', sessionKey: SESSION, validAfter: 0, validUntil: 0, capUsdc: '1', home: ctx.address as Address, homeDomain: 6 }
    const remote = { ...ctx, accountKey: 'k@143', chainId: 143, remote: spec }
    expect(v4.op.guardianBlocksRemote('k', ctx)).toBeNull()
    expect(v4.op.guardianBlocksRemote('k', remote)).toBeNull()
    // No context, a remote context without the guardian or with another, a design-C spec, another account's context.
    expect(v4.op.guardianBlocksRemote('k')).not.toBeNull()
    expect(v4.op.guardianBlocksRemote('k', { ...remote, guardian: undefined })).not.toBeNull()
    expect(v4.op.guardianBlocksRemote('k', { ...remote, guardian: getAddress('0x00000000000000000000000000000000000f11e1') })).not.toBeNull()
    expect(v4.op.guardianBlocksRemote('k', { ...remote, remote: { ...spec, policyId: 'x' } })).not.toBeNull()
    expect(v4.op.guardianBlocksRemote('k', { ...ctx, accountKey: 'other' })).not.toBeNull()
    // A guardian relayed after creation, or an account not on V4: nothing passes.
    v4.acc.guardian = { address: FILE, at: '' }
    expect(v4.op.guardianBlocksRemote('k', remote)).not.toBeNull()
    const c = operator(false)
    expect(c.op.guardianBlocksRemote('k', remote)).not.toBeNull()
    // An account without a guardian is never blocked.
    const plain = operator(true)
    plain.acc.ctx = { ...ctx, guardian: undefined }
    expect(plain.op.guardianBlocksRemote('k')).toBeNull()
    // The peer hands its context to the guard.
    const peer = new RemotePeer(143, 'http://127.0.0.1:1', 's', async () => {
      throw new Error('never asked')
    })
    peer.guard = (k, x, step) => c.op.remoteMayStart(k, x, step)
    await expect(peer.remoteGuardian(remote, 'prepare')).rejects.toThrow('recovery guardian')
    await expect(peer.migrateV4(remote, 'prepare', {})).rejects.toThrow('recovery guardian')
  })

  test('the remote context carries the home guardian', () => {
    const { acc, i } = operator()
    const spec = { chainId: 143, policyId: 'one-auth-v4-remote', sessionKey: SESSION, validAfter: 0, validUntil: 0, capUsdc: '1', home: ctx.address as Address, homeDomain: 6 }
    expect(i.remoteGuardianCtx(acc, 'k@143', SESSION, spec)).toMatchObject({ accountKey: 'k@143', chainId: 143, guardian: FILE, remote: spec, owners: [SIGNER] })
    acc.ctx = { ...ctx, guardian: undefined }
    expect(i.remoteGuardianCtx(acc, 'k@143', SESSION, spec).guardian).toBeUndefined()
  })

  test('the bridge counts the remote ready only while it held the guardian at a recent read, asked at each bridge', async () => {
    const { acc, i, loops } = operator()
    i.cfg.bridgeMonad = { remote: async () => ({ value: 0n, inFlight: 0n, ready: true }) } as unknown as OperatorConfig['bridgeMonad']
    i.enginePolicyOf = () => ({ remoteBuckets: [{ chainId: 143 }], execution: { twapWindowSeconds: 60 } })
    ;(i as unknown as { withReturns: (a: unknown, r: unknown) => unknown }).withReturns = (_a, r) => r
    ;(i as unknown as { idleMinOf: () => undefined }).idleMinOf = () => undefined
    const target = i.v4RemoteTarget(acc, SESSION, 1_000_000_000n)
    expect(target).not.toBeNull()
    acc.oneAuth = { remote: { domain: 15, address: target!.address as Hex, sessionKey: SESSION, ready: true, capUsd: '1000000000', accountKey: 'k@143' } }
    const leg = i.remoteOf(acc).remote as (block: bigint) => Promise<{ ready: boolean }>
    expect(leg).toBeDefined()
    expect((await leg(1n)).ready).toBe(false)
    // A read about another remote (an owner move's new one) is not recorded on this one.
    i.recordRemoteGuardian(acc, SESSION as Hex, true)
    expect((await leg(1n)).ready).toBe(false)
    i.recordRemoteGuardian(acc, target!.address as Hex, true)
    expect((await leg(1n)).ready).toBe(true)
    // A record for another address does not count either.
    acc.oneAuth.remote!.guardian = { ...acc.oneAuth.remote!.guardian!, address: SESSION as Hex }
    expect((await leg(1n)).ready).toBe(false)
    i.recordRemoteGuardian(acc, target!.address as Hex, true)
    expect((await leg(1n)).ready).toBe(true)
    // An old read does not count; neither does one from the future.
    acc.oneAuth.remote!.guardian = { held: true, at: new Date(Date.now() - 16 * 60_000).toISOString(), address: target!.address as Hex }
    expect((await leg(1n)).ready).toBe(false)
    acc.oneAuth.remote!.guardian = { held: true, at: new Date(Date.now() + 10 * 60_000).toISOString(), address: target!.address as Hex }
    expect((await leg(1n)).ready).toBe(false)
    i.recordRemoteGuardian(acc, target!.address as Hex, false)
    expect((await leg(1n)).ready).toBe(false)
    expect(loops).toEqual([])
    // An account without a guardian is not asked.
    acc.ctx = { ...ctx, guardian: undefined }
    expect((await leg(1n)).ready).toBe(true)
  })

  test('the owner move context carries the guardian and the move\'s owners', () => {
    const { acc, i } = operator()
    const spec = { chainId: 143, policyId: 'one-auth-v4-remote', sessionKey: SESSION, validAfter: 0, validUntil: 0, capUsdc: '1', home: ctx.address as Address, homeDomain: 6 }
    const other = getAddress('0x00000000000000000000000000000000000ba0c0') as Address
    expect((i.remoteGuardianCtx as unknown as (...a: unknown[]) => AccountContext)(acc, 'k@143.o1', SESSION, spec, [SIGNER, other])).toMatchObject({ owners: [SIGNER, other], guardian: FILE })
  })
})

describe('remote guardian, remote side refusals (#508)', () => {
  const KEY = '0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d' as const
  const sk = privateKeyToAccount(KEY).address
  const spec = { chainId: 143, policyId: ONE_AUTH_V4_REMOTE, sessionKey: sk, validAfter: 0, validUntil: 0, capUsdc: '1000000000', home: ctx.address as Address, homeDomain: 6 }
  const remote = v4RemoteFromSpec(ctx, spec, monadRegistry, 8453)
  const rctx: AccountContext = { ...ctx, accountKey: 'k@143', chainId: 143, address: remote.address, remote: spec }
  function monad(o: { oneAuth?: boolean; key?: boolean } = {}) {
    const state = { accounts: {} as Record<string, AccountState>, ...(o.key === false ? {} : { remoteKeys: { k: KEY } }) }
    const store = { state, save: () => {} } as unknown as StateStore
    const cfg = { chainId: 143, recoversEverySafe: false, registry: monadRegistry, blockTimeMs: 400, live: true, rpcUrl: '', bundlerUrl: '', policy: POLICIES['conservador-live-v2']!, reviewMs: 1, waitBlockMs: 1, maxWaitBlocks: 1, ...(o.oneAuth === false ? {} : { oneAuth: oneAuthV4Deployment(monadRegistry)! }) } as OperatorConfig
    return new Operator(cfg, { readContract: async () => { throw new Error('no chain here') }, getCode: async () => { throw new Error('no chain here') } } as unknown as PublicClient, { address: SIGNER } as unknown as Relayer, store)
  }
  const code = (p: Promise<unknown>) => p.then(() => 'OK', (e: HttpError) => e.code)

  test('the owner move key and the design-C-era V4 key resolve to the same remote key as provisioning', async () => {
    const { ownerSetRemoteAccountKey, v4RemoteAccountKey } = await import('@mamoru/account/remote')
    for (const accountKey of [ownerSetRemoteAccountKey('k', 143, `0x${'ab'.repeat(32)}`), v4RemoteAccountKey('k', 143)]) {
      expect(await code(monad().prepareRemoteGuardianHere({ ...rctx, accountKey }))).toBe('REMOTE_GUARDIAN_UNREADABLE')
      expect(await code(monad({ key: false }).prepareRemoteGuardianHere({ ...rctx, accountKey }))).toBe('REMOTE_KEY_UNKNOWN')
    }
  })

  test('a session key this operator did not give is refused before any read', async () => {
    expect(await code(monad({ key: false }).prepareRemoteGuardianHere(rctx))).toBe('REMOTE_KEY_UNKNOWN')
    expect(await code(monad({ key: false }).submitRemoteGuardianHere(rctx, { signature: '0x' }))).toBe('REMOTE_KEY_UNKNOWN')
    expect(await code(monad().prepareRemoteGuardianHere({ ...rctx, remote: { ...spec, sessionKey: SESSION } }))).not.toBe('OK')
  })

  test('a guardian context this operator cannot serve (no V4 stack) is refused, never run unguarded', async () => {
    expect(await code(monad({ oneAuth: false }).provision(rctx))).toBe('CHAIN_UNSUPPORTED')
    expect(await code(monad({ oneAuth: false }).prepareRemoteGuardianHere(rctx))).toBe('CHAIN_UNSUPPORTED')
  })

  test('the chain unread: prepare answers it unreadable (nothing signed)', async () => {
    expect(await code(monad().prepareRemoteGuardianHere(rctx))).toBe('REMOTE_GUARDIAN_UNREADABLE')
  })
})
