import { describe, expect, test } from 'bun:test'
import { decodeFunctionData, encodeFunctionResult, getAddress, pad, toHex, zeroAddress, type Hex, type PublicClient } from 'viem'
import { privateKeyToAccount } from 'viem/accounts'
import type { AccountContext, Address } from '@mamoru/domain'
import { address, baseRegistry, safeAbi } from '@mamoru/registry'
import { POLICIES, ONE_AUTH_V4, oneAuthV4Deployment } from '@mamoru/policy'
import { backupOwnerChallenge } from '@mamoru/account/backup-owner'
import { accountSetup, counterfactualAddress } from '@mamoru/account/recovery'
import { webAuthnSigner } from '@mamoru/account/safe'
import { PASSKEY_SCALARS, SoftwarePasskey } from '../../../packages/scenarios/webauthn/index.ts'
import { HttpError, Operator, type OperatorConfig } from '../src/operator.ts'
import type { Relayer } from '../src/relayer.ts'
import type { AccountState, StateStore } from '../src/state.ts'
import type { BackupSubmitBody } from '../src/backup-owner.ts'

// otto/mamoru#507, #508: which accounts the operator offers a backup owner to (explicit, fail closed).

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

/**
 * otto/mamoru#498: `chain` is the Safe and the relayer as the fake node holds them (shared across operators built on the
 * same `state`, as after a restart); `send` is the relayer's send.
 */
type Chain = { owners: Address[]; nonce: bigint; block: bigint; relayerNonce: number }
type Send = (tx: { to: Address; data?: Hex }, onSent?: unknown, onSending?: unknown, onSigned?: (hash: Hex, nonce: number) => void) => Promise<never>

function world(o: { remoteOnChain?: Address | null; chainOwners?: Address[] | null; v4?: boolean; leg?: { busy?: boolean }; chain?: Chain; send?: Send; state?: { accounts: Record<string, AccountState> } } = {}) {
  const chain = o.chain
  const client = {
    getCode: async () => '0x6080',
    getBlockNumber: async () => chain?.block ?? 1n,
    getTransactionCount: async () => chain?.relayerNonce ?? 0,
    call: async () => ({ data: encodeFunctionResult({ abi: safeAbi, functionName: 'execTransaction', result: true }) }),
    readContract: async ({ functionName }: { functionName: string }) => {
      switch (functionName) {
        case 'getOwners':
          if (o.chainOwners === null) throw new Error('HTTP 429')
          return chain?.owners ?? o.chainOwners ?? owners
        case 'getThreshold':
          return 1n
        case 'nonce':
          return chain?.nonce ?? 0n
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
  const relayer = { address: `0x${'7'.repeat(40)}`, send: o.send ?? (async () => { throw new Error('nothing is sent in these tests') }) } as unknown as Relayer
  const state = o.state ?? { accounts: {} as Record<string, AccountState> }
  const saved = !!o.state
  const store = { state, save: () => {} } as unknown as StateStore
  const d = oneAuthV4Deployment(baseRegistry)
  // otto/mamoru#508: the Monad leg an owner move needs (the remote's peer, the return leg, the sleeve reads).
  const leg = o.leg
    ? {
        remotePeers: { 143: { key: async () => zeroAddress, provision: async () => ({ state: 'active' as const, address: zeroAddress }), announce: async () => ({ state: 'ready' as const }), release: async () => ({ state: 'none' as const }), releaseStatus: async () => ({ state: 'none' as const }) } },
        returnHome: { busy: () => o.leg!.busy === true } as unknown as OperatorConfig['returnHome'],
        bridgeMonad: {} as unknown as OperatorConfig['bridgeMonad'],
      }
    : {}
  const cfg = { chainId: 8453, registry: baseRegistry, blockTimeMs: 2_000, live: true, rpcUrl: '', bundlerUrl: '', policy: POLICIES['conservador-live-v2']!, reviewMs: 1, waitBlockMs: 1, maxWaitBlocks: 1, ...(d ? { oneAuth: d } : {}), ...leg } as OperatorConfig
  const op = new Operator(cfg, client, relayer, store)
  const acc: AccountState = saved && state.accounts[ctx.accountKey] ? state.accounts[ctx.accountKey]! : { accountKey: ctx.accountKey, ctx, trusted: true, active: true, grants: [], revoked: [], managedTokenIds: [], depositsAfter: '0', historyFromBlock: '0', epoch: 0, ops: [], seq: 0, ...(o.v4 ? { policyId: ONE_AUTH_V4 } : {}) }
  state.accounts[ctx.accountKey] = acc
  return { op, acc, state }
}

function der(r: bigint, s: bigint): Uint8Array {
  const int = (v: bigint) => {
    let b = Buffer.from(v.toString(16).padStart(64, '0'), 'hex')
    while (b.length > 1 && b[0] === 0 && !(b[1]! & 0x80)) b = b.subarray(1)
    if (b[0]! & 0x80) b = Buffer.concat([Buffer.from([0]), b])
    return Buffer.concat([Buffer.from([0x02, b.length]), b])
  }
  const body = Buffer.concat([int(r), int(s)])
  return Buffer.concat([Buffer.from([0x30, body.length]), body])
}
function assertion(safeTxHash: Hex, prepareId: string): BackupSubmitBody {
  const a = passkey.assert(safeTxHash)
  const b64url = (b: Uint8Array | string) => Buffer.from(b).toString('base64url')
  return { prepareId, namedBackup: backupKey.address, authenticatorData: b64url(Buffer.from(a.authenticatorData.slice(2), 'hex')), clientDataJSON: b64url(a.clientDataJSON), signature: b64url(der(a.r, a.s)) }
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

  test('refused: a V4 account with a remote, where this operator does not run the Monad leg its owner move needs', async () => {
    const { op, acc } = world({ v4: true })
    acc.oneAuth = { remote: { domain: 15, address: REMOTE, sessionKey: zeroAddress, ready: false } } as unknown as AccountState['oneAuth']
    expect(await code(op.prepareBackupOwner(ctx, await body()))).toBe('BACKUP_NOT_OFFERED_REMOTE')
    for (const remoteOnChain of [REMOTE, zeroAddress, null]) expect(await code(world({ v4: true, remoteOnChain }).op.prepareBackupOwner(ctx, await body()))).toBe('BACKUP_NOT_OFFERED_REMOTE')
  })

  test('#508: a V4 account with its Monad remote (registered or not yet) is offered the add where the Monad leg runs', async () => {
    for (const remoteOnChain of [REMOTE, zeroAddress, null]) {
      const { op, acc } = world({ v4: true, remoteOnChain, leg: {} })
      if (remoteOnChain === REMOTE) acc.oneAuth = { remote: { domain: 15, address: REMOTE, sessionKey: zeroAddress, ready: true } } as unknown as AccountState['oneAuth']
      const p = await op.prepareBackupOwner(ctx, await body())
      expect(p.expectedOwners).toEqual([backupKey.address, SIGNER])
    }
  })

  test('#508: refused while the remote moves to the last owner change, while a return home or the readiness flow runs, or with the account stopped', async () => {
    const moving = world({ v4: true, leg: {} })
    moving.acc.oneAuth = { ownerMove: { owners: [backupKey.address, SIGNER], step: 'draining', at: '', updatedAt: '' } } as unknown as AccountState['oneAuth']
    expect(await code(moving.op.prepareBackupOwner(ctx, await body()))).toBe('BACKUP_BUSY')
    expect(await code(world({ v4: true, leg: { busy: true } }).op.prepareBackupOwner(ctx, await body()))).toBe('BACKUP_BUSY')
    const ready = world({ v4: true, leg: {} })
    ready.acc.oneAuth = { remoteReady: { state: 'announcing' } } as unknown as AccountState['oneAuth']
    expect(await code(ready.op.prepareBackupOwner(ctx, await body()))).toBe('BACKUP_BUSY')
    const stopped = world({ v4: true, leg: {} })
    stopped.acc.active = false
    expect(await code(stopped.op.prepareBackupOwner(ctx, await body()))).toBe('BACKUP_NOT_OFFERED_REMOTE')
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
    expect(await code(op.submitBackupOwner(ctx, { prepareId: p.prepareId, namedBackup: backupKey.address, authenticatorData: '', clientDataJSON: '', signature: '' }))).toBe('BACKUP_BUSY')
    release()
    // the prepare is still held (the busy refusal did not spend it): a bad signature is what stops it now
    expect(await code(op.submitBackupOwner(ctx, { prepareId: p.prepareId, namedBackup: backupKey.address, authenticatorData: '', clientDataJSON: '', signature: '' }))).toBe('BAD_SIGNATURE')
    expect(op.ownerSetLock(ctx.accountKey)).not.toBeNull()
  })

  test('#539: a prepare holds the owner-set lock too: refused while a submit (or a registration) holds it, and frees it after', async () => {
    const { op } = world()
    const release = op.ownerSetLock(ctx.accountKey)!
    expect(await code(op.prepareBackupOwner(ctx, await body()))).toBe('BACKUP_BUSY')
    release()
    expect((await op.prepareBackupOwner(ctx, await body())).expectedOwners).toEqual([backupKey.address, SIGNER])
    expect(await code(op.prepareBackupOwner(ctx, { backup: 'nope' }))).toBe('BAD_REQUEST')
    const again = op.ownerSetLock(ctx.accountKey)
    expect(again).not.toBeNull()
    again!()
  })

  test('#539: a prepare while a submit is between its reads and its send is refused BACKUP_BUSY; nothing is replaced', async () => {
    const chain: Chain = { owners: [SIGNER], nonce: 0n, block: 50n, relayerNonce: 9 }
    let go!: () => void
    const held = new Promise<void>((r) => (go = r))
    let sending!: () => void
    const atSend = new Promise<void>((r) => (sending = r))
    const send: Send = async () => {
      sending()
      await held
      throw new Error('provider refused')
    }
    const { op } = world({ chain, send })
    const p = await op.prepareBackupOwner(ctx, await body())
    const submit = code(op.submitBackupOwner(ctx, assertion(p.safeTxHash, p.prepareId)))
    await atSend
    expect(await code(op.prepareBackupOwner(ctx, await body()))).toBe('BACKUP_BUSY')
    go()
    expect(await submit).toBe('BACKUP_SEND_FAILED')
    expect((await op.prepareBackupOwner(ctx, await body())).owners).toEqual([SIGNER])
  })

  test('refused: a remote Safe asking for itself', async () => {
    const { op } = world()
    expect(await code(op.prepareBackupOwner({ ...ctx, remote: { chainId: 143, policyId: 'x', sessionKey: zeroAddress, validAfter: 0, validUntil: 1, capUsdc: '0' } }, await body()))).not.toBe('OK')
  })

  test('the submit asks the gate again', async () => {
    const { op } = world()
    const p = await op.prepareBackupOwner(ctx, await body())
    op.siblingStarted = () => true
    expect(await code(op.submitBackupOwner(ctx, { prepareId: p.prepareId, namedBackup: backupKey.address, authenticatorData: '', clientDataJSON: '', signature: '' }))).toBe('BACKUP_NOT_OFFERED_SIBLING')
  })

  test('#498 P1-3: a receipt wait that fails after the broadcast keeps the owner-set lock (a sibling setup is refused), across a restart, until the chain shows the add', async () => {
    const chain: Chain = { owners: [SIGNER], nonce: 0n, block: 50n, relayerNonce: 9 }
    let mempool: Hex | null = null
    // The relayer signs (onSigned: recorded before anything leaves), broadcasts, and the receipt wait times out.
    const send: Send = async (tx, _a, _b, onSigned) => {
      onSigned!(`0x${'cd'.repeat(32)}`, chain.relayerNonce)
      mempool = tx.data!
      throw new Error('timed out while waiting for the receipt')
    }
    const { op, state } = world({ chain, send })
    const p = await op.prepareBackupOwner(ctx, await body())
    expect(await code(op.submitBackupOwner(ctx, assertion(p.safeTxHash, p.prepareId)))).toBe('BACKUP_PENDING')
    expect(state.accounts[ctx.accountKey]!.backupInFlight).toMatchObject({ backup: backupKey.address, safeTxHash: p.safeTxHash, relayerNonce: 9 })
    // the gap the audit names: a sibling setup (or a remote registration) asks for the lock and is refused
    expect(op.ownerSetLock(ctx.accountKey)).toBeNull()
    expect(await code(op.prepareBackupOwner(ctx, await body()))).toBe('BACKUP_PENDING')
    // a restart: a new operator on the same state file still holds it
    const again = world({ chain, send, state })
    expect(again.op.ownerSetLock(ctx.accountKey)).toBeNull()
    await again.op.tickBackupInFlight()
    expect(again.op.ownerSetLock(ctx.accountKey)).toBeNull()
    // the add is mined: the tick settles it and the lock is free again; a sibling now reads [backup, signer]
    const exec = decodeFunctionData({ abi: safeAbi, data: mempool! })
    const inner = decodeFunctionData({ abi: safeAbi, data: exec.args![2] as Hex })
    chain.owners = [getAddress(inner.args![0] as Address), ...chain.owners]
    chain.nonce += 1n
    chain.relayerNonce += 1
    chain.block += 1n
    await again.op.tickBackupInFlight()
    expect(state.accounts[ctx.accountKey]!.backupInFlight).toBeUndefined()
    const release = again.op.ownerSetLock(ctx.accountKey)
    expect(release).not.toBeNull()
    release!()
  })

  test("#498 P1-3: an add in flight proven dropped (the Safe's nonce moved past it without the backup) frees the lock; nothing was added", async () => {
    const chain: Chain = { owners: [SIGNER], nonce: 0n, block: 50n, relayerNonce: 9 }
    const send: Send = async (_tx, _a, _b, onSigned) => {
      onSigned!(`0x${'cd'.repeat(32)}`, chain.relayerNonce)
      throw new Error('timed out while waiting for the receipt')
    }
    const { op, state } = world({ chain, send })
    const p = await op.prepareBackupOwner(ctx, await body())
    expect(await code(op.submitBackupOwner(ctx, assertion(p.safeTxHash, p.prepareId)))).toBe('BACKUP_PENDING')
    expect(op.ownerSetLock(ctx.accountKey)).toBeNull()
    // the relayer's nonce used without the add is not enough: the signed add could still run
    chain.relayerNonce += 1
    chain.block += 1n
    expect(await code(op.prepareBackupOwner(ctx, await body()))).toBe('BACKUP_PENDING')
    chain.nonce += 1n
    chain.block += 1n
    // the next request settles it first, then goes through to the prepare
    const q = await op.prepareBackupOwner(ctx, await body())
    expect(q.owners).toEqual([SIGNER])
    expect(state.accounts[ctx.accountKey]!.backupInFlight).toBeUndefined()
    expect(op.ownerSetLock(ctx.accountKey)).not.toBeNull()
  })

  test('ownersChanged reads the chain, in order: same, changed, reordered, unreadable', async () => {
    expect(await world().op.ownersChanged(ctx)).toBe(false)
    expect(await world({ chainOwners: [backupKey.address, SIGNER] }).op.ownersChanged(ctx)).toBe(true)
    expect(await world({ chainOwners: [backupKey.address, SIGNER] }).op.ownersChanged({ ...ctx, owners: [SIGNER, backupKey.address] })).toBe(true)
    expect(await world({ chainOwners: null }).op.ownersChanged(ctx)).toBeNull()
  })
})
