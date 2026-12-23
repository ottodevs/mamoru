import { describe, expect, spyOn, test } from 'bun:test'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { getAddress, pad, toHex, TransactionNotFoundError, TransactionReceiptNotFoundError, zeroAddress, type Hex, type PublicClient } from 'viem'
import { privateKeyToAccount } from 'viem/accounts'
import type { AccountContext, Address } from '@mamoru/domain'
import { address, baseRegistry } from '@mamoru/registry'
import { POLICIES } from '@mamoru/policy'
import { parseRecoveryState, RECOVERY_STATE_PATH, recoveryPasskeyOwner, type RecoveryStateMessage } from '@mamoru/account/guardian/recovery'
import { verifyOpsRequest } from '@mamoru/operator-auth'
import { accountSetup, counterfactualAddress } from '@mamoru/account/recovery'
import { webAuthnSigner } from '@mamoru/account/safe'
import { PASSKEY_SCALARS, SoftwarePasskey } from '../../../packages/scenarios/webauthn/index.ts'
import { BridgeOut } from '../src/bridge-out.ts'
import { HttpError, Operator, type OperatorConfig } from '../src/operator.ts'
import type { Relayer } from '../src/relayer.ts'
import type { AccountState, StateStore } from '../src/state.ts'
import type { RecoveryRecord } from '../src/guardian-recovery.ts'
import { recoveryTeller } from '../src/recovery-state.ts'

// otto/mamoru#497: which accounts the operator relays a recovery for, the owner-set lock while one waits, and what the
// minute tick does with a recovery it relayed (the chain decides; the relay itself is in guardian-recovery-fork.test.ts).

const SIGNER = address('SafeWebAuthnSharedSigner', baseRegistry)
const passkey = new SoftwarePasskey(PASSKEY_SCALARS.a1)
const fresh = new SoftwarePasskey(PASSKEY_SCALARS.a2)
const owner = recoveryPasskeyOwner(fresh.x, fresh.y)
const file = privateKeyToAccount('0x3b1f7c9e2d5a4f60c8e9b2a17d4c6e5f0a9b8c7d6e5f4a3b2c1d0e9f8a7b6c5d')
const owners = [SIGNER]
const ctx: AccountContext = {
  accountKey: 'k',
  chainId: 8453,
  address: counterfactualAddress(accountSetup(owners, 7n, webAuthnSigner(passkey.x, passkey.y))),
  owners,
  saltNonce: '7',
  passkey: { credentialId: 'unit', x: toHex(passkey.x, { size: 32 }), y: toHex(passkey.y, { size: 32 }) },
}
const record: RecoveryRecord = { chainId: 8453, safe: ctx.address, guardian: file.address, owner: owner.address, x: toHex(fresh.x, { size: 32 }), y: toHex(fresh.y, { size: 32 }), recoveryNonce: '0', ownersBefore: [SIGNER], requestedAt: '2026-12-04T10:00:00Z', state: 'waiting', executeAfter: '2000' }

type Request = { guardiansApprovalCount: bigint; newThreshold: bigint; executeAfter: bigint; newOwners: Address[] }
const none: Request = { guardiansApprovalCount: 0n, newThreshold: 0n, executeAfter: 0n, newOwners: [] }

/** The two blocks these worlds have. What the chain shows is read at the one asked: `finalOwners` at the finalized one. */
const LATEST = 100n
const FINAL = 90n

type WorldOptions = { finalOwners?: Address[] | 'down'; flags?: Record<string, boolean>; approveScope?: string[]; tell?: (m: RecoveryStateMessage) => void; shadow?: boolean; at?: Array<bigint | undefined>; request?: Request; chainOwners?: Address[]; now?: bigint; moduleNonce?: bigint; flag?: boolean; scope?: string[]; beta?: string[]; receipt?: 'reverted' | 'rpc-down'; guardians?: Address[]; pendingTx?: boolean; provisioned?: unknown[]; landsAfter?: number; noCode?: boolean; txSeq?: Array<'landed' | 'reverted' | 'pending' | 'absent' | 'error'> }

function world(o: WorldOptions = {}) {
  const sent: unknown[] = []
  const told: RecoveryStateMessage[] = []
  let receipts = 0
  const client = {
    getCode: async () => (o.noCode ? undefined : '0x6080'),
    getBlock: async (a?: { blockTag?: string }) => {
      if (a?.blockTag !== 'finalized') return { number: LATEST, timestamp: o.now ?? 1_000n }
      if (o.finalOwners === 'down') throw new Error('HTTP 503')
      return { number: FINAL, timestamp: 900n }
    },
    getBlockNumber: async () => 12n,
    getTransactionReceipt: async ({ hash }: { hash: Hex }) => {
      receipts++
      // One transaction status per read, in order (each read starts with the receipt): e.g. two replicas answering in turn.
      if (o.txSeq) {
        const s = o.txSeq[Math.min(receipts, o.txSeq.length) - 1]
        if (s === 'landed') return { status: 'success', blockNumber: 11n }
        if (s === 'reverted') return { status: 'reverted', blockNumber: 11n }
        if (s === 'error') throw new Error('HTTP 503')
        throw new TransactionReceiptNotFoundError({ hash })
      }
      // A transaction that lands after `landsAfter` receipt reads (between two reads of one caller).
      if (o.landsAfter !== undefined && receipts > o.landsAfter) return { status: 'success', blockNumber: 11n }
      if (o.receipt === 'reverted') return { status: 'reverted', blockNumber: 10n }
      if (o.receipt === 'rpc-down') throw new Error('HTTP 429')
      throw new TransactionReceiptNotFoundError({ hash })
    },
    getTransaction: async ({ hash }: { hash: Hex }) => {
      if (o.pendingTx || (o.txSeq && o.txSeq[Math.min(receipts, o.txSeq.length) - 1] === 'pending')) return { hash }
      throw new TransactionNotFoundError({ hash })
    },
    call: async () => ({ data: '0x' }),
    readContract: async ({ functionName, blockNumber }: { functionName: string; blockNumber?: bigint }) => {
      o.at?.push(blockNumber)
      switch (functionName) {
        case 'getOwners':
          return blockNumber === FINAL ? (o.finalOwners ?? owners) : (o.chainOwners ?? owners)
        case 'getThreshold':
          return 1n
        case 'nonce':
          return o.moduleNonce ?? 0n
        case 'getModulesPaginated':
          return [[], '0x0000000000000000000000000000000000000001']
        case 'getStorageAt':
          return pad('0x00', { size: 32 })
        case 'isModuleEnabled':
          return true
        case 'getGuardians':
          return o.guardians ?? [file.address]
        case 'threshold':
          return 1n
        case 'getRecoveryRequest':
          return o.request ?? none
        default:
          throw new Error(functionName)
      }
    },
  } as unknown as PublicClient
  const relayer = {
    address: `0x${'7'.repeat(40)}`,
    send: async (tx: unknown) => {
      sent.push(tx)
      throw new Error('nothing lands in these tests')
    },
  } as unknown as Relayer
  const state = { accounts: {} as Record<string, AccountState> }
  const store = { state, save: () => {} } as unknown as StateStore
  const cfg = { chainId: 8453, registry: baseRegistry, blockTimeMs: 2_000, live: true, rpcUrl: '', bundlerUrl: '', policy: POLICIES['conservador-live-v2']!, reviewMs: 1, waitBlockMs: 1, maxWaitBlocks: 1, ...(o.provisioned ? { remotePeers: { 143: { provision: async (x: unknown) => (o.provisioned!.push(x), { state: 'pending' }) } } } : {}), opsFlags: () => o.flags ?? { second_passkey_live: true }, opsScopedFlags: () => ({ approve_any_passkey: o.approveScope ?? [ctx.accountKey], ...(o.flag === false ? {} : { guardian_recovery: o.scope ?? [ctx.accountKey] }) }), tellRecovery: async (m: RecoveryStateMessage) => (o.tell?.(m), void told.push(m)), ...(o.shadow ? { shadow: true } : {}), ...(o.beta ? { opsBetaAccounts: () => o.beta } : {}) } as unknown as OperatorConfig
  const op = new Operator(cfg, client, relayer, store)
  const acc: AccountState = { accountKey: ctx.accountKey, ctx, trusted: true, active: false, grants: [], revoked: [], managedTokenIds: [], depositsAfter: '0', historyFromBlock: '0', epoch: 0, ops: [], seq: 0 }
  state.accounts[ctx.accountKey] = acc
  return { op, acc, sent, told, o }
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

describe('recovery with the recovery file: gate, lock, tick (#497)', () => {
  test('refused for an account with a Safe on another network or one on its way', async () => {
    const remote = world()
    remote.acc.remote = { chainId: 143, address: getAddress(`0x${'4e'.repeat(20)}`), spec: { chainId: 143, policyId: 'x', sessionKey: zeroAddress, validAfter: 0, validUntil: 1, capUsdc: '0' }, permissionIds: [] } as unknown as AccountState['remote']
    expect(await code(remote.op.prepareGuardianRecovery(ctx, {}))).toBe('RECOVERY_NOT_OFFERED_MULTICHAIN')
    const sibling = world()
    sibling.op.siblingStarted = () => true
    expect(await code(sibling.op.prepareGuardianRecovery(ctx, {}))).toBe('RECOVERY_NOT_OFFERED_MULTICHAIN')
    expect(await code(sibling.op.requestGuardianRecovery(ctx, {}))).toBe('RECOVERY_NOT_OFFERED_MULTICHAIN')
    // A Base account with no other Safe reaches the relay, which wants the file's request.
    expect(await code(world().op.prepareGuardianRecovery(ctx, {}))).toBe('BAD_REQUEST')
  })

  test('#493: `beta` in the scope covers a beta account; never an account the pull does not list as beta, and never `prod`', async () => {
    const key = ctx.accountKey.toLowerCase()
    expect(await code(world({ scope: ['beta'], beta: [key] }).op.prepareGuardianRecovery(ctx, {}))).toBe('BAD_REQUEST')
    expect(await code(world({ scope: ['beta'], beta: [] }).op.prepareGuardianRecovery(ctx, {}))).toBe('RECOVERY_NOT_OFFERED')
    expect(await code(world({ scope: ['beta'] }).op.prepareGuardianRecovery(ctx, {}))).toBe('RECOVERY_NOT_OFFERED')
    expect(await code(world({ scope: ['prod'], beta: [] }).op.prepareGuardianRecovery(ctx, {}))).toBe('RECOVERY_NOT_OFFERED')
  })

  test('a request still sending with no transaction may be retried with the file; one with a transaction may not', async () => {
    const unsent = world()
    unsent.acc.guardianRecovery = { ...record, state: 'sending', executeAfter: '0' }
    // Past the gate: the relay now wants the file's request (an empty body here).
    expect(await code(unsent.op.prepareGuardianRecovery(ctx, {}))).toBe('BAD_REQUEST')
    expect(await code(unsent.op.requestGuardianRecovery(ctx, {}))).toBe('PREPARE_NOT_FOUND')
    // A recovery that is bound does not block the next one (the new passkey may be lost in turn), nor any owner change.
    const finished = world()
    finished.acc.guardianRecovery = { ...record, state: 'bound' }
    expect(await code(finished.op.prepareGuardianRecovery(ctx, {}))).toBe('BAD_REQUEST')
    expect(await code(finished.op.requestGuardianRecovery(ctx, {}))).toBe('PREPARE_NOT_FOUND')
    expect(finished.op.ownerSetLock(ctx.accountKey)).not.toBeNull()
    // Until then it does (spec 018 RC-32): the passkey it installed could not sign in to cancel the next one.
    for (const state of ['done', 'home_ready'] as const) {
      const open = world()
      open.acc.guardianRecovery = { ...record, state }
      expect(await code(open.op.prepareGuardianRecovery(ctx, {}))).toBe('RECOVERY_PENDING')
      expect(await code(open.op.requestGuardianRecovery(ctx, {}))).toBe('RECOVERY_BUSY')
      expect(open.op.ownerSetLock(ctx.accountKey)).toBeNull()
    }
    // bound -> a new attempt -> cancelled on chain: the finished record comes back, and the lock is free.
    const again = world({ moduleNonce: 1n })
    const done = { ...record, state: 'bound' as const, told: 'bound' as const, owner: getAddress(`0x${'5b'.repeat(20)}`) }
    again.acc.guardianRecoveryDone = done
    again.acc.guardianRecovery = { ...record, state: 'waiting', ownersBefore: [SIGNER] }
    await again.op.tickGuardianRecoveries()
    expect(again.acc.guardianRecovery).toEqual(done)
    expect(again.acc.guardianRecoveryDone).toBeUndefined()
    expect(again.op.ownerSetLock(ctx.accountKey)).not.toBeNull()
    // bound -> a new attempt whose file was revoked (void, lock kept) -> the module nonce moves (cleared): the finished one is back.
    const voided = world({ guardians: [] })
    voided.acc.guardianRecoveryDone = done
    voided.acc.guardianRecovery = { ...record, state: 'sending', executeAfter: '0' }
    await voided.op.tickGuardianRecoveries()
    expect(voided.acc.guardianRecovery).toMatchObject({ state: 'sending', reported: 'void' })
    expect(voided.acc.guardianRecoveryDone).toEqual(done)
    expect(voided.op.ownerSetLock(ctx.accountKey)).toBeNull()
    const moved = world({ guardians: [], moduleNonce: 1n })
    moved.acc.guardianRecoveryDone = done
    moved.acc.guardianRecovery = { ...voided.acc.guardianRecovery! }
    await moved.op.tickGuardianRecoveries()
    expect(moved.acc.guardianRecovery).toEqual(done)
    expect(moved.acc.guardianRecoveryDone).toBeUndefined()
    expect(moved.op.ownerSetLock(ctx.accountKey)).not.toBeNull()
    // bound -> a new attempt -> the owners changed to someone else's: `taken` keeps the lock, the finished one is settled.
    const taken = world({ chainOwners: [getAddress(`0x${'5c'.repeat(20)}`) as Address] })
    taken.acc.guardianRecoveryDone = done
    taken.acc.guardianRecovery = { ...record, state: 'waiting' }
    await taken.op.tickGuardianRecoveries()
    expect(taken.acc.guardianRecovery?.state).toBe('taken')
    expect(taken.acc.guardianRecoveryDone).toBeUndefined()
    expect(taken.op.ownerSetLock(ctx.accountKey)).toBeNull()
    // Its transaction still pending: not retried.
    const sent = world({ pendingTx: true })
    sent.acc.guardianRecovery = { ...record, state: 'sending', executeAfter: '0', txHash: `0x${'ee'.repeat(32)}` }
    expect(await code(sent.op.prepareGuardianRecovery(ctx, {}))).toBe('RECOVERY_PENDING')
    expect(await code(sent.op.requestGuardianRecovery(ctx, {}))).toBe('RECOVERY_BUSY')
    // Its transaction pending nowhere (dropped, replaced) or reverted: the file may send it again (single use on chain).
    for (const o of [{}, { receipt: 'reverted' as const }]) {
      const dropped = world(o)
      dropped.acc.guardianRecovery = { ...record, state: 'sending', executeAfter: '0', txHash: `0x${'ee'.repeat(32)}`, reported: 'stale' }
      expect(await code(dropped.op.prepareGuardianRecovery(ctx, {}))).toBe('BAD_REQUEST')
      expect(await code(dropped.op.requestGuardianRecovery(ctx, {}))).toBe('PREPARE_NOT_FOUND')
    }
  })

  test('while a relayed recovery waits, the owner set is locked and a second one is refused', async () => {
    const { op, acc } = world()
    const free = op.ownerSetLock(ctx.accountKey)
    expect(free).not.toBeNull()
    free!()
    acc.guardianRecovery = record
    expect(op.ownerSetLock(ctx.accountKey)).toBeNull()
    expect(await code(op.prepareGuardianRecovery(ctx, {}))).toBe('RECOVERY_PENDING')
    expect(await code(op.requestGuardianRecovery(ctx, {}))).toBe('RECOVERY_BUSY')
  })

  test('flag off at the operator: no new request, and the tick sends nothing', async () => {
    const off = world({ flag: false, request: { guardiansApprovalCount: 1n, newThreshold: 1n, executeAfter: 2_000n, newOwners: [owner.address] }, now: 5_000n })
    expect(await code(off.op.prepareGuardianRecovery(ctx, {}))).toBe('RECOVERY_NOT_OFFERED')
    off.acc.guardianRecovery = { ...record }
    await off.op.tickGuardianRecoveries()
    expect(off.sent).toHaveLength(0)
    expect(off.acc.guardianRecovery).toEqual(record)
  })

  test('tick: kept while it waits, never finalizes a request for other owners, frees the lock only once cancelled', async () => {
    const waiting = world({ request: { guardiansApprovalCount: 1n, newThreshold: 1n, executeAfter: 2_000n, newOwners: [owner.address] } })
    waiting.acc.guardianRecovery = { ...record }
    await waiting.op.tickGuardianRecoveries()
    expect(waiting.acc.guardianRecovery).toEqual(record)
    expect(waiting.sent).toHaveLength(0)

    const foreign = world({ request: { guardiansApprovalCount: 1n, newThreshold: 1n, executeAfter: 500n, newOwners: [getAddress(`0x${'5a'.repeat(20)}`) as Address] }, now: 5_000n })
    foreign.acc.guardianRecovery = { ...record }
    await foreign.op.tickGuardianRecoveries()
    expect(foreign.acc.guardianRecovery).toEqual(record)
    expect(foreign.sent).toHaveLength(0)

    const due = world({ request: { guardiansApprovalCount: 1n, newThreshold: 1n, executeAfter: 2_000n, newOwners: [owner.address] }, now: 2_000n })
    due.acc.guardianRecovery = { ...record }
    await due.op.tickGuardianRecoveries()
    // The finalize was sent (it did not land here): the record stays for the next pass.
    expect(due.sent).toHaveLength(1)
    expect(due.acc.guardianRecovery).toEqual(record)

    const cancelled = world({ moduleNonce: 1n })
    cancelled.acc.guardianRecovery = { ...record }
    await cancelled.op.tickGuardianRecoveries()
    expect(cancelled.acc.guardianRecovery).toBeUndefined()
    expect(cancelled.op.ownerSetLock(ctx.accountKey)).not.toBeNull()
  })

  test('tick: once the owners changed (done and not final, or by someone else) the record and the lock stay', async () => {
    const done = world({ chainOwners: [owner.address] })
    done.acc.guardianRecovery = { ...record }
    await done.op.tickGuardianRecoveries()
    expect(done.acc.guardianRecovery?.state).toBe('done')
    expect(done.sent).toHaveLength(0)
    expect(done.op.ownerSetLock(ctx.accountKey)).toBeNull()

    const taken = world({ chainOwners: [getAddress(`0x${'5a'.repeat(20)}`) as Address] })
    taken.acc.guardianRecovery = { ...record }
    await taken.op.tickGuardianRecoveries()
    expect(taken.acc.guardianRecovery?.state).toBe('taken')
    expect(taken.op.ownerSetLock(ctx.accountKey)).toBeNull()
  })

  test('tick: a request whose send outcome was unknown is settled from the chain', async () => {
    const sending = { ...record, state: 'sending' as const, executeAfter: '0', requestedAt: new Date().toISOString() }
    // Seen on chain: it waits now.
    const seen = world({ request: { guardiansApprovalCount: 1n, newThreshold: 1n, executeAfter: 2_000n, newOwners: [owner.address] } })
    seen.acc.guardianRecovery = { ...sending }
    await seen.op.tickGuardianRecoveries()
    expect(seen.acc.guardianRecovery).toMatchObject({ state: 'waiting', executeAfter: '2000' })
    // Not on chain yet, recent: kept (lock held).
    const pending = world()
    pending.acc.guardianRecovery = { ...sending }
    await pending.op.tickGuardianRecoveries()
    expect(pending.acc.guardianRecovery?.state).toBe('sending')
    expect(pending.op.ownerSetLock(ctx.accountKey)).toBeNull()
    const old = { ...sending, txHash: `0x${'ee'.repeat(32)}`, requestedAt: new Date(Date.now() - 31 * 60_000).toISOString() }
    // Old, its transaction not mined (pending somewhere, or unknown to this node), or no hash: kept and reported, never dropped.
    for (const rec of [old, { ...old, txHash: undefined }]) {
      const w = world()
      w.acc.guardianRecovery = { ...rec }
      await w.op.tickGuardianRecoveries()
      expect(w.acc.guardianRecovery?.state).toBe('sending')
    }
    // A failed read settles nothing.
    const down = world({ receipt: 'rpc-down' })
    down.acc.guardianRecovery = { ...old }
    await down.op.tickGuardianRecoveries()
    expect(down.acc.guardianRecovery?.state).toBe('sending')
    // Its own transaction reverted, the signed nonce unspent: anyone can resend the public signature, so kept (lock held).
    const reverted = world({ receipt: 'reverted' })
    reverted.acc.guardianRecovery = { ...old }
    await reverted.op.tickGuardianRecoveries()
    expect(reverted.acc.guardianRecovery).toMatchObject({ state: 'sending', reported: 'reverted' })
    // ownerSetLock returns null when the lock cannot be taken: held by the record.
    expect(reverted.op.ownerSetLock(ctx.accountKey)).toBeNull()
    // The file revoked as guardian: its signature cannot land now but could once it is a guardian again (nonce unspent),
    // so the record and the lock stay (`void`, reported once).
    const revoked = world({ receipt: 'reverted', guardians: [] })
    revoked.acc.guardianRecovery = { ...old }
    await revoked.op.tickGuardianRecoveries()
    expect(revoked.acc.guardianRecovery).toMatchObject({ state: 'sending', reported: 'void' })
    expect(revoked.op.ownerSetLock(ctx.accountKey)).toBeNull()
    // A waiting record read from a node behind its request (nothing waits, module nonce unmoved): never released.
    const behind = world()
    behind.acc.guardianRecovery = { ...record }
    await behind.op.tickGuardianRecoveries()
    expect(behind.acc.guardianRecovery).toEqual(record)
    // Landed and cancelled (the module nonce moved): dropped.
    const moved = world({ moduleNonce: 1n })
    moved.acc.guardianRecovery = { ...sending }
    await moved.op.tickGuardianRecoveries()
    expect(moved.acc.guardianRecovery).toBeUndefined()
  })
})

describe('the relay after the broadcast (#497)', () => {
  test('the hash is on disk before the read-back; a read-back that does not confirm is RECOVERY_UNSETTLED, never "nothing was sent"', async () => {
    const { GuardianRecoveryRelay } = await import('../src/guardian-recovery.ts')
    const { recoveryRequestMessage } = await import('@mamoru/account/guardian/recovery')
    const { recoveryTypedData } = await import('@mamoru/account/guardian')
    let reads = 0
    const client = {
      getCode: async () => '0x6080',
      call: async () => ({ data: '0x' }),
      readContract: async ({ functionName }: { functionName: string }) => {
        if (functionName === 'getRecoveryRequest') reads++
        switch (functionName) {
          case 'getOwners':
            return owners
          case 'getThreshold':
          case 'threshold':
            return 1n
          case 'nonce':
            return 0n
          case 'getModulesPaginated':
            return [[], '0x0000000000000000000000000000000000000001']
          case 'getStorageAt':
            return pad('0x00', { size: 32 })
          case 'isModuleEnabled':
            return true
          case 'getGuardians':
            return [file.address]
          case 'getRecoveryRequest':
            return none
          default:
            throw new Error(functionName)
        }
      },
    } as unknown as PublicClient
    const relay = new GuardianRecoveryRelay({ chainId: 8453, registry: baseRegistry, client, relayer: () => getAddress(`0x${'7'.repeat(40)}`), send: async () => ({ hash: `0x${'ab'.repeat(32)}` as Hex, receipt: {} as never }) })
    // The passkey factory's code-hash check needs real code (the fork test runs it); stubbed here.
    ;(relay as unknown as { factoryReady: () => Promise<boolean> }).factoryReady = async () => true
    const nonce = 'unit-nonce-497-0000000000'
    const issuedAt = new Date().toISOString()
    const message = recoveryRequestMessage({ domain: 'app.mamoru.lol', account: ctx.address as Address, guardian: file.address, newOwner: owner.address, chainIds: [8453], nonce, issuedAt })
    const t = await relay.prepare({ accountKey: 'k', safe: ctx.address as Address }, { guardian: file.address, newPasskey: { x: record.x, y: record.y }, proof: { message, signature: await file.signMessage({ message }) }, nonce, issuedAt, domain: 'app.mamoru.lol' })
    const signature = await file.signTypedData(recoveryTypedData({ chainId: 8453, safe: ctx.address as Address, newOwners: [owner.address], nonce: 0n }))
    const persisted: RecoveryRecord[] = []
    const e = await relay.request({ accountKey: 'k', safe: ctx.address as Address }, { prepareId: t.prepareId, signature }, (r) => void persisted.push({ ...r })).catch((x: unknown) => x as { status: number; code: string })
    expect(e).toMatchObject({ status: 503, code: 'RECOVERY_UNSETTLED' })
    expect(persisted.map((r) => [r.state, r.txHash ?? null])).toEqual([
      ['sending', null],
      ['sending', `0x${'ab'.repeat(32)}`],
    ])
    expect(reads).toBeGreaterThan(1)
  })

  test('ops release: refused while a request waits on chain; otherwise ends the attempt (a finished one comes back), `all` drops both', async () => {
    const waiting = world({ request: { guardiansApprovalCount: 1n, newThreshold: 1n, executeAfter: 2_000n, newOwners: [owner.address] } })
    waiting.acc.guardianRecovery = { ...record, state: 'sending', executeAfter: '0' }
    expect(await code(waiting.op.releaseGuardianRecovery(ctx.accountKey, 'stuck since monday', false))).toBe('RECOVERY_PENDING')
    const stuck = world()
    expect(await code(stuck.op.releaseGuardianRecovery(ctx.accountKey, 'stuck since monday', false))).toBe('NO_RECOVERY_RECORD')
    const done = { ...record, state: 'done' as const, owner: getAddress(`0x${'5b'.repeat(20)}`) }
    stuck.acc.guardianRecoveryDone = done
    stuck.acc.guardianRecovery = { ...record, state: 'taken' }
    expect(await code(stuck.op.releaseGuardianRecovery(ctx.accountKey, 'short', false))).toBe('BAD_REQUEST')
    expect(await stuck.op.releaseGuardianRecovery(ctx.accountKey, 'taken by an owner change, checked', false)).toEqual({ released: ['taken'], kept: 'done' })
    expect(stuck.acc.guardianRecovery).toEqual(done)
    expect(stuck.op.ownerSetLock(ctx.accountKey)).toBeNull()
    expect(await stuck.op.releaseGuardianRecovery(ctx.accountKey, 'bound to the new owner, checked', true)).toEqual({ released: ['done'], kept: null })
    expect(stuck.op.ownerSetLock(ctx.accountKey)).not.toBeNull()
  })

  test('ops release holds the owner-set lock throughout, and refuses a record whose transaction is in flight or unreadable', async () => {
    const tx = `0x${'ee'.repeat(32)}` as const
    const inflight = world({ pendingTx: true })
    inflight.acc.guardianRecovery = { ...record, state: 'sending', executeAfter: '0', txHash: tx }
    expect(await code(inflight.op.releaseGuardianRecovery(ctx.accountKey, 'looks stuck to me', false))).toBe('RECOVERY_IN_FLIGHT')
    const unreadable = world({ receipt: 'rpc-down' })
    unreadable.acc.guardianRecovery = { ...record, state: 'sending', executeAfter: '0', txHash: tx }
    expect(await code(unreadable.op.releaseGuardianRecovery(ctx.accountKey, 'looks stuck to me', false))).toBe('RECOVERY_IN_FLIGHT')
    expect(unreadable.acc.guardianRecovery?.txHash).toBe(tx)
    // While a release runs, a retry cannot take the hold (and the release refuses while one runs).
    const busy = world()
    busy.acc.guardianRecovery = { ...record, state: 'sending', executeAfter: '0' }
    const hold = (busy.op as unknown as { recoveryRetryHold: (k: string) => (() => void) | null }).recoveryRetryHold(ctx.accountKey)
    expect(hold).not.toBeNull()
    expect(await code(busy.op.releaseGuardianRecovery(ctx.accountKey, 'looks stuck to me', false))).toBe('RECOVERY_BUSY')
    hold!()
    expect(await busy.op.releaseGuardianRecovery(ctx.accountKey, 'never signed, checked', false)).toEqual({ released: ['sending'], kept: null })
  })

  test('a recovery start takes the hold before deciding; a design-C remote is never provisioned while a recovery record exists', async () => {
    const held = world()
    held.acc.guardianRecovery = { ...record, state: 'sending', executeAfter: '0' }
    const hold = (held.op as unknown as { recoveryRetryHold: (k: string) => (() => void) | null }).recoveryRetryHold(ctx.accountKey)
    expect(await code(held.op.prepareGuardianRecovery(ctx, {}))).toBe('RECOVERY_PENDING')
    expect(await code(held.op.requestGuardianRecovery(ctx, {}))).toBe('RECOVERY_BUSY')
    hold!()
    expect(await code(held.op.prepareGuardianRecovery(ctx, {}))).toBe('BAD_REQUEST')

    const provisioned: unknown[] = []
    const remote = world({ provisioned })
    // otto/mamoru#335: a design-C remote is provisioned only where v6 has a bucket; give it one, so what stops it here is the recovery hold.
    ;(remote.op as unknown as { cfg: { v6Policy: unknown } }).cfg.v6Policy = { remoteBuckets: [{ chainId: 143 }] }
    remote.acc.active = true
    remote.acc.remote = { chainId: 143, address: getAddress(`0x${'4e'.repeat(20)}`), spec: { chainId: 143, policyId: 'x', sessionKey: zeroAddress, validAfter: 0, validUntil: 1, capUsdc: 'x' }, permissionIds: [] } as unknown as AccountState['remote']
    remote.acc.guardianRecovery = { ...record }
    await remote.op.provisionRemote(remote.acc)
    expect(provisioned).toHaveLength(0)
    // The same account with no recovery record is provisioned.
    delete remote.acc.guardianRecovery
    await remote.op.provisionRemote(remote.acc).catch(() => undefined)
    expect(provisioned).toHaveLength(1)
  })

  test('ops release: a transaction that lands between its reads is in flight, nothing is released', async () => {
    const tx = `0x${'ee'.repeat(32)}` as const
    // Not pending, no receipt at the first look; the module read shows nothing (behind); then the receipt is there.
    const race = world({ landsAfter: 1 })
    race.acc.guardianRecovery = { ...record, state: 'sending', executeAfter: '0', txHash: tx }
    expect(await code(race.op.releaseGuardianRecovery(ctx.accountKey, 'looks stuck to me', false))).toBe('RECOVERY_IN_FLIGHT')
    expect(race.acc.guardianRecovery).toMatchObject({ state: 'sending', txHash: tx })
    expect(race.op.ownerSetLock(ctx.accountKey)).toBeNull()
    // Landed, and the module read is behind (the signed nonce unspent there) or shows no Safe: refused either way.
    const behind = world({ landsAfter: 1, moduleNonce: 0n })
    behind.acc.guardianRecovery = { ...record, state: 'sending', executeAfter: '0', txHash: tx }
    expect(await code(behind.op.releaseGuardianRecovery(ctx.accountKey, 'looks stuck to me', false))).toBe('RECOVERY_IN_FLIGHT')
    const noSafe = world({ noCode: true })
    noSafe.acc.guardianRecovery = { ...record, state: 'sending', executeAfter: '0', txHash: tx }
    expect(await code(noSafe.op.releaseGuardianRecovery(ctx.accountKey, 'looks stuck to me', false))).toBe('RECOVERY_IN_FLIGHT')
    expect(noSafe.acc.guardianRecovery?.state).toBe('sending')
    // Landed and the read shows the nonce spent with nothing waiting (landed, then cancelled): released.
    const spent = world({ landsAfter: 1, moduleNonce: 1n })
    spent.acc.guardianRecovery = { ...record, state: 'sending', executeAfter: '0', txHash: tx }
    expect(await spent.op.releaseGuardianRecovery(ctx.accountKey, 'landed and cancelled, checked', false)).toEqual({ released: ['sending'], kept: null })
    // Never landed (no receipt at either look, pending nowhere): released.
    const gone = world()
    gone.acc.guardianRecovery = { ...record, state: 'sending', executeAfter: '0', txHash: tx }
    expect(await gone.op.releaseGuardianRecovery(ctx.accountKey, 'dropped by the node, checked', false)).toEqual({ released: ['sending'], kept: null })
  })

  test('ops release: one status read before and after the module read; landed at either look needs the nonce spent', async () => {
    const tx = `0x${'ee'.repeat(32)}` as const
    const run = async (txSeq: Array<'landed' | 'reverted' | 'pending' | 'absent' | 'error'>, moduleNonce = 0n) => {
      const w = world({ txSeq, moduleNonce })
      w.acc.guardianRecovery = { ...record, state: 'sending', executeAfter: '0', txHash: tx }
      const out = await code(w.op.releaseGuardianRecovery(ctx.accountKey, 'looks stuck to me', false))
      return { out, w }
    }
    // (a) Two replicas: the first sees the mined receipt, the module read and the second read hit one a block behind
    // (no receipt, no request, nonce unspent): in flight, nothing released.
    const stale = await run(['landed', 'absent'])
    expect(stale.out).toBe('RECOVERY_IN_FLIGHT')
    expect(stale.w.acc.guardianRecovery).toMatchObject({ state: 'sending', txHash: tx })
    expect(stale.w.op.ownerSetLock(ctx.accountKey)).toBeNull()
    // (b) Not in the mempool at the first look, pending at the second: refused.
    const late = await run(['absent', 'pending'])
    expect(late.out).toBe('RECOVERY_IN_FLIGHT')
    expect(late.w.acc.guardianRecovery?.state).toBe('sending')
    expect((await run(['pending', 'absent'])).out).toBe('RECOVERY_IN_FLIGHT')
    // (c) Landed at both looks and the module shows the signed nonce spent with nothing waiting: released.
    const spent = await run(['landed', 'landed'], 1n)
    expect(spent.out).toBe('OK')
    expect(spent.w.acc.guardianRecovery).toBeUndefined()
    // Landed at both, nonce unspent: refused.
    expect((await run(['landed', 'landed'])).out).toBe('RECOVERY_IN_FLIGHT')
    // (d) A failed read at either look: refused.
    expect((await run(['error', 'absent'])).out).toBe('RECOVERY_IN_FLIGHT')
    const errAfter = await run(['absent', 'error'])
    expect(errAfter.out).toBe('RECOVERY_IN_FLIGHT')
    expect(errAfter.w.acc.guardianRecovery?.state).toBe('sending')
    expect((await run(['landed', 'error'], 1n)).out).toBe('RECOVERY_IN_FLIGHT')
    // Absent or reverted at both looks: the request never landed, released.
    expect((await run(['absent', 'absent'])).out).toBe('OK')
    expect((await run(['reverted', 'reverted'])).out).toBe('OK')
  })
})

// otto/mamoru#613, spec 018 T3: from the finalize to the state the app is told, for an account with one Safe.
describe('home ready and bound (spec 018 RC-31 to RC-34, RC-38)', () => {
  const K3 = owner.address as Address
  const stranger = getAddress(`0x${'5a7e'.repeat(10)}`) as Address
  const added = getAddress(`0x${'5a7f'.repeat(10)}`) as Address
  const message = (state: 'home_ready' | 'bound'): RecoveryStateMessage => ({ accountKey: ctx.accountKey, chainId: 8453, safe: getAddress(ctx.address) as Address, newOwner: K3, state, block: Number(FINAL) })
  const due: Request = { guardiansApprovalCount: 1n, newThreshold: 1n, executeAfter: 2_000n, newOwners: [K3] }
  type Inside = { prepared: Map<string, unknown>; guardianRelay(): Inside; guardianRecoveryRelay(): Inside; backupOwnerRelay(): Inside; reconcileSoon(a: AccountState): void }
  const armedBy = (acc: AccountState, more: Partial<NonNullable<AccountState['armed']>> = {}) => {
    acc.armed = { opId: 'op-1', tx: { nonce: 0n }, safeTxHash: '0x', signature: '0x', grants: [], ...more } as unknown as AccountState['armed']
    acc.ops = [{ opId: 'op-1', kind: 'activate', state: 'pending', code: 'ARMED', at: '', updatedAt: '' }] as unknown as AccountState['ops']
  }
  const alerts = async (run: () => Promise<void>): Promise<string[]> => {
    const spy = spyOn(console, 'error').mockImplementation(() => {})
    try {
      await run()
      return spy.mock.calls.map((c) => String(c[0])).filter((l) => l.startsWith('[alert]'))
    } finally {
      spy.mockRestore()
    }
  }

  test('RCS-44: neither state until a finalized block shows the new passkey; a finalize a reorg drops is sent again', async () => {
    const w = world({ chainOwners: [K3], moduleNonce: 1n })
    w.acc.guardianRecovery = { ...record }
    armedBy(w.acc)
    const tick = () => w.op.tickGuardianRecoveries()
    await tick()
    await tick()
    expect(w.acc.guardianRecovery?.state).toBe('done')
    expect([w.told, w.sent, w.op.ownerSetLock(ctx.accountKey)]).toEqual([[], [], null])
    // The signers of before may be the owners again: nothing of theirs is dropped yet.
    expect(w.acc.armed?.opId).toBe('op-1')
    // The finalize is gone: the request waits again and its delay is over.
    Object.assign(w.o, { chainOwners: owners, request: due, now: 5_000n })
    await tick()
    expect(w.sent).toHaveLength(1)
    expect([w.told, w.op.ownerSetLock(ctx.accountKey)]).toEqual([[], null])
    // Back, and a finalized block that cannot be read says nothing either.
    Object.assign(w.o, { chainOwners: [K3], request: none, finalOwners: 'down' })
    await tick()
    expect([w.acc.guardianRecovery?.state, w.told]).toEqual(['done', []])
    Object.assign(w.o, { finalOwners: [K3, stranger] })
    await tick()
    expect([w.acc.guardianRecovery?.state, w.told]).toEqual(['done', []])
    Object.assign(w.o, { finalOwners: [K3] })
    await tick()
    expect(w.acc.guardianRecovery).toMatchObject({ state: 'bound', told: 'bound' })
    expect(w.told).toEqual([message('bound')])
    expect(w.op.ownerSetLock(ctx.accountKey)).not.toBeNull()
  })

  test('RCS-44: cancelled after the reorg, the lock is free and the app is told nothing', async () => {
    const w = world({ moduleNonce: 1n })
    w.acc.guardianRecovery = { ...record, state: 'done' }
    await w.op.tickGuardianRecoveries()
    expect(w.acc.guardianRecovery).toBeUndefined()
    expect(w.told).toEqual([])
    expect(w.op.ownerSetLock(ctx.accountKey)).not.toBeNull()
  })

  test('RC-31: a recovery someone else finalized is bound by the same pass, whatever the flags (RC-50: the chain is still read)', async () => {
    for (const o of [{}, { flag: false }, { flags: {} }, { approveScope: [] }]) {
      const w = world({ chainOwners: [K3], finalOwners: [K3], moduleNonce: 1n, ...o })
      w.acc.guardianRecovery = { ...record }
      await w.op.tickGuardianRecoveries()
      expect(w.acc.guardianRecovery).toMatchObject({ state: 'bound', told: 'bound' })
      expect([w.told, w.sent]).toEqual([[message('bound')], []])
    }
  })

  test('RC-50: guardian_recovery alone starts and finalizes nothing: it needs approve_any_passkey and second_passkey_live', async () => {
    const without: WorldOptions[] = [{ flags: {} }, { flags: { second_passkey_live: false } }, { approveScope: [] }, { flag: false }]
    for (const o of without) {
      const w = world({ request: due, now: 5_000n, ...o })
      expect(await code(w.op.prepareGuardianRecovery(ctx, {}))).toBe('RECOVERY_NOT_OFFERED')
      w.acc.guardianRecovery = { ...record }
      await w.op.tickGuardianRecoveries()
      expect([w.sent, w.acc.guardianRecovery]).toEqual([[], record])
      // Cancelled with the flag off: the lock is still released.
      Object.assign(w.o, { request: none, moduleNonce: 1n })
      await w.op.tickGuardianRecoveries()
      expect(w.acc.guardianRecovery).toBeUndefined()
    }
  })

  test('RCS-45, RC-34: what the lost signers signed or prepared goes, only of this account; the engine\'s permission stays', async () => {
    const w = world({ chainOwners: [K3], finalOwners: [K3], moduleNonce: 1n })
    const op = w.op as unknown as Inside
    const stores = [op, op.guardianRelay(), op.guardianRecoveryRelay(), op.backupOwnerRelay()]
    for (const s of stores) for (const k of [ctx.accountKey, 'other']) s.prepared.set(`p-${k}`, { accountKey: k })
    w.acc.guardianRecovery = { ...record }
    w.acc.active = true
    const grants = [{ grant: { policyId: 'x' } }] as unknown as AccountState['grants']
    w.acc.grants = grants
    w.acc.gen = 4
    armedBy(w.acc)
    await w.op.tickGuardianRecoveries()
    expect(w.acc.armed).toBeUndefined()
    expect(w.acc.ops[0]).toMatchObject({ state: 'failed', code: 'SIGNER_REPLACED' })
    for (const s of stores) expect([...s.prepared.keys()]).toEqual(['p-other'])
    expect([w.acc.active, w.acc.grants, w.acc.gen]).toEqual([true, grants, 5])
    // Once: the next passes leave what the new passkey prepares and arms.
    op.prepared.set('p-new', { accountKey: ctx.accountKey })
    armedBy(w.acc)
    await w.op.tickGuardianRecoveries()
    expect([op.prepared.has('p-new'), w.acc.armed?.opId, w.acc.gen]).toEqual([true, 'op-1', 5])
  })

  test('RCS-45: an armed approval already handed to a provider is settled from the chain, not called failed for good', async () => {
    const w = world({ chainOwners: [K3], finalOwners: [K3], moduleNonce: 1n })
    const settled: string[] = []
    ;(w.op as unknown as Inside).reconcileSoon = (a) => void settled.push(a.accountKey)
    w.acc.guardianRecovery = { ...record }
    armedBy(w.acc, { execSent: true })
    await w.op.tickGuardianRecoveries()
    expect(w.acc.armed).toBeUndefined()
    expect(w.acc.ops[0]).toMatchObject({ state: 'failed', code: 'OWNER_TX_ERROR' })
    expect(settled).toEqual([ctx.accountKey])
  })

  test('RC-33: told again until the app answers, reported once, and told by a later version of the process too', async () => {
    let down = true
    const w = world({ chainOwners: [K3], finalOwners: [K3], moduleNonce: 1n, tell: () => { if (down) throw new Error('the Worker answered 503') } })
    w.acc.guardianRecovery = { ...record }
    const said = await alerts(async () => {
      for (let i = 0; i < 3; i++) await w.op.tickGuardianRecoveries()
    })
    expect(said.filter((l) => l.includes('could not be told'))).toHaveLength(1)
    expect(w.acc.guardianRecovery).toMatchObject({ state: 'bound' })
    expect(w.acc.guardianRecovery?.told).toBeUndefined()
    down = false
    await w.op.tickGuardianRecoveries()
    await w.op.tickGuardianRecoveries()
    expect([w.told, w.acc.guardianRecovery?.told]).toEqual([[message('bound')], 'bound'])
    // A new attempt started before it was told: the finished one is told from where it was put aside.
    const aside = world({ request: due })
    aside.acc.guardianRecoveryDone = { ...record, state: 'bound', finalBlock: Number(FINAL) }
    aside.acc.guardianRecovery = { ...record, owner: stranger }
    await aside.op.tickGuardianRecoveries()
    expect(aside.told).toEqual([message('bound')])
    // A shadow follows the live operator's records: it neither sends nor tells.
    const shadow = world({ chainOwners: [K3], finalOwners: [K3], moduleNonce: 1n, shadow: true })
    shadow.acc.guardianRecovery = { ...record, state: 'bound', finalBlock: Number(FINAL) }
    await shadow.op.tickGuardianRecoveries()
    expect(shadow.told).toEqual([])
  })

  test('RC-32: an account that has another Safe by then is home ready, not bound: told so, and the lock stays', async () => {
    const w = world({ chainOwners: [K3], finalOwners: [K3], moduleNonce: 1n })
    w.acc.guardianRecovery = { ...record }
    let other = true
    w.op.siblingStarted = () => other
    await w.op.tickGuardianRecoveries()
    await w.op.tickGuardianRecoveries()
    expect(w.acc.guardianRecovery).toMatchObject({ state: 'home_ready', told: 'home_ready' })
    expect(w.op.ownerSetLock(ctx.accountKey)).toBeNull()
    armedBy(w.acc)
    other = false
    await w.op.tickGuardianRecoveries()
    expect(w.told).toEqual([message('home_ready'), message('bound')])
    // What the new passkey armed in between is its own.
    expect(w.acc.armed?.opId).toBe('op-1')
    expect(w.op.ownerSetLock(ctx.accountKey)).not.toBeNull()
  })

  test('RCS-55: cancelled and a signer added within one pass: cancelled, the lock is free', async () => {
    const w = world({ chainOwners: [added, SIGNER], moduleNonce: 1n })
    w.acc.guardianRecovery = { ...record }
    const said = await alerts(() => w.op.tickGuardianRecoveries())
    expect(w.acc.guardianRecovery).toBeUndefined()
    expect([said, w.told]).toEqual([[], []])
    expect(w.op.ownerSetLock(ctx.accountKey)).not.toBeNull()
  })

  test('RC-28: the same owners with the signed nonce unspent: the request can still land, so the record and the lock stay', async () => {
    const w = world({ chainOwners: [added, SIGNER] })
    w.acc.guardianRecovery = { ...record }
    await w.op.tickGuardianRecoveries()
    expect(w.acc.guardianRecovery).toEqual(record)
    expect(w.op.ownerSetLock(ctx.accountKey)).toBeNull()
  })

  test('RCS-56: owners none of which is known for the account: held by others, said once; released if one is an owner again', async () => {
    const w = world({ chainOwners: [stranger], moduleNonce: 1n })
    w.acc.guardianRecovery = { ...record }
    const said = await alerts(async () => {
      await w.op.tickGuardianRecoveries()
      await w.op.tickGuardianRecoveries()
    })
    expect(said).toHaveLength(1)
    expect(said[0]).toContain('held by others')
    expect(w.acc.guardianRecovery?.state).toBe('taken')
    expect(w.op.ownerSetLock(ctx.accountKey)).toBeNull()
    expect(w.told).toEqual([])
    expect(await w.op.guardianStatus(ctx)).toMatchObject({ state: 'deployed', heldByOthers: true })
    Object.assign(w.o, { chainOwners: [stranger, SIGNER] })
    await w.op.tickGuardianRecoveries()
    expect(w.acc.guardianRecovery).toBeUndefined()
    expect(w.op.ownerSetLock(ctx.accountKey)).not.toBeNull()
    expect(await w.op.guardianStatus(ctx)).not.toHaveProperty('heldByOthers')
  })

  test('the new passkey among other owners is no recovery to bind: the lock is free, the app is told nothing, ops is', async () => {
    const w = world({ chainOwners: [added, K3], finalOwners: [added, K3], moduleNonce: 1n })
    w.acc.guardianRecovery = { ...record, state: 'done' }
    const said = await alerts(() => w.op.tickGuardianRecoveries())
    expect(w.acc.guardianRecovery).toBeUndefined()
    expect([said.length, w.told]).toEqual([1, []])
    expect(w.op.ownerSetLock(ctx.accountKey)).not.toBeNull()
  })

  test('RCS-65: the record gone, by whichever way it goes, the lost passkey opens no Safe on Ethereum, with approve_any_passkey off too', async () => {
    const later = getAddress(`0x${'5a80'.repeat(10)}`) as Address
    const gone: Record<string, () => Promise<ReturnType<typeof world>>> = {
      'the new passkey is an owner among others': async () => {
        const w = world({ approveScope: [], chainOwners: [added, K3], finalOwners: [added, K3], moduleNonce: 1n })
        w.acc.guardianRecovery = { ...record, state: 'done' }
        await alerts(() => w.op.tickGuardianRecoveries())
        return w
      },
      'a cancel, and the owner changed after it': async () => {
        const w = world({ approveScope: [], moduleNonce: 1n })
        w.acc.guardianRecovery = { ...record, state: 'done' }
        await w.op.tickGuardianRecoveries()
        w.o.chainOwners = [later]
        return w
      },
      'released by ops': async () => {
        const w = world({ approveScope: [], chainOwners: [K3], moduleNonce: 1n })
        w.acc.guardianRecovery = { ...record, state: 'bound' }
        await alerts(async () => void (await w.op.releaseGuardianRecovery(ctx.accountKey, 'bound to the new owner, checked', true)))
        return w
      },
      'superseded by an owner change, then released': async () => {
        const w = world({ approveScope: [], chainOwners: [stranger], moduleNonce: 1n })
        w.acc.guardianRecoveryDone = { ...record, state: 'bound', owner: later }
        w.acc.guardianRecovery = { ...record }
        await alerts(async () => {
          await w.op.tickGuardianRecoveries()
          expect([w.acc.guardianRecovery?.state, w.acc.guardianRecoveryDone]).toEqual(['taken', undefined])
          await w.op.releaseGuardianRecovery(ctx.accountKey, 'taken by an owner change, checked', false)
        })
        return w
      },
    }
    // Ethereum: no Safe yet, 1 ETH where it will be, and a price.
    const l1 = {
      getCode: async () => undefined,
      getBalance: async () => 10n ** 18n,
      simulateContract: async () => ({ result: [3_000_000_000n, 0n, 0, 0n] }),
      readContract: async ({ functionName }: { functionName: string }) => {
        if (functionName === 'latestRoundData') return [1n, 3_000n * 10n ** 8n, 0n, BigInt(Math.floor(Date.now() / 1000)), 1n]
        throw new Error(functionName)
      },
    } as unknown as PublicClient
    const convert = (w: ReturnType<typeof world>) => {
      const bo = new BridgeOut(l1, { address: `0x${'7'.repeat(40)}`, send: async () => Promise.reject(new Error('unused')) } as never, mkdtempSync(join(tmpdir(), 'mamoru-rcs65-')), fetch, Date.now, undefined, () => true)
      bo.approverOf = (c) => w.op.approverOf(c)
      bo.homeOwnersNow = (c) => w.op.homeOwnersNow(c)
      return code(bo.prepareConvert(ctx))
    }
    for (const [how, run] of Object.entries(gone)) {
      const w = await run()
      expect([how, w.acc.guardianRecovery, w.acc.guardianRecoveryDone]).toEqual([how, undefined, undefined])
      expect([how, await convert(w)]).toEqual([how, 'SIGNER_NOT_OWNER'])
    }
    // The same request goes through while the home has the first passkey.
    expect(await convert(world({ approveScope: [] }))).toBe('OK')
  })

  test('a finished recovery no finalized block shows for an hour is reported once', async () => {
    const w = world({ chainOwners: [K3], moduleNonce: 1n })
    w.acc.guardianRecovery = { ...record, state: 'done', doneAt: new Date(Date.now() - 50 * 60_000).toISOString() }
    const run = () => alerts(() => w.op.tickGuardianRecoveries())
    expect(await run()).toEqual([])
    w.acc.guardianRecovery.doneAt = new Date(Date.now() - 61 * 60_000).toISOString()
    expect(await run()).toHaveLength(1)
    expect(await run()).toEqual([])
  })

  test('a record released, or replaced by a new attempt, while the chain was read: that pass writes neither of them', async () => {
    const next: RecoveryRecord = { ...record, state: 'sending', executeAfter: '0', recoveryNonce: '1' }
    const steps = [{ kind: 'cancelled' }, { kind: 'taken', owners: [stranger] }, { kind: 'done' }, { kind: 'final', block: Number(FINAL) }, { kind: 'changed', owners: [K3, added] }, { kind: 'wait', executeAfter: 5n }] as const
    for (const step of steps) {
      for (const then of [undefined, next]) {
        const w = world()
        const read: RecoveryRecord = { ...record }
        w.acc.guardianRecovery = read
        const relay = (w.op as unknown as Inside).guardianRecoveryRelay() as unknown as { advance: () => Promise<unknown> }
        relay.advance = async () => {
          if (then) w.acc.guardianRecovery = { ...then }
          else delete w.acc.guardianRecovery
          return step
        }
        expect([step.kind, await alerts(() => w.op.tickGuardianRecoveries())]).toEqual([step.kind, []])
        expect(w.acc.guardianRecovery).toEqual(then as RecoveryRecord)
        expect([step.kind, read, w.told]).toEqual([step.kind, record, []])
      }
    }
  })

  test('RC-38: the nonce and the owners of one pass come from one block', async () => {
    const at: Array<bigint | undefined> = []
    const w = world({ at, moduleNonce: 1n })
    w.acc.guardianRecovery = { ...record }
    await w.op.tickGuardianRecoveries()
    expect(new Set(at)).toEqual(new Set([LATEST]))
    at.length = 0
    Object.assign(w.o, { chainOwners: [K3], finalOwners: [K3] })
    w.acc.guardianRecovery = { ...record, state: 'done' }
    await w.op.tickGuardianRecoveries()
    expect(new Set(at)).toEqual(new Set([FINAL]))
  })

  test('the message: signed over its path, body and time, from the Worker\'s own origin; done only when the Worker says this state', async () => {
    const now = Date.parse('2026-12-23T12:00:00Z')
    const calls: Array<{ url: string; init: RequestInit }> = []
    const teller = (answer: Response) => recoveryTeller({ url: 'https://app.example.com/', secret: 'unit-secret', now: () => now, fetch: async (url, init) => (calls.push({ url, init }), answer) })
    await teller(Response.json({ state: 'bound' }))(message('bound'))
    const { url, init } = calls[0]!
    const h = new Headers(init.headers)
    expect([url, init.method, h.get('origin')]).toEqual([`https://app.example.com${RECOVERY_STATE_PATH}`, 'POST', 'https://app.example.com'])
    expect(parseRecoveryState(JSON.parse(init.body as string))).toEqual(message('bound'))
    const verify = (body: string, at = now) => verifyOpsRequest('unit-secret', RECOVERY_STATE_PATH, body, h.get('x-mamoru-sig'), h.get('x-mamoru-ts'), at)
    expect([await verify(init.body as string), await verify(JSON.stringify(message('home_ready'))), await verify(init.body as string, now + 61_000)]).toEqual([true, false, false])
    const refused = (r: Response) => teller(r)(message('bound')).then(() => 'told', (e: Error) => e.message)
    expect(await refused(Response.json({ code: 'RECOVERY_UNKNOWN' }, { status: 404 }))).toBe('the Worker answered 404 RECOVERY_UNKNOWN')
    // The state it was asked for, in an answer that says it failed.
    expect(await refused(Response.json({ state: 'bound' }, { status: 500 }))).toBe('the Worker answered 500')
    expect(await refused(new Response('<!doctype html>'))).toBe('the Worker answered 200')
    expect(await refused(Response.json({ state: 'home_ready' }))).toBe('the Worker answered 200')
  })

  test('a message with any field that is not what it must be is no message', () => {
    expect(parseRecoveryState(message('home_ready'))).toEqual(message('home_ready'))
    for (const bad of [null, 'x', {}, { ...message('bound'), state: 'done' }, { ...message('bound'), safe: '0x12' }, { ...message('bound'), newOwner: undefined }, { ...message('bound'), chainId: '8453' }, { ...message('bound'), accountKey: '' }, { ...message('bound'), block: undefined }, { ...message('bound'), block: 0 }]) expect(parseRecoveryState(bad)).toBeNull()
  })
})
