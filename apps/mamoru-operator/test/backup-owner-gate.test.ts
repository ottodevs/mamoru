import { describe, expect, test } from 'bun:test'
import { getAddress, pad, toHex, zeroAddress, type Hex, type PublicClient } from 'viem'
import { privateKeyToAccount } from 'viem/accounts'
import type { AccountContext, Address } from '@mamoru/domain'
import { address, baseRegistry } from '@mamoru/registry'
import { POLICIES, ONE_AUTH_V4, oneAuthV4Deployment } from '@mamoru/policy'
import { backupOwnerChallenge } from '@mamoru/account/backup-owner'
import { accountSetup, counterfactualAddress } from '@mamoru/account/recovery'
import { webAuthnSigner } from '@mamoru/account/safe'
import { PASSKEY_SCALARS, SoftwarePasskey } from '../../../packages/scenarios/webauthn/index.ts'
import { HttpError, Operator, type OperatorConfig } from '../src/operator.ts'
import type { Relayer } from '../src/relayer.ts'
import type { AccountState, StateStore } from '../src/state.ts'

// otto/mamoru#507: which accounts the operator offers a backup owner to (explicit, fail closed), and the V4 remote
// registration held while the home's owners on chain are not the ones it was created with.

const SIGNER = address('SafeWebAuthnSharedSigner', baseRegistry)
const passkey = new SoftwarePasskey(PASSKEY_SCALARS.a1)
const backupKey = privateKeyToAccount('0x8b3a350cf5c34c9194ca85829a2df0ec3153be0318b5e2d3348e872092edffba')
const owners = [SIGNER]
const ctx: AccountContext = {
  accountKey: 'k',
  chainId: 8453,
  address: counterfactualAddress(accountSetup(owners, 7n, webAuthnSigner(passkey.x, passkey.y))),
  owners,
  saltNonce: '7',
  passkey: { credentialId: 'unit', x: toHex(passkey.x, { size: 32 }), y: toHex(passkey.y, { size: 32 }) },
}
const REMOTE = getAddress(`0x${'4e'.repeat(20)}`)

function world(o: { remoteOnChain?: Address | null; chainOwners?: Address[] | null; v4?: boolean } = {}) {
  const client = {
    getCode: async () => '0x6080',
    readContract: async ({ functionName }: { functionName: string }) => {
      switch (functionName) {
        case 'getOwners':
          if (o.chainOwners === null) throw new Error('HTTP 429')
          return o.chainOwners ?? owners
        case 'getThreshold':
          return 1n
        case 'nonce':
          return 0n
        case 'getModulesPaginated':
          return [[], '0x0000000000000000000000000000000000000001']
        case 'getStorageAt':
          return pad('0x00', { size: 32 })
        case 'remoteOf':
          if (o.remoteOnChain === null) throw new Error('HTTP 429')
          return { remote: o.remoteOnChain ?? zeroAddress, capUsd: 0n, ownersHash: `0x${'00'.repeat(32)}`, sessionKey: zeroAddress }
        case 'isReady':
          return false
        default:
          throw new Error(functionName)
      }
    },
  } as unknown as PublicClient
  const relayer = { address: `0x${'7'.repeat(40)}`, send: async () => { throw new Error('nothing is sent in these tests') } } as unknown as Relayer
  const state = { accounts: {} as Record<string, AccountState> }
  const store = { state, save: () => {} } as unknown as StateStore
  const d = oneAuthV4Deployment(baseRegistry)
  const cfg = { chainId: 8453, registry: baseRegistry, blockTimeMs: 2_000, live: true, rpcUrl: '', bundlerUrl: '', policy: POLICIES['conservador-live-v2']!, reviewMs: 1, waitBlockMs: 1, maxWaitBlocks: 1, ...(d ? { oneAuth: d } : {}) } satisfies OperatorConfig
  const op = new Operator(cfg, client, relayer, store)
  const acc: AccountState = { accountKey: ctx.accountKey, ctx, trusted: true, active: true, grants: [], revoked: [], managedTokenIds: [], depositsAfter: '0', historyFromBlock: '0', epoch: 0, ops: [], seq: 0, ...(o.v4 ? { policyId: ONE_AUTH_V4 } : {}) }
  state.accounts[ctx.accountKey] = acc
  return { op, acc }
}

async function body() {
  const nonce = 'gate-nonce-000001'
  const issuedAt = new Date().toISOString()
  const message = backupOwnerChallenge({ account: ctx.address as Address, backup: backupKey.address, nonce, issuedAt })
  return { backup: backupKey.address, nonce, issuedAt, proof: { kind: 'wallet', address: backupKey.address, message, signature: await backupKey.signMessage({ message }) } }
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

describe('backup owner gate (#507)', () => {
  test('a Base account with no other Safe is offered the add', async () => {
    const { op } = world()
    const p = await op.prepareBackupOwner(ctx, await body())
    expect(p.expectedOwners).toEqual([backupKey.address, SIGNER])
  })

  test('refused: a design-C Safe on another network', async () => {
    const { op, acc } = world()
    acc.remote = { chainId: 143, address: REMOTE as Hex, spec: { chainId: 143, policyId: 'x', sessionKey: zeroAddress, validAfter: 0, validUntil: 1, capUsdc: '0' }, permissionIds: [] }
    expect(await code(op.prepareBackupOwner(ctx, await body()))).toBe('BACKUP_NOT_OFFERED_REMOTE')
  })

  test('refused: a V4 account with a remote known to the operator', async () => {
    const { op, acc } = world({ v4: true })
    acc.oneAuth = { remote: { domain: 15, address: REMOTE, sessionKey: zeroAddress, ready: false } } as unknown as AccountState['oneAuth']
    expect(await code(op.prepareBackupOwner(ctx, await body()))).toBe('BACKUP_NOT_OFFERED_REMOTE')
  })

  test('refused: a V4 account, remote registered or not yet (its policy has a Monad bucket: V4 registers a remote from the owners on chain)', async () => {
    for (const remoteOnChain of [REMOTE, zeroAddress, null]) expect(await code(world({ v4: true, remoteOnChain }).op.prepareBackupOwner(ctx, await body()))).toBe('BACKUP_NOT_OFFERED_REMOTE')
  })

  test('refused: a sibling on Ethereum set up, tried, or waiting to be signed', async () => {
    const { op } = world()
    op.siblingStarted = () => true
    expect(await code(op.prepareBackupOwner(ctx, await body()))).toBe('BACKUP_NOT_OFFERED_SIBLING')
  })

  test('one owner-set change at a time: a submit while the lock is held (a registration, a sibling setup) is refused, then goes through', async () => {
    const { op } = world()
    const p = await op.prepareBackupOwner(ctx, await body())
    const release = op.ownerSetLock(ctx.accountKey)!
    expect(op.ownerSetLock(ctx.accountKey)).toBeNull()
    expect(await code(op.submitBackupOwner(ctx, { prepareId: p.prepareId, authenticatorData: '', clientDataJSON: '', signature: '' }))).toBe('BACKUP_BUSY')
    release()
    // the prepare is still held (the busy refusal did not spend it): a bad signature is what stops it now
    expect(await code(op.submitBackupOwner(ctx, { prepareId: p.prepareId, authenticatorData: '', clientDataJSON: '', signature: '' }))).toBe('BAD_SIGNATURE')
    expect(op.ownerSetLock(ctx.accountKey)).not.toBeNull()
  })

  test('refused: a remote Safe asking for itself', async () => {
    const { op } = world()
    expect(await code(op.prepareBackupOwner({ ...ctx, remote: { chainId: 143, policyId: 'x', sessionKey: zeroAddress, validAfter: 0, validUntil: 1, capUsdc: '0' } }, await body()))).not.toBe('OK')
  })

  test('the submit asks the gate again', async () => {
    const { op } = world()
    const p = await op.prepareBackupOwner(ctx, await body())
    op.siblingStarted = () => true
    expect(await code(op.submitBackupOwner(ctx, { prepareId: p.prepareId, authenticatorData: '', clientDataJSON: '', signature: '' }))).toBe('BACKUP_NOT_OFFERED_SIBLING')
  })

  test('ownersChanged reads the chain, in order: same, changed, reordered, unreadable', async () => {
    expect(await world().op.ownersChanged(ctx)).toBe(false)
    expect(await world({ chainOwners: [backupKey.address, SIGNER] }).op.ownersChanged(ctx)).toBe(true)
    expect(await world({ chainOwners: [backupKey.address, SIGNER] }).op.ownersChanged({ ...ctx, owners: [SIGNER, backupKey.address] })).toBe(true)
    expect(await world({ chainOwners: null }).op.ownersChanged(ctx)).toBeNull()
  })
})
