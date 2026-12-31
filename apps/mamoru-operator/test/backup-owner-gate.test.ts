import { describe, expect, test } from 'bun:test'
import { decodeFunctionData, encodeFunctionResult, getAddress, pad, toHex, zeroAddress, type Hex, type PublicClient } from 'viem'
import { privateKeyToAccount } from 'viem/accounts'
import type { AccountContext, Address, RemoteSpec } from '@mamoru/domain'
import { address, baseRegistry, monadRegistry, safeAbi } from '@mamoru/registry'
import { POLICIES, ONE_AUTH_V4, ONE_AUTH_V4_REMOTE, liveWmonUsdcMonadV6, oneAuthV4Deployment } from '@mamoru/policy'
import { remoteInput, remoteSafe } from '@mamoru/account/remote'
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
const strangerAddr = getAddress(`0x5a7e${'3c'.repeat(18)}`)
/** otto/mamoru#508: the account's design-C Safe on Monad, as the Worker's signed context names it to the Monad operator. */
const DESIGN_C: RemoteSpec = { chainId: 143, policyId: liveWmonUsdcMonadV6.policyId, sessionKey: `0x${'11'.repeat(20)}`, validAfter: 1_790_000_000, validUntil: 1_821_536_000, capUsdc: '50000000' }
const monadCtx: AccountContext = { ...ctx, accountKey: 'k@143', chainId: 143, address: remoteSafe(remoteInput(ctx, DESIGN_C, monadRegistry)).address, remote: DESIGN_C }

/**
 * otto/mamoru#498: `chain` is the Safe and the relayer as the fake node holds them (shared across operators built on the
 * same `state`, as after a restart); `send` is the relayer's send.
 */
type Chain = { owners: Address[]; nonce: bigint; block: bigint; relayerNonce: number }
type Send = (tx: { to: Address; data?: Hex }, onSent?: unknown, onSending?: unknown, onSigned?: (hash: Hex, nonce: number) => void) => Promise<never>

function world(o: { remoteOnChain?: Address | null; chainOwners?: Address[] | null; v4?: boolean; leg?: { busy?: boolean }; chain?: Chain; send?: Send; state?: { accounts: Record<string, AccountState> }; monad?: boolean; home?: Chain; homeReads?: () => Address[] } = {}) {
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
        case 'isModuleInstalled':
        case 'isPermissionEnabled':
          return true
        default:
          throw new Error(functionName)
      }
    },
  } as unknown as PublicClient
  const relayer = { address: `0x${'7'.repeat(40)}`, send: o.send ?? (async () => { throw new Error('nothing is sent in these tests') }) } as unknown as Relayer
  const state = o.state ?? { accounts: {} as Record<string, AccountState> }
  const c0 = o.monad ? monadCtx : ctx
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
  const cfg = { chainId: o.monad ? 143 : 8453, registry: o.monad ? monadRegistry : baseRegistry, ...(o.monad ? { chainWrites: [143] } : {}), ...(o.home ? { homeClient: { readContract: async () => (o.homeReads ? o.homeReads() : o.home!.owners) } as unknown as PublicClient } : {}), blockTimeMs: 2_000, live: true, rpcUrl: '', bundlerUrl: '', policy: POLICIES['conservador-live-v2']!, reviewMs: 1, waitBlockMs: 1, maxWaitBlocks: 1, ...(d ? { oneAuth: d } : {}), ...leg } as OperatorConfig
  const op = new Operator(cfg, client, relayer, store)
  const acc: AccountState = saved && state.accounts[c0.accountKey] ? state.accounts[c0.accountKey]! : { accountKey: c0.accountKey, ctx: c0, trusted: true, active: true, grants: [], revoked: [], managedTokenIds: [], depositsAfter: '0', historyFromBlock: '0', epoch: 0, ops: [], seq: 0, ...(o.v4 ? { policyId: ONE_AUTH_V4 } : {}) }
  state.accounts[c0.accountKey] = acc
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

  test('#508: a design-C Safe on another network still being set up: not yet (it would be checked against the owners it was created with)', async () => {
    const { op, acc } = world()
    acc.remote = { chainId: 143, address: REMOTE as Hex, spec: { chainId: 143, policyId: 'x', sessionKey: zeroAddress, validAfter: 0, validUntil: 1, capUsdc: '0' }, permissionIds: [] }
    expect(await code(op.prepareBackupOwner(ctx, await body()))).toBe('BACKUP_BUSY')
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

/** otto/mamoru#508: a relayer whose send lands at once (Safe puts the new owner first), mined deep enough to settle. */
function landing(chain: Chain): Send {
  return (async (tx: { to: Address; data?: Hex }, _a: unknown, _b: unknown, onSigned?: (hash: Hex, nonce: number) => void) => {
    onSigned!(`0x${'ab'.repeat(32)}`, chain.relayerNonce)
    const exec = decodeFunctionData({ abi: safeAbi, data: tx.data! })
    const inner = decodeFunctionData({ abi: safeAbi, data: exec.args![2] as Hex })
    chain.owners = [getAddress(inner.args![0] as Address), ...chain.owners]
    chain.nonce += 1n
    chain.relayerNonce += 1
    const mined = chain.block + 1n
    chain.block += 1_000n
    return { hash: `0x${'ab'.repeat(32)}`, receipt: { status: 'success', logs: [], blockNumber: mined } }
  }) as unknown as Send
}

/** otto/mamoru#508: the account's Safe on Ethereum as BridgeOut would hand it to the operator. */
function ethereum(chain: Chain, o: { busy?: boolean } = {}): NonNullable<Operator['siblingBackup']> {
  const client = {
    getCode: async () => (chain.owners.length ? '0x6080' : '0x'),
    getBlockNumber: async () => chain.block,
    getTransactionCount: async () => chain.relayerNonce,
    call: async () => ({ data: encodeFunctionResult({ abi: safeAbi, functionName: 'execTransaction', result: true }) }),
    readContract: async ({ functionName }: { functionName: string }) => {
      switch (functionName) {
        case 'getOwners':
          return chain.owners
        case 'getThreshold':
          return 1n
        case 'nonce':
          return chain.nonce
        case 'getModulesPaginated':
          return [[], '0x0000000000000000000000000000000000000001']
        case 'getStorageAt':
          return pad('0x00', { size: 32 })
        default:
          throw new Error(functionName)
      }
    },
  } as unknown as PublicClient
  const send = landing(chain)
  return { client, spendLost: async () => {}, relayer: () => `0x${'8'.repeat(40)}` as Address, send: (tx, onSigned) => send(tx, undefined, undefined, onSigned) as never, busy: async () => o.busy === true, forget: () => {}, unsettled: async () => null, sentFor: () => false, witnesses: () => 'none' }
}

describe('#508: a second signer on every Safe of the account', () => {
  test('Base + Monad (design C): offered once the Monad Safe runs; the Monad operator then adds the same owner there, same order', async () => {
    const home: Chain = { owners: [SIGNER], nonce: 4n, block: 50n, relayerNonce: 1 }
    const base = world({ chain: home, send: landing(home) })
    base.acc.remote = { chainId: 143, address: REMOTE as Hex, spec: DESIGN_C, permissionIds: [] }
    expect(await code(base.op.prepareBackupOwner(ctx, await body()))).toBe('BACKUP_BUSY')
    base.acc.remote.ready = true
    const p = await base.op.prepareBackupOwner(ctx, await body())
    const done = await base.op.submitBackupOwner(ctx, assertion(p.safeTxHash, p.prepareId))
    expect(done.owners).toEqual([backupKey.address, SIGNER])

    // The Monad operator, asked by the Worker under the remote's own context, with the home's set as it now is.
    const remote: Chain = { owners: [SIGNER], nonce: 9n, block: 70n, relayerNonce: 3 }
    const monad = world({ monad: true, chain: remote, send: landing(remote), home })
    expect(await code(monad.op.prepareBackupOwner(monadCtx, { backup: backupKey.address }))).toBe('BACKUP_HOME_FIRST')
    // a signer Base does not hold is never added on Monad, whatever the request says
    expect(await code(monad.op.prepareBackupOwner(monadCtx, { backup: REMOTE, intendedOwners: [REMOTE, SIGNER] }))).toBe('BACKUP_ORDER_MISMATCH')
    // without a way to read Base, nothing is prepared
    expect(await code(world({ monad: true, chain: remote }).op.prepareBackupOwner(monadCtx, { backup: backupKey.address, intendedOwners: done.owners }))).toBe('BACKUP_READ_UNAVAILABLE')
    const q = await monad.op.prepareBackupOwner(monadCtx, { backup: backupKey.address, intendedOwners: done.owners })
    expect(q.chainId).toBe(143)
    expect(q.safeTxHash).not.toBe(p.safeTxHash)
    const followed = await monad.op.submitBackupOwner(monadCtx, { ...assertion(q.safeTxHash, q.prepareId) })
    expect(followed).toMatchObject({ chainId: 143, owners: done.owners })
    expect(remote.owners).toEqual(home.owners)
    expect(monad.state.accounts[monadCtx.accountKey]!.backupInFlight).toBeUndefined()
  })

  test('round 2 #4: the home on Base is read again right before the send; a signer removed there in between is not sent', async () => {
    const home: Chain = { owners: [backupKey.address, SIGNER], nonce: 5n, block: 50n, relayerNonce: 1 }
    const remote: Chain = { owners: [SIGNER], nonce: 9n, block: 70n, relayerNonce: 3 }
    let reads = 0
    let sent = 0
    const send = landing(remote)
    // the gate's read at the submit still sees the backup; the read right before the send does not
    const monad = world({ monad: true, chain: remote, send: (async (...a: Parameters<Send>) => (sent++, send(...a))) as Send, home, homeReads: () => (++reads >= 3 ? [SIGNER] : home.owners) })
    const q = await monad.op.prepareBackupOwner(monadCtx, { backup: backupKey.address, intendedOwners: home.owners })
    expect(await code(monad.op.submitBackupOwner(monadCtx, assertion(q.safeTxHash, q.prepareId)))).toBe('BACKUP_ORDER_MISMATCH')
    expect(reads).toBe(3)
    expect(sent).toBe(0)
    expect(remote.owners).toEqual([SIGNER])
  })

  test('round 3: the remote checks pass the created owners, or owners added in front of them that Base holds now (read live), nothing else', async () => {
    const remote: Chain = { owners: [SIGNER], nonce: 1n, block: 10n, relayerNonce: 0 }
    const monad = world({ monad: true, chain: remote })
    const checks = (home: Address[] | null) => (monad.op as unknown as { remoteChecks: (s: Address, o: Address[], p: Hex[], b: bigint, h: Address[] | null) => Promise<string | null> }).remoteChecks(REMOTE, [SIGNER], [], 10n, home)
    expect(await checks(null)).toBeNull()
    expect(await checks([backupKey.address, SIGNER])).toBeNull()
    remote.owners = [backupKey.address, SIGNER]
    // Base not read: only the created owners
    expect(await checks(null)).not.toBeNull()
    // exactly the live Base set
    expect(await checks([backupKey.address, SIGNER])).toBeNull()
    // an earlier Base set on the way to the live one (Base added C since, Monad not yet)
    expect(await checks([REMOTE, backupKey.address, SIGNER])).toBeNull()
    // Base no longer holds the backup: refused
    expect(await checks([SIGNER])).not.toBeNull()
    // an owner Base never had
    remote.owners = [strangerAddr, SIGNER]
    expect(await checks([backupKey.address, SIGNER])).not.toBeNull()
    // the created owners not at the end (not reached by adds)
    remote.owners = [SIGNER, backupKey.address]
    expect(await checks([backupKey.address, SIGNER])).not.toBeNull()
  })

  test('Base + Monad: a V4 remote context is never a follower (its owner move redeploys it), and a design-C remote that is V4 is refused at home', async () => {
    const monad = world({ monad: true })
    expect(await code(monad.op.prepareBackupOwner({ ...monadCtx, remote: { ...DESIGN_C, policyId: ONE_AUTH_V4_REMOTE } }, { backup: backupKey.address, intendedOwners: [backupKey.address, SIGNER] }))).toBe('BACKUP_NOT_OFFERED_REMOTE')
    const base = world()
    base.acc.remote = { chainId: 143, address: REMOTE as Hex, spec: { ...DESIGN_C, policyId: ONE_AUTH_V4_REMOTE }, permissionIds: [], ready: true }
    expect(await code(base.op.prepareBackupOwner(ctx, await body()))).toBe('BACKUP_NOT_OFFERED_REMOTE')
  })

  test('Base + Ethereum sibling: the home add waits for an Ethereum Safe in sync; then the same owner is added there, by the Base operator', async () => {
    const home: Chain = { owners: [SIGNER], nonce: 4n, block: 50n, relayerNonce: 1 }
    const eth: Chain = { owners: [SIGNER], nonce: 2n, block: 900n, relayerNonce: 5 }
    const { op, state } = world({ chain: home, send: landing(home) })
    op.siblingStarted = () => true
    op.siblingBackup = ethereum(eth, { busy: true })
    expect(await code(op.prepareBackupOwner(ctx, await body()))).toBe('BACKUP_BUSY')
    op.siblingBackup = ethereum(eth)
    const p = await op.prepareBackupOwner(ctx, await body())
    const done = await op.submitBackupOwner(ctx, assertion(p.safeTxHash, p.prepareId))
    expect(done.owners).toEqual([backupKey.address, SIGNER])
    // one owner change at a time: no second add on Base while Ethereum is behind
    expect(await code(op.prepareBackupOwner(ctx, await body()))).toBe('BACKUP_FOLLOWERS_BEHIND')
    expect(await code(op.prepareBackupOwner(ctx, { backup: REMOTE, intendedOwners: [REMOTE, SIGNER], chainId: 1 }))).toBe('BACKUP_ORDER_MISMATCH')
    const q = await op.prepareBackupOwner(ctx, { backup: backupKey.address, intendedOwners: done.owners, chainId: 1 })
    expect(q.chainId).toBe(1)
    // the signer removed on Base between the prepare and the approval: nothing is sent on Ethereum
    const before = home.owners
    home.owners = [SIGNER]
    expect(await code(op.submitBackupOwner(ctx, { ...assertion(q.safeTxHash, q.prepareId), chainId: 1 }))).toBe('BACKUP_ORDER_MISMATCH')
    expect(eth.owners).toEqual([SIGNER])
    home.owners = before
    expect(q.safeTxHash).not.toBe(p.safeTxHash)
    const followed = await op.submitBackupOwner(ctx, { ...assertion(q.safeTxHash, q.prepareId), chainId: 1 })
    expect(followed).toMatchObject({ chainId: 1, owners: done.owners })
    expect(eth.owners).toEqual(home.owners)
    expect(state.accounts[ctx.accountKey]!.siblingBackupInFlight).toBeUndefined()
    // in sync on both: a further add is offered again (refused here only because this backup is already an owner)
    expect(await code(op.prepareBackupOwner(ctx, await body()))).toBe('BACKUP_PRESENT')
  })

  test('Base + Ethereum: an Ethereum add sent and not confirmed holds every owner change (lock), across a restart; a dropped add frees it, and Base takes no new owner while Ethereum is behind', async () => {
    const home: Chain = { owners: [backupKey.address, SIGNER], nonce: 5n, block: 50n, relayerNonce: 1 }
    const eth: Chain = { owners: [SIGNER], nonce: 2n, block: 900n, relayerNonce: 5 }
    const { op, state } = world({ chain: home })
    const port = ethereum(eth)
    op.siblingBackup = { ...port, send: async (_tx, onSigned) => (onSigned(`0x${'cd'.repeat(32)}`, eth.relayerNonce), Promise.reject(new Error('timed out while waiting for the receipt'))) }
    const q = await op.prepareBackupOwner(ctx, { backup: backupKey.address, intendedOwners: home.owners, chainId: 1 })
    expect(await code(op.submitBackupOwner(ctx, { ...assertion(q.safeTxHash, q.prepareId), chainId: 1 }))).toBe('BACKUP_PENDING')
    expect(state.accounts[ctx.accountKey]!.siblingBackupInFlight).toMatchObject({ backup: backupKey.address, safeTxHash: q.safeTxHash })
    expect(op.ownerSetLock(ctx.accountKey)).toBeNull()
    // the Base gate refuses a new add while that Ethereum add is pending
    expect(await code(op.prepareBackupOwner(ctx, await body()))).toBe('BACKUP_PENDING')
    const again = world({ chain: home, state })
    again.op.siblingBackup = port
    expect(again.op.ownerSetLock(ctx.accountKey)).toBeNull()
    // the Safe's nonce moved past it without the add: dropped, the lock is free, Ethereum is still behind and says so
    eth.nonce += 1n
    eth.block += 1_000n
    await again.op.tickBackupInFlight()
    expect(state.accounts[ctx.accountKey]!.siblingBackupInFlight).toBeUndefined()
    expect(await code(again.op.prepareBackupOwner(ctx, await body()))).toBe('BACKUP_FOLLOWERS_BEHIND')
    const r = await again.op.prepareBackupOwner(ctx, { backup: backupKey.address, intendedOwners: home.owners, chainId: 1 })
    expect(r.owners).toEqual([SIGNER])
  })

  test('without BridgeOut on Base, an account that has or may have a Safe on Ethereum takes no new owner (fail closed)', async () => {
    const started = world()
    started.op.siblingStarted = () => true
    expect(await code(started.op.prepareBackupOwner(ctx, await body()))).toBe('BACKUP_NOT_OFFERED_SIBLING')
    const scoped = world()
    scoped.op.siblingInScope = () => true
    expect(await code(scoped.op.prepareBackupOwner(ctx, await body()))).toBe('BACKUP_NOT_OFFERED_SIBLING')
    // the same account with BridgeOut here and no Safe on Ethereum: offered
    scoped.op.siblingBackup = ethereum({ owners: [], nonce: 0n, block: 1n, relayerNonce: 0 })
    expect((await scoped.op.prepareBackupOwner(ctx, await body())).expectedOwners).toEqual([backupKey.address, SIGNER])
  })

  test('Ethereum: refused without BridgeOut here, and a Safe there holding owners the home does not is never written to', async () => {
    expect(await code(world().op.prepareBackupOwner(ctx, { backup: backupKey.address, intendedOwners: [backupKey.address, SIGNER], chainId: 1 }))).toBe('BACKUP_NOT_OFFERED_SIBLING')
    const { op } = world({ chainOwners: [backupKey.address, SIGNER] })
    op.siblingBackup = ethereum({ owners: [REMOTE, SIGNER], nonce: 1n, block: 10n, relayerNonce: 0 })
    expect(await code(op.prepareBackupOwner(ctx, { backup: backupKey.address, intendedOwners: [backupKey.address, SIGNER], chainId: 1 }))).toBe('BACKUP_ORDER_MISMATCH')
    expect(await code(op.prepareBackupOwner(ctx, { backup: backupKey.address, intendedOwners: [backupKey.address, SIGNER], chainId: 10 }))).toBe('BAD_REQUEST')
  })
})

describe('#594: removing a signer, the account gate', () => {
  test('an account with a Safe on another network keeps two owners on the home: a removal to one owner is refused before anything is built', async () => {
    const home: Chain = { owners: [backupKey.address, SIGNER], nonce: 4n, block: 50n, relayerNonce: 1 }
    const base = world({ chain: home })
    base.acc.remote = { chainId: 143, address: REMOTE as Hex, spec: DESIGN_C, permissionIds: [], ready: true }
    expect(await code(base.op.prepareBackupOwner(ctx, { remove: backupKey.address }))).toBe('SIGNER_LAST_METHOD')
  })

  test('an operator that does not reach every Safe removes no recovery file from an account with one on another network', async () => {
    const base = world({ chain: { owners: [backupKey.address, SIGNER], nonce: 4n, block: 50n, relayerNonce: 1 } })
    base.acc.remote = { chainId: 143, address: REMOTE as Hex, spec: DESIGN_C, permissionIds: [], ready: true }
    base.acc.guardian = { address: strangerAddr, at: 'then', proof: { kind: 'file', nonce: '1' } }
    Object.assign((base.op as unknown as { cfg: object }).cfg, { recoversEverySafe: false })
    expect(await code(base.op.prepareGuardianRemove(ctx, { guardian: strangerAddr }))).toBe('GUARDIAN_NOT_OFFERED_REMOTE')
  })
})
