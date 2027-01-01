import { describe, expect, spyOn, test } from 'bun:test'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { encodeAbiParameters, getAddress, keccak256, pad, parseEventLogs, toHex, TransactionNotFoundError, TransactionReceiptNotFoundError, zeroAddress, type Hex, type PublicClient } from 'viem'
import { privateKeyToAccount } from 'viem/accounts'
import { RECOVERY_REQUEST_REFUSALS, type AccountContext, type Address } from '@mamoru/domain'
import { address, baseRegistry } from '@mamoru/registry'
import { POLICIES } from '@mamoru/policy'
import { RECOVERY_MODULE, recoveryTypedData } from '@mamoru/account/guardian'
import { parseRecoveryState, RECOVERY_STATE_PATH, recoveryPasskeyOwner, recoveryRequestMessage, type RecoveryStateMessage } from '@mamoru/account/guardian/recovery'
import { verifyOpsRequest } from '@mamoru/operator-auth'
import { accountSetup, counterfactualAddress } from '@mamoru/account/recovery'
import { webAuthnSigner } from '@mamoru/account/safe'
import { recoveryModuleCode } from '../../../packages/scenarios/recovery-module/index.ts'
import { PASSKEY_SCALARS, SoftwarePasskey } from '../../../packages/scenarios/webauthn/index.ts'
import { BridgeOut } from '../src/bridge-out.ts'
import { HttpError, Operator, type OperatorConfig } from '../src/operator.ts'
import type { Relayer } from '../src/relayer.ts'
import type { AccountState, StateStore } from '../src/state.ts'
import { RECOVERY_FINAL_LATE_MS, type GuardianRecoveryRelay, type RecoveryRecord } from '../src/guardian-recovery.ts'
import { recoveryTeller } from '../src/recovery-state.ts'
import { shortAddress } from '../src/metrics.ts'
import { alsoDenied, RECOVERY_DENIED_KEPT, RECOVERY_EVENTS, RECOVERY_EVENTS_AGAIN_MS, RecoveryEvents, type ModuleEvent } from '../src/recovery-watch.ts'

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

/**
 * The head of these worlds and the last block that is final in them. The state is what `chainOwners`, `request` and `moduleNonce`
 * say now, and only the head has one: no node here keeps the state of an older block. `hashes`: the blocks a reorg changed.
 */
const LATEST = 100n
const FINAL = 90n
const hashOf = (n: bigint, fork = 0xan): Hex => toHex((fork << 64n) + n, { size: 32 })

/**
 * `past`: what the Safe held in each block it was read in, for the witnesses; of the head, what it holds, and of any other, what it
 * held before the recovery. `mined`: the finalize that was, with its receipt. `cancels`: the module's event for each nonce that was spent by a
 * cancel, with the block it is in; the head it was first asked for at unless said, and null when there is none. `finished`: the finalizes that
 * somebody else sent, with what the module's event says over the usual; `alone`: this operator's own node gives it and nobody else has it.
 */
type Finished = { at: bigint; tx?: Hex; log?: Parameters<typeof finalizedLog>[0]; alone?: true }
type WorldOptions = { cancels?: Map<string, bigint | null>; /** Cancels of its nonce that this operator's own node gives and nobody else has: the block and the transaction. */ alone?: [bigint, Hex][]; finished?: Finished[]; past?: Map<string, Past>; mined?: Record<string, unknown>; final?: bigint; hashes?: Record<string, Hex>; headers?: 'down'; afterFinalized?: () => void; state?: 'down'; lands?: () => object | void; eth?: 'none' | 'down' | { owners: Address[]; threshold?: bigint } | null; live?: boolean; blocks?: string[]; flags?: Record<string, boolean>; approveScope?: string[]; tell?: (m: RecoveryStateMessage) => void; shadow?: boolean; at?: Array<string | undefined>; request?: Request; chainOwners?: Address[]; now?: bigint; moduleNonce?: bigint; flag?: boolean; scope?: string[]; beta?: string[]; receipt?: 'reverted' | 'rpc-down'; guardians?: Address[]; pendingTx?: boolean; provisioned?: unknown[]; busy?: () => Promise<boolean>; witnesses?: Witness[] | 'none' | null; finalize?: 'gone' | 'pending' | 'reverted' | 'rpc-down'; unsettled?: string; head?: bigint; count?: number; /** The nonces of relayers other than this one. */ counts?: Record<string, number>; relayer?: Address; /** The state of blocks a node still has besides the head, by hash. */ states?: Record<Hex, Partial<WorldOptions>>; afterCount?: () => void; spendLost?: () => Promise<void>; landsAfter?: number; noCode?: boolean; txSeq?: Array<'landed' | 'reverted' | 'pending' | 'absent' | 'error'> }

/**
 * One provider asked on its own: what it says of the finalized block, of a header and of a finalize, the chain's own unless
 * said. `knows`: it has the receipt, or the transaction alone, of a finalize that nobody else has. Of a state it knows the owners,
 * the module's nonce and request, and the relayer's nonce, of any block by its hash. It knows no other question.
 */
type Witness = { operator: string; final?: bigint; hash?: Hex; down?: string; hangs?: true; asked?: string[]; knows?: 'receipt' | 'tx'; /** What it says of that receipt, over the usual; null: it has none. */ receipt?: object | null; owners?: Address[]; nonce?: bigint; request?: Request; count?: number; pruned?: true }
type Past = { owners: Address[]; nonce: bigint; request?: Request }
const witness = (w: Witness, chain: { final: () => bigint; hash: (n: bigint) => Hex; receipt: (hash: Hex) => unknown; past: (hash: Hex) => Past; count: () => number }) => ({
  operator: w.operator,
  client: {
    getBlock: async (a?: { blockTag?: string; blockNumber?: bigint }) => {
      w.asked?.push(a?.blockTag ?? String(a?.blockNumber))
      if (w.hangs) await new Promise(() => {})
      if (w.down) throw new Error(w.down)
      if (a?.blockTag === 'finalized') return { number: w.final ?? chain.final(), hash: chain.hash(w.final ?? chain.final()) }
      if (a?.blockNumber === undefined) throw new Error('only the finalized block and a header are asked of a witness')
      return { number: a.blockNumber, hash: w.hash ?? chain.hash(a.blockNumber) }
    },
    getTransactionReceipt: async ({ hash }: { hash: Hex }) => {
      w.asked?.push('receipt')
      if (w.down) throw new Error(w.down)
      const r = w.knows === 'receipt' ? { status: 'success', transactionHash: hash, blockNumber: LATEST, blockHash: chain.hash(LATEST), logs: [finalizedLog()], ...w.receipt } : w.receipt === null ? null : chain.receipt(hash)
      if (!r) throw new TransactionReceiptNotFoundError({ hash })
      return r
    },
    getTransaction: async ({ hash }: { hash: Hex }) => {
      if (w.down) throw new Error(w.down)
      if (w.knows !== 'tx') throw new TransactionNotFoundError({ hash })
      return { hash }
    },
    getTransactionCount: async (a: { address: Address; blockHash?: Hex; requireCanonical?: boolean }) => {
      w.asked?.push('count')
      if (w.down ?? w.pruned) throw new Error(w.down ?? 'missing trie node')
      if (!a.blockHash || !a.requireCanonical) throw new Error('a state is asked of a witness in one block, by its hash')
      return w.count ?? chain.count()
    },
    readContract: async ({ functionName, ...a }: { functionName: string; blockHash?: Hex; requireCanonical?: boolean }) => {
      w.asked?.push(functionName)
      if (w.down ?? w.pruned) throw new Error(w.down ?? 'missing trie node')
      if (!a.blockHash || !a.requireCanonical) throw new Error('a state is asked of a witness in one block, by its hash')
      if (functionName === 'getOwners') return w.owners ?? chain.past(a.blockHash).owners
      if (functionName === 'nonce') return w.nonce ?? chain.past(a.blockHash).nonce
      if (functionName === 'getRecoveryRequest') return w.request ?? chain.past(a.blockHash).request ?? none
      throw new Error(functionName)
    },
  } as unknown as PublicClient,
})

/** The finalizes of these worlds, in the order they are signed, and what the module writes in the receipt of one. */
const FINALIZE: Hex = `0x${'fa'.repeat(32)}`
const FINALIZES: Hex[] = [FINALIZE, `0x${'fb'.repeat(32)}`, `0x${'fc'.repeat(32)}`]
/** The relayer's nonce in them, while nothing else took it. */
const NONCE = 7
const RELAYER = getAddress(`0x${'7'.repeat(40)}`) as Address
const finalizedLog = (over: { safe?: string; owner?: string; module?: Address; nonce?: bigint } = {}) => ({
  address: over.module ?? RECOVERY_MODULE,
  topics: [keccak256(toHex('RecoveryFinalized(address,address[],uint256,uint256)')), pad((over.safe ?? ctx.address) as Hex), keccak256(pad((over.owner ?? owner.address) as Hex))],
  data: encodeAbiParameters([{ type: 'uint256' }, { type: 'uint256' }], [1n, over.nonce ?? BigInt(record.recoveryNonce)]),
})

/** The transaction that cancelled the request with that nonce. */
const cancelTx = (nonce: bigint): Hex => toHex((0xcan << 64n) + nonce, { size: 32 })
const canceledLog = (nonce: bigint) => ({ address: RECOVERY_MODULE, topics: [keccak256(toHex('RecoveryCanceled(address,uint256)')), pad(ctx.address)], data: encodeAbiParameters([{ type: 'uint256' }], [nonce]) })

/** The transaction of a finalize that somebody else sent. */
const THEIRS: Hex = `0x${'fe'.repeat(32)}`

/** What a witness says of the cancel of the first request when it has it in another block. */
const cancelReceiptAt = (n: bigint) => ({ blockNumber: n, blockHash: hashOf(n), logs: [{ ...canceledLog(0n), blockNumber: n, blockHash: hashOf(n), transactionHash: cancelTx(0n) }] })

function world(o: WorldOptions = {}) {
  o.past ??= new Map()
  const cancels = (o.cancels ??= new Map())
  const sent: unknown[] = []
  const told: RecoveryStateMessage[] = []
  let receipts = 0
  /** The finalizes that were signed, with their nonce, and the one that was mined, if any. */
  const signed: { hash: Hex; nonce: number }[] = []
  /** What each send that had to have a nonce was sent beside. */
  const beside: (readonly Hex[])[] = []
  const head = () => o.head ?? LATEST
  /** The events of the cancels, in the blocks of the chain as it is now. */
  const cancelled = () =>
    [...Array(Number(o.moduleNonce ?? 0n)).keys()].flatMap((n) => {
      const nonce = BigInt(n)
      if (!cancels.has(String(n))) cancels.set(String(n), head())
      const at = cancels.get(String(n))!
      return at === null ? [] : [{ address: RECOVERY_MODULE, eventName: 'RecoveryCanceled', args: { wallet: ctx.address, nonce }, blockNumber: at, blockHash: header(at, 0n).hash, transactionHash: cancelTx(nonce) }]
    })
  const cancelReceipt = (hash: Hex) => cancelled().filter((e) => e.transactionHash === hash).map((e) => ({ status: 'success', transactionHash: hash, blockNumber: e.blockNumber, blockHash: e.blockHash, logs: [{ ...canceledLog(e.args.nonce), blockNumber: e.blockNumber, blockHash: e.blockHash, transactionHash: hash }] }))[0]
  /** What somebody else finalized, in the blocks of the chain as it is now, as a node gives it. */
  const finished = () => (o.finished ?? []).map((f) => ({ ...f, tx: f.tx ?? THEIRS, log: { ...finalizedLog(f.log), blockNumber: f.at, blockHash: header(f.at, 0n).hash, transactionHash: f.tx ?? THEIRS } }))
  const finishedReceipt = (hash: Hex) => finished().filter((f) => f.tx === hash && !f.alone).map((f) => ({ status: 'success', transactionHash: hash, blockNumber: f.at, blockHash: f.log.blockHash, logs: [f.log] }))[0]
  const receiptOf = (hash: Hex) => cancelReceipt(hash) ?? finishedReceipt(hash) ?? (!o.mined || o.mined.transactionHash !== hash || o.finalize === 'gone' || o.finalize === 'pending' ? null : o.finalize === 'reverted' ? { ...o.mined, status: 'reverted', logs: [] } : o.mined)
  const header = (number: bigint, timestamp: bigint) => ({ number, hash: o.hashes?.[String(number)] ?? hashOf(number), timestamp })
  const past = (hash: Hex): Past => o.past!.get(hash) ?? (hash === header(head(), 0n).hash ? { owners: o.chainOwners ?? owners, nonce: o.moduleNonce ?? 0n, request: o.request } : { owners, nonce: 0n })
  /** What is asked of one block is asked by its hash, and refused unless that is the head of the chain now. */
  type At = { blockNumber?: bigint; blockHash?: Hex; requireCanonical?: boolean }
  const stateAt = (a: At): Partial<WorldOptions> => {
    if (o.state === 'down') throw new Error('HTTP 502')
    if (a.blockNumber !== undefined) throw new Error('missing trie node')
    if (a.blockHash === undefined) return o
    const there = o.states?.[a.blockHash] ?? (a.blockHash === header(head(), 0n).hash ? o : undefined)
    if (!a.requireCanonical || !there) throw new Error('block not found')
    return there
  }
  const client = {
    getCode: async (a: At) => (stateAt(a), o.noCode ? undefined : '0x6080'),
    getBlock: async (a?: { blockTag?: string; blockNumber?: bigint }) => {
      o.blocks?.push(a?.blockTag ?? String(a?.blockNumber ?? 'latest'))
      if (!a) return header(head(), o.now ?? 1_000n)
      if (o.headers === 'down') throw new Error('HTTP 503')
      if (a.blockNumber !== undefined) return header(a.blockNumber, 900n)
      const final = header(o.final ?? FINAL, 900n)
      o.afterFinalized?.()
      return final
    },
    getBlockNumber: async () => 12n,
    getLogs: async ({ fromBlock, toBlock }: { fromBlock: bigint; toBlock: bigint }) =>
      [...(o.alone ?? []).map(([blockNumber, transactionHash]) => ({ address: RECOVERY_MODULE, eventName: 'RecoveryCanceled', args: { wallet: ctx.address, nonce: BigInt(record.recoveryNonce) }, blockNumber, blockHash: hashOf(blockNumber), transactionHash })), ...cancelled(), ...(parseEventLogs({ abi: RECOVERY_EVENTS, logs: finished().map((f) => f.log) as never }) as unknown as ModuleEvent[]).map((l) => ({ ...l, blockNumber: l.blockNumber! }))]
        .filter((e) => e.blockNumber >= fromBlock && e.blockNumber <= toBlock)
        .sort((a, b) => Number(a.blockNumber - b.blockNumber)),
    getTransactionReceipt: async ({ hash }: { hash: Hex }) => {
      if (FINALIZES.includes(hash)) {
        if (o.finalize === 'rpc-down') throw new Error('HTTP 429')
        const r = receiptOf(hash)
        if (!r) throw new TransactionReceiptNotFoundError({ hash })
        return r
      }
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
      if (FINALIZES.includes(hash) ? o.finalize === 'pending' || !!receiptOf(hash) : o.pendingTx || (o.txSeq && o.txSeq[Math.min(receipts, o.txSeq.length) - 1] === 'pending')) return { hash }
      throw new TransactionNotFoundError({ hash })
    },
    // As the state it is: of one block, by its hash.
    getTransactionCount: async (a: At & { address: Address }) => {
      const there = stateAt(a)
      const count = a.address === RELAYER ? there.count : there.counts?.[a.address]
      o.afterCount?.()
      return count ?? NONCE
    },
    call: async () => ({ data: '0x' }),
    readContract: async ({ functionName, args, ...at }: { functionName: string; args?: readonly unknown[] } & At) => {
      o.at?.push(at.blockHash)
      const there = stateAt(at)
      switch (functionName) {
        case 'getOwners':
          if (at.blockHash) o.past!.set(at.blockHash, { owners: there.chainOwners ?? owners, nonce: there.moduleNonce ?? 0n, request: there.request })
          return there.chainOwners ?? owners
        case 'getThreshold':
          return 1n
        case 'nonce':
          return there.moduleNonce ?? 0n
        case 'getModulesPaginated':
          return [[], '0x0000000000000000000000000000000000000001']
        case 'getStorageAt':
          return pad('0x00', { size: 32 })
        case 'isModuleEnabled':
          return args![0] === RECOVERY_MODULE
        case 'getGuardians':
          return there.guardians ?? [file.address]
        case 'threshold':
          return 1n
        case 'getRecoveryRequest':
          return there.request ?? none
        default:
          throw new Error(functionName)
      }
    },
  } as unknown as PublicClient
  /** One of them is mined, at the head: its nonce is spent there. */
  const mine = (hash: Hex) => {
    o.mined = { status: 'success', transactionHash: hash, blockNumber: head(), blockHash: header(head(), 0n).hash, logs: [finalizedLog()] }
    o.count = NONCE + 1
  }
  const relayer = {
    address: o.relayer ?? RELAYER,
    send: async (tx: unknown, _sent: unknown, _sending: unknown, onSigned?: (hash: Hex, nonce: number) => void, only?: { nonce: number; beside: readonly Hex[] }) => {
      sent.push(tx)
      if (!o.lands) throw new Error('nothing lands unless the test says so')
      // As the relayer counts: one after the last it signed, unless it is told which.
      const [hash, nonce] = [FINALIZES[signed.length]!, only?.nonce ?? (o.count ?? NONCE) + signed.length]
      if (only) beside.push(only.beside)
      onSigned?.(hash, nonce)
      signed.push({ hash, nonce })
      mine(hash)
      Object.assign(o.mined!, o.lands() ?? {})
      return { hash, receipt: o.mined }
    },
  } as unknown as Relayer
  const state = { accounts: {} as Record<string, AccountState> }
  const store = { state, save: () => {} } as unknown as StateStore
  const cfg = { chainId: 8453, registry: baseRegistry, blockTimeMs: 200, live: o.live ?? true, rpcUrl: '', bundlerUrl: '', policy: POLICIES['conservador-live-v2']!, reviewMs: 1, waitBlockMs: 1, maxWaitBlocks: 1, ...(o.provisioned ? { remotePeers: { 143: { provision: async (x: unknown) => (o.provisioned!.push(x), { state: 'pending' }) } } } : {}), opsFlags: () => o.flags ?? { second_passkey_live: true }, opsScopedFlags: () => ({ approve_any_passkey: o.approveScope ?? [ctx.accountKey], ...(o.flag === false ? {} : { guardian_recovery: o.scope ?? [ctx.accountKey] }) }), tellRecovery: async (m: RecoveryStateMessage) => (o.tell?.(m), void told.push(m)), ...(o.shadow ? { shadow: true } : {}), ...(o.witnesses === null ? {} : { recoveryWitnesses: o.witnesses === 'none' ? 'none' : (o.witnesses ?? [{ operator: 'one' }, { operator: 'two' }]).map((w) => witness(w, { final: () => (o.headers === 'down' ? 0n : (o.final ?? FINAL)), hash: (n) => header(n, 0n).hash, receipt: receiptOf, past, count: () => o.count ?? NONCE })) }), ...(o.beta ? { opsBetaAccounts: () => o.beta } : {}) } as unknown as OperatorConfig
  const op = new Operator(cfg, client, relayer, store)
  // Ethereum, where the account has no Safe unless the test says so.
  const forgotten: string[] = []
  const eth = {
    getBlock: async (a?: { blockTag?: string }) => {
      if (a?.blockTag !== 'finalized') throw new Error('Ethereum is read at its finalized block')
      return { number: 7n, hash: hashOf(7n), timestamp: 1_800_000_000n }
    },
    getCode: async (a: At) => {
      if (a.blockHash !== hashOf(7n) || !a.requireCanonical) throw new Error('Ethereum is read in one block, by its hash')
      if (o.eth === 'down') throw new Error('HTTP 503')
      return typeof o.eth === 'object' ? '0x6080' : undefined
    },
    readContract: async ({ functionName }: { functionName: string }) => {
      const there = o.eth as { owners: Address[]; threshold?: bigint }
      if (functionName === 'getOwners') return there.owners
      if (functionName === 'getThreshold') return there.threshold ?? 1n
      if (functionName === 'nonce') return 0n
      if (functionName === 'getModulesPaginated') return [[], '0x0000000000000000000000000000000000000001']
      if (functionName === 'getStorageAt') return pad('0x00', { size: 32 })
      throw new Error(functionName)
    },
  } as unknown as PublicClient
  if (o.eth !== null) op.siblingBackup = { client: eth, spendLost: o.spendLost ?? (async () => {}), relayer: () => zeroAddress, send: async () => Promise.reject(new Error('unused')), busy: o.busy ?? (async () => false), forget: (k) => void forgotten.push(k), unsettled: async (_, safe, final) => (safe === getAddress(ctx.address) && final.hash === hashOf(7n) ? (o.unsettled ?? null) : 'another block, or another Safe'), sentFor: () => false, witnesses: () => 'none' }
  const acc: AccountState = { accountKey: ctx.accountKey, ctx, trusted: true, active: false, grants: [], revoked: [], managedTokenIds: [], depositsAfter: '0', historyFromBlock: '0', epoch: 0, ops: [], seq: 0 }
  state.accounts[ctx.accountKey] = acc
  return { op, acc, sent, told, o, forgotten, signed, beside, mine }
}

/** What `run` writes to the error log: every line, whole. */
async function errors(run: () => Promise<unknown>): Promise<string[]> {
  const spy = spyOn(console, 'error').mockImplementation(() => {})
  try {
    await run()
    return spy.mock.calls.map((c) => c.map(String).join(' '))
  } finally {
    spy.mockRestore()
  }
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
    finished.acc.guardianRecovery = { ...record, state: 'bound', told: 'bound' }
    expect(await code(finished.op.prepareGuardianRecovery(ctx, {}))).toBe('BAD_REQUEST')
    expect(await code(finished.op.requestGuardianRecovery(ctx, {}))).toBe('PREPARE_NOT_FOUND')
    expect(finished.op.ownerSetLock(ctx.accountKey)).not.toBeNull()
    // Until then, and until the app knows it, it does (spec 018 RC-32): the passkey it installed could not sign in to cancel
    // the next one.
    for (const over of [{ state: 'done' }, { state: 'home_ready' }, { state: 'bound' }, { state: 'bound', told: 'home_ready' }] as const) {
      const open = world()
      open.acc.guardianRecovery = { ...record, ...over }
      expect(await code(open.op.prepareGuardianRecovery(ctx, {}))).toBe('RECOVERY_PENDING')
      expect(await code(open.op.requestGuardianRecovery(ctx, {}))).toBe('RECOVERY_BUSY')
      expect(open.op.ownerSetLock(ctx.accountKey)).toBeNull()
    }
    // bound -> a new attempt -> cancelled on chain: the finished record comes back, and the lock is free.
    const again = world({ moduleNonce: 1n, final: LATEST })
    const done = { ...record, state: 'bound' as const, told: 'bound' as const, owner: getAddress(`0x${'5b'.repeat(20)}`) }
    again.acc.guardianRecoveryDone = done
    again.acc.guardianRecovery = { ...record, state: 'waiting', ownersBefore: [SIGNER] }
    await again.op.tickGuardianRecoveries()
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
    const moved = world({ guardians: [], moduleNonce: 1n, final: LATEST })
    moved.acc.guardianRecoveryDone = done
    moved.acc.guardianRecovery = { ...voided.acc.guardianRecovery! }
    await moved.op.tickGuardianRecoveries()
    await moved.op.tickGuardianRecoveries()
    expect(moved.acc.guardianRecovery).toEqual(done)
    expect(moved.acc.guardianRecoveryDone).toBeUndefined()
    expect(moved.op.ownerSetLock(ctx.accountKey)).not.toBeNull()
    // bound -> a new attempt -> the owners changed to someone else's: once that is final, `taken` keeps the lock and the
    // finished one is settled.
    const taken = world({ chainOwners: [getAddress(`0x${'5c'.repeat(20)}`) as Address], moduleNonce: 1n })
    taken.acc.guardianRecoveryDone = done
    taken.acc.guardianRecovery = { ...record, state: 'waiting' }
    await taken.op.tickGuardianRecoveries()
    expect([taken.acc.guardianRecovery, taken.acc.guardianRecoveryDone]).toMatchObject([{ state: 'waiting', others: true }, done])
    taken.o.final = LATEST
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
    expect(cancelled.op.ownerSetLock(ctx.accountKey)).toBeNull()
    cancelled.o.final = LATEST
    await cancelled.op.tickGuardianRecoveries()
    expect(cancelled.acc.guardianRecovery).toBeUndefined()
    expect(cancelled.op.ownerSetLock(ctx.accountKey)).not.toBeNull()
  })

  test('tick: once the owners changed (done and not final, or by someone else) the record and the lock stay', async () => {
    const done = world({ chainOwners: [owner.address], moduleNonce: 1n })
    done.acc.guardianRecovery = { ...record }
    await done.op.tickGuardianRecoveries()
    expect(done.acc.guardianRecovery?.state).toBe('done')
    expect(done.sent).toHaveLength(0)
    expect(done.op.ownerSetLock(ctx.accountKey)).toBeNull()

    const taken = world({ chainOwners: [getAddress(`0x${'5a'.repeat(20)}`) as Address], moduleNonce: 1n })
    taken.acc.guardianRecovery = { ...record }
    await taken.op.tickGuardianRecoveries()
    expect([taken.acc.guardianRecovery?.state, taken.op.ownerSetLock(ctx.accountKey)]).toEqual(['waiting', null])
    taken.o.final = LATEST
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
    expect(behind.acc.guardianRecovery).toEqual({ ...record, lostAt: expect.any(String) })
    // Landed and cancelled (the module nonce moved): dropped.
    const moved = world({ moduleNonce: 1n, final: LATEST })
    moved.acc.guardianRecovery = { ...sending }
    await moved.op.tickGuardianRecoveries()
    await moved.op.tickGuardianRecoveries()
    expect(moved.acc.guardianRecovery).toBeUndefined()
  })
})

describe('what the file can ask for after a first request, through the operator and its own relay (#613)', () => {
  const another = new SoftwarePasskey(PASSKEY_SCALARS.a1)
  const asked = async (w: ReturnType<typeof world>, p: SoftwarePasskey = fresh) => {
    const relay = (w.op as unknown as { guardianRecoveryRelay: () => object }).guardianRecoveryRelay()
    // The code of the passkey factory and of the module: read where there is some, in the fork test.
    Object.assign(relay, { factoryReady: async () => true, wait: async () => 7 * 86_400 })
    const [nonce, issuedAt, domain] = ['unit-nonce-613-0000000000', new Date().toISOString(), 'beta.mamoru.lol']
    const text = recoveryRequestMessage({ domain, account: ctx.address as Address, guardian: file.address, newOwner: recoveryPasskeyOwner(p.x, p.y).address, chainIds: [8453], waitSeconds: 7 * 86_400, nonce, issuedAt })
    return w.op.prepareGuardianRecovery(ctx, { guardian: file.address, newPasskey: { x: toHex(p.x, { size: 32 }), y: toHex(p.y, { size: 32 }) }, proof: { message: text, signature: await file.signMessage({ message: text }) }, nonce, issuedAt, domain })
  }

  test('one that was sent and never seen, reported: the same passkey asks for it again and it is sent; another passkey is refused', async () => {
    const w = world()
    w.acc.guardianRecovery = { ...record, state: 'sending', executeAfter: '0', txHash: `0x${'ee'.repeat(32)}`, reported: 'stale' }
    expect(await code(asked(w, another))).toBe('RECOVERY_PENDING')
    // Its transaction may still be mined: not yet, for nobody.
    w.o.pendingTx = true
    expect(await code(asked(w))).toBe('RECOVERY_PENDING')
    w.o.pendingTx = false
    const t = await asked(w)
    expect(t).toMatchObject({ newOwner: owner.address, recoveryNonce: '0', guardian: file.address })
    w.o.lands = () => {
      w.o.request = { guardiansApprovalCount: 1n, newThreshold: 1n, executeAfter: 2_000n, newOwners: [owner.address] }
      w.o.moduleNonce = 1n
    }
    const signature = await file.signTypedData(recoveryTypedData({ chainId: 8453, safe: ctx.address as Address, newOwners: [owner.address], nonce: 0n, module: RECOVERY_MODULE }))
    expect(await w.op.requestGuardianRecovery(ctx, { prepareId: t.prepareId, signature })).toMatchObject({ state: 'requested', newOwner: owner.address, executeAfter: '2000' })
    expect([w.sent.length, w.acc.guardianRecovery]).toEqual([1, expect.objectContaining({ state: 'waiting', recoveryNonce: '0' })])
    expect(w.acc.guardianRecovery!.reported).toBeUndefined()
  })

  test('one that finished before it is kept beside it, whole or on part of its networks', async () => {
    const signature = await file.signTypedData(recoveryTypedData({ chainId: 8453, safe: ctx.address as Address, newOwners: [owner.address], nonce: 0n, module: RECOVERY_MODULE }))
    for (const state of ['bound', 'split'] as const) {
      const w = world()
      const done: RecoveryRecord = { ...record, owner: SIGNER, state, told: state, onChain: true }
      w.acc.guardianRecovery = { ...done }
      const t = await asked(w)
      w.o.lands = () => void Object.assign(w.o, { request: { guardiansApprovalCount: 1n, newThreshold: 1n, executeAfter: 2_000n, newOwners: [owner.address] }, moduleNonce: 1n })
      await w.op.requestGuardianRecovery(ctx, { prepareId: t.prepareId, signature })
      expect(w.acc).toMatchObject({ guardianRecovery: { state: 'waiting' }, guardianRecoveryDone: done })
    }
  })

  // The page and the Worker take the codes of that list for "nothing was sent", and forget the attempt.
  test('once it was sent, whatever goes wrong has a code that does not say that nothing was sent', async () => {
    const signature = await file.signTypedData(recoveryTypedData({ chainId: 8453, safe: ctx.address as Address, newOwners: [owner.address], nonce: 0n, module: RECOVERY_MODULE }))
    const waits = (newOwners: Address[]) => ({ guardiansApprovalCount: 1n, newThreshold: 1n, executeAfter: 2_000n, newOwners })
    const landed = (w: ReturnType<typeof world>) => Object.assign(w.o, { request: waits([owner.address]), moduleNonce: 1n })
    const full = (w: ReturnType<typeof world>) => ((w.op as unknown as { store: StateStore }).store.save = () => { throw new Error('ENOSPC') })
    const cases: [string, (w: ReturnType<typeof world>) => (() => object | void) | undefined][] = [
      ['the send failed before it was signed', () => undefined],
      ['it failed once signed', () => () => { throw new Error('the connection was closed') }],
      ['it was mined and reverted', () => () => ({ status: 'reverted', logs: [] })],
      ['mined, and the node that is asked is behind', () => () => {}],
      ['mined, and nothing can be read', (w) => () => (landed(w), void (w.o.state = 'down'))],
      ['another one waits in its place', (w) => () => void Object.assign(w.o, { request: waits([SIGNER]), moduleNonce: 1n })],
      ['it was cancelled at once', (w) => () => void (w.o.moduleNonce = 1n)],
      ['the account got other owners', (w) => () => void Object.assign(w.o, { chainOwners: [owner.address], moduleNonce: 1n })],
      ['it waits, and that cannot be written down', (w) => () => (landed(w), void full(w))],
    ]
    for (const [name, lands] of cases) {
      const w = world()
      w.o.lands = lands(w) as never
      const { prepareId } = await asked(w)
      const e = await w.op.requestGuardianRecovery(ctx, { prepareId, signature }).then(() => null, (x: unknown) => x as HttpError)
      expect([name, w.sent.length, e?.status, e?.code]).toEqual([name, 1, 503, 'RECOVERY_UNSETTLED'])
      expect(RECOVERY_REQUEST_REFUSALS).not.toContain(e!.code)
      // And what holds the account stays.
      expect([name, w.acc.guardianRecovery?.state]).toEqual([name, 'sending'])
    }
    // Before it, the code is one of the list, and nothing left.
    const w = world()
    const { prepareId } = await asked(w)
    w.o.moduleNonce = 1n
    const before = await code(w.op.requestGuardianRecovery(ctx, { prepareId, signature }))
    expect([before, RECOVERY_REQUEST_REFUSALS.includes(before), w.sent.length, w.acc.guardianRecovery]).toEqual(['RECOVERY_STALE', true, 0, undefined])
  })

  test('one that cannot be written down before it is sent is not sent, and nothing of it stays on the account, the list of its files included', async () => {
    const w = world()
    const { prepareId } = await asked(w)
    const signature = await file.signTypedData(recoveryTypedData({ chainId: 8453, safe: ctx.address as Address, newOwners: [owner.address], nonce: 0n, module: RECOVERY_MODULE }))
    const store = (w.op as unknown as { store: StateStore }).store
    store.save = () => { throw new Error('ENOSPC') }
    w.acc.filesHad = [{ address: SIGNER, chainId: 1, safe: ctx.address, gone: true }]
    const before = structuredClone(w.acc.filesHad)
    await expect(w.op.requestGuardianRecovery(ctx, { prepareId, signature })).rejects.toThrow('ENOSPC')
    expect([w.sent.length, w.acc.guardianRecovery, w.acc.filesHad]).toEqual([0, undefined, before])
    store.save = () => {}
    delete w.acc.filesHad
    const again = await asked(w)
    store.save = () => { throw new Error('ENOSPC') }
    await expect(w.op.requestGuardianRecovery(ctx, { prepareId: again.prepareId, signature })).rejects.toThrow('ENOSPC')
    expect(w.acc).not.toHaveProperty('filesHad')
  })

  test('one that was cancelled: another can start as soon as the cancel is final, the same day and with any passkey, and not before', async () => {
    const w = world({ moduleNonce: 1n })
    w.acc.guardianRecovery = { ...record }
    await w.op.tickGuardianRecoveries()
    for (const p of [fresh, another]) expect(await code(asked(w, p))).toBe('RECOVERY_PENDING')
    w.o.final = LATEST
    await w.op.tickGuardianRecoveries()
    expect(w.op.recoveryProgress(ctx, { newOwner: owner.address })).toMatchObject({ state: 'ended' })
    for (const p of [fresh, another]) expect(await asked(w, p)).toMatchObject({ newOwner: recoveryPasskeyOwner(p.x, p.y).address, recoveryNonce: '1' })
  })
})

describe('how a recovery stands, for the page that asked for it (spec 018 RC-24)', () => {
  const asks = (w: ReturnType<typeof world>, newOwner: unknown = owner.address) => w.op.recoveryProgress(ctx, { newOwner })
  const target = (state: string, over: object = {}) => ({ chainId: 8453, safe: ctx.address, state, executeAfter: '2000', waitSeconds: 7 * 86_400, ...over })

  test('every state of its record, with no flag on and no read of the chain', () => {
    const w = world({ flags: {}, state: 'down', headers: 'down' })
    expect(asks(w)).toBeNull()
    const at = { startedAt: record.requestedAt, readyAt: '2000' }
    const unsent = { ...at, readyAt: null }
    for (const [over, want] of [
      [{ state: 'sending', executeAfter: '0' }, { state: 'staging', ...unsent, targets: [target('sending', { executeAfter: null })] }],
      // In doubt: nobody sends it again by itself, the signed request is still good, and nothing has ended.
      [{ state: 'sending', executeAfter: '0', reported: 'stale' }, { state: 'unsettled', ...unsent, targets: [target('unsettled', { executeAfter: null })] }],
      [{ state: 'waiting' }, { state: 'waiting', ...at, targets: [target('waiting')] }],
      [{ state: 'waiting', others: true }, { state: 'waiting', ...at, targets: [target('waiting')] }],
      [{ state: 'done' }, { state: 'waiting', ...at, targets: [target('done')] }],
      [{ state: 'home_ready' }, { state: 'home_ready', ...at, targets: [target('done')] }],
      [{ state: 'bound' }, { state: 'bound', ...at, targets: [target('done')] }],
      [{ state: 'taken' }, { state: 'taken', ...at, targets: [target('taken')] }],
      [{ state: 'waiting', module: '0x9BacD92F4687Db306D7ded5d4513a51EA05df25b' }, { state: 'waiting', ...at, targets: [target('waiting', { waitSeconds: 14 * 86_400 })] }],
    ] as [Partial<RecoveryRecord>, object][]) {
      w.acc.guardianRecovery = { ...record, ...over }
      expect([over, asks(w)]).toEqual([over, want] as never)
    }
  })

  test('of the new passkey that is named, the finished one kept beside a newer one too, and of no other', async () => {
    const w = world()
    w.acc.guardianRecovery = { ...record }
    w.acc.guardianRecoveryDone = { ...record, owner: SIGNER, state: 'bound' }
    expect(asks(w, owner.address.toLowerCase())).toMatchObject({ state: 'waiting' })
    expect(asks(w, SIGNER)).toMatchObject({ state: 'bound' })
    expect(asks(w, file.address)).toBeNull()
    for (const bad of [undefined, 7, 'x']) expect(await code((async () => asks(w, bad ?? null))())).toBe('BAD_REQUEST')
  })

  test('once it is cancelled for good its record and its lock are gone, and the page is still told so; the next one takes its place', async () => {
    const w = world({ moduleNonce: 1n })
    w.acc.guardianRecovery = { ...record }
    await w.op.tickGuardianRecoveries()
    expect(asks(w)).toMatchObject({ state: 'waiting' })
    w.o.final = LATEST
    await w.op.tickGuardianRecoveries()
    expect(w.acc.guardianRecovery).toBeUndefined()
    expect(w.op.ownerSetLock(ctx.accountKey)).not.toBeNull()
    expect(asks(w)).toEqual({ state: 'ended', startedAt: record.requestedAt, readyAt: '2000', targets: [target('cancelled')] } as never)
    expect(asks(w, SIGNER)).toBeNull()
    w.acc.guardianRecovery = { ...record, executeAfter: '3000' }
    expect(asks(w)).toMatchObject({ state: 'waiting', readyAt: '3000' })
  })

  test('the new passkey is an owner among others: signers this recovery did not ask for', async () => {
    const w = world({ moduleNonce: 1n, chainOwners: [SIGNER, owner.address], final: LATEST })
    w.acc.guardianRecovery = { ...record }
    await errors(() => w.op.tickGuardianRecoveries())
    await errors(() => w.op.tickGuardianRecoveries())
    expect(w.acc.guardianRecovery).toBeUndefined()
    expect(asks(w)).toMatchObject({ state: 'taken', targets: [target('taken')] } as never)
  })
})

describe('the relay after the broadcast (#497)', () => {
  test('the hash is on disk before the read-back; a read-back that does not confirm is RECOVERY_UNSETTLED, never "nothing was sent"', async () => {
    const { GuardianRecoveryRelay } = await import('../src/guardian-recovery.ts')
    const { recoveryRequestMessage } = await import('@mamoru/account/guardian/recovery')
    const { recoveryTypedData } = await import('@mamoru/account/guardian')
    let reads = 0
    const client = {
      getCode: async (a: { address: Address }) => recoveryModuleCode(a.address) ?? '0x6080',
      call: async () => ({ data: '0x' }),
      readContract: async ({ functionName, args }: { functionName: string; args?: readonly unknown[] }) => {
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
            return args![0] === RECOVERY_MODULE
          case 'getGuardians':
            return [file.address]
          case 'getRecoveryRequest':
            return none
          default:
            throw new Error(functionName)
        }
      },
    } as unknown as PublicClient
    const relay = new GuardianRecoveryRelay({ chainId: 8453, registry: baseRegistry, client, relayer: () => getAddress(`0x${'7'.repeat(40)}`), send: async () => ({ hash: `0x${'ab'.repeat(32)}` as Hex, receipt: {} as never }), witnesses: () => 'none' })
    // The passkey factory's code-hash check needs real code (the fork test runs it); stubbed here.
    ;(relay as unknown as { factoryReady: () => Promise<boolean> }).factoryReady = async () => true
    const nonce = 'unit-nonce-497-0000000000'
    const issuedAt = new Date().toISOString()
    const message = recoveryRequestMessage({ domain: 'app.mamoru.lol', account: ctx.address as Address, guardian: file.address, newOwner: owner.address, chainIds: [8453], waitSeconds: 7 * 86_400, nonce, issuedAt })
    const t = await relay.prepare({ accountKey: 'k', safe: ctx.address as Address }, { guardian: file.address, newPasskey: { x: record.x, y: record.y }, proof: { message, signature: await file.signMessage({ message }) }, nonce, issuedAt, domain: 'app.mamoru.lol' })
    const signature = await file.signTypedData(recoveryTypedData({ chainId: 8453, safe: ctx.address as Address, newOwners: [owner.address], nonce: 0n, module: RECOVERY_MODULE }))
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
    const stuck = world({ moduleNonce: 1n })
    expect(await code(stuck.op.releaseGuardianRecovery(ctx.accountKey, 'stuck since monday', false))).toBe('NO_RECOVERY_RECORD')
    const done = { ...record, state: 'done' as const, owner: getAddress(`0x${'5b'.repeat(20)}`) }
    stuck.acc.guardianRecoveryDone = done
    stuck.acc.guardianRecovery = { ...record, state: 'taken' }
    expect(await code(stuck.op.releaseGuardianRecovery(ctx.accountKey, 'short', false))).toBe('BAD_REQUEST')
    expect(await stuck.op.releaseGuardianRecovery(ctx.accountKey, 'taken by an owner change, checked', false)).toEqual({ released: ['taken'], kept: 'done' })
    expect(stuck.acc.guardianRecovery).toEqual(done)
    expect(stuck.op.ownerSetLock(ctx.accountKey)).toBeNull()
    expect(await stuck.op.releaseGuardianRecovery(ctx.accountKey, 'bound to the new owner, checked', true, true)).toEqual({ released: ['done'], kept: null })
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

  test('ops release: one that was seen on chain needs its nonce read as spent, whatever became of its transaction, or a node that is behind frees it while it waits', async () => {
    const release = (w: ReturnType<typeof world>, all = false) => code(w.op.releaseGuardianRecovery(ctx.accountKey, 'the person asked by mail', all, true))
    const states = ['waiting', 'taken', 'done', 'recovered', 'home_ready', 'bound', 'split'] as const
    for (const state of states) {
      for (const o of [{}, { noCode: true }]) {
        const w = world(o)
        w.acc.guardianRecovery = { ...record, state }
        expect([state, o, await release(w, true), w.acc.guardianRecovery?.state]).toEqual([state, o, 'RECOVERY_IN_FLIGHT', state])
      }
      const spent = world({ moduleNonce: 1n })
      spent.acc.guardianRecovery = { ...record, state }
      expect([state, await release(spent, true), 'guardianRecovery' in spent.acc]).toEqual([state, 'OK', false])
    }
    // The mark of a request that somebody sent before this operator followed it there.
    const kept = world()
    kept.acc.guardianRecovery = { ...record, state: 'sending', executeAfter: '0', onChain: true }
    expect([await release(kept), kept.acc.guardianRecovery?.state]).toEqual(['RECOVERY_IN_FLIGHT', 'sending'])
    // Taken out by a reorg: once it was not there for half an hour it is as one that has to be sent, and ops has a way out.
    for (const seen of [{}, { onChain: true as const }]) {
      const gone = world()
      gone.acc.guardianRecovery = { ...record, ...seen, lostAt: new Date(Date.now() - 29 * 60_000).toISOString() }
      await gone.op.tickGuardianRecoveries()
      expect([await release(gone), gone.acc.guardianRecovery.state]).toEqual(['RECOVERY_IN_FLIGHT', 'waiting'])
      gone.acc.guardianRecovery.lostAt = new Date(Date.now() - 31 * 60_000).toISOString()
      await gone.op.tickGuardianRecoveries()
      expect([gone.acc.guardianRecovery.state, gone.acc.guardianRecovery.onChain]).toEqual(['sending', 'onChain' in seen ? 'gone' : undefined])
      expect([await release(gone), 'guardianRecovery' in gone.acc]).toEqual(['OK', false])
    }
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
  const message = (state: 'home_ready' | 'bound'): RecoveryStateMessage => ({ accountKey: ctx.accountKey, chainId: 8453, safe: getAddress(ctx.address) as Address, newOwner: K3, state, block: Number(LATEST) })
  const due: Request = { guardiansApprovalCount: 1n, newThreshold: 1n, executeAfter: 2_000n, newOwners: [K3] }
  type Inside = { prepared: Map<string, unknown>; guardianRelay(): Inside; siblingGuardianRelay(): Inside; guardianRecoveryRelay(): Inside; backupOwnerRelay(): Inside; siblingOwnerRelay(): Inside; reconcileSoon(a: AccountState): void }
  const armedBy = (acc: AccountState, more: Partial<NonNullable<AccountState['armed']>> = {}) => {
    acc.armed = { opId: 'op-1', tx: { nonce: 0n }, safeTxHash: '0x', signature: '0x', grants: [], ...more } as unknown as AccountState['armed']
    acc.ops = [{ opId: 'op-1', kind: 'activate', state: 'pending', code: 'ARMED', at: '', updatedAt: '' }] as unknown as AccountState['ops']
  }
  const alerts = async (run: () => Promise<unknown>) => (await errors(run)).filter((l) => l.startsWith('[alert]'))
  /** A recovery that ran: K3 is the one owner, the module's nonce moved. */
  const ran = (o: WorldOptions = {}) => {
    const w = world({ chainOwners: [K3], moduleNonce: 1n, ...o })
    w.acc.guardianRecovery = { ...record }
    return w
  }
  /** The two passes from there to the end: the one that keeps the block that shows it, and the one that finds it final. */
  const settle = async (w: ReturnType<typeof world>) => {
    await w.op.tickGuardianRecoveries()
    w.o.final = LATEST
    await w.op.tickGuardianRecoveries()
  }

  test('RCS-44: neither state until the block that shows the new passkey is final; a finalize a reorg drops is sent again', async () => {
    const w = ran()
    armedBy(w.acc)
    const tick = () => w.op.tickGuardianRecoveries()
    await tick()
    await tick()
    expect(w.acc.guardianRecovery).toMatchObject({ state: 'done', seen: { kind: 'done', block: 100, hash: hashOf(LATEST) } })
    expect([w.told, w.sent, w.op.ownerSetLock(ctx.accountKey)]).toEqual([[], [], null])
    // The signers of before may be the owners again: nothing of theirs is dropped yet.
    expect(w.acc.armed?.opId).toBe('op-1')
    // The finalize is gone: its block is another one, whatever is final now. The request waits again and its delay is over.
    Object.assign(w.o, { final: LATEST, hashes: { 100: hashOf(LATEST, 0xbn) }, chainOwners: owners, request: due, now: 5_000n })
    const said = await alerts(tick)
    expect([said.length, said[0]]).toEqual([1, expect.stringContaining('a reorg dropped block 100')])
    expect([w.acc.guardianRecovery, w.sent]).toEqual([record, []])
    await tick()
    expect(w.sent).toHaveLength(1)
    expect([w.told, w.op.ownerSetLock(ctx.accountKey)]).toEqual([[], null])
    // Back, and a header that cannot be read says nothing.
    Object.assign(w.o, { chainOwners: [K3], request: none, headers: 'down' })
    await tick()
    await tick()
    expect([w.acc.guardianRecovery?.state, w.told]).toEqual(['done', []])
    w.o.headers = undefined
    await tick()
    expect(w.acc.guardianRecovery).toMatchObject({ state: 'bound', told: 'bound', finalBlock: 100 })
    expect(w.acc.guardianRecovery).not.toHaveProperty('seen')
    expect(w.told).toEqual([message('bound')])
    expect(w.op.ownerSetLock(ctx.accountKey)).not.toBeNull()
  })

  test('RC-31: while the block waits to be final no state is read, and the new passkey may change the owners: still recovered', async () => {
    const at: Array<string | undefined> = []
    const w = ran({ at })
    await w.op.tickGuardianRecoveries()
    at.length = 0
    // It adds a wallet, and later the home has none of the owners this record knows.
    for (const now of [[added, K3], [added]]) {
      w.o.chainOwners = now
      await w.op.tickGuardianRecoveries()
      expect([w.acc.guardianRecovery?.state, w.told]).toEqual(['done', []])
    }
    w.o.final = LATEST + 5n
    await w.op.tickGuardianRecoveries()
    expect([w.acc.guardianRecovery?.state, w.told, at]).toEqual(['bound', [message('bound')], []])
  })

  test('RC-31: this operator\'s own finalize is kept at the block it was mined in, by the pass that sent it', async () => {
    const at: Array<string | undefined> = []
    const w = world({ request: due, now: 5_000n, at })
    // A node keeps the state of a block for seconds: what the finalize did is in its receipt, and no state is read for it.
    w.o.lands = () => {
      Object.assign(w.o, { chainOwners: [K3], request: none, moduleNonce: 1n, state: 'down' })
      at.length = 0
    }
    w.acc.guardianRecovery = { ...record }
    await w.op.tickGuardianRecoveries()
    expect(w.acc.guardianRecovery).toMatchObject({ state: 'done', finalize: { txs: [FINALIZE], from: RELAYER, nonce: NONCE }, seen: { kind: 'done', block: 100, hash: hashOf(LATEST), owners: [K3] } })
    expect(at).toEqual([])
    w.o.state = undefined
    // Before the next pass K3 changes the owners.
    Object.assign(w.o, { chainOwners: [added, K3], final: LATEST })
    await w.op.tickGuardianRecoveries()
    expect([w.acc.guardianRecovery?.state, w.told]).toEqual(['bound', [message('bound')]])
  })

  test('RC-31: the finalized number is asked for before the header: a block replaced between the two is dropped, not final', async () => {
    const blocks: string[] = []
    const w = ran({ blocks, final: LATEST })
    await w.op.tickGuardianRecoveries()
    blocks.length = 0
    w.o.afterFinalized = () => (w.o.hashes = { 100: hashOf(LATEST, 0xbn) })
    await alerts(() => w.op.tickGuardianRecoveries())
    expect(blocks).toEqual(['finalized', '100'])
    expect([w.acc.guardianRecovery, w.told]).toEqual([record, []])
  })

  test('RC-31: a chain that does not answer is said, with what was asked, and settles nothing', async () => {
    const w = ran({ state: 'down' })
    const pass = () => errors(() => w.op.tickGuardianRecoveries())
    expect(await pass()).toEqual([expect.stringMatching(/the Safe at block 100: .*HTTP 502/)])
    // The node that answers is on another side of a reorg: it has no block of that hash.
    w.o.state = undefined
    w.o.hashes = {}
    const relay = (w.op as unknown as Inside).guardianRecoveryRelay() as unknown as { deps: { client: { getBlock: () => Promise<unknown> } } }
    const { getBlock } = relay.deps.client
    relay.deps.client.getBlock = async () => ({ number: LATEST, hash: hashOf(LATEST, 0xbn), timestamp: 1_000n })
    expect(await pass()).toEqual([expect.stringContaining('block not found')])
    relay.deps.client.getBlock = async () => Promise.reject(new Error('HTTP 429'))
    expect(await pass()).toEqual([expect.stringMatching(/latest block: HTTP 429/)])
    expect(w.acc.guardianRecovery).toEqual(record)
    relay.deps.client.getBlock = getBlock
    await pass()
    w.o.headers = 'down'
    expect(await pass()).toEqual([expect.stringMatching(/block 100, kept until it is final: HTTP 503/)])
    expect([w.acc.guardianRecovery?.state, w.told]).toEqual(['done', []])
  })

  test('RCS-44: cancelled after the reorg: once that is final the lock is free, and the app is told nothing', async () => {
    const w = world({ moduleNonce: 1n })
    w.acc.guardianRecovery = { ...record, state: 'done', doneAt: new Date().toISOString() }
    await w.op.tickGuardianRecoveries()
    expect(w.op.ownerSetLock(ctx.accountKey)).toBeNull()
    await settle(w)
    expect(w.acc.guardianRecovery).toBeUndefined()
    expect(w.told).toEqual([])
    expect(w.op.ownerSetLock(ctx.accountKey)).not.toBeNull()
  })

  test('a cancel, or an owner change, that a reorg drops ends nothing: the request waits again under its lock', async () => {
    for (const [kind, chainOwners] of [['cancelled', owners], ['changed', [added, K3]]] as const) {
      const w = world({ moduleNonce: 1n, chainOwners: [...chainOwners], final: LATEST })
      w.acc.guardianRecovery = { ...record }
      await w.op.tickGuardianRecoveries()
      expect([w.acc.guardianRecovery?.state, w.acc.guardianRecovery?.seen?.kind, w.op.ownerSetLock(ctx.accountKey)]).toEqual(['waiting', kind, null])
      Object.assign(w.o, { hashes: { 100: hashOf(LATEST, 0xbn) }, chainOwners: owners, moduleNonce: 0n, request: due })
      await alerts(async () => {
        await w.op.tickGuardianRecoveries()
        await w.op.tickGuardianRecoveries()
      })
      expect([kind, w.acc.guardianRecovery, w.op.ownerSetLock(ctx.accountKey), w.sent]).toEqual([kind, record, null, []])
    }
  })

  test('RC-31: a recovery someone else finalized is bound as well, whatever the flags (RC-50: the chain is still read)', async () => {
    for (const o of [{}, { flag: false }, { flags: {} }, { approveScope: [] }]) {
      const w = ran(o)
      await settle(w)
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
      await settle(w)
      expect(w.acc.guardianRecovery).toBeUndefined()
    }
  })

  test('RCS-45, RC-34: what the lost signers signed or prepared goes, only of this account; the engine\'s permission stays', async () => {
    const w = ran()
    const op = w.op as unknown as Inside
    const stores = [op, op.guardianRelay(), op.siblingGuardianRelay(), op.guardianRecoveryRelay(), op.backupOwnerRelay(), op.siblingOwnerRelay()]
    for (const s of stores) for (const k of [ctx.accountKey, 'other']) s.prepared.set(`p-${k}`, { accountKey: k })
    w.acc.active = true
    const grants = [{ grant: { policyId: 'x' } }] as unknown as AccountState['grants']
    w.acc.grants = grants
    w.acc.gen = 4
    armedBy(w.acc)
    await settle(w)
    expect(w.acc.armed).toBeUndefined()
    // What BridgeOut holds for the account goes with it.
    expect(w.forgotten).toEqual([ctx.accountKey])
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
    const w = ran()
    const settled: string[] = []
    ;(w.op as unknown as Inside).reconcileSoon = (a) => void settled.push(a.accountKey)
    armedBy(w.acc, { execSent: true })
    await settle(w)
    expect(w.acc.armed).toBeUndefined()
    expect(w.acc.ops[0]).toMatchObject({ state: 'failed', code: 'OWNER_TX_ERROR' })
    expect(settled).toEqual([ctx.accountKey])
  })

  test('RC-33: told again until the app answers, reported once, and told by a later version of the process too', async () => {
    let down = true
    const w = ran({ final: LATEST, tell: () => { if (down) throw new Error('the Worker answered 503') } })
    const said = await alerts(async () => {
      for (let i = 0; i < 4; i++) await w.op.tickGuardianRecoveries()
    })
    expect(said.filter((l) => l.includes('could not be told'))).toHaveLength(1)
    expect(w.acc.guardianRecovery).toMatchObject({ state: 'bound' })
    expect(w.acc.guardianRecovery?.told).toBeUndefined()
    // RC-32: bound, and the app does not know: no owner change and no second recovery before it does.
    expect(w.op.ownerSetLock(ctx.accountKey)).toBeNull()
    expect(await code(w.op.prepareGuardianRecovery(ctx, {}))).toBe('RECOVERY_PENDING')
    down = false
    await w.op.tickGuardianRecoveries()
    await w.op.tickGuardianRecoveries()
    expect([w.told, w.acc.guardianRecovery?.told]).toEqual([[message('bound')], 'bound'])
    expect(await code(w.op.prepareGuardianRecovery(ctx, {}))).toBe('BAD_REQUEST')
    expect(w.op.ownerSetLock(ctx.accountKey)).not.toBeNull()
    // A shadow follows the live operator's records, and a fork or a lab may run on a copy of them: neither sends, tells or
    // writes anything.
    for (const o of [{ shadow: true }, { live: false }]) {
      for (const kept of [{ ...record, state: 'bound' as const, finalBlock: Number(LATEST) }, record]) {
        const copy = world({ request: due, now: 5_000n, ...o })
        copy.acc.guardianRecovery = { ...kept }
        await copy.op.tickGuardianRecoveries()
        expect([copy.told, copy.sent, copy.acc.guardianRecovery]).toEqual([[], [], kept])
      }
    }
  })

  test('RC-33: it says which of the Worker\'s challenges ran, when the record has it', async () => {
    const w = ran()
    w.acc.guardianRecovery!.challenge = 'nonce-of-the-worker'
    await settle(w)
    expect(w.told).toEqual([{ ...message('bound'), nonce: 'nonce-of-the-worker' }])
    expect(parseRecoveryState(w.told[0])).toEqual(w.told[0]!)
  })

  test('RC-33: each state that could not be told is reported once, and again for a record that comes after a release', async () => {
    const w = ran({ eth: { owners: [SIGNER] }, tell: () => { throw new Error('the Worker answered 503') } })
    const untold = async (passes: number) => {
      const said = await alerts(async () => {
        for (let i = 0; i < passes; i++) await w.op.tickGuardianRecoveries()
      })
      return said.filter((l) => l.includes('could not be told')).map((l) => /recovery is (\w+)/.exec(l)?.[1])
    }
    w.o.final = LATEST
    expect(await untold(4)).toEqual(['home_ready'])
    w.o.eth = 'none'
    expect(await untold(2)).toEqual(['bound'])
    await alerts(() => w.op.releaseGuardianRecovery(ctx.accountKey, 'checked with the person', true, true))
    w.acc.guardianRecovery = { ...record }
    expect(await untold(3)).toEqual(['bound'])
  })

  test('RC-32: an account that has another Safe by then is home ready, not bound: told so, and the lock stays', async () => {
    const w = ran()
    let other = true
    w.op.siblingStarted = () => other
    await settle(w)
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

  test('RC-31: a Safe on Ethereum that no record names: home ready while its owners are others or cannot be read, bound once it has none or K3 alone', async () => {
    const elsewhere: Array<WorldOptions['eth']> = [{ owners: [SIGNER] }, { owners: [K3, SIGNER] }, { owners: [K3, added], threshold: 2n }, { owners: [K3], threshold: 2n }, 'down', null]
    for (const eth of elsewhere) {
      const w = ran({ eth })
      const said = await alerts(() => settle(w))
      expect([eth, w.acc.guardianRecovery?.state, w.told, w.op.ownerSetLock(ctx.accountKey)]).toEqual([eth, 'home_ready', [message('home_ready')], null])
      expect(said.filter((l) => l.includes('home ready, not complete'))).toHaveLength(1)
      if (eth === null) continue
      // Looked at again on every pass.
      w.o.eth = eth === 'down' ? 'none' : { owners: [K3] }
      await w.op.tickGuardianRecoveries()
      expect([w.told, w.acc.guardianRecovery?.told]).toEqual([[message('home_ready'), message('bound')], 'bound'])
      expect(w.op.ownerSetLock(ctx.accountKey)).not.toBeNull()
    }
  })

  test('RC-31: nor is a recovery offered to that account, not even once prepared; what cannot be read is not offered', async () => {
    const refusals: Array<[WorldOptions['eth'], number, string]> = [[{ owners: [SIGNER] }, 409, 'RECOVERY_NOT_OFFERED_MULTICHAIN'], ['down', 503, 'RECOVERY_READ_UNAVAILABLE'], [null, 409, 'RECOVERY_NOT_OFFERED']]
    for (const [eth, status, why] of refusals) {
      const w = world({ eth })
      for (const p of [() => w.op.prepareGuardianRecovery(ctx, {}), () => w.op.requestGuardianRecovery(ctx, {})]) {
        let e: unknown
        await errors(() => p().catch((x: unknown) => (e = x)))
        expect([eth, (e as HttpError).status, (e as HttpError).code]).toEqual([eth, status, why])
      }
      // Refused, it holds nothing.
      expect(w.op.ownerSetLock(ctx.accountKey)).not.toBeNull()
    }
  })

  test('RCS-55: cancelled and a signer added within one pass: cancelled, the lock is free', async () => {
    const w = world({ chainOwners: [added, SIGNER], moduleNonce: 1n })
    w.acc.guardianRecovery = { ...record }
    const said = await alerts(() => settle(w))
    expect(w.acc.guardianRecovery).toBeUndefined()
    expect([said, w.told]).toEqual([[], []])
    expect(w.op.ownerSetLock(ctx.accountKey)).not.toBeNull()
  })

  test('RC-28: the same owners with the signed nonce unspent: the request can still land, so the record and the lock stay', async () => {
    const w = world({ chainOwners: [added, SIGNER] })
    w.acc.guardianRecovery = { ...record }
    await w.op.tickGuardianRecoveries()
    expect(w.acc.guardianRecovery).toEqual({ ...record, lostAt: expect.any(String) })
    expect(w.op.ownerSetLock(ctx.accountKey)).toBeNull()
  })

  test('RCS-56: owners none of which is known for the account: held by others, said once; released if one is an owner again', async () => {
    const w = world({ chainOwners: [stranger], moduleNonce: 1n })
    w.acc.guardianRecovery = { ...record }
    // Said at once, to the person and to ops; what it changes waits until the block is final (otto/mamoru#613).
    const said = await alerts(async () => {
      await w.op.tickGuardianRecoveries()
      await w.op.tickGuardianRecoveries()
    })
    expect(said).toEqual([expect.stringContaining('held by others (in a block not final yet)')])
    expect(w.acc.guardianRecovery).toMatchObject({ state: 'waiting', others: true, seen: { kind: 'taken', block: 100 } })
    expect(await w.op.guardianStatus(ctx)).toMatchObject({ state: 'deployed', heldByOthers: true })
    w.o.final = LATEST
    const final = await alerts(async () => {
      for (let i = 0; i < 3; i++) await w.op.tickGuardianRecoveries()
    })
    expect(final).toEqual([expect.stringMatching(/held by others, and final at block 100/)])
    expect(w.acc.guardianRecovery?.state).toBe('taken')
    expect(w.acc.guardianRecovery).not.toHaveProperty('seen')
    expect(w.op.ownerSetLock(ctx.accountKey)).toBeNull()
    expect(w.told).toEqual([])
    expect(await w.op.guardianStatus(ctx)).toMatchObject({ state: 'deployed', heldByOthers: true })
    // The event of a cancel is of before the block that showed the others: it frees nothing. Two providers have to show an owner from before
    // in a final block that is later than that one.
    const pass = async (x: typeof w, o: WorldOptions = {}) => {
      Object.assign(x.o, o)
      const said = [await errors(() => x.op.tickGuardianRecoveries()), await errors(() => x.op.tickGuardianRecoveries())].flat().join()
      const lock = x.op.ownerSetLock(ctx.accountKey)
      lock?.()
      return [x.acc.guardianRecovery?.state, lock === null, said.includes('others held it at block 100')]
    }
    w.o.cancels!.set('0', 95n)
    w.acc.guardianRecovery!.openIn = 90
    expect(await pass(w, { chainOwners: [stranger, SIGNER] })).toEqual(['taken', true, true])
    expect(await pass(w, { head: 110n })).toEqual(['taken', true, true])
    const one = restarted(w, { final: 110n, witnesses: [{ operator: 'one' }, { operator: 'two', owners: [stranger] }, { operator: 'three', final: LATEST }] })
    expect(await pass(one)).toEqual(['taken', true, true])
    const split = restarted(w, { final: 110n, witnesses: ['one', 'two', 'three', 'four'].map((operator, i) => ({ operator, ...(i > 1 ? { owners: [stranger] } : {}) })) })
    expect(await pass(split)).toEqual(['taken', true, true])
    expect(await pass(w, { final: 110n })).toEqual([undefined, false, false])
    expect(w.op.ownerSetLock(ctx.accountKey)).not.toBeNull()
    expect(await w.op.guardianStatus(ctx)).not.toHaveProperty('heldByOthers')
  })

  test('RCS-56: held by others with the signed nonce unspent: said to the person and once to ops, and the record goes on by its own rules', async () => {
    const old = { ...record, state: 'sending' as const, executeAfter: '0', txHash: `0x${'ee'.repeat(32)}` }
    const cases: Array<[RecoveryRecord, WorldOptions, Partial<RecoveryRecord>]> = [
      [record, {}, { state: 'waiting' }],
      [{ ...old, requestedAt: new Date().toISOString() }, {}, { state: 'sending' }],
      [old, {}, { state: 'sending', reported: 'stale' }],
      [old, { receipt: 'reverted' }, { state: 'sending', reported: 'reverted' }],
      [{ ...old, reported: 'reverted' }, { receipt: 'rpc-down' }, { state: 'sending', reported: 'reverted' }],
      [old, { guardians: [] }, { state: 'sending', reported: 'void' }],
    ]
    for (const [rec, o, want] of cases) {
      const w = world({ chainOwners: [stranger], ...o })
      w.acc.guardianRecovery = { ...rec }
      const said = await alerts(async () => {
        await w.op.tickGuardianRecoveries()
        await w.op.tickGuardianRecoveries()
      })
      expect(said.filter((l) => l.includes('held by others'))).toHaveLength(1)
      expect(w.acc.guardianRecovery).toMatchObject({ ...want, others: true })
      expect(await w.op.guardianStatus(ctx)).toMatchObject({ state: 'deployed', heldByOthers: true })
      // It lands after all, and is followed as any other.
      Object.assign(w.o, { request: due })
      await alerts(() => w.op.tickGuardianRecoveries())
      expect(w.acc.guardianRecovery).toMatchObject({ state: 'waiting', executeAfter: '2000' })
      expect(w.acc.guardianRecovery).not.toHaveProperty('others')
      Object.assign(w.o, { chainOwners: [K3], request: none, moduleNonce: 1n })
      await alerts(() => settle(w))
      expect(w.told).toEqual([message('bound')])
    }
  })

  test('the new passkey among other owners is no recovery to bind: the lock is free, the app is told nothing, ops is; an earlier recovery does not come back', async () => {
    const w = world({ chainOwners: [added, K3], moduleNonce: 1n })
    w.acc.guardianRecovery = { ...record, state: 'waiting' }
    w.acc.guardianRecoveryDone = { ...record, state: 'bound', owner: stranger, finalBlock: 5 }
    const said = await alerts(() => settle(w))
    expect(w.acc).not.toHaveProperty('guardianRecovery')
    expect(w.acc).not.toHaveProperty('guardianRecoveryDone')
    // The next pass has nothing of it to tell either.
    await w.op.tickGuardianRecoveries()
    expect([said.length, w.told]).toEqual([1, []])
    expect(w.op.ownerSetLock(ctx.accountKey)).not.toBeNull()
  })

  test('RCS-65: the record gone, by whichever way it goes, the lost passkey opens no Safe on Ethereum, with approve_any_passkey off too', async () => {
    const later = getAddress(`0x${'5a80'.repeat(10)}`) as Address
    const gone: Record<string, () => Promise<ReturnType<typeof world>>> = {
      'the new passkey is an owner among others': async () => {
        const w = world({ approveScope: [], chainOwners: [added, K3], moduleNonce: 1n })
        w.acc.guardianRecovery = { ...record, state: 'done' }
        await alerts(() => settle(w))
        return w
      },
      'a cancel, and the owner changed after it': async () => {
        const w = world({ approveScope: [], moduleNonce: 1n })
        w.acc.guardianRecovery = { ...record, state: 'done' }
        await settle(w)
        w.o.chainOwners = [later]
        return w
      },
      'released by ops': async () => {
        const w = world({ approveScope: [], chainOwners: [K3], moduleNonce: 1n })
        w.acc.guardianRecovery = { ...record, state: 'bound', told: 'bound' }
        await alerts(async () => void (await w.op.releaseGuardianRecovery(ctx.accountKey, 'bound to the new owner, checked', true)))
        return w
      },
      'superseded by an owner change, then released': async () => {
        const w = world({ approveScope: [], chainOwners: [stranger], moduleNonce: 1n })
        w.acc.guardianRecoveryDone = { ...record, state: 'bound', owner: later }
        w.acc.guardianRecovery = { ...record }
        await alerts(async () => {
          await settle(w)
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

  test('a block that showed the owners of others and that a reorg drops leaves nothing: the finished recovery before it stays', async () => {
    const w = world({ chainOwners: [stranger], moduleNonce: 1n })
    const before = { ...record, state: 'bound' as const, told: 'bound' as const, owner: added, finalBlock: 5 }
    w.acc.guardianRecovery = { ...record }
    w.acc.guardianRecoveryDone = { ...before }
    await alerts(() => w.op.tickGuardianRecoveries())
    expect([w.acc.guardianRecovery?.others, w.acc.guardianRecoveryDone]).toEqual([true, before])
    Object.assign(w.o, { hashes: { 100: hashOf(LATEST, 0xbn) }, final: LATEST, chainOwners: owners, moduleNonce: 0n, request: due })
    await alerts(async () => {
      await w.op.tickGuardianRecoveries()
      await w.op.tickGuardianRecoveries()
    })
    expect([w.acc.guardianRecovery, w.acc.guardianRecoveryDone, w.sent]).toEqual([record, before, []])
    expect(await w.op.guardianStatus(ctx)).not.toHaveProperty('heldByOthers')
  })

  test('RC-31: not bound while a move from Ethereum of the account is under way, or that is not known: it can create a Safe there', async () => {
    for (const busy of [async () => true, async () => Promise.reject(new Error('HTTP 503'))]) {
      const w = ran({ busy })
      expect((await alerts(() => settle(w))).filter((l) => l.includes('a move from Ethereum is under way'))).toHaveLength(1)
      expect([w.acc.guardianRecovery?.state, w.told, w.op.ownerSetLock(ctx.accountKey)]).toEqual(['home_ready', [message('home_ready')], null])
      // It landed, and left a Safe of the lost passkey there.
      Object.assign(w.o, { busy: undefined, eth: { owners: [SIGNER] } })
      w.op.siblingBackup!.busy = async () => false
      await w.op.tickGuardianRecoveries()
      expect(w.acc.guardianRecovery?.state).toBe('home_ready')
      w.o.eth = 'none'
      await w.op.tickGuardianRecoveries()
      expect(w.acc.guardianRecovery?.state).toBe('bound')
    }
  })

  test('a second wait for a final block, after a reorg dropped the first, is reported again; and a home ready that is not bound', async () => {
    const late = new Date(Date.now() - 61 * 60_000).toISOString()
    const w = ran()
    const run = () => alerts(() => w.op.tickGuardianRecoveries())
    const seen = { kind: 'done' as const, block: 100, hash: hashOf(LATEST), at: late, owners: [K3] }
    w.acc.guardianRecovery = { ...record, state: 'done', doneAt: late, seen }
    expect(await run()).toEqual([expect.stringContaining('not known to be final')])
    Object.assign(w.o, { hashes: { 100: hashOf(LATEST, 0xbn) }, final: LATEST })
    expect(await run()).toEqual([expect.stringContaining('a reorg dropped block 100')])
    expect(w.acc.guardianRecovery).not.toHaveProperty('reported')
    w.o.final = FINAL
    w.acc.guardianRecovery = { ...w.acc.guardianRecovery!, state: 'done', doneAt: late, seen: { ...seen, hash: hashOf(LATEST, 0xbn) } }
    expect(await run()).toEqual([expect.stringContaining('not known to be final')])
    // Home ready for as long: said every day, with what it waits for at that moment. A record of a version that kept no time
    // counts from now.
    Object.assign(w.o, { final: LATEST, eth: 'down' })
    await run()
    expect([w.acc.guardianRecovery?.state, await run()]).toEqual(['home_ready', []])
    w.acc.guardianRecovery!.homeReadyAt = undefined
    expect(await run()).toEqual([])
    w.acc.guardianRecovery!.homeReadyAt = late
    expect(await run()).toEqual([expect.stringMatching(/not complete, account locked: whether the account has a Safe on Ethereum could not be read/)])
    expect(await run()).toEqual([])
    w.o.eth = { owners: [stranger] }
    expect(await run()).toEqual([])
    w.acc.guardianRecovery!.notBoundAt = new Date(Date.now() - 25 * 60 * 60_000).toISOString()
    expect(await run()).toEqual([expect.stringMatching(/not complete, account locked: the account has another Safe/)])
    expect(await run()).toEqual([])
    w.o.eth = 'none'
    await run()
    expect(w.acc.guardianRecovery).toMatchObject({ state: 'bound' })
    for (const gone of ['reported', 'notBoundAt']) expect(w.acc.guardianRecovery).not.toHaveProperty(gone)
  })

  /** A recovery whose wait is over; the finalize lands and leaves K3 alone, unless said. */
  const finalizes = (o: WorldOptions = {}) => {
    const w = world({ request: due, now: 5_000n, ...o })
    w.o.lands ??= () => void Object.assign(w.o, { chainOwners: [K3], request: none, moduleNonce: 1n })
    w.acc.guardianRecovery = { ...record }
    return w
  }

  test('our finalize whose receipt never came: its hash was kept before it left, and the receipt says later what it did', async () => {
    const w = finalizes()
    const relayer = (w.op as unknown as { relayer: { send: (...a: unknown[]) => Promise<unknown> } }).relayer
    const { send } = relayer
    relayer.send = async (...a) => (await send(...a), Promise.reject(new Error('timed out while waiting for the receipt')))
    await errors(() => w.op.tickGuardianRecoveries())
    expect([w.sent.length, w.acc.guardianRecovery?.state, w.acc.guardianRecovery?.finalize]).toEqual([1, 'waiting', { txs: [FINALIZE], from: RELAYER, nonce: NONCE, at: expect.any(String) }])
    // K3 adds a signer before the next pass: the head alone would say "an owner among others", and end it unbound.
    w.o.chainOwners = [added, K3]
    for (const finalize of ['rpc-down', 'pending', 'gone'] as const) {
      w.o.finalize = finalize
      expect([finalize, await errors(() => w.op.tickGuardianRecoveries())]).toEqual([finalize, [expect.stringMatching(/our finalize|not read, asked again/)]])
      expect([finalize, w.sent.length, w.acc.guardianRecovery?.state]).toEqual([finalize, 1, 'waiting'])
    }
    w.o.finalize = undefined
    expect(await alerts(() => settle(w))).toEqual([expect.stringMatching(/recovery finalized on .*\(tx /), expect.stringContaining('complete')])
    expect([w.sent.length, w.acc.guardianRecovery?.state, w.told]).toEqual([1, 'bound', [message('bound')]])
  })

  /** The wait for the receipt fails: what was signed may be mined or not, and this process does not know. */
  const timesOut = (w: ReturnType<typeof world>) => {
    const { relayer } = w.op as unknown as { relayer: { send: (...a: unknown[]) => Promise<unknown> } }
    const { send } = relayer
    relayer.send = async (...a) => (await send(...a), Promise.reject(new Error('timed out while waiting for the receipt')))
  }
  const ago = (min: number) => new Date(Date.now() - min * 60_000).toISOString()
  /** The process stops and starts: what it knows of the account is what was on disk. */
  const restarted = (w: ReturnType<typeof world>, o: WorldOptions = {}) => {
    const next = world({ ...w.o, ...o })
    next.acc.guardianRecovery = JSON.parse(JSON.stringify(w.acc.guardianRecovery)) as RecoveryRecord
    return next
  }

  test('our finalize that nobody knows after six minutes and is mined after all: what it did counts, whatever K3 did since', async () => {
    const w = finalizes()
    timesOut(w)
    await errors(() => w.op.tickGuardianRecoveries())
    Object.assign(w.o, { finalize: 'gone', count: NONCE, chainOwners: [added, K3] })
    w.acc.guardianRecovery!.finalize!.at = ago(6)
    // The six minutes are of the signature: that nobody knows it is seen now for the first time.
    await errors(() => w.op.tickGuardianRecoveries())
    expect(w.acc.guardianRecovery).toMatchObject({ state: 'waiting', finalize: { txs: [FINALIZE], missed: { times: 1 } } })
    w.o.finalize = undefined
    await alerts(() => settle(w))
    expect([w.sent.length, w.acc.guardianRecovery?.state, w.told]).toEqual([1, 'bound', [message('bound')]])
  })

  test('our finalize that this operator and two witnesses miss five times in a row, over five minutes: another goes with its nonce, and either may be the one', async () => {
    for (const lands of FINALIZES.slice(0, 2)) {
      const w = finalizes()
      timesOut(w)
      const pass = () => errors(() => w.op.tickGuardianRecoveries())
      const missed = () => w.acc.guardianRecovery!.finalize!.missed?.times
      await pass()
      // It left and nobody has it: the request still waits.
      Object.assign(w.o, { finalize: 'gone', count: NONCE, chainOwners: owners, request: due, moduleNonce: 1n })
      // An operator that was down for an hour asked once before and asks once now: two times is not five.
      w.acc.guardianRecovery!.finalize!.missed = { since: ago(60), times: 1 }
      await pass()
      expect([w.sent.length, missed()]).toEqual([1, 2])
      delete w.acc.guardianRecovery!.finalize!.missed
      for (let i = 1; i <= 6; i++) {
        await pass()
        expect([i, w.sent.length, missed()]).toEqual([i, 1, i])
      }
      w.acc.guardianRecovery!.finalize!.missed!.since = ago(5)
      await pass()
      expect(w.signed).toEqual([{ hash: FINALIZE, nonce: NONCE }, { hash: FINALIZES[1]!, nonce: NONCE }])
      expect(w.acc.guardianRecovery!.finalize).toEqual({ txs: FINALIZES.slice(0, 2), from: RELAYER, nonce: NONCE, at: expect.any(String) })
      // Whichever was mined: the other cannot be. And K3 has added a signer since.
      w.mine(lands)
      Object.assign(w.o, { finalize: undefined, chainOwners: [added, K3], request: none })
      const said = await alerts(() => settle(w))
      expect([said[0], w.acc.guardianRecovery?.state, w.told]).toEqual([expect.stringContaining(`(tx ${shortAddress(lands)})`), 'bound', [message('bound')]])
    }
  })

  test('a finalize that a witness knows, that one of two did not answer about, or that this operator knows, is not missed: the count starts again', async () => {
    const cases: Array<[string, WorldOptions]> = [
      ['a witness has its receipt', { witnesses: [{ operator: 'one' }, { operator: 'two' }, { operator: 'three', knows: 'receipt' }] }],
      ['a witness has it waiting', { witnesses: [{ operator: 'one' }, { operator: 'two' }, { operator: 'three', knows: 'tx' }] }],
      ['one of two is down', { witnesses: [{ operator: 'one' }, { operator: 'two', down: 'HTTP 503' }] }],
      ['two keys of one operator', { witnesses: [{ operator: 'one' }, { operator: 'one' }, { operator: 'two', down: 'HTTP 503' }] }],
      ['it waits here', { finalize: 'pending' }],
    ]
    for (const [what, o] of cases) {
      const w = finalizes({ finalize: 'gone', ...o })
      w.acc.guardianRecovery!.finalize = { txs: [FINALIZE], from: RELAYER, nonce: NONCE, at: ago(60), missed: { since: ago(30), times: 20 } }
      await errors(() => w.op.tickGuardianRecoveries())
      expect([what, w.sent.length, w.acc.guardianRecovery?.finalize]).toEqual([what, 0, { txs: [FINALIZE], from: RELAYER, nonce: NONCE, at: expect.any(String) }])
    }
  })

  /** A finalize that nobody has known for half an hour: the next pass may send another. */
  const nobodyKnows = (o: WorldOptions = {}) => {
    const w = finalizes({ finalize: 'gone', ...o })
    w.acc.guardianRecovery!.finalize = { txs: [FINALIZE], from: RELAYER, nonce: NONCE, at: ago(31), missed: { since: ago(30), times: 20 } }
    return w
  }

  test('our finalize lands between the look at its nonce and the look at the Safe: the Safe is read in that same block, and K3, who has added a signer, is recovered', async () => {
    const w = nobodyKnows({ at: [] })
    const before = { ...w.o, count: NONCE }
    w.o.states = { [hashOf(LATEST)]: before }
    w.o.afterCount = () => {
      w.o.head = LATEST + 1n
      w.mine(FINALIZE)
      Object.assign(w.o, { chainOwners: [added, K3], request: none, moduleNonce: 1n, lands: undefined, afterCount: undefined })
    }
    await errors(() => w.op.tickGuardianRecoveries())
    expect(new Set(w.o.at)).toEqual(new Set([hashOf(LATEST)]))
    expect(w.acc.guardianRecovery).toMatchObject({ state: 'waiting', finalize: { txs: [FINALIZE] } })
    expect(w.acc.guardianRecovery).not.toHaveProperty('seen')
    Object.assign(w.o, { finalize: undefined, final: LATEST + 1n })
    await alerts(async () => {
      for (let i = 0; i < 2; i++) await w.op.tickGuardianRecoveries()
    })
    expect([w.acc.guardianRecovery?.state, w.told]).toEqual(['bound', [{ ...message('bound'), block: 101 }]])
  })

  test('while our finalize has no outcome, what the Safe shows ends nothing, unless it is the recovery: only its nonce, spent in a final block, does', async () => {
    const cases: Array<[string, WorldOptions, RegExp | null, Partial<RecoveryRecord> | undefined]> = [
      ['cancelled', { chainOwners: owners }, null, undefined],
      ['changed', { chainOwners: [added, K3] }, /lock released, not bound/, undefined],
      ['taken', { chainOwners: [stranger] }, /held by others, and final/, { state: 'taken' }],
    ]
    for (const [what, there, ends, left] of cases) {
      const w = nobodyKnows({ request: none, moduleNonce: 1n, ...there })
      const said = await errors(() => w.op.tickGuardianRecoveries())
      expect([what, said.join()]).toEqual([what, expect.stringContaining('nothing is settled before the nonce 7 of our finalize')])
      // Held by others is said to the person at once, and once to ops.
      expect([what, said.filter((l) => l.startsWith('[alert]')).length, w.acc.guardianRecovery?.others]).toEqual([what, what === 'taken' ? 1 : 0, what === 'taken' ? true : undefined])
      expect([what, w.acc.guardianRecovery?.state, w.acc.guardianRecovery?.seen, w.acc.guardianRecovery?.finalize?.txs, w.sent]).toEqual([what, 'waiting', undefined, [FINALIZE], []])
      Object.assign(w.o, { count: NONCE + 1, final: LATEST })
      const later = await alerts(async () => {
        for (let i = 0; i < 3; i++) await w.op.tickGuardianRecoveries()
      })
      if (ends) expect([what, later.join()]).toEqual([what, expect.stringMatching(ends)])
      if (left) expect([what, w.acc.guardianRecovery]).toMatchObject([what, left])
      else expect([what, w.acc.guardianRecovery]).toEqual([what, undefined])
    }
    // Someone else finalized it: ours can do nothing more.
    const done = nobodyKnows({ request: none, moduleNonce: 1n, chainOwners: [K3] })
    await alerts(() => settle(done))
    expect([done.acc.guardianRecovery?.state, done.sent, done.told]).toEqual(['bound', [], [message('bound')]])
  })

  test('two independent witnesses with one receipt settle a finalize whose receipt this operator never gets, after a restart too; less than that does not', async () => {
    const [one, two, three]: Witness[] = [{ operator: 'one', knows: 'receipt' }, { operator: 'two', knows: 'receipt' }, { operator: 'three' }]
    const other = { ...two!, receipt: { blockHash: hashOf(LATEST, 0xcn) } }
    // All but the number of its block, which its own header bears out: one answer or the other is wrong.
    const wrongNumber = { ...two!, hash: hashOf(LATEST), receipt: { blockNumber: LATEST - 1n } }
    // Its nonce is spent and final; or its head is behind; or it has said for minutes that it waits.
    const seen: WorldOptions[] = [{ finalize: 'gone', count: NONCE + 1, final: LATEST }, { finalize: 'gone', final: LATEST }, { finalize: 'pending', final: LATEST }]
    for (const [i, o] of seen.entries()) {
      for (const [witnesses, settles] of [[[one, two, three], true], [[one, one, three], false], [[one, three, { ...three, operator: 'four' }], false], [[one, other, three], false], [[one, { ...two, receipt: { transactionHash: FINALIZES[1] } }], false], [[one, wrongNumber, three], false], [[one, two].map((w) => ({ ...w!, receipt: { blockNumber: LATEST + 1n } })), false], [[one, two].map((w) => ({ ...w!, receipt: { transactionHash: FINALIZES[1] } })), false], [[one, { ...two, receipt: { status: 'reverted', logs: [] } }], false]] as [Witness[], boolean][]) {
        const which = [i, JSON.stringify(witnesses, (_, v: unknown) => (typeof v === 'bigint' ? `${v}n` : v))]
        const w = finalizes({ ...o, chainOwners: [added, K3], request: none, moduleNonce: 1n, witnesses })
        w.acc.guardianRecovery!.finalize = { txs: [FINALIZE], from: RELAYER, nonce: NONCE, at: ago(6) }
        await alerts(() => w.op.tickGuardianRecoveries())
        const next = restarted(w)
        const said = await alerts(async () => {
          for (let n = 0; n < 3; n++) await next.op.tickGuardianRecoveries()
        })
        if (settles) expect([which, next.acc.guardianRecovery?.state, next.told, said.at(-1)]).toEqual([which, 'bound', [message('bound')], expect.stringContaining('complete')])
        else expect([which, next.acc.guardianRecovery?.state, next.acc.guardianRecovery?.finalize?.txs, next.acc.guardianRecovery?.seen, next.told]).toEqual([which, 'waiting', [FINALIZE], undefined, []])
        expect([which, w.sent, next.sent]).toEqual([which, [], []])
      }
    }
    // For the first minutes a finalize that waits here is asked of nobody else.
    const asked: string[] = []
    const early = finalizes({ finalize: 'pending', witnesses: [{ ...one!, asked }, { ...two!, asked }] })
    early.acc.guardianRecovery!.finalize = { txs: [FINALIZE], from: RELAYER, nonce: NONCE, at: ago(4) }
    await errors(() => early.op.tickGuardianRecoveries())
    expect(asked).toEqual([])
    // What they have from before what is final already is over, and not what the recovery is now.
    const old = finalizes({ finalize: 'gone', count: NONCE + 1, head: 121n, final: 121n, chainOwners: [stranger], request: none, moduleNonce: 1n, witnesses: [one!, two!] })
    Object.assign(old.acc.guardianRecovery!, { state: 'taken', finalBlock: 120, finalize: { txs: [FINALIZE], from: RELAYER, nonce: NONCE, at: ago(6) } })
    await alerts(async () => {
      for (let n = 0; n < 2; n++) await old.op.tickGuardianRecoveries()
    })
    expect([old.acc.guardianRecovery?.state, old.acc.guardianRecovery?.finalize, old.told]).toEqual(['taken', undefined, []])
  })

  test('a receipt that names a number which is not its block\'s: nothing is kept of it, and no other is sent, until the two agree', async () => {
    const w = finalizes()
    const { lands } = w.o
    w.o.lands = () => (lands!(), { blockNumber: LATEST + 1n })
    for (let i = 0; i < 3; i++) {
      expect((await errors(() => w.op.tickGuardianRecoveries())).join()).toContain(i ? 'its block is not read yet: its receipt says block 101' : '')
      expect([w.acc.guardianRecovery?.state, w.acc.guardianRecovery?.seen, w.acc.guardianRecovery?.finalize?.txs, w.sent.length]).toEqual(['waiting', undefined, [FINALIZE], 1])
    }
    w.o.headers = 'down'
    await errors(() => w.op.tickGuardianRecoveries())
    expect(w.acc.guardianRecovery?.state).toBe('waiting')
    Object.assign(w.o, { headers: undefined, hashes: { 101: hashOf(LATEST) } })
    await errors(() => w.op.tickGuardianRecoveries())
    expect([w.acc.guardianRecovery?.state, w.acc.guardianRecovery?.seen, w.sent.length]).toEqual(['done', expect.objectContaining({ kind: 'done', block: 101, hash: hashOf(LATEST) }), 1])
  })

  test('a finalize signed by another key of the relayer: its nonce is that key\'s, none is sent beside it, and anyone can finalize', async () => {
    const OLD = getAddress(`0x${'5a7d'.repeat(10)}`) as Address
    const by = (o: WorldOptions) => {
      const w = nobodyKnows(o)
      w.acc.guardianRecovery!.finalize!.from = OLD
      return w
    }
    // This relayer's own nonce is far past that number, and says nothing.
    const w = by({ count: NONCE + 40, counts: { [OLD]: NONCE } })
    expect((await errors(() => w.op.tickGuardianRecoveries())).join()).toContain(`was signed by the relayer`)
    expect([w.sent, w.acc.guardianRecovery?.finalize]).toEqual([[], { txs: [FINALIZE], from: OLD, nonce: NONCE, at: expect.any(String), missed: { since: expect.any(String), times: 21 } }])
    // Its nonce is spent, and final: this relayer sends one of its own.
    Object.assign(w.o, { counts: { [OLD]: NONCE + 1 }, final: LATEST })
    await errors(() => w.op.tickGuardianRecoveries())
    w.o.finalize = undefined
    await errors(() => w.op.tickGuardianRecoveries())
    expect([w.signed, w.acc.guardianRecovery?.finalize]).toEqual([[{ hash: FINALIZE, nonce: NONCE + 40 }], { txs: [FINALIZE], from: RELAYER, nonce: NONCE + 40, at: expect.any(String) }])
    const others = by({ counts: { [OLD]: NONCE }, chainOwners: [K3], request: none, moduleNonce: 1n })
    await alerts(() => settle(others))
    expect([others.acc.guardianRecovery?.state, others.sent]).toEqual(['bound', []])
  })

  test('one sent again with the same fees is the same transaction, and is on the record once; the relayer is told what it goes beside', async () => {
    for (const same of [true, false]) {
      const w = nobodyKnows()
      if (!same) w.signed.push({ hash: FINALIZE, nonce: NONCE })
      timesOut(w)
      await errors(() => w.op.tickGuardianRecoveries())
      expect([same, w.beside, w.acc.guardianRecovery?.finalize]).toEqual([same, [[FINALIZE]], { txs: same ? [FINALIZE] : FINALIZES.slice(0, 2), from: RELAYER, nonce: NONCE, at: expect.any(String) }])
    }
  })

  test('home ready for six hours and Ethereum still unread: a nonce the network lost there is spent, with the flag on alone, and nothing else is', async () => {
    let asked = 0
    const at = async (o: WorldOptions, min: number, fails = false) => {
      asked = 0
      const w = ran({ final: LATEST, unsettled: 'a transaction sent to Ethereum for the account is not in a final block yet', spendLost: async () => (asked++, fails ? Promise.reject(new Error('no budget')) : undefined), ...o })
      await alerts(() => settle(w))
      expect([w.acc.guardianRecovery?.state, asked]).toEqual(['home_ready', 0])
      w.acc.guardianRecovery!.homeReadyAt = ago(min)
      const said = await errors(() => w.op.tickGuardianRecoveries())
      expect(w.acc.guardianRecovery?.state).toBe('home_ready')
      return [asked, said.some((l) => l.includes('could not be spent'))]
    }
    expect([await at({}, 359), await at({}, 361), await at({}, 361, true), await at({ flag: false }, 361), await at({ unsettled: undefined, eth: { owners: [stranger] } }, 361), await at({ busy: async () => true }, 361)]).toEqual([[0, false], [1, false], [1, true], [0, false], [0, false], [0, false]])
  })

  test('the relayer\'s nonce went to another transaction: over once the block that shows it is final and nobody has a receipt; the next has a nonce of its own', async () => {
    const w = finalizes({ finalize: 'gone', count: NONCE + 1 })
    w.acc.guardianRecovery!.finalize = { txs: [FINALIZE], from: RELAYER, nonce: NONCE, at: ago(5) }
    const pass = () => errors(() => w.op.tickGuardianRecoveries())
    for (let i = 0; i < 3; i++) await pass()
    expect([w.sent.length, w.acc.guardianRecovery?.finalize]).toEqual([0, { txs: [FINALIZE], from: RELAYER, nonce: NONCE, at: expect.any(String), spent: { block: 100, hash: hashOf(LATEST) } }])
    // A reorg gives the nonce back, and that is final: it can be mined again.
    Object.assign(w.o, { final: LATEST, hashes: { 100: hashOf(LATEST, 0xbn) }, count: NONCE })
    await pass()
    expect([w.sent.length, w.acc.guardianRecovery?.finalize]).toEqual([0, { txs: [FINALIZE], from: RELAYER, nonce: NONCE, at: expect.any(String) }])
    // Spent again, and final; but one of them has our receipt: the nonce was ours.
    w.o.count = NONCE + 1
    await pass()
    const { cfg } = w.op as unknown as { cfg: OperatorConfig }
    const both = cfg.recoveryWitnesses as { operator: string; client: PublicClient }[]
    cfg.recoveryWitnesses = [...both, witness({ operator: 'three', knows: 'receipt' }, { final: () => LATEST, hash: () => hashOf(LATEST, 0xbn), receipt: () => null, past: () => ({ owners, nonce: 0n }), count: () => NONCE + 1 })]
    await pass()
    expect([w.sent.length, w.acc.guardianRecovery?.finalize?.txs]).toEqual([0, [FINALIZE]])
    cfg.recoveryWitnesses = both
    // Nobody has: the same pass reads the Safe, whose request still waits, and sends another.
    w.o.finalize = undefined
    await pass()
    expect([w.signed, w.acc.guardianRecovery?.state]).toEqual([[{ hash: FINALIZE, nonce: NONCE + 1 }], 'done'])
  })

  test('our finalize that was mined and is not the end of this recovery: said once, and once its block is final the Safe is read again', async () => {
    const says: Array<[string, object, RegExp]> = [
      ['reverted', { status: 'reverted', logs: [] }, /it reverted/],
      ['nothing', { logs: [] }, /does not say/],
      ['of another Safe', { logs: [finalizedLog({ safe: stranger })] }, /does not say/],
      ['for another owner', { logs: [finalizedLog({ owner: stranger })] }, /does not say/],
      ['by another contract', { logs: [finalizedLog({ module: stranger })] }, /does not say/],
      ['of an earlier request for the same passkey', { logs: [finalizedLog({ nonce: 5n })] }, /does not say/],
      ['with data cut short', { logs: [{ ...finalizedLog(), data: '0x' }] }, /does not say/],
    ]
    for (const [what, receipt, why] of says) {
      // Someone else's request took the place of ours between the simulation and the block.
      const w = finalizes({ lands: () => (Object.assign(w.o, { chainOwners: [stranger], request: none, moduleNonce: 2n }), receipt) })
      expect([what, await alerts(() => w.op.tickGuardianRecoveries())]).toEqual([what, [expect.stringMatching(why)]])
      expect([what, w.acc.guardianRecovery]).toMatchObject([what, { state: 'waiting', seen: { kind: 'failed', block: 100 }, finalize: { txs: [FINALIZE] } }])
      // The second pass, and the first of the next process: nothing new, nothing sent, and nothing thrown.
      expect([what, await errors(() => w.op.tickGuardianRecoveries())]).toEqual([what, []])
      const later = restarted(w)
      expect([what, await errors(() => later.op.tickGuardianRecoveries())]).toEqual([what, []])
      later.o.final = LATEST
      await errors(() => later.op.tickGuardianRecoveries())
      expect([what, later.acc.guardianRecovery?.finalize, later.acc.guardianRecovery?.seen]).toEqual([what, undefined, undefined])
      expect([what, (await alerts(() => settle(later))).join()]).toEqual([what, expect.stringContaining('held by others')])
      expect([what, w.sent.length, later.sent.length, later.acc.guardianRecovery?.state, later.told]).toEqual([what, 1, 0, 'taken', []])
    }
  })

  test('what this operator\'s own node says of the end is not enough: two independent providers say it too, of the receipt or of the Safe in that block', async () => {
    const two = (...w: Partial<Witness>[]): Witness[] => w.map((x, i) => ({ operator: ['one', 'two', 'three'][i]!, ...x }))
    // The receipt of ours: nobody else has it; it reverted for them; it is of another block; one alone has it.
    const waits = { owners, nonce: 1n, request: due }
    const reverted = { ...waits, knows: 'receipt' as const, receipt: { status: 'reverted', logs: [] } }
    const none = { ...waits, receipt: null, count: NONCE }
    const other = { ...waits, knows: 'receipt' as const, receipt: { logs: [] } }
    // The block that it is bound at: of the receipt, or the first that is later than what they denied.
    for (const [what, witnesses, said, block] of [
      ['nobody has it', two(none, none), 'denied', 100],
      ['one has it and two do not', two({ knows: 'receipt' }, none, none), 'denied', 100],
      ['it waits for one of them', two(none, { ...none, knows: 'tx' }), 'denied', 100],
      ['it reverted for them', two(reverted, reverted), 'denied', 103],
      ['it did something else for them', two(other, other), 'denied', 103],
      ['one has it', two({ knows: 'receipt' }, { receipt: null }), /its receipt is known to one/, 100],
    ] as [string, Witness[], RegExp | 'denied', number][]) {
      const w = finalizes({ witnesses })
      await alerts(() => w.op.tickGuardianRecoveries())
      expect([what, w.acc.guardianRecovery]).toMatchObject([what, { state: 'done', seen: { kind: 'done', block: 100, tx: FINALIZE } }])
      w.o.final = LATEST
      const lines = await errors(() => w.op.tickGuardianRecoveries())
      expect([what, lines.join()]).toEqual([what, expect.stringMatching(said === 'denied' ? /^\[alert\].*block 100 is final and does not show it done/ : said)])
      expect([what, w.acc.guardianRecovery?.state, w.told, w.op.ownerSetLock(ctx.accountKey), w.sent.length]).toEqual([what, said === 'denied' ? 'waiting' : 'done', [], null, 1])
      // This node goes on saying it: not taken again while they deny it, told no more, and nothing is sent beside ours.
      if (said === 'denied') {
        for (let i = 0; i < 4; i++) {
          const told = await alerts(() => w.op.tickGuardianRecoveries())
          expect([what, told.filter((l) => !l.includes('our finalize')), w.acc.guardianRecovery?.state, w.told, w.op.ownerSetLock(ctx.accountKey), w.sent.length]).toEqual([what, [], 'waiting', [], null, 1])
        }
        if (what === 'nobody has it') expect(w.acc.guardianRecovery?.finalize).toMatchObject({ txs: [FINALIZE], from: RELAYER, nonce: NONCE, missed: { times: 2 } })
        else if (what === 'it waits for one of them') expect(w.acc.guardianRecovery?.finalize).not.toHaveProperty('missed')
        else if (what === 'one has it and two do not') expect(w.acc.guardianRecovery?.finalize).toMatchObject({ txs: [FINALIZE] })
      }
      // They have it by the next pass.
      const next = restarted(w, { witnesses: two({}, {}) })
      for (let i = 0; i < 8 && next.acc.guardianRecovery?.state !== 'bound'; i++) {
        if (i > 2) next.o.head = next.o.final = LATEST + BigInt(i)
        await alerts(() => next.op.tickGuardianRecoveries())
      }
      expect([what, next.acc.guardianRecovery?.state, next.told, next.sent]).toEqual([what, 'bound', [{ ...message('bound'), block }], []])
    }
    // A finalize that did not fail for anybody else is not forgotten, so none is sent beside it: what the others have of it counts.
    const failed = finalizes({ witnesses: two({ knows: 'receipt' }, { knows: 'receipt' }), lands: () => ({ status: 'reverted', logs: [] }) })
    await alerts(() => settle(failed))
    await alerts(() => failed.op.tickGuardianRecoveries())
    expect([failed.sent.length, failed.acc.guardianRecovery?.seen?.kind, failed.acc.guardianRecovery?.finalize?.txs]).toEqual([1, undefined, [FINALIZE]])
    // Bound once the new passkey is an owner at a final block later than the one that they denied.
    for (let i = 0; i < 3; i++) await alerts(() => failed.op.tickGuardianRecoveries())
    expect([failed.sent.length, failed.acc.guardianRecovery?.state]).toEqual([1, 'done'])
    // It is, for both of them, in the block that they denied, and that is not enough.
    Object.assign(failed.o, { chainOwners: [K3], moduleNonce: 1n, request: none })
    for (let i = 0; i < 3; i++) await alerts(() => failed.op.tickGuardianRecoveries())
    expect([failed.sent.length, failed.acc.guardianRecovery?.state]).toEqual([1, 'done'])
    failed.o.head = failed.o.final = LATEST + 1n
    await alerts(() => failed.op.tickGuardianRecoveries())
    expect([failed.sent.length, failed.acc.guardianRecovery?.state]).toEqual([1, 'bound'])
    // Someone else's finalize: the Safe, as each of them reads it in the block that was kept.
    for (const [what, witnesses, bound] of [
      ['they agree', two({}, {}), true],
      ['one has no old states', two({}, { pruned: true }), false],
      ['one has none, and there is a third', two({}, { pruned: true }, {}), true],
      ['the owners are others for one', two({}, { owners }), false],
      ['for one of three', two({}, { owners }, {}), true],
      ['two keys of one operator', [{ operator: 'one' }, { operator: 'one' }, { operator: 'two', pruned: true }], false],
      ['K3 is not alone', two({ owners: [K3, added] }, { owners: [K3, added] }), null],
      ['the request has not landed', two({ nonce: 0n }, { nonce: 0n }), null],
    ] as [string, Witness[], boolean | null][]) {
      const w = ran({ witnesses })
      await alerts(() => settle(w))
      await alerts(() => w.op.tickGuardianRecoveries())
      expect([what, w.acc.guardianRecovery?.state, w.told]).toEqual([what, bound ? 'bound' : bound === null ? 'waiting' : 'done', bound ? [message('bound')] : []])
    }
  })

  test('the relayer\'s nonce is spent for one node alone: nothing is forgotten, and no other finalize is signed', async () => {
    const spent = (witnesses: Witness[]) => {
      const w = nobodyKnows({ count: NONCE + 1, final: LATEST, witnesses })
      return { w, pass: () => alerts(() => w.op.tickGuardianRecoveries()) }
    }
    const kept = { txs: [FINALIZE], from: RELAYER, nonce: NONCE, at: expect.any(String) }
    for (const [what, witnesses, says] of [
      ['two deny it', [{ operator: 'one', count: NONCE }, { operator: 'two', count: NONCE }], 'denied'],
      ['one says so', [{ operator: 'one' }, { operator: 'two', count: NONCE }], 'open'],
      ['one says so and one does not know', [{ operator: 'one' }, { operator: 'two', pruned: true }], 'open'],
      ['two keys of one', [{ operator: 'one' }, { operator: 'one' }, { operator: 'two', pruned: true }], 'open'],
      ['two keys of one that differ, and one that says so', [{ operator: 'one' }, { operator: 'one', count: NONCE }, { operator: 'two' }], 'open'],
      ['two keys of one that differ, and one that denies it', [{ operator: 'one', count: NONCE }, { operator: 'one' }, { operator: 'two', count: NONCE }], 'open'],
      // Each says all of it or counts for none: the count of one that does not have the block as final is not the second.
      ['the second count is of one that has another block there', [{ operator: 'one' }, { operator: 'two', pruned: true }, { operator: 'three', hash: hashOf(999n) }], 'open'],
      ['the second count is of one that is behind', [{ operator: 'one' }, { operator: 'two', pruned: true }, { operator: 'three', final: LATEST - 1n }], 'open'],
      ['one has ours in a later block', [{ operator: 'one' }, { operator: 'two' }, { operator: 'three', knows: 'receipt', receipt: { blockNumber: 101n, blockHash: hashOf(101n) } }], 'its receipt is known to three'],
    ] as [string, Witness[], string][]) {
      const { w, pass } = spent(witnesses)
      await pass()
      expect([what, w.acc.guardianRecovery?.finalize?.spent]).toEqual([what, { block: 100, hash: hashOf(LATEST) }])
      const said = (await errors(() => w.op.tickGuardianRecoveries())).join()
      expect([what, w.acc.guardianRecovery?.finalize, w.sent]).toEqual([what, says === 'denied' ? kept : { ...kept, spent: { block: 100, hash: hashOf(LATEST) } }, []])
      expect([what, said]).toEqual([what, expect.stringContaining(witnesses.some((x) => x.knows) ? says : witnesses.some((x) => x.pruned) ? 'not confirmed by 2 independent providers' : `spent in block 100 is ${says === 'denied' ? 'denied' : 'not confirmed'} by 2`)])
    }
    const { w, pass } = spent([{ operator: 'one' }, { operator: 'two' }])
    await pass()
    w.o.finalize = undefined
    await pass()
    expect([w.signed, w.acc.guardianRecovery?.state]).toEqual([[{ hash: FINALIZE, nonce: NONCE + 1 }], 'done'])
  })

  test('someone else finishes it while ours still waits: two providers that show it in a final block are enough, and ours is left to its nonce', async () => {
    const waits = (o: WorldOptions = {}) => {
      const w = finalizes({ finalize: 'pending', request: none, moduleNonce: 1n, chainOwners: [K3], ...o })
      w.acc.guardianRecovery!.finalize = { txs: [FINALIZE], from: RELAYER, nonce: NONCE, at: ago(6) }
      return w
    }
    for (const o of [{}, { state: 'down' as const }, { finalize: 'rpc-down' as const }]) {
      const w = waits(o)
      // Done at the head, and not in what is final.
      await alerts(() => w.op.tickGuardianRecoveries())
      expect([o, w.acc.guardianRecovery?.state, w.acc.guardianRecovery?.seen]).toEqual([o, 'waiting', undefined])
      await alerts(() => settle(w))
      expect([o, w.acc.guardianRecovery]).toMatchObject([o, { state: 'done', seen: { kind: 'done', block: 100, hash: hashOf(LATEST) } }])
      expect(w.acc.guardianRecovery?.seen).not.toHaveProperty('tx')
      await alerts(() => w.op.tickGuardianRecoveries())
      expect([o, w.acc.guardianRecovery, w.told, w.sent]).toMatchObject([o, { state: 'bound', finalize: { txs: [FINALIZE], nonce: NONCE } }, [message('bound')], []])
    }
    // Two that are not at one block: the older one is kept, and the later one has it as well.
    const apart = waits({ final: LATEST, witnesses: [{ operator: 'one', final: LATEST + 3n, owners: [K3], nonce: 1n }, { operator: 'two' }] })
    await alerts(() => apart.op.tickGuardianRecoveries())
    expect(apart.acc.guardianRecovery?.seen).toMatchObject({ kind: 'done', block: 100, hash: hashOf(LATEST) })
    for (const [what, o] of [
      ['one alone', { witnesses: [{ operator: 'one' }, { operator: 'two', pruned: true }] }],
      ['two keys of one', { witnesses: [{ operator: 'one' }, { operator: 'one' }, { operator: 'two', owners }] }],
      ['the request is still there', { witnesses: [{ operator: 'one', nonce: 0n }, { operator: 'two', nonce: 0n }] }],
      ['K3 among others', { chainOwners: [K3, added] }],
    ] as [string, WorldOptions][]) {
      const w = waits({ final: LATEST, ...o })
      await alerts(() => settle(w))
      expect([what, w.acc.guardianRecovery?.state, w.acc.guardianRecovery?.seen, w.sent]).toEqual([what, 'waiting', undefined, []])
    }
    // Ours left a minute ago: it is waited for, and nobody is asked for more.
    const asked: string[] = []
    const early = waits({ final: LATEST, witnesses: [{ operator: 'one', asked }, { operator: 'two' }] })
    early.acc.guardianRecovery!.finalize!.at = ago(1)
    await alerts(() => early.op.tickGuardianRecoveries())
    expect([asked, early.acc.guardianRecovery?.seen]).toEqual([[], undefined])
  })

  test('a finalize kept by a version that did not say who signed it: this relayer\'s, sent again at its nonce once nobody knows it', async () => {
    const w = nobodyKnows()
    delete w.acc.guardianRecovery!.finalize!.from
    expect((await errors(() => w.op.tickGuardianRecoveries())).join()).not.toContain('undefined')
    expect(w.signed).toEqual([{ hash: FINALIZE, nonce: NONCE }])
    expect(w.acc.guardianRecovery).toMatchObject({ state: 'done', finalize: { txs: [FINALIZE], from: RELAYER, nonce: NONCE } })
  })

  test('our finalize ran after someone else\'s: the recovery is found on the Safe, and is bound', async () => {
    // Its receipt says nothing of who the owners are: what was read of them stays said.
    const held = finalizes({ finalize: 'reverted' })
    held.mine(FINALIZE)
    Object.assign(held.acc.guardianRecovery!, { finalize: { txs: [FINALIZE], from: RELAYER, nonce: NONCE, at: ago(5) }, others: true })
    await alerts(() => held.op.tickGuardianRecoveries())
    expect(held.acc.guardianRecovery).toMatchObject({ seen: { kind: 'failed' }, others: true })
    const w = finalizes({ lands: () => (Object.assign(w.o, { chainOwners: [K3], request: none, moduleNonce: 1n }), { status: 'reverted', logs: [] }) })
    await alerts(() => settle(w))
    await alerts(() => settle(w))
    expect([w.sent.length, w.acc.guardianRecovery?.state, w.told]).toEqual([1, 'bound', [message('bound')]])
  })

  test('our finalize that reverted on a side the chain left: no other is sent, and the block it is mined in after says what it did', async () => {
    const w = finalizes({ lands: () => ({ status: 'reverted', logs: [] }) })
    await alerts(() => w.op.tickGuardianRecoveries())
    // The same transaction in a later block, where it ran; and K3 has added a signer since.
    Object.assign(w.o, { hashes: { 100: hashOf(LATEST, 0xbn) }, head: LATEST + 1n, final: LATEST, chainOwners: [added, K3], request: none, moduleNonce: 1n })
    w.mine(FINALIZE)
    await alerts(() => settle(w))
    w.o.final = LATEST + 1n
    await alerts(() => w.op.tickGuardianRecoveries())
    expect([w.sent.length, w.acc.guardianRecovery?.state, w.acc.guardianRecovery?.finalBlock]).toEqual([1, 'bound', 101])
  })

  test('a receipt that is of another transaction says nothing of ours', async () => {
    const w = finalizes({ lands: () => ({ transactionHash: `0x${'dd'.repeat(32)}` }) })
    expect((await errors(() => w.op.tickGuardianRecoveries())).join()).toContain('the receipt given for [redacted] is of [redacted]')
    expect(w.acc.guardianRecovery).toMatchObject({ state: 'waiting', finalize: { txs: [FINALIZE] } })
    expect(w.acc.guardianRecovery).not.toHaveProperty('seen')
  })

  test('RC-31: a block nobody has as final drops nothing: the chain comes back to the one that showed K3, who has added a signer since', async () => {
    const w = ran()
    await w.op.tickGuardianRecoveries()
    // Every provider is on the other side for a while, and none calls it final.
    Object.assign(w.o, { hashes: { 100: hashOf(LATEST, 0xbn) }, chainOwners: owners, request: due, moduleNonce: 1n })
    expect(await alerts(() => w.op.tickGuardianRecoveries())).toEqual([expect.stringContaining('nothing settled, account locked')])
    expect(w.acc.guardianRecovery).toMatchObject({ state: 'done', seen: { kind: 'done', hash: hashOf(LATEST) } })
    Object.assign(w.o, { hashes: {}, chainOwners: [added, K3], request: none, final: LATEST })
    await alerts(() => w.op.tickGuardianRecoveries())
    expect([w.acc.guardianRecovery?.state, w.told]).toEqual(['bound', [message('bound')]])
  })

  test('RC-31: nothing older than what is final already: held by others at block 120, and a node that answers for block 100', async () => {
    const w = world({ chainOwners: [stranger], moduleNonce: 1n, head: 120n, final: 120n })
    w.acc.guardianRecovery = { ...record }
    await alerts(() => settle(w))
    Object.assign(w.o, { final: 120n })
    await alerts(() => w.op.tickGuardianRecoveries())
    expect(w.acc.guardianRecovery).toMatchObject({ state: 'taken', finalBlock: 120 })
    // There K3 was the one owner, the nonce spent, and any witness confirms that block.
    for (const next of [w, restarted(w)]) {
      Object.assign(next.o, { head: 100n, chainOwners: [K3] })
      for (let i = 0; i < 2; i++) expect((await errors(() => next.op.tickGuardianRecoveries())).join()).toContain('the latest block given is 100, and what block 120 showed is final')
      expect([next.acc.guardianRecovery?.state, next.told]).toEqual(['taken', []])
      // From there on, as ever.
      Object.assign(next.o, { head: 121n, final: 121n })
      await alerts(async () => {
        await next.op.tickGuardianRecoveries()
        await next.op.tickGuardianRecoveries()
      })
      expect([next.acc.guardianRecovery?.state, next.acc.guardianRecovery?.finalBlock]).toEqual(['bound', 121])
    }
    // Nor the receipt of a finalize of ours from before it. That one can be wrong too, so the finalize goes with its nonce.
    const old = world({ chainOwners: [stranger], moduleNonce: 1n, head: 110n })
    old.mine(FINALIZE)
    Object.assign(old.o, { head: 121n, final: 120n })
    old.acc.guardianRecovery = { ...record, state: 'taken', finalBlock: 120, finalize: { txs: [FINALIZE], from: RELAYER, nonce: NONCE, at: ago(60) } }
    await alerts(() => old.op.tickGuardianRecoveries())
    expect(old.acc.guardianRecovery).toMatchObject({ state: 'taken', finalize: { txs: [FINALIZE], spent: { block: 121 } } })
    old.o.final = 121n
    await alerts(() => old.op.tickGuardianRecoveries())
    expect([old.acc.guardianRecovery!.state, old.acc.guardianRecovery!.finalize, old.told]).toEqual(['taken', undefined, []])
  })

  test('RC-31: held by others, each later block that shows it is kept in its turn, unsaid: no block between the first and the last can show who held it then', async () => {
    const w = world({ chainOwners: [stranger], moduleNonce: 1n, head: 120n, final: 120n })
    w.acc.guardianRecovery = { ...record }
    await alerts(() => settle(w))
    Object.assign(w.o, { final: 120n })
    await alerts(() => w.op.tickGuardianRecoveries())
    // K3 alone at 130, and others again at 140.
    Object.assign(w.o, { head: 140n, final: 130n })
    const said = await alerts(async () => {
      for (const final of [130n, 140n]) {
        w.o.final = final
        await w.op.tickGuardianRecoveries()
      }
    })
    expect([said, w.acc.guardianRecovery?.finalBlock, w.acc.guardianRecovery?.seen]).toEqual([[], 140, undefined])
    for (const next of [w, restarted(w)]) {
      Object.assign(next.o, { head: 130n, final: 140n, chainOwners: [K3] })
      for (let i = 0; i < 2; i++) expect((await errors(() => next.op.tickGuardianRecoveries())).join()).toContain('the latest block given is 130, and what block 140 showed is final')
      expect([next.acc.guardianRecovery?.state, next.told]).toEqual(['taken', []])
    }
    // A witness with another block of that number is said on the first, and not on every one that follows.
    const outvoted = world({ chainOwners: [stranger], moduleNonce: 1n, final: LATEST, witnesses: [{ operator: 'one' }, { operator: 'two' }, { operator: 'three', hash: hashOf(1n, 0xcn) }] })
    outvoted.acc.guardianRecovery = { ...record }
    expect((await alerts(() => settle(outvoted))).filter((l) => l.includes('providers disagree'))).toHaveLength(1)
    Object.assign(outvoted.o, { head: 101n, final: 101n })
    const twice = async () => {
      for (let i = 0; i < 2; i++) await outvoted.op.tickGuardianRecoveries()
    }
    expect([await alerts(twice), outvoted.acc.guardianRecovery?.finalBlock]).toEqual([[], 101])
  })

  // `finalizeTx` was written beside the block that showed the recovery done, and never read: what the block says is what counts.
  test('a record left by the version before, with the finalize it had seen, ends by its block; dropped by a reorg, it is read again', async () => {
    const left = { ...record, state: 'done' as const, doneAt: new Date().toISOString(), finalizeTx: FINALIZE, seen: { kind: 'done' as const, block: 100, hash: hashOf(LATEST), at: new Date().toISOString(), owners: [K3] } }
    for (const hashes of [undefined, { 100: hashOf(LATEST, 0xbn) }]) {
      const w = ran({ final: LATEST, ...(hashes ? { hashes } : {}) })
      w.acc.guardianRecovery = structuredClone(left)
      const said = await alerts(() => w.op.tickGuardianRecoveries())
      expect([w.acc.guardianRecovery.state, said[0]]).toEqual(hashes ? ['waiting', expect.stringContaining('a reorg dropped block 100')] : ['bound', expect.stringContaining('complete')])
      if (hashes) await alerts(() => settle(w))
      expect([w.acc.guardianRecovery.state, w.told, w.sent]).toEqual(['bound', [message('bound')], []])
    }
  })

  test('a finalize that a reorg dropped goes with its block, once it is mined nowhere else; that it is done then is said to be by no finalize of ours', async () => {
    const w = finalizes()
    await alerts(() => w.op.tickGuardianRecoveries())
    Object.assign(w.o, { hashes: { 100: hashOf(LATEST, 0xbn) }, finalize: 'gone', final: LATEST })
    expect(await alerts(() => w.op.tickGuardianRecoveries())).toEqual([expect.stringContaining('a reorg dropped block 100')])
    // The relayer's nonce went to another transaction, and that is final.
    expect(await alerts(() => w.op.tickGuardianRecoveries())).toEqual([])
    expect(w.acc.guardianRecovery!.finalize?.spent).toEqual({ block: 100, hash: hashOf(LATEST, 0xbn) })
    expect(await alerts(() => w.op.tickGuardianRecoveries())).toEqual([expect.stringContaining('(by no finalize of ours)')])
    expect(w.acc.guardianRecovery).not.toHaveProperty('finalize')
  })

  test('the record released while a finalize is signed, or while what the lost signers left is dropped: nothing is sent or dropped for it', async () => {
    const w = finalizes()
    const { relayer } = w.op as unknown as { relayer: { send: (...a: unknown[]) => Promise<unknown> } }
    const { send } = relayer
    const next = { ...record, owner: stranger }
    relayer.send = async (...a) => {
      w.acc.guardianRecovery = next
      return send(...a)
    }
    expect((await errors(() => w.op.tickGuardianRecoveries())).join()).toContain('the recovery changed while the chain was read')
    expect([w.signed, w.acc.guardianRecovery]).toEqual([[], { ...record, owner: stranger }])
    // The account's lock is taken by something else as the recovery is found final, and the record goes meanwhile.
    for (const when of ['before', 'at the lock']) {
      const done = ran()
      await done.op.tickGuardianRecoveries()
      done.o.final = LATEST
      armedBy(done.acc)
      const release = () => void delete done.acc.guardianRecovery
      const inside = done.op as unknown as { lock: (k: string) => { run: <T>(f: () => Promise<T>) => Promise<T> } }
      if (when === 'before') done.op.siblingBackup!.busy = async () => (release(), false)
      else void inside.lock(ctx.accountKey).run(async () => (await Bun.sleep(20), release()))
      await errors(() => done.op.tickGuardianRecoveries())
      expect([when, done.acc.guardianRecovery, done.acc.armed?.opId, done.told]).toEqual([when, undefined, 'op-1', []])
    }
  })

  test('a finalize signed over an hour before the end is not said to be late once it is bound, and the report of one goes with it', async () => {
    let moving = true
    const w = finalizes({ busy: async () => moving })
    await alerts(() => settle(w))
    expect(w.acc.guardianRecovery?.state).toBe('home_ready')
    w.acc.guardianRecovery!.finalize!.at = ago(120)
    moving = false
    expect(await alerts(() => w.op.tickGuardianRecoveries())).toEqual([expect.stringContaining('complete; final block 100')])
    expect(w.acc.guardianRecovery).toMatchObject({ state: 'bound' })
    expect(w.acc.guardianRecovery).not.toHaveProperty('reported')
    // One that waits for over an hour is, once; and when the nonce turns out to be another's, the next one is on its own.
    const late = finalizes({ finalize: 'pending' })
    late.acc.guardianRecovery!.finalize = { txs: [FINALIZE], from: RELAYER, nonce: NONCE, at: ago(61) }
    for (const n of [1, 0]) expect((await alerts(() => late.op.tickGuardianRecoveries())).filter((l) => l.includes(`finalize ${shortAddress(FINALIZE)} sent since`))).toHaveLength(n)
    Object.assign(late.o, { finalize: 'gone', count: NONCE + 1, final: LATEST, lands: undefined })
    await errors(() => late.op.tickGuardianRecoveries())
    await errors(() => late.op.tickGuardianRecoveries())
    expect(late.sent).toHaveLength(1)
    for (const gone of ['finalize', 'reported']) expect(late.acc.guardianRecovery).not.toHaveProperty(gone)
  })

  test('the new passkey alone with the signed nonce unspent is a block from before this request: nothing is done', async () => {
    // It owned the Safe alone once, was removed, and is named again: a node far behind shows it as it was then.
    const w = world({ chainOwners: [K3], moduleNonce: 0n, final: LATEST })
    w.acc.guardianRecovery = { ...record }
    for (let i = 0; i < 3; i++) await alerts(() => w.op.tickGuardianRecoveries())
    expect([w.acc.guardianRecovery, w.told, w.op.ownerSetLock(ctx.accountKey)]).toEqual([{ ...record, lostAt: expect.any(String) }, [], null])
  })

  test('RC-31: a kept block is final, or dropped, when two independent providers say so and more than say otherwise; else it is kept', async () => {
    const other = hashOf(LATEST, 0xbn)
    const third = hashOf(LATEST, 0xcn)
    const [a, b, c, d] = ['one', 'two', 'three', 'four'].map((operator) => ({ operator })) as [Witness, Witness, Witness, Witness]
    const down = { down: 'HTTP 503' }
    const early = { final: LATEST - 1n }
    // What the proxy answers for that height, what the witnesses do, how it ends, and whether a disagreement is reported.
    const cases: Array<[string, Hex, Witness[], 'bound' | 'done' | 'waiting', boolean]> = [
      ['two agree', hashOf(LATEST), [a, b], 'bound', false],
      ['one is not enough', hashOf(LATEST), [a], 'done', false],
      ['one of two is down', hashOf(LATEST), [a, { ...b, ...down }], 'done', false],
      ['one of three is down', hashOf(LATEST), [a, b, { ...c, ...down }], 'bound', false],
      ['two keys of one operator are one', hashOf(LATEST), [a, { ...a }, { ...b, ...early }], 'done', false],
      ['a key that is behind takes nothing from its operator', hashOf(LATEST), [a, { ...a, ...early }, b], 'bound', false],
      ['two keys of one operator that differ are none', hashOf(LATEST), [a, { ...a, hash: other }, b], 'done', true],
      ['one that dissents is outvoted', hashOf(LATEST), [a, b, { ...c, hash: other }], 'bound', true],
      ['two against two', hashOf(LATEST), [a, b, { ...c, hash: other }, { ...d, hash: other }], 'done', true],
      ['not final for one of them', hashOf(LATEST), [a, { ...b, ...early }], 'done', false],
      // The proxy's provider alone has another block: the case that would lose a recovery that ran.
      ['the proxy alone', other, [{ ...a, hash: hashOf(LATEST) }, { ...b, hash: hashOf(LATEST) }], 'bound', true],
      ['the proxy, and one with it', other, [{ ...a, hash: hashOf(LATEST) }, { ...b, hash: other }], 'done', true],
      ['the proxy, and nobody answers', other, [{ ...a, ...down }, { ...b, ...down }], 'done', true],
      ['a reorg', other, [{ ...a, hash: other }, { ...b, hash: other }], 'waiting', false],
      ['a reorg the proxy has not seen', hashOf(LATEST), [{ ...a, hash: other }, { ...b, hash: other }], 'waiting', true],
      ['a reorg one of them has not seen', other, [{ ...a, hash: other }, { ...b, hash: other }, { ...c, hash: hashOf(LATEST) }], 'waiting', true],
      ['another block each', other, [{ ...a, hash: other }, { ...b, hash: third }], 'done', true],
      ['another block that is not final', other, [{ ...a, ...early, hash: other }, { ...b, ...early, hash: other }], 'done', true],
      ['another block, final for one of them', other, [{ ...a, hash: other }, { ...b, ...early, hash: other }], 'done', true],
      ['a split in three', other, [{ ...a, hash: other }, { ...b, hash: other }, { ...c, hash: third }, { ...d, hash: third }, { operator: 'five', hash: hashOf(LATEST) }], 'done', true],
      ['two against one and one', other, [{ ...a, hash: other }, { ...b, hash: other }, { ...c, hash: third }, { ...d, hash: hashOf(LATEST) }], 'done', true],
    ]
    for (const [what, own, witnesses, ends, disputed] of cases) {
      const w = ran({ witnesses })
      await w.op.tickGuardianRecoveries()
      Object.assign(w.o, { final: LATEST, hashes: { 100: own }, request: none })
      // The witnesses here say what they are told to: the chain's own is the block that was kept.
      for (const x of witnesses) if (!x.hash && !x.down) x.hash = hashOf(LATEST)
      const said = await alerts(() => w.op.tickGuardianRecoveries())
      expect([what, w.acc.guardianRecovery?.state]).toEqual([what, ends])
      expect([what, said.filter((l) => l.includes('providers disagree on block 100')).length]).toEqual([what, disputed ? 1 : 0])
      // Said once for a block that stays open.
      if (ends === 'done') expect([what, await alerts(() => w.op.tickGuardianRecoveries())]).toEqual([what, []])
    }
  })

  test('RC-31: no end is for one provider to say: among others, or taken, two independent ones read it so in that very block, and a cancel by the receipt of its event; until then the record and its lock stay', async () => {
    const waiting: Request = { guardiansApprovalCount: 1n, newThreshold: 1n, executeAfter: 2_000n, newOwners: [K3] }
    for (const [how, chainOwners] of [['cancelled', owners], ['changed', [added, K3]], ['taken', [stranger]]] as [string, Address[]][]) {
      const run = async (witnesses: WorldOptions['witnesses']) => {
        const w = world({ chainOwners, moduleNonce: 1n, witnesses })
        w.acc.guardianRecovery = { ...record }
        const said = await errors(() => settle(w))
        // Once more: whoever disagrees is an alert the first time, and not every minute.
        const later = await errors(() => w.op.tickGuardianRecoveries())
        const [rec, free] = [w.acc.guardianRecovery as RecoveryRecord | undefined, w.op.ownerSetLock(ctx.accountKey) !== null]
        return { ended: how === 'taken' ? rec?.state === 'taken' : rec === undefined, seen: rec?.seen?.kind, free, said: said.join(), alerts: [said, later].map((l) => l.filter((x) => x.includes('providers disagree')).length), denied: [said, later].map((l) => l.filter((x) => x.startsWith('[alert]') && x.includes('is final and does not show it')).length) }
      }
      const both = await run([{ operator: 'one' }, { operator: 'two' }])
      expect([how, both]).toMatchObject([how, { ended: true, free: how !== 'taken', alerts: [0, 0] }])
      // This operator's own node says it, and at most one more does.
      const another = how === 'cancelled' ? { receipt: null } : how === 'taken' ? { owners } : { owners: [stranger] }
      // Two that say another thing, and more than those that agree: it is not so. Told once, and it is read again; the lock stays.
      for (const witnesses of [[{ operator: 'one', ...another }, { operator: 'two', ...another }], [{ operator: 'one' }, { operator: 'two', ...another }, { operator: 'three', ...another }, { operator: 'four', ...another }]].slice(0, how === 'cancelled' ? 1 : 2)) expect([how, await run(witnesses)]).toMatchObject([how, { ended: false, free: false, denied: [1, 0], alerts: [0, 0] }])
      if (how === 'cancelled') {
        const [other, elsewhere] = [{ receipt: { logs: [] }, knows: 'receipt' as const }, { receipt: { ...cancelReceiptAt(LATEST - 1n) }, knows: 'receipt' as const }]
        for (const [what, x] of [['their receipt has no event of it', other], ['its block is another one', elsewhere], ['it was finalized there', { knows: 'receipt' }]] as [string, Partial<Witness>][]) expect([what, await run([{ operator: 'one', ...x }, { operator: 'two', ...x }])]).toMatchObject([what, { ended: false, free: false, denied: [1, 0] }])
        for (const [what, witnesses, why] of [
          ['one does not have it', [{ operator: 'one' }, { operator: 'two', receipt: null }], 'its receipt is known to one'],
          ['two keys of one', [{ operator: 'one' }, { operator: 'one' }, { operator: 'two', final: LATEST - 1n }], 'it is not confirmed by 2'],
          ['another receipt', [{ operator: 'one' }, { operator: 'two', ...other }], 'different receipts'],
          ['two receipts that differ, and two that have none', [{ operator: 'one' }, { operator: 'two', ...other }, { operator: 'three', receipt: null }, { operator: 'four', receipt: null }], 'different receipts'],
        ] as [string, Witness[], string][]) expect([what, await run(witnesses)]).toMatchObject([what, { ended: false, seen: how, free: false, denied: [0, 0], said: expect.stringContaining(why) }])
        for (const witnesses of [null, []]) expect(await run(witnesses)).toMatchObject({ ended: false, seen: how, free: false, said: expect.stringContaining('recoveries cannot finish') })
        continue
      }
      for (const [what, witnesses, alerts] of [
        ['one has no state of that block', [{ operator: 'one' }, { operator: 'two', pruned: true }], [0, 0]],
        ['two keys of one', [{ operator: 'one' }, { operator: 'one' }, { operator: 'two', pruned: true }], [0, 0]],
        ['two keys of one say another thing, and one agrees', [{ operator: 'one', ...another }, { operator: 'one', ...another }, { operator: 'two' }], [1, 0]],
        ['two keys of one that differ, and one that agrees', [{ operator: 'one' }, { operator: 'one', ...another }, { operator: 'two' }], [1, 0]],
        ['two keys of one that differ, and one that says another thing', [{ operator: 'one', ...another }, { operator: 'one' }, { operator: 'two', ...another }], [1, 0]],
        ['two keys of one that differ, and nobody else', [{ operator: 'one', ...another }, { operator: 'one' }, { operator: 'two', pruned: true }], [1, 0]],
        ['two have it as final, and one of the two that can read it does not', [{ operator: 'one' }, { operator: 'two', pruned: true }, { operator: 'three', final: LATEST - 1n }], [0, 0]],
        ['other owners', [{ operator: 'one' }, { operator: 'two', ...another }], [1, 0]],
        ['one alone says another thing', [{ operator: 'one', ...another }, { operator: 'two', pruned: true }], [1, 0]],
        ['as many say another thing', [{ operator: 'one' }, { operator: 'two' }, { operator: 'three', ...another }, { operator: 'four', ...another }], [1, 0]],
        ['the request has not landed', [{ operator: 'one' }, { operator: 'two', nonce: 0n }], [1, 0]],
        ['a request waits there', [{ operator: 'one' }, { operator: 'two', request: waiting }], [1, 0]],
      ] as [string, Witness[], number[]][]) {
        const { ended, seen, free, said, alerts: told } = await run(witnesses)
        expect([how, what, ended, seen, free, told]).toEqual([how, what, false, how, false, alerts])
        expect([how, what, said]).toEqual([how, what, expect.stringContaining(`that it is ${how} there is not confirmed by 2`)])
      }
      // Outvoted, one alone is not waited for.
      expect([how, await run([{ operator: 'one' }, { operator: 'two' }, { operator: 'three', ...another }])]).toMatchObject([how, { ended: true }])
      // Nobody to ask: nothing ends.
      for (const witnesses of [null, []]) expect([how, await run(witnesses)]).toMatchObject([how, { ended: false, seen: how, free: false, said: expect.stringContaining('recoveries cannot finish') }])
    }
  })

  test('RC-31: an owner of before on the Safe is no cancel without the module\'s own event: told once, the record and its lock stay, and it is asked again', async () => {
    // Finalized, and K3 put an owner of before back within a minute: by its owners alone, a cancel.
    const w = world({ chainOwners: [K3, ...owners], moduleNonce: 1n, cancels: new Map([['0', null]]), request: none })
    w.acc.guardianRecovery = { ...record, openIn: 90 }
    // K3 among them is another end, and it stays so.
    await errors(() => w.op.tickGuardianRecoveries())
    expect(w.acc.guardianRecovery?.seen?.kind).toBe('changed')
    const gone = world({ moduleNonce: 1n, cancels: new Map([['0', null]]) })
    gone.acc.guardianRecovery = { ...record, openIn: 90 }
    const pass = () => alerts(() => gone.op.tickGuardianRecoveries())
    expect(await pass()).toEqual([expect.stringMatching(/gone, and not known how it ended \(no event of it in blocks 0 to 100\)/)])
    for (let i = 0; i < 2; i++) expect(await pass()).toEqual([])
    expect([gone.acc.guardianRecovery, gone.op.ownerSetLock(ctx.accountKey)]).toEqual([{ ...record, openIn: 90, reported: 'unsaid', toldAt: expect.any(String) as unknown as string }, null])
    // The module says that it was finalized: neither.
    const { client } = (gone.op as unknown as Inside & { client: { getLogs: () => Promise<unknown[]> } })
    const { getLogs } = client
    client.getLogs = async () => [{ address: RECOVERY_MODULE, eventName: 'RecoveryFinalized', args: { wallet: ctx.address, nonce: 0n }, blockNumber: 95n, blockHash: hashOf(95n), transactionHash: FINALIZE }]
    expect((await errors(() => gone.op.tickGuardianRecoveries())).join()).toBe('')
    expect(gone.acc.guardianRecovery?.seen).toBeUndefined()
    client.getLogs = getLogs
    // It waits after all, and is gone again: told again.
    Object.assign(gone.o, { request: due })
    await pass()
    expect(gone.acc.guardianRecovery?.reported).toBeUndefined()
    gone.o.request = none
    expect(await pass()).toHaveLength(1)
    // Its event: cancelled, in the block of the event, and final once that one is.
    gone.o.cancels!.set('0', 85n)
    expect(await pass()).toEqual([])
    expect(gone.acc.guardianRecovery?.seen).toMatchObject({ kind: 'cancelled', block: 85, tx: cancelTx(0n) })
    await pass()
    expect([gone.acc.guardianRecovery, gone.op.ownerSetLock(ctx.accountKey) !== null] as unknown[]).toEqual([undefined, true])
  })

  test('RC-31: the event is read from the last block where the request had not ended, a mark written every five minutes of chain and not on every pass', async () => {
    const w = world({ request: due, moduleNonce: 1n, head: 10_000n, final: 9_000n })
    w.acc.guardianRecovery = { ...record }
    const ranges: number[][] = []
    const { client } = w.op as unknown as { client: { getLogs: (a: { fromBlock: bigint; toBlock: bigint }) => Promise<unknown[]> } }
    const { getLogs } = client
    client.getLogs = async (a) => (ranges.push([Number(a.fromBlock), Number(a.toBlock)]), getLogs(a))
    const pass = async (head: bigint) => ((w.o.head = head), await errors(() => w.op.tickGuardianRecoveries()), w.acc.guardianRecovery?.openIn)
    // 200 ms a block: 300 s are 1,500.
    expect([await pass(10_000n), await pass(11_499n), await pass(11_500n), await pass(11_600n)]).toEqual([10_000, 10_000, 11_500, 11_500])
    w.o.request = none
    await pass(11_700n)
    expect(ranges).toEqual([[10_000, 10_999], [11_000, 11_700]])
    // There again, and gone once more: from where it was seen the last time.
    w.o.request = { ...none, executeAfter: 5_000n, guardiansApprovalCount: 1n, newThreshold: 1n, newOwners: [owner.address] }
    w.o.cancels!.set('0', null)
    delete w.acc.guardianRecovery!.seen
    await pass(30_000n)
    w.o.request = none
    ranges.length = 0
    await pass(30_100n)
    expect(ranges).toEqual([[28_500, 29_499], [29_500, 30_100]])
    // Of a version that kept no such block: from when it was asked for, by the time of the blocks, however long ago, and whatever block it saw
    // the cancel in. 200 ms a block: 101 pages, so in five passes, of 25 at most.
    for (const seen of [undefined, { kind: 'cancelled' as const, block: 899_000, hash: hashOf(899_000n), at: ago(61), owners }]) {
      const old = world({ moduleNonce: 1n, head: 900_000n, final: 899_000n, cancels: new Map([['0', 899_990n]]) })
      const chain = (old.op as unknown as { client: { getLogs: typeof getLogs; getBlock: (a?: { blockNumber?: bigint }) => Promise<{ number: bigint; timestamp: bigint }> } }).client
      const { getLogs: logs, getBlock } = chain
      const pages: number[] = []
      chain.getLogs = async (a) => (pages.push(Number(a.fromBlock)), logs(a))
      chain.getBlock = async (a) => getBlock(a).then((b) => ({ ...b, timestamp: 1_800_000_000n + b.number / 5n }))
      old.acc.guardianRecovery = { ...record, requestedAt: new Date((1_800_000_000 + 160_000) * 1000 + 789).toISOString(), seen }
      const each: number[] = []
      for (let i = 0; i < 5; i++) {
        pages.length = 0
        await errors(() => old.op.tickGuardianRecoveries())
        each.push(pages.length)
        if (i === 0) expect(pages[0]).toBe(798_500)
      }
      expect([each, old.acc.guardianRecovery?.seen]).toMatchObject([[25, 25, 25, 25, 2], { kind: 'cancelled', block: 899_990, tx: cancelTx(0n) }])
    }
  })

  test('RC-31: a cancel that two providers denied is not taken again on this node\'s word: once they have its event it is, and nobody is told every other minute', async () => {
    const witnesses: Witness[] = [{ operator: 'one', receipt: null }, { operator: 'two', receipt: null }]
    const w = world({ moduleNonce: 1n, witnesses, final: LATEST })
    w.acc.guardianRecovery = { ...record }
    const said = await alerts(async () => {
      for (let i = 0; i < 6; i++) await w.op.tickGuardianRecoveries()
    })
    expect(said).toEqual([expect.stringContaining('is final and does not show it cancelled'), expect.stringContaining('not known how it ended')])
    expect([w.acc.guardianRecovery?.state, w.acc.guardianRecovery?.seen, w.op.ownerSetLock(ctx.accountKey)]).toEqual(['waiting', undefined, null])
    for (const x of witnesses) delete x.receipt
    await alerts(async () => {
      for (let i = 0; i < 2; i++) await w.op.tickGuardianRecoveries()
    })
    expect(w.acc.guardianRecovery).toBeUndefined()
  })

  test('RC-31: the cancels that two providers denied are left out, all of them, and the true one is looked for past them: once they have it, it ends', async () => {
    // 60 pages of 1,000 blocks: the two false ones in the first and the second, the true one in the last.
    const w = world({ moduleNonce: 1n, head: 60_100n, final: 60_100n, cancels: new Map([['0', 60_050n]]), alone: [[300n, cancelTx(8n)], [1_300n, cancelTx(9n)]] })
    w.acc.guardianRecovery = { ...record, openIn: 200 }
    const tick = async () => {
      const told = await alerts(() => w.op.tickGuardianRecoveries())
      return [told.map((l) => /block \d+ is final and does not show it cancelled/.exec(l)?.[0] ?? /not known how it ended/.exec(l)?.[0] ?? l), w.acc.guardianRecovery?.seen?.block]
    }
    const seen = []
    for (let i = 0; i < 6; i++) seen.push(await tick())
    expect(seen).toEqual([[[], 300], [['block 300 is final and does not show it cancelled'], undefined], [['block 1300 is final and does not show it cancelled'], undefined], [['not known how it ended'], undefined], [[], undefined], [[], 60_050]])
    expect([w.acc.guardianRecovery?.denied, w.op.ownerSetLock(ctx.accountKey)]).toEqual([{ block: 1_300, ends: [cancelTx(8n), cancelTx(9n)] }, null])
    await tick()
    expect(w.acc.guardianRecovery).toBeUndefined()
    expect(w.op.ownerSetLock(ctx.accountKey)).not.toBeNull()
    // It says that it was finalized: neither, and the reason names it.
    const other = world({ moduleNonce: 1n, cancels: new Map([['0', null]]) })
    other.acc.guardianRecovery = { ...record, openIn: 90 }
    ;(other.op as unknown as { client: { getLogs: () => Promise<unknown[]> } }).client.getLogs = async () => [{ address: RECOVERY_MODULE, eventName: 'RecoveryFinalized', args: { wallet: ctx.address, nonce: 0n }, blockNumber: 95n, blockHash: hashOf(95n), transactionHash: FINALIZE }]
    expect(await alerts(() => other.op.tickGuardianRecoveries())).toEqual([expect.stringContaining('block 95 says that it was finalized')])
  })

  test('RC-31: a cancel that fell out of the list of the denied ones is not trusted again, nor is any other: two providers are asked of each', async () => {
    const w = world({ moduleNonce: 1n, final: LATEST, cancels: new Map([['0', null]]), alone: [[95n, cancelTx(8n)]] })
    w.acc.guardianRecovery = { ...record, openIn: 90, denied: { block: 97, ends: [] } }
    for (let i = 0; i < 3; i++) {
      await alerts(() => w.op.tickGuardianRecoveries())
      expect([w.acc.guardianRecovery?.seen, w.acc.guardianRecovery?.denied, w.op.ownerSetLock(ctx.accountKey)]).toEqual([undefined, { block: 97, ends: [cancelTx(8n)] }, null])
    }
    // It is not known what they have: neither taken nor denied.
    const down = world({ moduleNonce: 1n, final: LATEST, cancels: new Map([['0', null]]), alone: [[95n, cancelTx(8n)]], witnesses: [{ operator: 'one' }, { operator: 'two', down: 'HTTP 503' }] })
    down.acc.guardianRecovery = { ...record, openIn: 90, denied: { block: 95, ends: [] } }
    await alerts(() => down.op.tickGuardianRecoveries())
    expect([down.acc.guardianRecovery?.seen, down.acc.guardianRecovery?.denied]).toEqual([undefined, { block: 95, ends: [] }])
    // As many as are kept, and the last ones.
    let kept: string[] | undefined
    for (let i = 0; i < RECOVERY_DENIED_KEPT + 2; i++) kept = alsoDenied(kept, cancelTx(BigInt(i)))
    expect([kept!.length, kept![0], alsoDenied(kept, cancelTx(5n)).filter((x) => x === cancelTx(5n)).length]).toEqual([RECOVERY_DENIED_KEPT, cancelTx(2n), 1])
    expect(alsoDenied(['0xAB', '0xcd'], '0xab')).toEqual(['0xcd', '0xab'])
  })

  test('RC-31: more false cancels than are kept of the denied ones hold back no true one, pages on or before them, nor one of them that they have later', async () => {
    // One more than are kept, all in the first page.
    const falses = Array.from({ length: RECOVERY_DENIED_KEPT }, (_, i): [bigint, Hex] => [300n + BigInt(i), cancelTx(BigInt(100 + i))])
    const passes = async (w: ReturnType<typeof world>) => {
      let n = 0
      for (; w.acc.guardianRecovery && n < 200; n++) await alerts(() => w.op.tickGuardianRecoveries())
      return n
    }
    // Seen, denied, and one more denied with each page until the one that has the true one; then seen, and final.
    for (const [where, at, n] of [['five pages on', 4_300n, 7], ['before them, in their page', 250n, 54]] as const) {
      const w = world({ moduleNonce: 1n, head: 6_000n, final: 6_000n, cancels: new Map([['0', at]]), alone: [...falses, [350n, cancelTx(9n)]] })
      w.acc.guardianRecovery = { ...record, openIn: 200 }
      expect([where, await passes(w), w.acc.guardianRecoveryEnded?.how]).toEqual([where, n, 'cancelled'])
      expect(w.op.ownerSetLock(ctx.accountKey)).not.toBeNull()
    }
    // The first that they denied is out of the list by then: it is found again, and asked for, once the blocks are read again from the start.
    const [real, late] = [Date.now, { ms: 0 }]
    const clock = spyOn(Date, 'now').mockImplementation(() => real() + late.ms)
    try {
      const w = world({ moduleNonce: 1n, head: 6_000n, final: 6_000n, cancels: new Map([['0', null]]), alone: [...falses, [350n, cancelTx(0n)]] })
      w.acc.guardianRecovery = { ...record, openIn: 200 }
      const tick = async () => (await alerts(() => w.op.tickGuardianRecoveries())).filter((l) => l.includes('does not show it cancelled')).length
      for (let i = 0; i < 60; i++) await tick()
      const { ends } = w.acc.guardianRecovery!.denied!
      expect([ends.length, ends.includes(cancelTx(0n)), new Set(ends).size]).toEqual([RECOVERY_DENIED_KEPT, false, RECOVERY_DENIED_KEPT])
      // They still have none of them: once more each, and it goes on.
      late.ms = RECOVERY_EVENTS_AGAIN_MS + 60_000
      const again = []
      for (let i = 0; i < 60; i++) again.push(await tick())
      expect([again.reduce((a, b) => a + b), again.slice(-5)]).toEqual([1, [0, 0, 0, 0, 0]])
      w.acc.guardianRecovery!.denied!.ends = ends
      w.o.cancels!.set('0', 350n)
      late.ms *= 2
      expect(await passes(w)).toBeLessThanOrEqual(3)
    } finally {
      clock.mockRestore()
    }
  })

  test('RC-31: after a denial, a true cancel that is not final yet for two providers is waited for, by the block of its receipt, and nobody is told; one that they denied before too', async () => {
    const cancelled = (o: WorldOptions, ends: Hex[] = []) => {
      const w = world({ moduleNonce: 1n, head: 130n, final: 110n, cancels: new Map([['0', 120n]]), ...o })
      w.acc.guardianRecovery = { ...record, openIn: 90, denied: { block: 97, ends } }
      return { ...w, pass: async () => [(await errors(() => w.op.tickGuardianRecoveries())).map((l) => /^\[alert\].*not known how|not final yet for two|do not have/.exec(l)?.[0].slice(0, 7) ?? l), (w.acc.guardianRecovery as RecoveryRecord | undefined)?.seen?.block] }
    }
    const witnesses = (): Witness[] => [{ operator: 'one' }, { operator: 'two' }]
    for (const [what, o, denied] of [
      ['a new one', {}, []],
      ['one that they denied', {}, [cancelTx(0n)]],
      // This node has it in a block that is final for them, and theirs is not.
      ['one that this node has in a block before it', { head: 110n, alone: [[95n, cancelTx(0n)]] }, []],
    ] as [string, WorldOptions, Hex[]][]) {
      const w = cancelled({ ...o, witnesses: witnesses() }, denied)
      for (let i = 0; i < 3; i++) expect([what, await w.pass()]).toEqual([what, [['not fin'], undefined]])
      // For one of them.
      w.o.witnesses = witnesses()
      const one = restarted(w, { witnesses: [{ operator: 'one', final: 125n }, { operator: 'two' }] })
      expect([what, (await errors(() => one.op.tickGuardianRecoveries())).join(), one.acc.guardianRecovery?.seen]).toEqual([what, expect.stringContaining('is not final yet for two independent providers'), undefined])
      Object.assign(w.o, { head: 130n, final: 120n })
      expect([what, await w.pass()]).toEqual([what, [[], 120]])
      expect(w.op.ownerSetLock(ctx.accountKey)).toBeNull()
    }
    // One that they do not have is not denied before they have its block as final.
    const no = cancelled({ witnesses: witnesses().map((x) => ({ ...x, receipt: null })) })
    expect([await no.pass(), no.acc.guardianRecovery?.denied?.ends]).toEqual([[['not fin'], undefined], []])
    no.o.final = 120n
    expect([await no.pass(), no.acc.guardianRecovery?.denied?.ends]).toEqual([[['do not '], undefined], [cancelTx(0n)]])
    // One that has it not final, and nobody else that says so, or two that have it in two blocks, is not known: told once.
    for (const [what, ...two] of [
      ['one does not answer', {}, { down: 'HTTP 503' }],
      ['one has none', {}, { receipt: null, final: 125n }],
      ['two blocks', { knows: 'receipt', receipt: cancelReceiptAt(120n), final: 125n }, { knows: 'receipt', receipt: cancelReceiptAt(121n), final: 125n }],
    ] as [string, Partial<Witness>, Partial<Witness>][]) {
      const w = cancelled({ witnesses: two.map((x, i) => ({ operator: ['one', 'two'][i]!, ...x })) })
      expect([what, await w.pass(), (await w.pass())[1]]).toEqual([what, [['[alert]'], undefined], undefined])
    }
  })

  /** After a denial, and two blocks on: the new passkey is an owner with one that it added. What the module says of the end is for each test. */
  const among = (o: WorldOptions = {}, rec: Partial<RecoveryRecord> = {}) => {
    const w = world({ moduleNonce: 1n, chainOwners: [K3, added], head: 210n, final: 205n, cancels: new Map([['0', null]]), ...o })
    for (const n of [203n, 205n]) w.o.past!.set(hashOf(n), { owners: [K3, added], nonce: 1n })
    w.acc.guardianRecovery = { ...record, openIn: 90, denied: { block: 100, ends: [] }, ...rec }
    const pass = async (n: WorldOptions = {}) => (Object.assign(w.o, n), alerts(() => w.op.tickGuardianRecoveries()))
    const at = (): unknown[] => [w.acc.guardianRecovery?.state, w.acc.guardianRecovery?.seen?.kind, w.acc.guardianRecovery?.seen?.block, w.op.ownerSetLock(ctx.accountKey) !== null]
    return { ...w, pass, at }
  }
  const HELD: unknown[] = ['waiting', undefined, undefined, false]

  test('RC-31: after a denial, a recovery that somebody else finished is done in the block of the module\'s own event, whoever the new passkey added since', async () => {
    const w = among({ finished: [{ at: 200n }], final: 190n })
    // Not final yet: nobody is told, and nothing of it is on disk.
    for (let i = 0; i < 3; i++) expect([await w.pass(), w.at(), w.acc.guardianRecovery!.denied]).toEqual([[], HELD, { block: 100, ends: [] }])
    const again = restarted(w, w.o)
    const next = () => alerts(() => again.op.tickGuardianRecoveries())
    await next()
    again.o.final = 205n
    expect([await next(), again.acc.guardianRecovery?.seen]).toMatchObject([[expect.stringMatching(/recovery finalized .*finalized by someone else/)], { kind: 'done', block: 200, hash: hashOf(200n), tx: THEIRS, owners: [K3] }])
    expect(again.op.ownerSetLock(ctx.accountKey)).toBeNull()
    await next()
    expect([again.acc.guardianRecovery, again.told]).toMatchObject([{ state: 'bound', told: 'bound', finalBlock: 200 }, [{ ...message('bound'), block: 200 }]])
    expect(again.op.ownerSetLock(ctx.accountKey)).not.toBeNull()

    // However many times a reorg moves it, before it is final: it is where the chain has it.
    const moved = among({ final: 190n })
    for (let n = 193n; n <= 200n; n++) expect([n, await moved.pass({ finished: [{ at: n }], hashes: { [String(n)]: hashOf(n, 0xbn) } }), moved.at()]).toEqual([n, [], HELD])
    await moved.pass({ final: 205n })
    expect(moved.acc.guardianRecovery?.seen).toMatchObject({ kind: 'done', block: 200, hash: hashOf(200n, 0xbn), tx: THEIRS })
    // One that is dropped once it was followed is looked for again, and it is where it went.
    await moved.pass({ finished: [{ at: 199n }], hashes: { '200': hashOf(200n, 0xcn) } })
    expect(moved.at()).toEqual(HELD)
    await moved.pass()
    expect(moved.at()).toEqual(['done', 'done', 199, false])
  })

  test('RC-31: after a denial, the new passkey is read as an owner again in the pass that links it, at home ready and at bound: one that was removed since is not linked', async () => {
    const mined = { status: 'success', transactionHash: FINALIZE, blockNumber: 200n, blockHash: hashOf(200n), logs: [finalizedLog()] } as unknown as NonNullable<WorldOptions['mined']>
    const finalize = { txs: [FINALIZE], from: RELAYER, nonce: NONCE, at: ago(0) }
    const [real, late] = [Date.now, { min: 0 }]
    const clock = spyOn(Date, 'now').mockImplementation(() => real() + late.min * 60_000)
    try {
      for (const [what, o, rec] of [
        ['the event', { finished: [{ at: 200n }] }, {}],
        ['the receipt of ours', { mined }, { finalize }],
        ['its owners', { chainOwners: [K3], final: 210n }, {}],
      ] as [string, WorldOptions, Partial<RecoveryRecord>][]) {
        late.min = 0
        const two: Witness = { operator: 'two' }
        const w = among({ ...o, witnesses: [{ operator: 'one' }, two] }, rec)
        await w.pass()
        const block = w.acc.guardianRecovery!.seen!.block
        const done: unknown[] = ['done', 'done', block, false]
        expect([what, w.at(), w.told]).toEqual([what, done, []])
        // Removed before the next pass, and that is final too.
        expect([what, await w.pass({ head: 220n, final: 220n, chainOwners: [added] }), w.at(), w.told]).toEqual([what, [], done, []])
        // Told as the rest of what is held, once, and not as a block that is not final.
        late.min = 61
        const said = [await w.pass(), await w.pass()]
        expect([what, said]).toEqual([what, [[expect.stringMatching(/not known how it ended, account locked \(runbook: .*the new passkey is .*\): it was done in block \d+, and whether/)], []]])
        // Nor while one of them alone says that it is.
        two.owners = [added]
        await w.pass({ chainOwners: [K3, added] })
        expect([what, w.at(), w.told]).toEqual([what, done, []])
        delete two.owners
        await w.pass()
        expect([what, w.acc.guardianRecovery?.state, w.told.length]).toEqual([what, 'bound', 1])
      }

      // Asked once in the pass that takes the step, after the block and the receipt, and not while the block is not final yet.
      late.min = 0
      const asked: string[] = []
      const q = among({ mined, final: 190n, witnesses: [{ operator: 'one', final: 205n, asked }, { operator: 'two', final: 205n }] }, { finalize })
      await q.pass()
      const count = async (n: WorldOptions) => ((asked.length = 0), await q.pass(n), [q.acc.guardianRecovery?.state, asked.filter((x) => x === 'finalized').length])
      expect([await count({}), await count({ final: 205n })]).toEqual([['done', 0], ['bound', 4]])

      // Home ready, and bound later: the same.
      late.min = 0
      const w = among({ finished: [{ at: 200n }], eth: 'down' })
      for (let i = 0; i < 2; i++) await w.pass()
      expect([w.acc.guardianRecovery?.state, w.told]).toEqual(['home_ready', [message('home_ready')].map((m) => ({ ...m, block: 200 }))])
      const held = async (n: WorldOptions) => [await w.pass(n), w.acc.guardianRecovery?.state, w.told.length, w.op.ownerSetLock(ctx.accountKey)]
      expect(await held({ eth: 'none', head: 220n, final: 220n, chainOwners: [added] })).toEqual([[], 'home_ready', 1, null])
      late.min = 61
      expect(await held({})).toEqual([[expect.stringMatching(/not complete, account locked \(runbook: .*the new passkey is .*\): whether the new passkey is an owner still is not known \(one: taken@220, two: taken@220\)/)], 'home_ready', 1, null])
      await w.pass({ chainOwners: [K3, added] })
      expect([w.acc.guardianRecovery?.state, w.told.length]).toEqual(['bound', 2])
      expect(w.op.ownerSetLock(ctx.accountKey)).not.toBeNull()

      // Which block each of them answers from, for who is ahead to be seen.
      late.min = 0
      const apart = among({ final: 220n, witnesses: [{ operator: 'one', final: 205n }, { operator: 'two', final: 200n }] }, { state: 'home_ready', told: 'home_ready', homeReadyAt: ago(61), finalBlock: 199 })
      apart.o.past!.set(hashOf(205n), { owners: [added], nonce: 1n })
      apart.o.past!.set(hashOf(200n), { owners: [K3, added], nonce: 1n })
      expect(await apart.pass()).toEqual([expect.stringContaining('is not known (one: taken@205, two: changed@200), at a final block after 198; home ready since')])

      // Since when is by the clock that says when it is late.
      late.min = 600
      const seen: RecoveryRecord['seen'] = { kind: 'done', block: 200, hash: hashOf(200n), tx: THEIRS, at: ago(0), owners: [K3] }
      const dated = [
        ['homeReadyAt', among({ finished: [{ at: 200n }], eth: 'down' }), 2],
        ['homeReadyAt', among({ eth: 'down' }, { state: 'home_ready', told: 'home_ready', finalBlock: 200 }), 1],
        ['doneAt', among({ finished: [{ at: 200n }], final: 190n }, { state: 'done', seen }), 1],
      ] as const
      for (const [key, x, passes] of dated) {
        for (let i = 0; i < passes; i++) await x.pass()
        expect([key, Date.now() - Date.parse(x.acc.guardianRecovery![key]!) < 60_000]).toEqual([key, true])
      }
    } finally {
      clock.mockRestore()
    }
  })

  test('RC-31: after a denial, the last question before the account is opened to the new passkey is whether it is an owner: a removal that is final while Ethereum is read, or a move from there, is seen', async () => {
    for (const [eth, state] of [['none', 'bound'], ['down', 'home_ready']] as const) {
      for (const during of ['eth', 'busy'] as const) {
        const start = () => {
          const w = among({ finished: [{ at: 200n }] })
          return { ...w, first: w.pass() }
        }
        // Removed at the head, and that becomes final while the account's other Safe is asked for.
        const removed: WorldOptions = { head: 220n, chainOwners: [added] }
        const w = start()
        await w.first
        expect([w.at(), w.told]).toEqual([['done', 'done', 200, false], []])
        let asked = 0
        const lands = () => {
          asked++
          if (w.o.final! < 220n) w.o.final = 220n
        }
        if (during === 'eth') Object.defineProperty(w.o, 'eth', { configurable: true, get: () => (lands(), eth) })
        else w.o.eth = eth
        const busy = w.op.siblingBackup as unknown as { busy: () => Promise<boolean> }
        if (during === 'busy') busy.busy = async () => (lands(), false)
        await w.pass(removed)
        expect([during, state, asked > 0, w.at(), w.told]).toEqual([during, state, true, ['done', 'done', 200, false], []])
        // An owner again, and that is final: opened to it.
        await w.pass({ head: 230n, final: 230n, chainOwners: [K3] })
        expect([during, state, w.acc.guardianRecovery?.state, w.told]).toEqual([during, state, state, [{ ...message(state), block: 200 }]])
        // The limit: removed and not final yet, so it is linked. Whoever reads the final blocks sees a removal that came after.
        const early = start()
        await early.first
        early.o.eth = eth
        await early.pass(removed)
        expect([during, state, early.acc.guardianRecovery?.state, early.told]).toEqual([during, state, state, [{ ...message(state), block: 200 }]])
      }
    }
  })

  test('RC-31: after a denial, the event of a finalize that two providers do not have, or that says another thing at them, is left out and the true one is taken', async () => {
    const other = `0x${'f1'.repeat(32)}` as Hex
    const w = among({ finished: [{ at: 200n }, { at: 202n, tx: other, alone: true }] })
    expect(await w.pass()).toEqual([expect.stringContaining('block 202 is final and does not show it done')])
    expect([w.at(), w.acc.guardianRecovery!.denied]).toEqual([HELD, { block: 202, ends: [other] }])
    await w.pass()
    expect(w.at()).toEqual(['done', 'done', 200, false])
    // Their receipt of it is of a finalize for other owners.
    const receipt = { blockNumber: 200n, blockHash: hashOf(200n), logs: [{ ...finalizedLog({ owner: added }), blockNumber: 200n, blockHash: hashOf(200n), transactionHash: THEIRS }] }
    const false_ = among({ finished: [{ at: 200n }], witnesses: ['one', 'two'].map((operator) => ({ operator, knows: 'receipt' as const, receipt })) })
    expect(await false_.pass()).toEqual([expect.stringContaining('block 200 is final and does not show it done')])
    for (let i = 0; i < 3; i++) await false_.pass()
    expect([false_.at(), false_.acc.guardianRecovery!.denied]).toEqual([HELD, { block: 200, ends: [THEIRS] }])
    // One of them alone has it.
    const one = among({ finished: [{ at: 200n }], witnesses: [{ operator: 'one' }, { operator: 'two', receipt: null }] })
    for (let i = 0; i < 3; i++) await one.pass()
    expect([one.at(), one.acc.guardianRecovery!.denied]).toEqual([HELD, { block: 100, ends: [] }])
    // It was denied while they did not have it, and they do now: asked again, in its turn.
    const late = among({ finished: [{ at: 200n }] }, { denied: { block: 100, ends: [other, THEIRS] } })
    for (let i = 0; i < 3; i++) await late.pass()
    expect(late.acc.guardianRecovery).toMatchObject({ state: 'bound', finalBlock: 200 })
  })

  test('RC-31: after a denial, a finalize of ours is taken by its receipt, and one that they do not have takes nothing off the list of the events that they denied', async () => {
    const ours: Partial<RecoveryRecord> = { finalize: { txs: [FINALIZE], from: RELAYER, nonce: NONCE, at: ago(0) }, denied: { block: 100, ends: [THEIRS] } }
    const mined = { status: 'success', transactionHash: FINALIZE, blockNumber: 200n, blockHash: hashOf(200n), logs: [finalizedLog()] } as unknown as NonNullable<WorldOptions['mined']>
    const w = among({ mined, chainOwners: [K3] }, ours)
    w.o.past!.set(hashOf(205n), { owners: [K3], nonce: 1n })
    await w.pass()
    expect(w.acc.guardianRecovery!.seen).toMatchObject({ kind: 'done', block: 200, tx: FINALIZE })
    const no = among({ mined, chainOwners: [K3], witnesses: ['one', 'two'].map((operator) => ({ operator, receipt: null })) }, { ...ours, state: 'done', doneAt: ago(0), seen: { kind: 'done', block: 200, hash: hashOf(200n), tx: FINALIZE, at: ago(0), owners: [K3] } })
    expect(await no.pass()).toEqual([expect.stringContaining('block 200 is final and does not show it done')])
    expect(no.acc.guardianRecovery!.denied).toEqual({ block: 200, ends: [THEIRS] })
    // However a provider writes its hash.
    const upper = `0x${FINALIZE.slice(2).toUpperCase()}`
    const loud = among({ mined, chainOwners: [K3], witnesses: ['one', 'two'].map((operator) => ({ operator, receipt: null })) }, { ...ours, state: 'done', doneAt: ago(0), seen: { kind: 'done', block: 200, hash: hashOf(200n), tx: upper, at: ago(0), owners: [K3] } })
    await loud.pass()
    expect(loud.acc.guardianRecovery!.denied).toEqual({ block: 200, ends: [THEIRS] })
  })

  test('RC-31: after a denial, that the new passkey is an owner among others ends nothing by itself, whoever says it: held, and told with why, until the module\'s event is there', async () => {
    const no = 'no event of it in blocks 0 to 210'
    for (const [what, finished, why] of [
      ['no event', [], no],
      ['another wallet', [{ at: 200n, log: { safe: stranger } }], no],
      ['another nonce', [{ at: 200n, log: { nonce: 1n } }], no],
      ['another module', [{ at: 200n, log: { module: file.address } }], no],
      ['other owners', [{ at: 200n, log: { owner: added } }], 'its event in block 200 says that it was finalized for other owners'],
    ] as [string, Finished[], string][]) {
      const w = among({ finished })
      expect([what, await w.pass()]).toEqual([what, [expect.stringContaining(`gone, and not known how it ended (${why})`)]])
      for (let i = 0; i < 3; i++) expect([what, await w.pass(), w.at(), w.told]).toEqual([what, [], HELD, []])
      w.acc.guardianRecovery!.toldAt = ago(25 * 60)
      expect([what, await w.pass()]).toEqual([what, [expect.stringMatching(/still not known how it ended, account locked/)]])
      // Its event, once a node has it.
      await w.pass({ finished: [{ at: 201n }] })
      expect([what, w.at()]).toEqual([what, ['done', 'done', 201, false]])
    }
    // Nor from the denial on, however many times two of them say so.
    const witnesses: Witness[] = ['one', 'two'].map((operator) => ({ operator, owners }))
    const w = among({ witnesses, final: 210n }, { denied: undefined })
    delete w.acc.guardianRecovery!.denied
    await w.pass()
    expect(w.at()).toEqual(['waiting', 'changed', 210, false])
    expect(await w.pass()).toEqual([expect.stringContaining('block 210 is final and does not show it changed')])
    expect(w.acc.guardianRecovery?.denied as unknown).toEqual({ block: 210, ends: [] })
    for (const x of witnesses) delete x.owners
    for (let i = 0; i < 3; i++) await w.pass({ head: 220n + BigInt(i), final: 220n + BigInt(i) })
    expect(w.at()).toEqual(HELD)
    // A cancel of it, and its new passkey put there by hand: cancelled.
    w.o.cancels!.set('0', 95n)
    await w.pass()
    expect(w.at()).toEqual(['waiting', 'cancelled', 95, false])
    await w.pass()
    expect([w.acc.guardianRecovery, w.acc.guardianRecoveryEnded?.how, w.op.ownerSetLock(ctx.accountKey) !== null, w.told] as unknown[]).toEqual([undefined, 'cancelled', true, []])
  })

  test('RC-31: after a denial, a new passkey that is no owner any more is not linked, though the recovery was finished', async () => {
    const finished: Finished[] = [{ at: 200n }]
    // By this operator's node: what it is by its owners stays what it is.
    const back = among({ finished, chainOwners: [SIGNER] })
    expect(await back.pass()).toEqual([expect.stringContaining('its event in block 200 says that it was finalized)')])
    for (let i = 0; i < 3; i++) await back.pass()
    expect([back.at(), back.told]).toEqual([HELD, []])
    const gone = among({ finished, chainOwners: [stranger] })
    gone.o.past!.set(hashOf(205n), { owners: [stranger], nonce: 1n })
    for (let i = 0; i < 3; i++) await gone.pass()
    expect([gone.acc.guardianRecovery?.state, gone.op.ownerSetLock(ctx.accountKey), gone.told]).toEqual(['taken', null, []])
    // By two providers, or by one of them, at a final block after it: neither done nor told before an hour.
    for (const others of [[added], [SIGNER], [stranger]] as Address[][]) {
      const witnesses: Witness[] = [{ operator: 'one', owners: others }, { operator: 'two', owners: others }]
      const w = among({ finished, witnesses })
      for (let i = 0; i < 2; i++) expect([others, await w.pass(), w.at()]).toEqual([others, [], HELD])
      delete witnesses[0]!.owners
      expect([others, await w.pass(), w.at()]).toEqual([others, [], HELD])
      delete witnesses[1]!.owners
      await w.pass()
      expect([others, w.at()]).toEqual([others, ['done', 'done', 200, false]])
    }
    // Alone it is one too.
    const alone = among({ finished, witnesses: [{ operator: 'one', owners: [K3] }, { operator: 'two' }] })
    await alone.pass()
    expect(alone.at()).toEqual(['done', 'done', 200, false])
    // What they read is of a block after the event, and after the last one that is final already.
    const has = { owners: [K3, added], nonce: 1n }
    const in_ = among({ finished, witnesses: [{ operator: 'one', final: 200n, ...has }, { operator: 'two', final: 200n, ...has }] })
    await in_.pass()
    expect(in_.at()).toEqual(['done', 'done', 200, false])
    const before = among({ finished, witnesses: [{ operator: 'one' }, { operator: 'two', pruned: true }, { operator: 'three', final: 199n, ...has }] })
    for (let i = 0; i < 2; i++) expect([await before.pass(), before.at()]).toEqual([[], HELD])
    const held = among({ finished, final: 203n }, { state: 'taken', finalBlock: 203 })
    await held.pass()
    expect(held.at()).toEqual(['taken', undefined, undefined, false])
    await held.pass({ final: 205n })
    expect(held.at()).toEqual(['done', 'done', 200, false])
    await held.pass()
    expect(held.acc.guardianRecovery).toMatchObject({ state: 'bound', finalBlock: 203 })
    // Others held it after a cancel: two providers say that they do not any more, whoever of the known ones does.
    const freed = among({ cancels: new Map([['0', 95n]]), final: 203n }, { state: 'taken', finalBlock: 203 })
    await freed.pass()
    expect(freed.at()).toEqual(['taken', undefined, undefined, false])
    for (let i = 0; i < 2; i++) await freed.pass({ final: 205n })
    expect([freed.acc.guardianRecovery, freed.acc.guardianRecoveryEnded?.how]).toEqual([undefined, 'cancelled'])
  })

  test('RC-31: what is held after a denial says why, and what a person has to look at: at once when no event says how it ended, after an hour when they do not say it, and once a day', async () => {
    const [real, late] = [Date.now, { min: 0 }]
    const clock = spyOn(Date, 'now').mockImplementation(() => real() + late.min * 60_000)
    const look = [`from block 90 on`, `the new passkey is ${shortAddress(K3)}`, 'runbook: "A recovery whose end nobody settles"']
    try {
      const w = among()
      const [line] = await w.pass()
      for (const x of [...look, 'account locked', `the owners are ${[K3, added].map(shortAddress).join(',')}`, 'no event of it in blocks 0 to 210']) expect(line).toContain(x)
      // One from before that kept no such block.
      const old = among({}, { openIn: undefined })
      expect((await old.pass()).join()).toContain(`since ${record.requestedAt}`)
      const quiet = (o: WorldOptions = {}, rec: Partial<RecoveryRecord> = {}) => {
        const x = among({ witnesses: [{ operator: 'one' }, { operator: 'two', down: 'HTTP 503' }], ...o }, rec)
        return { ...x, pass: async (min: number, n: WorldOptions = {}) => ((late.min = min), x.pass(n)) }
      }
      for (const [what, o, why] of [
        ['done by its owners', { chainOwners: [K3] }, 'that it is done in block 210 is not taken from this node alone'],
        ['taken by its owners', { chainOwners: [stranger] }, 'that it is taken in block 210 is not taken from this node alone'],
      ] as [string, WorldOptions, string][]) {
        late.min = 0
        const x = quiet(o)
        const said = async (...mins: number[]) => {
          const out: string[] = []
          for (const min of mins) out.push(...(await x.pass(min)).filter((l) => l.includes('not known how it ended')))
          return out
        }
        expect([what, await said(0, 30, 59)]).toEqual([what, []])
        const told = await said(60)
        expect([what, told]).toEqual([what, [expect.stringContaining(why)]])
        for (const l of look) expect(told[0]).toContain(l)
        expect([what, (await said(61, 24 * 60 + 59)).length, (await said(24 * 60 + 60)).length]).toEqual([what, 0, 1])
        // The hour is of one stretch: the request that waits again ends it.
        const y = quiet(o)
        await y.pass(0)
        expect(y.acc.guardianRecovery!.unknownAt).toBeString()
        await y.pass(40, { request: due, now: 500n, chainOwners: owners })
        expect([what, y.acc.guardianRecovery!.unknownAt]).toEqual([what, undefined])
        // It is counted from the first pass that did not know.
        late.min = 0
        const z = quiet(o, { unknownAt: ago(61) })
        expect([what, (await z.pass(0)).length]).toEqual([what, 1])
      }
      // The alert of the denial does not take the place of this one: an hour after it, and not a day.
      const both: Witness[] = ['one', 'two'].map((operator) => ({ operator, owners }))
      const d = quiet({ witnesses: both, chainOwners: [K3], final: 210n })
      // One of ours too, and in place of the report that it is late, which says nothing of what to look at.
      const mined = { status: 'success', transactionHash: FINALIZE, blockNumber: 200n, blockHash: hashOf(200n), logs: [finalizedLog()] } as unknown as NonNullable<WorldOptions['mined']>
      const f = quiet({ witnesses: both.map((x) => ({ ...x, receipt: null })), chainOwners: [K3], mined }, { finalize: { txs: [FINALIZE], from: RELAYER, nonce: NONCE, at: ago(180) } })
      for (const [what, x, block] of [['theirs', d, 210], ['ours', f, 200]] as const) {
        delete x.acc.guardianRecovery!.denied
        late.min = 0
        await x.pass(0)
        expect([what, await x.pass(0)]).toEqual([what, [expect.stringContaining(`block ${block} is final and does not show it done`)]])
        Object.assign(x.o.witnesses![1]!, { down: 'HTTP 503' })
        const said = [await x.pass(1), await x.pass(59), await x.pass(60), await x.pass(61), await x.pass(24 * 60 + 60)]
        expect([what, said]).toEqual([what, [[], [], [expect.stringContaining('not known how it ended')], [], [expect.stringContaining('not known how it ended')]]])
        for (const l of look) expect(said[2]![0]).toContain(l)
      }
      // A pass that fails before it can say it: said all the same, in its hour and every day.
      late.min = 0
      const failing = (rec: Partial<RecoveryRecord>) => {
        const x = quiet({ chainOwners: [K3] }, rec)
        ;(x.op as unknown as { guardianRecoveryRelay(): { advance: unknown } }).guardianRecoveryRelay().advance = async () => {
          throw new Error('no')
        }
        return x
      }
      const fails = failing({ unknownAt: ago(0), finalize: { txs: [FINALIZE], from: RELAYER, nonce: NONCE, at: ago(120) } })
      const failed = expect.stringMatching(/still not known how it ended, account locked \(runbook: .*the new passkey is .*\): the pass that asks for it failed/)
      const day = 24 * 60
      expect([await fails.pass(0), await fails.pass(59), await fails.pass(60), await fails.pass(61), await fails.pass(59 + day), await fails.pass(60 + day), await fails.pass(61 + day)]).toEqual([[], [], [failed], [], [], [failed], []])
      // Told at once, for no event said it, and every pass fails since.
      late.min = 0
      const told = failing({ reported: 'unsaid', toldAt: ago(0) })
      expect([await told.pass(60), await told.pass(day - 1), await told.pass(day), await told.pass(day + 1)]).toEqual([[], [], [failed], []])
      // With a finalize of ours that is late as well: its own report says nothing beside that one, and keeps none of its days.
      late.min = 0
      const both_ = failing({ reported: 'unsaid', toldAt: ago(0), finalize: { txs: [FINALIZE], from: RELAYER, nonce: NONCE, at: ago(120) } })
      expect([await both_.pass(0), await both_.pass(60), await both_.pass(day), await both_.pass(day + 1)]).toEqual([[], [], [failed], []])
      // No event says it on the first pass of a day in which it was due anyway: told once.
      const once = quiet({ witnesses: [{ operator: 'one' }, { operator: 'two' }] }, { unknownAt: ago(0), toldAt: ago(0) })
      late.min = 0
      expect([await once.pass(day), await once.pass(day + 1)]).toEqual([[expect.stringMatching(/account locked, asked again every minute; the owners are .*gone, and not known how it ended/)], []])
      // The state of the block that is kept is on no node any more, so it is never known to be final: told after an hour, and every day with what to look at.
      late.min = 0
      const pruned = () => quiet({ witnesses: [{ operator: 'one', pruned: true }, { operator: 'two', pruned: true }] }, { state: 'done', doneAt: ago(0), seen: { kind: 'done', block: 200, hash: hashOf(200n), at: ago(0), owners: [K3] } })
      const gone = pruned()
      // Of one that nobody denied, once and no more, as before.
      const never = pruned()
      delete never.acc.guardianRecovery!.denied
      expect([(await never.pass(61)).length, await never.pass(60 + day), await never.pass(61 + day)]).toEqual([1, [], []])
      late.min = 0
      expect([await gone.pass(0), await gone.pass(59), await gone.pass(61), await gone.pass(62), await gone.pass(60 + day), await gone.pass(61 + day)]).toEqual([[], [], [expect.stringContaining('is not known to be final yet')], [], [], [expect.stringMatching(/still not known how it ended, account locked \(runbook: .*missing trie node/)]])
      // What is followed has its own report, and so has a finalize of ours: one each.
      late.min = 0
      const seen = quiet({ chainOwners: [K3] }, { state: 'done', doneAt: ago(0), seen: { kind: 'done', block: 200, hash: hashOf(200n), at: ago(0), owners: [K3] } })
      const ours = quiet({ chainOwners: [K3] }, { finalize: { txs: [FINALIZE], from: RELAYER, nonce: NONCE, at: ago(0) } })
      // And nothing is written of one that nobody denied.
      const none_ = quiet({ state: 'down' })
      delete none_.acc.guardianRecovery!.denied
      for (const min of [0, 61, 62]) expect([min, (await seen.pass(min)).length, (await ours.pass(min)).length, await none_.pass(min)]).toEqual([min, min === 61 ? 1 : 0, min === 61 ? 1 : 0, []])
      expect([seen, ours, none_].map((x) => x.acc.guardianRecovery!.unknownAt)).toEqual([undefined, undefined, undefined])
    } finally {
      clock.mockRestore()
    }
  })

  test('RC-31: after a denial, a block that is not final for long is told every day, also once its state is on no node any more; and an alert that could not be kept was told all the same', async () => {
    const [real, late, day] = [Date.now, { min: 0 }, 24 * 60]
    const clock = spyOn(Date, 'now').mockImplementation(() => real() + late.min * 60_000)
    const done = (): Partial<RecoveryRecord> => ({ state: 'done', doneAt: ago(0), seen: { kind: 'done', block: 200, hash: hashOf(200n), at: ago(0), owners: [K3] } })
    const quiet = (o: WorldOptions, rec: Partial<RecoveryRecord>) => {
      const w = among({ witnesses: [{ operator: 'one' }, { operator: 'two' }], ...o }, rec)
      return { ...w, pass: async (min: number, n: WorldOptions = {}) => ((late.min = min), w.pass(n)) }
    }
    try {
      const w = quiet({ final: 190n }, done())
      const [first, [held, gone]] = [expect.stringContaining('is not known to be final yet'), ['block 200 is still not final', '.*missing trie node'].map((why) => expect.stringMatching(new RegExp(`still not known how it ended, account locked \\(runbook: .*the new passkey is .*\\): ${why}`)))]
      expect([await w.pass(0), await w.pass(59), await w.pass(61), await w.pass(62), await w.pass(60 + day), await w.pass(61 + day), await w.pass(62 + day)]).toEqual([[], [], [first], [], [], [held], []])
      for (const x of w.o.witnesses as Witness[]) x.pruned = true
      expect([await w.pass(60 + 2 * day, { final: 205n }), await w.pass(61 + 2 * day), await w.pass(62 + 2 * day)]).toEqual([[], [gone], []])
      // The pass in which the next one is due throws, and the ones beside it do not: said by that one, and of it alone.
      const relay = (w.op as unknown as { guardianRecoveryRelay(): { advance: (...a: unknown[]) => unknown } }).guardianRecoveryRelay()
      const { advance } = relay
      relay.advance = async () => {
        throw new Error('no')
      }
      const failed = await w.pass(61 + 3 * day)
      relay.advance = advance
      expect([failed, await w.pass(62 + 3 * day), await w.pass(61 + 4 * day)]).toEqual([[expect.stringMatching(/account locked \(runbook: .*\): the pass that asks for it failed, and the log says why/)], [], [gone]])

      // Each of the three that write that they were told: the disk is full in that pass, and in no other.
      late.min = 0
      const [end, block, home] = [quiet({ witnesses: [{ operator: 'one' }, { operator: 'two', down: 'HTTP 503' }], chainOwners: [K3] }, { unknownAt: ago(0) }), quiet({ final: 190n }, done()), quiet({ eth: 'down' }, { state: 'home_ready', finalBlock: 200, homeReadyAt: ago(0) })]
      for (const [x, says] of [[end, 'still not known how it ended'], [block, 'is not known to be final yet'], [home, 'not complete, account locked']] as const) {
        expect([says, await x.pass(0), await x.pass(59)]).toEqual([says, [], []])
        const { store } = x.op as unknown as { store: { save: () => void } }
        const save = store.save
        let full = 0
        store.save = () => {
          full++
          throw new Error('ENOSPC')
        }
        expect([says, await x.pass(61), full]).toEqual([says, [expect.stringContaining(says)], 1])
        store.save = save
        expect([says, await x.pass(62), await x.pass(59 + day), (await x.pass(61 + day)).length]).toEqual([says, [], [], 1])
      }
    } finally {
      clock.mockRestore()
    }
  })

  test('RC-31: after a denial, the new passkey is an owner by the block that its end is taken from, or by a later one, and by one provider, or with nobody else to ask, it is not known', async () => {
    const w = among({ finished: [{ at: 200n }], final: 200n, eth: 'down' })
    w.o.past!.set(hashOf(200n), { owners: [K3, added], nonce: 1n })
    await w.pass()
    expect(w.at()).toEqual(['done', 'done', 200, false])
    // The block is final and it is the last one that is, for this node and for both of them: home ready in that pass, and bound in the next.
    await w.pass()
    expect(w.acc.guardianRecovery).toMatchObject({ state: 'home_ready', finalBlock: 200 })
    await w.pass({ eth: 'none' })
    expect(w.acc.guardianRecovery).toMatchObject({ state: 'bound', finalBlock: 200 })
    const kept = (): Partial<RecoveryRecord> => ({ state: 'done', doneAt: ago(0), seen: { kind: 'done', block: 200, hash: hashOf(200n), tx: THEIRS, at: ago(0), owners: [K3] } })
    // By one of them alone: the other has two keys, and they differ.
    const keys: Witness = { operator: 'one', owners: [added] }
    const split = among({ finished: [{ at: 200n }], witnesses: [{ operator: 'one' }, keys, { operator: 'two' }] }, kept())
    for (let i = 0; i < 3; i++) await split.pass()
    expect([split.at(), split.told]).toEqual([['done', 'done', 200, false], []])
    delete keys.owners
    await split.pass()
    expect(split.acc.guardianRecovery?.state).toBe('bound')
    // Taken off in the next block, by one that has it as final already: what the others say of the block before is no answer, at home ready and at bound.
    const home = (): Partial<RecoveryRecord> => ({ state: 'home_ready', told: 'home_ready', homeReadyAt: ago(0), finalBlock: 200 })
    for (const [what, rec] of [['done', kept], ['home_ready', home]] as const) {
      for (const beside of [[], [{ operator: 'one', final: 200n }]] as Witness[][]) {
        for (const [ends, owners] of [['bound', [K3, added]], [what, [added]]] as const) {
          const late: Witness[] = [{ operator: 'two', final: 200n }, { operator: 'three', final: 200n }]
          const x = among({ finished: [{ at: 200n }], final: 200n, witnesses: [{ operator: 'one', final: 201n, owners: [added] }, ...beside, ...late] }, rec())
          x.o.past!.set(hashOf(200n), { owners: [K3, added], nonce: 1n })
          x.o.past!.set(hashOf(201n), { owners: [...owners], nonce: 1n })
          for (let i = 0; i < 2; i++) await x.pass()
          expect([what, ends, beside.length, x.acc.guardianRecovery?.state, x.told]).toEqual([what, ends, beside.length, what, []])
          // They have it too: they outvote it, or say the same.
          for (const l of late) l.final = 201n
          for (let i = 0; i < 2; i++) await x.pass()
          expect([what, ends, beside.length, x.acc.guardianRecovery?.state]).toEqual([what, ends, beside.length, ends])
        }
      }
    }
    // As many say no, and one of those at a block before: it is a no all the same.
    const [older, off] = [{ operator: 'two', final: 200n, owners: [added] }, { operator: 'one', final: 201n, owners: [added] }] as [Witness, Witness]
    const even = among({ finished: [{ at: 200n }], final: 201n, witnesses: [off, older, { operator: 'three' }, { operator: 'four' }] }, kept())
    even.o.past!.set(hashOf(201n), { owners: [K3, added], nonce: 1n })
    for (let i = 0; i < 2; i++) await even.pass()
    expect([even.at(), even.told]).toEqual([['done', 'done', 200, false], []])
    delete older.owners
    older.final = 201n
    await even.pass()
    expect(even.acc.guardianRecovery?.state).toBe('bound')
    // An end was denied at a later block than the one of its own: only what is final after that says it.
    const denied = among({ finished: [{ at: 200n }] }, { ...kept(), denied: { block: 205, ends: [] } })
    denied.o.past!.set(hashOf(206n), { owners: [K3, added], nonce: 1n })
    for (let i = 0; i < 2; i++) await denied.pass()
    expect([denied.at(), denied.told]).toEqual([['done', 'done', 200, false], []])
    await denied.pass({ final: 206n })
    expect(denied.acc.guardianRecovery?.state).toBe('bound')
    // How it ended is not undone, as being an owner is: there an answer from before the one that says otherwise counts.
    const others: Partial<Witness> = { final: 203n, owners: [stranger] }
    const taken = among({ chainOwners: [stranger], witnesses: [{ operator: 'one', ...others }, { operator: 'two', ...others }, { operator: 'three', final: 205n }] })
    await taken.pass()
    expect(taken.at()).toEqual(['waiting', 'taken', 203, false])
    // Nobody else to ask.
    const alone = among({ finished: [{ at: 200n }] }, kept())
    ;(alone.op.cfg as { recoveryWitnesses?: unknown }).recoveryWitnesses = 'none'
    for (let i = 0; i < 2; i++) await alone.pass()
    expect([alone.at(), alone.told]).toEqual([['done', 'done', 200, false], []])
    delete alone.acc.guardianRecovery!.denied
    await alone.pass()
    expect(alone.acc.guardianRecovery?.state).toBe('bound')
  })

  test('otto/mamoru#613: a recovery that nobody denied asks as much as it did before, and ends as it did', async () => {
    const run = async (o: WorldOptions, steps: WorldOptions[], rec: Partial<RecoveryRecord> = {}, theirs: Partial<Witness> = {}) => {
      const asked: Record<'one' | 'two', string[]> = { one: [], two: [] }
      const w = world({ witnesses: (['one', 'two'] as const).map((operator) => ({ operator, asked: asked[operator], ...theirs })), ...o })
      w.o.lands = () => void Object.assign(w.o, { chainOwners: [K3], request: none, moduleNonce: 1n })
      w.acc.guardianRecovery = { ...record, openIn: 90, ...rec }
      const own: Record<string, number> = {}
      const { client } = w.op as unknown as { client: Record<string, (...a: unknown[]) => unknown> }
      for (const [k, f] of Object.entries(client)) client[k] = (...a) => ((own[k] = (own[k] ?? 0) + 1), f(...a))
      for (const s of steps) await alerts(async () => (Object.assign(w.o, s), await w.op.tickGuardianRecoveries()))
      return { own, asked: [asked.one.length, asked.two.length], how: w.acc.guardianRecoveryEnded?.how ?? w.acc.guardianRecovery?.state }
    }
    const final: WorldOptions = { final: LATEST }
    // Measured on 4b82c2bb9, the last version without the rule of the events, all six: this test passes on its source.
    expect({
      ours: await run({ request: { ...due, executeAfter: 5_000n } }, [{}, { now: 6_000n }, {}, final]),
      theirs: await run({ chainOwners: [K3], moduleNonce: 1n }, [{}, {}, final]),
      among: await run({ chainOwners: [K3, added], moduleNonce: 1n }, [{}, {}, final]),
      cancelled: await run({ moduleNonce: 1n }, [{}, {}, final]),
      taken: await run({ chainOwners: [stranger], moduleNonce: 1n }, [{}, {}, final]),
      // Others held it, an owner from before is back by this node and by the event of a cancel, and two see the new passkey among others: not known.
      back: await run({ moduleNonce: 1n, ...final }, [{}, {}, {}], { state: 'taken', finalBlock: 92 }, { owners: [K3, added] }),
    }).toEqual({
      ours: { own: { call: 1, getBlock: 7, getCode: 2, readContract: 20 }, asked: [5, 5], how: 'bound' },
      theirs: { own: { getBlock: 5, getCode: 1, readContract: 10 }, asked: [6, 6], how: 'bound' },
      among: { own: { getBlock: 5, getCode: 1, readContract: 10 }, asked: [6, 6], how: 'changed' },
      cancelled: { own: { getBlock: 5, getCode: 1, getLogs: 1, readContract: 10 }, asked: [5, 5], how: 'cancelled' },
      taken: { own: { getBlock: 5, getCode: 1, readContract: 10 }, asked: [6, 6], how: 'taken' },
      back: { own: { getBlock: 3, getCode: 3, getLogs: 3, readContract: 30 }, asked: [12, 12], how: 'taken' },
    })
  })

  test('RC-31: after a denial, an end that is not final yet for an hour is not known, and told: whichever it is each time, and not before when anything else was said of it meanwhile', async () => {
    const [real, late] = [Date.now, { min: 0 }]
    const clock = spyOn(Date, 'now').mockImplementation(() => real() + late.min * 60_000)
    try {
      const cancelled = (o: WorldOptions = {}) => {
        const w = world({ moduleNonce: 1n, head: 130n, final: 110n, cancels: new Map([['0', 120n]]), ...o })
        w.acc.guardianRecovery = { ...record, openIn: 90, denied: { block: 97, ends: [] } }
        const pass = async (min: number, n: WorldOptions = {}) => {
          late.min = min
          Object.assign(w.o, n)
          return (await errors(() => w.op.tickGuardianRecoveries())).map((l) => /^\[alert\].*not known how it ended \(the event of its end in block \d+ is not final yet|^\[alert\].*not known how|not final yet/.exec(l)?.[0].replace(/^\[alert\].*not known how/, 'told') ?? l)
        }
        return { ...w, pass }
      }
      const behind: Witness[] = [{ operator: 'one' }, { operator: 'two', final: 125n }]
      const w = cancelled({ witnesses: behind })
      expect([await w.pass(0), await w.pass(59)]).toEqual([['not final yet'], ['not final yet']])
      expect(await w.pass(60)).toEqual(['told it ended (the event of its end in block 120 is not final yet'])
      // Once, and the account stays locked. It ends as soon as they have it.
      expect([await w.pass(61), w.acc.guardianRecovery?.reported, w.op.ownerSetLock(ctx.accountKey)]).toEqual([[], 'unsaid', null])
      expect([await w.pass(62, { final: 120n }), w.acc.guardianRecovery?.seen?.block]).toEqual([[], 120])
      // Another one near the head each time.
      const moves = cancelled({ cancels: new Map([['0', null]]) })
      const at = (i: number): WorldOptions => ({ head: 130n + BigInt(i), final: 110n + BigInt(i), alone: [[125n + BigInt(i), cancelTx(BigInt(20 + i))]] })
      for (const i of [0, 30, 59]) expect(await moves.pass(i, at(i))).toEqual(['not final yet'])
      expect(await moves.pass(60, at(60))).toEqual(['told it ended (the event of its end in block 185 is not final yet'])
      // Anything else that was said of it meanwhile, and the hour is another.
      const two: Witness = { operator: 'two' }
      const other = cancelled({ witnesses: [{ operator: 'one' }, two] })
      expect(await other.pass(0)).toEqual(['not final yet'])
      two.down = 'HTTP 503'
      expect(await other.pass(30)).toEqual(['told'])
      delete two.down
      expect([await other.pass(31), await other.pass(90), await other.pass(91)]).toEqual([['not final yet'], ['not final yet'], []])
      // Each search has its own.
      const relay = (other.op as unknown as Inside).guardianRecoveryRelay() as unknown as GuardianRecoveryRelay
      const end = { how: 'cancelled' as const, in: { block: 120, hash: hashOf(120n), tx: cancelTx(0n) } }
      const search = Object.assign(new RecoveryEvents({} as never, () => 0), { find: async () => ({ found: end }) })
      const early = async (over: object) => {
        const said = await relay.endByEvents(search, { module: RECOVERY_MODULE, safe: ctx.address as Address, of: 'x', from: async () => 0, to: 130, denied: [], ...over }, () => end)
        return 'why' in said && !!said.early
      }
      expect(await early({})).toBe(true)
      late.min += RECOVERY_FINAL_LATE_MS / 60_000
      expect([await early({ of: 'y' }), await early({ safe: K3 }), await early({ module: file.address }), await early({})]).toEqual([true, true, true, false])
      // It is forgotten with the search: nobody asks for one that ended in another way, or was released, and the next one starts again.
      for (let i = 0; i < 30; i++) search.begin()
      expect([await early({}), search.early.size]).toEqual([false, 4])
      for (let i = 0; i < 60; i++) search.begin()
      expect(search.early.size).toBe(1)
      search.begin()
      expect([search.early.size, await early({})]).toEqual([0, true])
    } finally {
      clock.mockRestore()
    }
  })

  test('RC-31: no end that two providers denied is taken again on this node\'s word, whatever it is, with a new block each time: once two of them say it, it is', async () => {
    const others = { cancelled: { receipt: null }, taken: { owners }, done: { owners } }
    for (const [how, chainOwners] of [['cancelled', owners], ['taken', [stranger]], ['done', [K3]]] as [keyof typeof others, Address[]][]) {
      const witnesses: Witness[] = ['one', 'two'].map((operator) => ({ operator, ...others[how] }))
      const w = world({ chainOwners, moduleNonce: 1n, witnesses, final: LATEST, head: LATEST })
      w.acc.guardianRecovery = { ...record, openIn: 90 }
      const pass = async () => {
        const said = await errors(() => w.op.tickGuardianRecoveries())
        const rec = w.acc.guardianRecovery as RecoveryRecord | undefined
        w.o.head = w.o.final = w.o.head! + 1n
        return [rec?.seen?.kind, rec?.state, said.filter((l) => l.startsWith('[alert]') && l.includes('does not show it')).length]
      }
      await pass()
      expect([how, await pass()]).toEqual([how, [undefined, 'waiting', 1]])
      for (let i = 0; i < 4; i++) expect([how, await pass()]).toEqual([how, [undefined, 'waiting', 0]])
      expect([how, w.op.ownerSetLock(ctx.accountKey), w.told]).toEqual([how, null, []])
      // Nor while they do not answer, or one of them alone says it.
      for (const x of witnesses) x.down = 'HTTP 503'
      expect([how, await pass()]).toEqual([how, [undefined, 'waiting', 0]])
      for (const x of witnesses) delete x.down
      const { receipt, owners: held } = witnesses[1]!
      for (const k of ['receipt', 'owners'] as const) delete witnesses[0]![k]
      expect([how, await pass(), receipt, held]).toEqual([how, [undefined, 'waiting', 0], witnesses[1]!.receipt, witnesses[1]!.owners])
      for (const k of ['receipt', 'owners'] as const) delete witnesses[1]![k]
      // The two, but not in a later block than the one that they denied: that says nothing new. Then in one that is final for both, before the head.
      const denied = BigInt(w.acc.guardianRecovery!.denied!.block)
      const at = how === 'cancelled' ? null : w.o.head! - 2n
      if (at) {
        for (const n of [denied, at]) w.o.past!.set(hashOf(n), { owners: chainOwners, nonce: 1n })
        witnesses[1]!.final = denied
        expect([how, await pass()]).toEqual([how, [undefined, 'waiting', 0]])
        witnesses[1]!.final = at
      }
      await pass()
      expect([how, w.acc.guardianRecovery?.seen]).toMatchObject([how, { kind: how, block: Number(at ?? denied) }])
    }
  })

  test('RC-31: false receipts for two finalizes of ours, in two blocks: neither is taken again, and what the others know of them goes on being asked', async () => {
    const witnesses: Witness[] = ['one', 'two'].map((operator) => ({ operator, count: NONCE }))
    const w = finalizes({ witnesses, head: 110n, final: 110n })
    w.acc.guardianRecovery = { ...record, state: 'waiting', executeAfter: String(due.executeAfter), finalize: { txs: [FINALIZE, FINALIZES[1]!], from: RELAYER, nonce: NONCE, at: new Date().toISOString() } }
    const { client } = w.op as unknown as { client: { getTransactionReceipt: (a: { hash: Hex }) => Promise<unknown> } }
    client.getTransactionReceipt = async ({ hash }) => {
      const at = hash === FINALIZE ? 100n : 101n
      return { status: 'success', transactionHash: hash, blockNumber: at, blockHash: hashOf(at), logs: [finalizedLog()] }
    }
    const told: string[] = []
    for (let i = 0; i < 6; i++) told.push(...(await alerts(() => w.op.tickGuardianRecoveries())))
    expect(told.filter((l) => l.includes('does not show it done'))).toHaveLength(1)
    expect([w.acc.guardianRecovery?.seen, w.acc.guardianRecovery?.state, w.acc.guardianRecovery?.finalize?.txs, w.acc.guardianRecovery?.finalize?.missed?.times, w.sent, w.op.ownerSetLock(ctx.accountKey)]).toEqual([undefined, 'waiting', [FINALIZE, FINALIZES[1]!], 4, [], null])
    // Nor while nobody answers. No cancel is among what they denied.
    for (const x of witnesses) x.down = 'HTTP 503'
    await alerts(() => w.op.tickGuardianRecoveries())
    expect([w.acc.guardianRecovery?.seen, w.acc.guardianRecovery?.denied]).toEqual([undefined, { block: 100, ends: [] }])
  })

  test('RC-38: held by others for good, it stays so whatever this node shows next: a recovery done that is denied, or that a reorg drops, frees no lock by a cancel from before', async () => {
    for (const how of ['denied', 'dropped'] as const) {
      const w = world({ chainOwners: [stranger], moduleNonce: 1n, final: LATEST, cancels: new Map([['0', 95n]]) })
      w.acc.guardianRecovery = { ...record, openIn: 90 }
      const tick = () => alerts(() => w.op.tickGuardianRecoveries())
      await tick()
      await tick()
      expect([how, w.acc.guardianRecovery?.state, w.acc.guardianRecovery?.finalBlock]).toEqual([how, 'taken', 100])
      // This node alone: the new passkey, in a later block.
      Object.assign(w.o, { head: 110n, chainOwners: [K3], witnesses: ['one', 'two'].map((operator) => ({ operator, owners: [stranger], nonce: 1n })) })
      const x = restarted(w, w.o)
      const next = () => alerts(() => x.op.tickGuardianRecoveries())
      await next()
      expect([how, x.acc.guardianRecovery?.state]).toEqual([how, 'done'])
      x.o.final = 110n
      if (how === 'dropped') x.o.hashes = { '110': hashOf(999n) }
      await next()
      expect([how, x.acc.guardianRecovery?.state, x.acc.guardianRecovery?.seen]).toEqual([how, 'taken', undefined])
      // Then an owner from before, and the true event of a cancel from before others held it: two providers have that receipt, and it frees nothing.
      Object.assign(x.o, { head: 120n, final: 120n, chainOwners: owners, hashes: {} })
      for (let i = 0; i < 3; i++) await next()
      expect([how, x.acc.guardianRecovery?.state, x.acc.guardianRecovery?.seen, x.op.ownerSetLock(ctx.accountKey)]).toEqual([how, 'taken', undefined, null])
      // Nor when this node shows a request again, and then none that ever landed.
      Object.assign(x.o, { request: due, now: 500n })
      await next()
      expect([how, x.acc.guardianRecovery?.state, await x.op.guardianStatus(ctx)]).toMatchObject([how, 'waiting', { heldByOthers: true }])
      Object.assign(x.o, { request: none, moduleNonce: 0n })
      await next()
      expect([how, x.acc.guardianRecovery?.lostAt]).toEqual([how, undefined])
      x.o.moduleNonce = 1n
      for (let i = 0; i < 2; i++) await next()
      expect([how, x.acc.guardianRecovery?.seen, x.op.ownerSetLock(ctx.accountKey)]).toEqual([how, undefined, null])
      // They show the owner from before at a later final block.
      const back = restarted(x, { witnesses: [{ operator: 'one' }, { operator: 'two' }], head: 130n, final: 130n })
      for (let i = 0; i < 2; i++) await alerts(() => back.op.tickGuardianRecoveries())
      expect([how, back.acc.guardianRecovery]).toEqual([how, undefined])
      // Or the recovery done: that is how it ended, and nobody else holds it any more.
      const done = restarted(x, { witnesses: [{ operator: 'one' }, { operator: 'two' }], head: 130n, final: 130n, chainOwners: [K3] })
      done.acc.guardianRecovery = { ...record, openIn: 90, state: 'taken', finalBlock: 100 }
      for (let i = 0; i < 2; i++) await alerts(() => done.op.tickGuardianRecoveries())
      expect([how, done.acc.guardianRecovery?.state, 'heldByOthers' in (await done.op.guardianStatus(ctx))]).toEqual([how, 'bound', false])
    }
  })

  test('otto/mamoru#613: the searches of all the recoveries take turns: more than a pass reads of those that nobody settles do not keep one behind them from its event', async () => {
    const w = world({ moduleNonce: 1n, head: 40_100n, final: 40_100n, cancels: new Map([['0', null]]) })
    const { client } = w.op as unknown as { client: { getLogs: (a: { fromBlock: bigint; toBlock: bigint }) => Promise<unknown[]> } }
    const last = getAddress(pad(toHex(0x5a99), { size: 20 })) as Address
    let pages = 0
    client.getLogs = async ({ fromBlock, toBlock }) => {
      pages++
      return fromBlock <= 200n && toBlock >= 200n ? [{ address: RECOVERY_MODULE, eventName: 'RecoveryCanceled', args: { wallet: last, nonce: 0n }, blockNumber: 200n, blockHash: hashOf(200n), transactionHash: cancelTx(0n) }] : []
    }
    const accounts = (w.op as unknown as { store: { state: { accounts: Record<string, AccountState> } } }).store.state.accounts
    // 30 of 40 pages each, and one of a single page behind them.
    const others = Array.from({ length: 30 }, (_, i) => getAddress(pad(toHex(0x5b00 + i), { size: 20 })) as Address)
    for (const address of [...others, last]) accounts[address] = { ...w.acc, accountKey: address, ctx: { ...ctx, accountKey: address, address }, guardianRecovery: { ...record, safe: address, openIn: 100 } } as AccountState
    for (const block of [undefined, 200]) {
      pages = 0
      await errors(() => w.op.tickGuardianRecoveries())
      expect([pages, accounts[last]!.guardianRecovery?.seen?.block]).toEqual([25, block])
    }
  })

  test('RC-31: an end that nothing settles is told on the first pass and once a day, and no more once the chain says something', async () => {
    const no: Witness = { operator: 'one', owners }
    for (const [what, o, first] of [
      ['no event', { cancels: new Map([['0', null]]) }, 'not known how it ended'],
      ['denied', { chainOwners: [added, K3], cancels: new Map([['0', null]]), witnesses: [no, { ...no, operator: 'two' }], final: LATEST }, 'does not show it changed'],
    ] as [string, WorldOptions, string][]) {
      const w = world({ moduleNonce: 1n, ...o })
      w.acc.guardianRecovery = { ...record, openIn: 90 }
      const tick = () => alerts(() => w.op.tickGuardianRecoveries())
      const said = [await tick(), await tick(), await tick()].flat().filter((l) => l.includes(first))
      expect([what, said.length, await tick(), typeof w.acc.guardianRecovery!.toldAt]).toEqual([what, 1, [], 'string'])
      for (const [hours, times] of [[23, 0], [25, 1], [0, 0]] as const) {
        if (hours) w.acc.guardianRecovery!.toldAt = ago(hours * 60)
        expect([what, hours, await tick()]).toEqual([what, hours, Array(times).fill(expect.stringContaining('account locked (runbook: "A recovery whose end nobody settles"'))])
      }
      w.acc.guardianRecovery!.toldAt = ago(25 * 60)
      Object.assign(w.o, { request: due, now: 500n })
      expect([what, await tick(), w.acc.guardianRecovery?.toldAt]).toEqual([what, [], undefined] as unknown[] as never)
    }
  })

  test('RC-33: what fails while a recovery is followed does not keep the app from being told of it', async () => {
    const w = world({ chainOwners: [K3], moduleNonce: 1n })
    w.acc.guardianRecovery = { ...record, state: 'bound', finalBlock: 100 }
    ;(w.op as unknown as { followRecovery: () => Promise<void> }).followRecovery = async () => Promise.reject(new Error('odd'))
    expect(await errors(() => w.op.tickGuardianRecoveries())).toEqual([expect.stringContaining('odd')])
    expect(w.told).toEqual([message('bound')])
  })

  test('RC-31: a witness is asked for its finalized number before the header, has a deadline, and what it answers is printed without a key', async () => {
    const asked: string[] = []
    const w = ran({ witnesses: [{ operator: 'one', asked }, { operator: 'two', hangs: true }, { operator: 'three', down: 'getaddrinfo ENOTFOUND synsecret1234567890.example-rpc.test' }] })
    ;(w.op as unknown as { cfg: { trustedScrub: (t: string) => string } }).cfg.trustedScrub = (t) => t.replace(/synsecret\w+/g, '<redacted>')
    ;((w.op as unknown as Inside).guardianRecoveryRelay() as unknown as { deps: { witnessMs: number } }).deps.witnessMs = 20
    await w.op.tickGuardianRecoveries()
    // Not final here yet: nobody else is asked.
    await w.op.tickGuardianRecoveries()
    expect(asked).toEqual([])
    w.o.final = LATEST
    const before = Date.now()
    const step = await (w.op as unknown as { recoveryRelay: { advance: (r: RecoveryRecord) => Promise<{ kind: string; why: string }> } }).recoveryRelay.advance(w.acc.guardianRecovery!)
    expect(Date.now() - before).toBeLessThan(2_000)
    expect(asked).toEqual(['finalized', '100'])
    expect(step.why).toContain('two: no answer: no answer in 20 ms, three: no answer: getaddrinfo ENOTFOUND <redacted>.example-rpc.test')
  })

  test('RC-31: with no independent provider set a live operator settles nothing and offers no recovery; on a fork `none` says it is alone', async () => {
    for (const witnesses of [null, [], [{ operator: 'one' }]]) {
      const w = ran({ witnesses })
      const said = await errors(() => settle(w))
      expect([w.acc.guardianRecovery?.state, w.told, said.at(-1)]).toEqual(['done', [], expect.stringContaining('recoveries cannot finish')])
      w.o.hashes = { 100: hashOf(LATEST, 0xbn) }
      await errors(() => w.op.tickGuardianRecoveries())
      expect(w.acc.guardianRecovery?.state).toBe('done')
      const start = world({ witnesses })
      expect(await code(start.op.prepareGuardianRecovery(ctx, { guardian: file.address } as never))).toBe('RECOVERY_NOT_OFFERED')
    }
    // Whoever asks is not told which companies or settings are missing: that is in the log.
    for (const [o, why] of [[{ witnesses: [{ operator: 'one' }] }, '1 of 2 independent providers (one)'], [{ eth: null }, 'MAMORU_L1_RPC_URL']] as const) {
      const start = world(o as WorldOptions)
      let answer = ''
      const said = await errors(async () => void (answer = await start.op.prepareGuardianRecovery(ctx, { guardian: file.address } as never).then(() => '', (e: Error) => e.message)))
      expect([answer, said]).toEqual(['no recovery is offered here now', [expect.stringContaining(why)]])
    }
    const lab = ran({ witnesses: 'none' })
    await settle(lab)
    expect(lab.acc.guardianRecovery?.state).toBe('bound')
  })

  test('two passes at once: the second does nothing, so no two follow one account; the next one runs', async () => {
    const w = ran()
    const relay = (w.op as unknown as Inside).guardianRecoveryRelay() as unknown as { advance: (...a: unknown[]) => Promise<unknown> }
    const advance = relay.advance.bind(relay)
    let [now, most, all] = [0, 0, 0]
    relay.advance = async (...a) => {
      most = Math.max(most, ++now)
      all++
      await Bun.sleep(5)
      return advance(...a).finally(() => now--)
    }
    const lines = spyOn(console, 'log').mockImplementation(() => {})
    let skipped: string[]
    try {
      await Promise.all([w.op.tickGuardianRecoveries(), w.op.tickGuardianRecoveries(), w.op.tickGuardianRecoveries()])
      skipped = lines.mock.calls.map((c) => c.join(' ')).filter((l) => l.includes('this one is skipped'))
    } finally {
      lines.mockRestore()
    }
    expect([most, all, w.acc.guardianRecovery?.state]).toEqual([1, 1, 'done'])
    expect(skipped).toEqual(Array(2).fill(expect.stringContaining(`is still at ${ctx.accountKey} ${shortAddress(record.safe)}`)))
    await w.op.tickGuardianRecoveries()
    expect(all).toBe(2)
  })

  test('a pass that does not end is reported once it has run for longer than a receipt is waited for, and again every hour', async () => {
    const w = ran()
    const relay = (w.op as unknown as Inside).guardianRecoveryRelay() as unknown as { advance: () => Promise<unknown> }
    relay.advance = () => new Promise(() => {})
    void w.op.tickGuardianRecoveries()
    const tick = () => alerts(() => w.op.tickGuardianRecoveries())
    const pass = (w.op as unknown as { recoveryPass: { since: number; told: number | null } }).recoveryPass
    expect(await tick()).toEqual([])
    pass.since -= 5 * 60_000
    expect(await tick()).toEqual([])
    pass.since -= 60_000
    expect([await tick(), await tick()]).toEqual([[expect.stringMatching(/the recovery pass that started 36\d s ago is still at k /)], []])
    pass.told! -= 59 * 60_000
    expect(await tick()).toEqual([])
    pass.told! -= 60_000
    expect(await tick()).toHaveLength(1)
  })

  test('accounts are followed eight at once: one that hangs, or that fails, does not hold the others', async () => {
    const w = ran()
    const keys = Array.from({ length: 20 }, (_, i) => `k${i}`)
    const { accounts } = (w.op as unknown as { store: { state: { accounts: Record<string, AccountState> } } }).store.state
    delete accounts[ctx.accountKey]
    for (const accountKey of keys) accounts[accountKey] = { ...structuredClone(w.acc), accountKey, ctx: { ...ctx, accountKey } }
    const relay = (w.op as unknown as Inside).guardianRecoveryRelay() as unknown as { advance: (...a: unknown[]) => Promise<unknown> }
    const advance = relay.advance.bind(relay)
    let [now, most] = [0, 0]
    let go = () => {}
    const hangs = new Promise<void>((done) => (go = done))
    relay.advance = async (rec, ...a) => {
      most = Math.max(most, ++now)
      if (rec === accounts.k0!.guardianRecovery) await hangs
      else await Bun.sleep(1)
      now--
      return advance(rec, ...a)
    }
    // Whatever escapes one account's own handling stops neither the others nor the pass.
    const tell = (w.op as unknown as { tellRecovery: (a: AccountState) => Promise<void> }).tellRecovery
    ;(w.op as unknown as { tellRecovery: (a: AccountState) => Promise<void> }).tellRecovery = async (a) => (a.accountKey === 'k1' ? Promise.reject(new Error('odd')) : tell.call(w.op, a))
    const pass = errors(() => w.op.tickGuardianRecoveries())
    while (keys.slice(1).some((k) => accounts[k]!.guardianRecovery!.state !== 'done')) await Bun.sleep(1)
    expect([most, [...(w.op as unknown as { recoveryPass: { at: Set<string> } }).recoveryPass.at], accounts.k0!.guardianRecovery!.state]).toEqual([8, [`k0 ${shortAddress(ctx.address)}`], 'waiting'])
    go()
    expect((await pass).join()).toContain('odd')
    expect([accounts.k0!.guardianRecovery!.state, (w.op as unknown as { recoveryPass: unknown }).recoveryPass]).toEqual(['done', null])
  })

  test('RC-14: two providers that hang, and 50 accounts with a guardian to be settled by them: a recovery that is due is finalized meanwhile, and nobody is asked for the 50', async () => {
    const w = world({ request: { guardiansApprovalCount: 1n, newThreshold: 1n, executeAfter: 2_000n, newOwners: [owner.address] }, now: 2_000n })
    w.acc.guardianRecovery = { ...record }
    const inside = w.op as unknown as { cfg: { recoveryWitnesses: unknown }; store: { state: { accounts: Record<string, AccountState> } } }
    const { accounts } = inside.store.state
    delete accounts[ctx.accountKey]
    const stranger = getAddress(`0x5a7e${'0c'.repeat(18)}`)
    // One that was found, one that a removal took, one in doubt.
    const ways: Partial<AccountState>[] = [
      { guardian: { address: stranger, at: '2026-12-01T00:00:00.000Z' } },
      { guardianMoves: [{ chainId: 8453, safe: ctx.address, address: stranger, nonce: '3', at: new Date().toISOString(), by: 'removal' }] },
      { creationFileUnsure: { nonce: '3' } },
    ]
    for (let i = 0; i < 50; i++) accounts[`k${i}`] = { ...structuredClone(w.acc), guardianRecovery: undefined, accountKey: `k${i}`, ctx: { ...ctx, accountKey: `k${i}`, ...(i % 3 === 2 ? { guardian: stranger } : {}) }, ...ways[i % 3] } as AccountState
    accounts[ctx.accountKey] = w.acc
    let asked = 0
    const hung = new Proxy({}, { get: (_, name) => (name === 'then' ? undefined : () => (asked++, new Promise(() => {}))) })
    inside.cfg.recoveryWitnesses = ['one', 'two'].map((operator) => ({ operator, client: hung }))
    const pass = w.op.tickGuardianRecoveries().then(() => 'ended')
    expect([await Promise.race([pass, Bun.sleep(2_000).then(() => 'still at it')]), w.sent.length, asked]).toEqual(['ended', 1, 0])
  })

  test('what a pass answers for is the block it asked about, and it writes nothing over another one', async () => {
    const w = ran({ final: LATEST })
    await w.op.tickGuardianRecoveries()
    const rec = w.acc.guardianRecovery!
    const asked = rec.seen!
    const later = { ...asked, kind: 'cancelled' as const, block: 101, hash: hashOf(101n), owners }
    // While the chain is asked about block 100, the record comes to hold another.
    w.o.afterFinalized = () => void (rec.seen = later)
    const relay = (w.op as unknown as Inside).guardianRecoveryRelay() as unknown as { advance: (r: RecoveryRecord) => Promise<unknown> }
    expect(await relay.advance(rec)).toEqual({ kind: 'final', seen: asked })
    rec.seen = asked
    await w.op.tickGuardianRecoveries()
    expect([rec.state, rec.seen, w.told]).toEqual(['done', later, []])
  })

  test('a request that waited and that a reorg took: reported after half an hour, and the file can ask for the same recovery again; the lock stays', async () => {
    const w = world({ request: due })
    w.acc.guardianRecovery = { ...record, txHash: `0x${'ee'.repeat(32)}` }
    const run = () => alerts(() => w.op.tickGuardianRecoveries())
    const retry = () => (w.op as unknown as { retryableRecovery: (a: AccountState) => Promise<unknown> }).retryableRecovery(w.acc)
    w.o.request = none
    expect([await run(), w.acc.guardianRecovery?.state, await retry()]).toEqual([[], 'waiting', null])
    // Back within the half hour: it was a node behind, and the time starts again with the next one.
    w.o.request = due
    expect([await run(), w.acc.guardianRecovery]).toEqual([[], expect.not.objectContaining({ lostAt: expect.anything() })])
    w.o.request = none
    await run()
    const lostAt = new Date(Date.now() - 31 * 60_000).toISOString()
    w.acc.guardianRecovery!.lostAt = lostAt
    // A chain that does not answer is no sign of it.
    w.o.state = 'down'
    expect([await run(), w.acc.guardianRecovery?.state]).toEqual([[], 'waiting'])
    w.o.state = undefined
    expect(await run()).toEqual([expect.stringMatching(/gone from the chain for 30 min, nonce unspent; account locked, the file can ask for it again/)])
    expect([w.acc.guardianRecovery, w.op.ownerSetLock(ctx.accountKey), await run()]).toEqual([expect.objectContaining({ state: 'sending', executeAfter: '0' }), null, []])
    // Its first transaction may still be mined: not before that is known.
    w.o.pendingTx = true
    expect(await retry()).toBeNull()
    // Nor while an owner's close of it may be (RC-28), with no transaction of its own.
    const { txHash } = w.acc.guardianRecovery!
    delete w.acc.guardianRecovery!.txHash
    expect(await retry()).not.toBeNull()
    w.acc.guardianRecovery!.closes = [`0x${'cc'.repeat(32)}`]
    expect(await retry()).toBeNull()
    delete w.acc.guardianRecovery!.closes
    w.acc.guardianRecovery!.txHash = txHash!
    w.o.pendingTx = false
    expect(await retry()).toEqual({ recoveryNonce: '0', guardian: file.address, owner: K3, module: RECOVERY_MODULE })
    // And if it lands again by itself, it waits again.
    w.o.request = due
    expect([await run(), w.acc.guardianRecovery]).toEqual([[expect.stringContaining('seen on chain')], expect.objectContaining({ state: 'waiting', executeAfter: '2000' })])
  })

  test('RC-31: whether a move from Ethereum is under way is asked before what was prepared there is dropped, which is part of the answer', async () => {
    let underWay = true
    const w = ran({ busy: async () => underWay })
    const { forget } = w.op.siblingBackup!
    w.op.siblingBackup!.forget = (k) => {
      underWay = false
      forget(k)
    }
    await alerts(() => settle(w))
    expect([w.acc.guardianRecovery?.state, w.forgotten.length]).toEqual(['home_ready', 1])
    await alerts(() => w.op.tickGuardianRecoveries())
    expect(w.acc.guardianRecovery?.state).toBe('bound')
  })

  test('RC-31: Ethereum is read in its finalized block, and only once that one says what was sent there for the account did', async () => {
    const w = ran({ unsettled: 'the last transaction sent to Ethereum for the account is not in a final block yet' })
    const said = await errors(() => settle(w))
    expect([w.acc.guardianRecovery?.state, said.some((l) => l.includes('not in a final block yet'))]).toEqual(['home_ready', true])
    w.o.unsettled = undefined
    await alerts(() => w.op.tickGuardianRecoveries())
    expect(w.acc.guardianRecovery?.state).toBe('bound')
  })

  test('a late wait that ended lets the next one be reported: held by others, and then an owner back', async () => {
    const late = new Date(Date.now() - 61 * 60_000).toISOString()
    const w = world({ chainOwners: [stranger], moduleNonce: 1n })
    const run = () => alerts(() => w.op.tickGuardianRecoveries())
    w.acc.guardianRecovery = { ...record, others: true, seen: { kind: 'taken', block: 100, hash: hashOf(LATEST), at: late, owners: [stranger] } }
    expect(await run()).toEqual([expect.stringContaining('not known to be final')])
    w.o.final = LATEST
    await run()
    expect(w.acc.guardianRecovery).toMatchObject({ state: 'taken' })
    expect(w.acc.guardianRecovery).not.toHaveProperty('reported')
    // An owner of before is back, in a block that is not final for an hour either.
    w.acc.guardianRecovery.seen = { kind: 'cancelled', block: 100, hash: hashOf(LATEST), at: late, owners, tx: cancelTx(0n) }
    w.o.final = FINAL
    expect(await run()).toEqual([expect.stringContaining('not known to be final')])
  })

  test('a recovery whose block is not known to be final for an hour is reported once, whatever keeps it from being', async () => {
    const ago = (min: number) => new Date(Date.now() - min * 60_000).toISOString()
    const keeps: Array<[string, WorldOptions, Partial<RecoveryRecord>]> = [
      ['not final', {}, {}],
      ['headers not read', { headers: 'down' }, {}],
      ['no block kept, and no state read', { state: 'down' }, { seen: undefined }],
    ]
    for (const [why, o, over] of keeps) {
      const w = ran(o)
      const seen = { kind: 'done' as const, block: 100, hash: hashOf(LATEST), at: ago(50), owners: [K3] }
      const run = () => alerts(() => w.op.tickGuardianRecoveries())
      w.acc.guardianRecovery = { ...record, state: 'done', doneAt: ago(50), seen, ...over }
      expect([why, await run()]).toEqual([why, []])
      w.acc.guardianRecovery.doneAt = ago(61)
      expect([why, await run()]).toEqual([why, [expect.stringContaining('not known to be final')]])
      expect([why, await run()]).toEqual([why, []])
    }
    // One that ended with no new owner holds the lock as well.
    const cancelled = world({ moduleNonce: 1n })
    cancelled.acc.guardianRecovery = { ...record, seen: { kind: 'cancelled', block: 100, hash: hashOf(LATEST), at: ago(61), owners, tx: cancelTx(0n) } }
    expect(await alerts(() => cancelled.op.tickGuardianRecoveries())).toHaveLength(1)
    // Found final by the first pass after a stop: nothing is late.
    cancelled.acc.guardianRecovery = { ...cancelled.acc.guardianRecovery!, reported: undefined }
    cancelled.o.final = LATEST
    expect(await alerts(() => cancelled.op.tickGuardianRecoveries())).toEqual([])
    expect(cancelled.acc.guardianRecovery).toBeUndefined()
  })

  test('a finished record that does not say since when is counted from the first pass that sees it', async () => {
    for (const o of [{}, { state: 'down' as const }]) {
      const w = ran(o)
      w.acc.guardianRecovery = { ...record, state: 'done' }
      await errors(() => w.op.tickGuardianRecoveries())
      expect(Date.now() - Date.parse(w.acc.guardianRecovery.doneAt!)).toBeLessThan(60_000)
    }
    // One that does keeps it when the block is found again.
    const w = ran()
    w.acc.guardianRecovery = { ...record, state: 'done', doneAt: '2026-12-23T10:00:00.000Z' }
    await errors(() => w.op.tickGuardianRecoveries())
    expect(w.acc.guardianRecovery).toMatchObject({ doneAt: '2026-12-23T10:00:00.000Z', seen: { kind: 'done' } })
  })

  test('ops release: a recovery that ran and that the app was not told of is refused, until it is forced', async () => {
    const why = 'the person was linked by hand'
    const release = (w: ReturnType<typeof world>, all: boolean, force?: boolean) => code(w.op.releaseGuardianRecovery(ctx.accountKey, why, all, force))
    const untold: Array<Partial<RecoveryRecord>> = [{ state: 'done' }, { state: 'home_ready' }, { state: 'bound' }, { state: 'bound', told: 'home_ready' }]
    for (const over of untold) {
      const w = ran()
      w.acc.guardianRecovery = { ...record, ...over }
      expect([over, await release(w, true)]).toEqual([over, 'RECOVERY_NOT_TOLD'])
      expect(w.acc.guardianRecovery).toEqual({ ...record, ...over })
      // Without \`all\` a finished one is kept, as before.
      expect([await release(w, false), w.acc.guardianRecovery?.state]).toEqual(['OK', over.state!])
      const said = await alerts(() => release(w, true, true))
      expect([w.acc.guardianRecovery, said[0]]).toEqual([undefined, expect.stringContaining('the app was not told of')])
    }
    // Put aside by a newer attempt, it counts as well.
    const aside = world()
    aside.acc.guardianRecoveryDone = { ...record, state: 'bound', owner: added }
    aside.acc.guardianRecovery = { ...record, state: 'sending', executeAfter: '0' }
    expect([await release(aside, true), aside.acc.guardianRecovery?.state]).toEqual(['RECOVERY_NOT_TOLD', 'sending'])
    // It ran since the last pass: the record still waits, the chain shows the new passkey alone.
    const since = ran()
    expect([await release(since, false), since.acc.guardianRecovery]).toEqual(['RECOVERY_NOT_TOLD', record])
    expect([await release(since, false, true), since.acc.guardianRecovery]).toEqual(['OK', undefined])
    // Told, it is dropped as before.
    const told = ran()
    told.acc.guardianRecovery = { ...record, state: 'bound', told: 'bound' }
    expect(await release(told, true)).toBe('OK')
    expect(told.acc).not.toHaveProperty('guardianRecovery')
  })

  test('a record released, or replaced by a new attempt, while the chain was read: that pass writes neither of them', async () => {
    const next: RecoveryRecord = { ...record, state: 'sending', executeAfter: '0', recoveryNonce: '1' }
    const seen = (kind: 'done' | 'changed' | 'cancelled' | 'taken') => ({ kind, block: Number(FINAL), hash: hashOf(FINAL), at: 'x', owners: [K3] })
    const steps = [{ kind: 'seen', seen: seen('cancelled') }, { kind: 'seen', seen: seen('taken') }, { kind: 'final', seen: seen('taken') }, { kind: 'seen', seen: seen('done') }, { kind: 'dropped' }, { kind: 'final', seen: seen('done') }, { kind: 'final', seen: seen('changed') }, { kind: 'unsettled', others: [stranger] }, { kind: 'wait', executeAfter: 5n }] as const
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

  test('RC-38: the nonce and the owners of one pass come from one block, asked for by its hash', async () => {
    const at: Array<string | undefined> = []
    const w = world({ at, moduleNonce: 1n })
    w.acc.guardianRecovery = { ...record }
    await w.op.tickGuardianRecoveries()
    expect(new Set(at)).toEqual(new Set([hashOf(LATEST)]))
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
