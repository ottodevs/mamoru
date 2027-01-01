// The world of the tests of a recovery on every Safe of an account (otto/mamoru#613): the two operators that keep it, which speak over
// their real routes, over three networks that each keep their own Safe, module and blocks. The fork test gives them real ones.
import { spyOn } from 'bun:test'
import { concat, decodeFunctionData, encodeAbiParameters, encodeEventTopics, encodeFunctionResult, getAddress, isAddressEqual, keccak256, pad, parseAbi, stringToHex, toHex, TransactionNotFoundError, TransactionReceiptNotFoundError, type Hex, type PublicClient } from 'viem'
import { privateKeyToAccount } from 'viem/accounts'
import type { AccountContext, Address, RemoteSpec } from '@mamoru/domain'
import { address, baseRegistry, monadRegistry, safeAbi } from '@mamoru/registry'
import { liveWmonUsdcMonadV6, POLICIES } from '@mamoru/policy'
import { safeTxHashOf } from '@mamoru/account/backup-owner'
import { recoveryTypedData, RECOVERY_MODULE, socialRecoveryModuleAbi } from '@mamoru/account/guardian'
import { recoveryPasskeyOwner } from '@mamoru/account/guardian/recovery'
import { aloneRecoveryMessage, type AloneRecovery } from '@mamoru/account/guardian/recovery-alone'
import { everyRecoveryMessage, type RecoveryTargets } from '@mamoru/account/guardian/recovery-every'
import { accountSetup, counterfactualAddress } from '@mamoru/account/recovery'
import { remoteInput, remoteSafe } from '@mamoru/account/remote'
import { webAuthnSigner } from '@mamoru/account/safe'
import { PASSKEY_SCALARS, SoftwarePasskey } from '../../../packages/scenarios/webauthn/index.ts'
import { recoveryModuleCode } from '../../../packages/scenarios/recovery-module/index.ts'
import { Operator, type OperatorConfig } from '../src/operator.ts'
import { decisionAsker } from '../src/recovery-attempt.ts'
import { neverLeft } from '../src/recovery-progress.ts'
import { RemotePeer } from '../src/remote-peer.ts'
import type { Relayer } from '../src/relayer.ts'
import { startServer } from '../src/server.ts'
import type { RecoveryWitnesses } from '../src/recovery-witnesses.ts'
import type { AccountState, StateStore } from '../src/state.ts'

export const SECRET = 'operator-secret-for-tests-only-0123456789'
const SIGNER = address('SafeWebAuthnSharedSigner', baseRegistry)
export const [passkey, fresh, second] = [PASSKEY_SCALARS.a1, PASSKEY_SCALARS.a2, `0x3f${PASSKEY_SCALARS.a2.slice(4)}` as const].map((k) => new SoftwarePasskey(k)) as [SoftwarePasskey, SoftwarePasskey, SoftwarePasskey]
export const K3 = recoveryPasskeyOwner(fresh.x, fresh.y).address
export const file = privateKeyToAccount('0x3b1f7c9e2d5a4f60c8e9b2a17d4c6e5f0a9b8c7d6e5f4a3b2c1d0e9f8a7b6c5d')
export const FILE = file.address as Address
export const other = privateKeyToAccount(`0x5a7e${'42'.repeat(30)}`)
export const words = (k: SoftwarePasskey) => ({ x: toHex(k.x, { size: 32 }), y: toHex(k.y, { size: 32 }) })
export const ctx: AccountContext = { accountKey: 'k', chainId: 8453, address: counterfactualAddress(accountSetup([SIGNER], 7n, webAuthnSigner(passkey.x, passkey.y))), owners: [SIGNER], saltNonce: '7', passkey: { credentialId: 'unit', ...words(passkey) } }
export const SPEC: RemoteSpec = { chainId: 143, policyId: liveWmonUsdcMonadV6.policyId, sessionKey: `0x${'11'.repeat(20)}`, validAfter: 1_790_000_000, validUntil: 1_821_536_000, capUsdc: '50000000' }
export const HOME = getAddress(ctx.address) as Address
export const REMOTE = getAddress(remoteSafe(remoteInput(ctx, SPEC, monadRegistry)).address) as Address
export const monadCtx: AccountContext = { ...ctx, accountKey: 'k@143', chainId: 143, address: REMOTE, remote: SPEC }
export const WEEK = 7 * 86_400
export const LONG = getAddress('0x9BacD92F4687Db306D7ded5d4513a51EA05df25b') as Address

const EXECUTION_SUCCESS = keccak256(stringToHex('ExecutionSuccess(bytes32,uint256)'))
const aggregateAbi = parseAbi(['struct Call3 { address target; bool allowFailure; bytes callData; }', 'struct Result { bool success; bytes returnData; }', 'function aggregate3(Call3[] calls) payable returns (Result[] returnData)'])
/** What the relayer sends, call by call. */
export const callsOf = (tx: { to: Address; data: Hex }): { target: Address; allowFailure: boolean; callData: Hex }[] =>
  isAddressEqual(tx.to, address('Multicall3', baseRegistry)) ? [...decodeFunctionData({ abi: aggregateAbi, data: tx.data }).args[0]] : [{ target: tx.to, allowFailure: false, callData: tx.data }]

/** What the module says of a finalize. */
const finalizedLog = (safe: Address, owners: readonly Address[], threshold: bigint, nonce: bigint) => ({
  address: RECOVERY_MODULE,
  topics: [...encodeEventTopics({ abi: socialRecoveryModuleAbi, eventName: 'RecoveryFinalized' }), pad(safe), keccak256(concat(owners.map((o) => pad(o))))],
  data: encodeAbiParameters([{ type: 'uint256' }, { type: 'uint256' }], [threshold, nonce]),
})

export type Net = ReturnType<typeof network>
/** One network with one Safe of the account. */
export function network(chainId: 8453 | 1 | 143, safe: Address) {
  const n = {
    chainId, safe, now: BigInt(Math.floor(Date.now() / 1000)), head: 1_000n, final: 990n, /** When the final block is from. */ finalAt: BigInt(Math.floor(Date.now() / 1000)), down: false, code: true, factory: true, money: 0n, noBalance: false, /** Those with no code there. */ bare: [] as Address[], modules: [RECOVERY_MODULE] as Address[],
    owners: [SIGNER] as Address[], guardians: [FILE] as Address[], threshold: 1n, nonce: 0n, /** Of the Safe itself; `nonce` is the module's. */ safeNonce: 0n, /** How many of its owners sign. */ needs: 1n, request: null as { newOwners: Address[]; executeAfter: bigint; newThreshold?: bigint } | null, /** The nonce the file signed its request with. */ signedFor: 0n,
    /** What becomes of a transaction: mined; nowhere, its answer lost; mined, its answer lost; refused before it leaves; still in the pool; mined after something else took its nonce; mined, and it did nothing. */
    sends: 'mined' as 'mined' | 'lost' | 'late' | 'refused' | 'pool' | 'reverted' | 'fails', simulates: true,
    sent: [] as Hex[], /** What each of them was. */ txs: [] as { to: Address; data: Hex }[], pool: new Set<Hex>(),
  }
  const receipts = new Map<Hex, { blockNumber: bigint }>()
  const events: { address: Address; eventName: string; args: object; blockNumber: bigint; blockHash: Hex; transactionHash: Hex; topics?: unknown[]; data?: Hex }[] = []
  /** Over which block each reorg was: the ones over it have another hash since. */
  const forks: bigint[] = []
  const hashOf = (b: bigint) => toHex((BigInt(forks.filter((over) => over < b).length) << 96n) + (BigInt(chainId) << 64n) + b, { size: 32 })
  const up = () => {
    if (n.down) throw new Error('HTTP 503')
  }
  type Held = Pick<typeof n, 'needs' | 'owners' | 'guardians' | 'threshold' | 'nonce' | 'request' | 'modules'>
  /** What the Safe held in every block under this one; from the last of them on, what `n` says. */
  const before: { under: bigint; held: Held }[] = []
  const heldAt = (hash?: Hex): Held => (hash && before.find((b) => (BigInt(hash) & ((1n << 64n) - 1n)) < b.under)?.held) || n
  /** `sees`: what this provider has that the chain does not. */
  const provider = (sees: () => Partial<Held> & { down?: boolean; final?: bigint; finalAt?: bigint } = () => ({})) => ({
    getBlock: async (a?: { blockTag?: string; blockNumber?: bigint }) => {
      up()
      if (sees().down) throw new Error('HTTP 503')
      const { final, finalAt } = { ...n, ...sees() }
      const number = a?.blockNumber ?? (a?.blockTag === 'finalized' ? final : n.head)
      return { number, hash: hashOf(number), timestamp: a?.blockTag === 'finalized' ? finalAt : n.now }
    },
    getBlockNumber: async () => n.head,
    getCode: async ({ address: a }: { address: Address }) => (up(), (isAddressEqual(a, safe) && !n.code) || n.bare.some((b) => isAddressEqual(a, b)) ? undefined : (recoveryModuleCode(a) ?? '0x6080')),
    getBalance: async () => (up(), n.noBalance ? Promise.reject(new Error('HTTP 503')) : n.money),
    getTransactionCount: async () => n.sent.length,
    getTransactionReceipt: async ({ hash }: { hash: Hex }) => receipts.get(hash) ?? Promise.reject(new TransactionReceiptNotFoundError({ hash })),
    getTransaction: async ({ hash }: { hash: Hex }) => (n.pool.has(hash) ? { hash } : Promise.reject(new TransactionNotFoundError({ hash }))),
    getLogs: async ({ fromBlock, toBlock }: { fromBlock: bigint; toBlock: bigint }) => (up(), events.filter((e) => e.blockNumber >= fromBlock && e.blockNumber <= toBlock)),
    call: async (tx: { to: Address; data: Hex }) => {
      up()
      const calls = callsOf(tx)
      if (!n.simulates || (ofOwner(calls) && !runs(calls))) throw new Error('execution reverted')
      if (!ofOwner(calls)) return { data: '0x' }
      const ran = encodeFunctionResult({ abi: safeAbi, functionName: 'execTransaction', result: true })
      return { data: calls.length === 1 ? ran : encodeFunctionResult({ abi: aggregateAbi, functionName: 'aggregate3', result: calls.map((_, i) => ({ success: i === calls.length - 1 || takes(calls), returnData: i === calls.length - 1 ? ran : ('0x' as const) })) }) }
    },
    readContract: async ({ address: of, functionName, args, blockHash }: { address: Address; functionName: string; args?: readonly unknown[]; blockHash?: Hex }) => {
      up()
      const h = { ...heldAt(blockHash), ...sees() }
      switch (functionName) {
        case 'getOwners': return h.owners
        case 'getThreshold': return h.needs
        case 'nonce': return isAddressEqual(of, safe) ? n.safeNonce : h.nonce
        case 'getModulesPaginated': return [h.modules, '0x0000000000000000000000000000000000000001']
        case 'getStorageAt': return pad('0x00', { size: 32 })
        case 'isModuleEnabled': return h.modules.includes(args![0] as Address)
        case 'getGuardians': return h.guardians
        case 'threshold': return h.threshold
        case 'balanceOf': return 0n
        case 'getRecoveryRequest': return h.request && isAddressEqual(of, RECOVERY_MODULE) ? { guardiansApprovalCount: 1n, newThreshold: 1n, ...h.request } : { guardiansApprovalCount: 0n, newThreshold: 0n, executeAfter: 0n, newOwners: [] }
        default: throw new Error(functionName)
      }
    },
  }) as unknown as PublicClient
  /** A transaction of the Safe, signed by an owner: the only ones here are a cancel, with the file's request before it or not. */
  const ofOwner = (calls: ReturnType<typeof callsOf>) => isAddressEqual(calls.at(-1)!.target, safe)
  const requestIn = (calls: ReturnType<typeof callsOf>) => calls.find((c) => isAddressEqual(c.target, RECOVERY_MODULE))
  /** The module cancels only what waits: also when the request before it did not run, if that one may fail. */
  const runs = (calls: ReturnType<typeof callsOf>) => {
    const request = requestIn(calls)
    return request ? takes(calls) || (request.allowFailure && !!n.request) : !!n.request
  }
  /** The module takes the request once, by its nonce. */
  const takes = (calls: ReturnType<typeof callsOf>) => {
    const request = requestIn(calls)
    if (!request) return false
    const { functionName, args } = decodeFunctionData({ abi: socialRecoveryModuleAbi, data: request.callData })
    return functionName === 'multiConfirmRecovery' && isAddressEqual(args[0], safe) && !n.request && n.guardians.some((g) => isAddressEqual(g, args[3][0]!.signer)) && n.signedFor === n.nonce
  }
  /** One block more, with what it changes. */
  const mine = (change: Partial<Held>) => {
    n.head += 1n
    const { needs, owners, guardians, threshold, nonce, request, modules } = n
    before.push({ under: n.head, held: { needs, owners, guardians, threshold, nonce, request, modules } })
    Object.assign(n, change)
  }
  /** An owner cancels the request that waits; the module says so. */
  const cancel = (tx: Hex = toHex((0xcan << 64n) + n.head, { size: 32 }), nonce = n.nonce) => {
    mine({ request: null, nonce })
    events.push({ address: RECOVERY_MODULE, eventName: 'RecoveryCanceled', args: { wallet: safe, nonce: nonce - 1n }, blockNumber: n.head, blockHash: hashOf(n.head), transactionHash: tx })
  }
  /** Somebody finalizes the one that waits, whoever it is; the module says so. */
  const finalize = (tx: Hex = toHex((0xf1n << 64n) + n.head, { size: 32 })) => {
    const { newOwners, newThreshold } = n.request!
    mine({ owners: [...newOwners], needs: newThreshold ?? 1n, request: null })
    const log = finalizedLog(safe, newOwners, newThreshold ?? 1n, n.nonce - 1n)
    events.push({ ...log, eventName: 'RecoveryFinalized', args: { wallet: safe, nonce: n.nonce - 1n }, blockNumber: n.head, blockHash: hashOf(n.head), transactionHash: tx })
    return log
  }
  const send = async (tx: { to: Address; data: Hex }, onSigned?: (hash: Hex, nonce: number) => void, _only?: { nonce: number }) => {
    if (n.sends === 'refused') throw new Error('no gas for it')
    const hash = toHex((BigInt(chainId) << 128n) + BigInt(n.sent.length), { size: 32 })
    onSigned?.(hash, n.sent.length)
    n.sent.push(tx.data)
    n.txs.push(tx)
    if (n.sends === 'pool') n.pool.add(hash)
    if (n.sends === 'lost' || n.sends === 'pool') throw new Error('the answer was lost')
    const calls = callsOf(tx)
    if (ofOwner(calls)) {
      const ok = n.sends !== 'reverted' && runs(calls)
      const [to, , data] = decodeFunctionData({ abi: safeAbi, data: calls.at(-1)!.callData }).args as unknown as readonly [Address, bigint, Hex]
      const logs = ok ? [{ address: safe, topics: [EXECUTION_SUCCESS, safeTxHashOf(safe, chainId, { to, value: 0n, data, operation: 0, nonce: n.safeNonce })], data: '0x' }] : []
      if (ok) {
        n.safeNonce += 1n
        cancel(hash, takes(calls) ? n.nonce + 1n : n.nonce)
      } else mine({})
      const receipt = { status: ok ? 'success' : 'reverted', transactionHash: hash, blockNumber: n.head, blockHash: hashOf(n.head), logs }
      receipts.set(hash, receipt)
      if (n.sends === 'late') throw new Error('the answer was lost')
      return { hash, receipt }
    }
    // One that waits with its time over is finalized by it; anything else it sends is a request.
    const done = n.request && n.request.executeAfter <= n.now && n.sends !== 'reverted' && n.sends !== 'fails' ? n.request : null
    const asks = done || n.sends === 'reverted' || n.sends === 'fails' ? undefined : decodeFunctionData({ abi: socialRecoveryModuleAbi, data: calls[0]!.callData })
    const [, newOwners, newThreshold] = (asks?.functionName === 'multiConfirmRecovery' ? asks.args : []) as readonly [Address?, Address[]?, bigint?]
    const log = done && finalize(hash)
    if (!done) mine(n.sends === 'fails' ? {} : { nonce: n.nonce + 1n, ...(newOwners ? { request: { newOwners, newThreshold: newThreshold!, executeAfter: n.now + BigInt(WEEK) } } : {}) })
    const receipt = { status: n.sends === 'reverted' || n.sends === 'fails' ? 'reverted' : 'success', transactionHash: hash, blockNumber: n.head, blockHash: hashOf(n.head), logs: log ? [log] : [] }
    receipts.set(hash, receipt)
    if (n.sends === 'late') throw new Error('the answer was lost')
    return { hash, receipt }
  }
  /** The blocks over that one go, with all that was in them, and others come: one more than there were, and nothing in them. */
  const reorg = (over: bigint) => {
    const i = before.findIndex((b) => b.under > over)
    if (i >= 0) Object.assign(n, before.splice(i)[0]!.held)
    events.splice(0, events.length, ...events.filter((e) => e.blockNumber <= over))
    for (const [hash, r] of receipts) if (r.blockNumber > over) receipts.delete(hash)
    forks.push(over)
    n.head += 1n
  }
  /** All that it is now, to go back to as often as wanted. What a block has is never changed in place. */
  const hold = () => {
    const [was, sent, txs, pool, lists, r] = [{ ...n }, [...n.sent], [...n.txs], [...n.pool], [before, events, forks].map((l) => [...l]), [...receipts]]
    return () => {
      Object.assign(n, was, { sent: [...sent], txs: [...txs], pool: new Set(pool) })
      for (const [i, list] of ([before, events, forks] as unknown[][]).entries()) list.splice(0, list.length, ...lists[i]!)
      receipts.clear()
      for (const [hash, x] of r) receipts.set(hash, x)
    }
  }
  /** Its latest block is final, and from after all that was done. */
  const settle = () => void Object.assign(n, { final: n.head, finalAt: [BigInt(Math.ceil(Date.now() / 1000)) + 1n, n.now].reduce((a, b) => (a > b ? a : b)) })
  return { n, client: provider(), provider, send, mine, cancel, finalize, settle, reorg, hold, receipts }
}

const servers: { stop: (now: boolean) => void }[] = []
export const stopServers = () => void servers.splice(0).forEach((s) => s.stop(true))

type Opts = { sibling?: boolean; monad?: boolean; every?: boolean; monadEvery?: boolean; /** Who confirms what is final, on every network; none is a lab. */ witnesses?: (net: 'base' | 'eth' | 'monad') => RecoveryWitnesses; /** A network that the operator of the other one does not read. */ unread?: 'base' | 'monad' }
/** What an operator reads and sends with on one network. */
type Port = { client: PublicClient; send: (tx: { to: Address; data: Hex }, onSigned?: (hash: Hex, nonce: number) => void, only?: { nonce: number }) => Promise<unknown>; relayer?: Address }

/** The two operators over three networks, made up or forked: the one of Base, which sends on Ethereum too, and the one of Monad. */
export function operators(nets: { base: Port; eth: Port; monad: Port }, home: AccountContext, there: AccountContext, o: Opts = {}) {
  const flags = { base: true, monad: true }
  const line = { down: false, /** Answers that never arrive, by the last part of their route. */ lost: new Set<string>(), /** A 200 with this instead of its answer, by the same. */ says: new Map<string, string>(), asked: [] as string[] }
  const operator = (net: Port, c: AccountContext, over: Partial<OperatorConfig>, on: () => boolean) => {
    const acc: AccountState = { accountKey: c.accountKey, ctx: c, trusted: true, active: false, grants: [], revoked: [], managedTokenIds: [], depositsAfter: '0', historyFromBlock: '0', epoch: 0, ops: [], seq: 0 }
    const state = { accounts: { [c.accountKey]: acc } as Record<string, AccountState> }
    const disk = { full: false, saves: 0, /** Fails from this save on. */ at: Infinity }
    const save = () => {
      disk.saves++
      if (disk.full || disk.saves >= disk.at) throw new Error('ENOSPC')
    }
    const relayer = { address: net.relayer ?? `0x${'7'.repeat(40)}`, send: (tx: { to: Address; data: Hex }, _a: unknown, _b: unknown, onSigned?: (hash: Hex, nonce: number) => void, only?: { nonce: number }) => net.send(tx, onSigned, only) } as unknown as Relayer
    const cfg = {
      chainId: c.chainId, registry: c.chainId === 143 ? monadRegistry : baseRegistry, ...(c.chainId === 143 ? { chainWrites: [143] } : {}), blockTimeMs: 200, live: true, rpcUrl: '', bundlerUrl: '', policy: POLICIES['conservador-live-v2']!, reviewMs: 1, waitBlockMs: 1, maxWaitBlocks: 1, recoveryWitnesses: o.witnesses?.(c.chainId === 143 ? 'monad' : 'base') ?? 'none',
      opsFlags: () => ({ guardian_recovery: on(), second_passkey_live: true, approve_any_passkey: true }), opsScopedFlags: () => ({ guardian_recovery: on() ? null : [], approve_any_passkey: null }), ...over,
    } as unknown as OperatorConfig
    return { op: new Operator(cfg, net.client, relayer, { state, save } as unknown as StateStore), acc, disk, state }
  }
  const serve = (op: Operator) => {
    const server = startServer(op, { secret: SECRET, hostname: '127.0.0.1', port: 0, rpcMetrics: { snapshot: () => ({}) } as never, gitSha: 'x', bootedAt: 0 })
    servers.push(server)
    return `http://127.0.0.1:${server.port}`
  }
  // Each reads the network of the other too, by itself (RC-30).
  const reader = (net: 'base' | 'monad') => (o.unread === net ? {} : { recoveryReaders: { [net === 'base' ? 8453 : 143]: { client: nets[net].client, witnesses: (net === 'monad' && o.witnesses?.('monad')) || ('none' as const) } } })
  const monad = operator(nets.monad, there, { recoversEverySafe: o.monadEvery ?? true, ...reader('base') }, () => flags.monad)
  const between = async (url: string, init: RequestInit) => {
    const route = url.split('/').at(-1)!
    line.asked.push(route)
    if (line.down) throw new Error('ECONNREFUSED')
    const res = await fetch(url, init)
    if (line.lost.has(route)) throw new Error('timeout')
    return line.says.has(route) ? new Response(line.says.get(route)) : res
  }
  const base = operator(nets.base, home, { recoversEverySafe: o.every ?? true, ...reader('monad'), remotePeers: { 143: new RemotePeer(143, serve(monad.op), SECRET, between) } }, () => flags.base)
  base.op.siblingBackup = {
    client: nets.eth.client, relayer: () => nets.eth.relayer ?? `0x${'8'.repeat(40)}`, witnesses: () => o.witnesses?.('eth') ?? 'none', send: nets.eth.send.bind(nets.eth),
    busy: async () => false, forget: () => {}, unsettled: async () => null, spendLost: async () => {}, sentFor: () => o.sibling ?? true,
  } as unknown as typeof base.op.siblingBackup
  if (o.monad ?? true) base.acc.remote = { chainId: 143, address: there.address as Hex, spec: SPEC, permissionIds: [] }
  const homeUrl = serve(base.op)
  const asker = decisionAsker(homeUrl, SECRET)
  /** The home's operator when that of Monad asks it: `says`, in place of what it would. */
  const homeDown = { it: false, asked: [] as string[], says: undefined as string | undefined }
  ;(monad.op.cfg as { askRecoveryDecision?: unknown }).askRecoveryDecision = async (attempt: string) => (homeDown.asked.push(attempt), homeDown.it ? Promise.reject(new Error('ECONNREFUSED')) : (homeDown.says ?? asker(attempt)))
  /** How each request is: `over` for one of an attempt that ended before it left. */
  const slots = (): (string | undefined)[] => [base.acc.guardianRecovery, base.acc.recoveryElsewhere?.[1]?.guardianRecovery, monad.acc.guardianRecovery].map((r) => (r && neverLeft(r) ? 'over' : r?.state))
  const locked = () => [base.op, monad.op].map((op, i) => {
    const release = op.ownerSetLock(i ? 'k@143' : 'k')
    release?.()
    return !release
  })
  return { baseOp: base, monadOp: monad, homeUrl, flags, line, homeDown, slots, locked, /** The accounts whose lock the test took. */ mine: new Set<string>() }
}
export type Operators = ReturnType<typeof operators>

export function world(o: Opts = {}) {
  const nets = { base: network(8453, HOME), eth: network(1, HOME), monad: network(143, REMOTE) }
  nets.eth.n.code = o.sibling ?? true
  // What it sends with is replaced by some tests.
  const w = operators({ base: { client: nets.base.client, send: (...a) => nets.base.send(...a) }, eth: { client: nets.eth.client, send: (...a) => nets.eth.send(...a) }, monad: { client: nets.monad.client, send: (...a) => nets.monad.send(...a) } }, ctx, monadCtx, o)
  // Its code hash is checked on the forks.
  for (const [op, chainId, net] of [[w.baseOp.op, 8453, nets.base], [w.baseOp.op, 1, nets.eth], [w.monadOp.op, 143, nets.monad]] as const) {
    const relay = (op as unknown as { recoveryRelayOf(c: number): { factoryHere: () => Promise<boolean> } }).recoveryRelayOf(chainId)
    relay.factoryHere = async () => (net.n.down ? Promise.reject(new Error('HTTP 503')) : net.n.factory)
  }
  return { ...nets, ...w, sent: () => [nets.base.n.sent.length, nets.eth.n.sent.length, nets.monad.n.sent.length] }
}
export type World = ReturnType<typeof world>

/** The attempts write what they do on their own: until what the last call left is done, however slow a node makes it. What the test holds itself is not waited for. */
export const quiet = async (w: Operators, most = 120_000) => {
  const held = () => [w.baseOp.op, w.monadOp.op].flatMap((op) => [...(op as unknown as { ownerSetHeld: Set<string> }).ownerSetHeld]).filter((k) => !w.mine.has(k))
  for (const until = performance.now() + most; held().length; await Bun.sleep(1)) if (performance.now() > until) throw new Error(`still at work after ${most} ms: ${held().join(', ')}`)
}
const LATER = { now: 0 }
const real = Date.now
/** Before the operators are made: they keep the clock they were given. */
export const ownClock = () => void ((LATER.now = 0), (Date.now = () => real() + LATER.now))
export const realClock = () => void (Date.now = real)
/** So much later, for both operators. */
export const after = (ms: number) => void (LATER.now += ms)
/**
 * What an operator of another test file says in this process: the ones that `boot` starts keep their watch of recovery modules at work
 * after their test, and with no network it fails some seconds later. No pass here runs that watch.
 */
const ELSEWHERE = /^\[alert\] recovery module \S+ of chain \d+ was not read: /
/** One pass of each operator, and what they said to ops. */
export const pass = async (w: Operators, ops: ('base' | 'monad')[] = ['base', 'monad']) => {
  const err = spyOn(console, 'error').mockImplementation(() => {})
  const log = spyOn(console, 'log').mockImplementation(() => {})
  try {
    for (const o of ops) await w[`${o}Op`].op.tickGuardianRecoveries()
    await quiet(w)
    return err.mock.calls.map((c) => c.map(String).join(' ')).filter((l) => l.includes('[alert]') && !ELSEWHERE.test(l))
  } finally {
    err.mockRestore()
    log.mockRestore()
  }
}

/** What was done until now is final on every network, and both operators look. */
export const goesFinal = async (w: World) => {
  for (const net of [w.base, w.eth, w.monad]) net.settle()
  await pass(w)
  return pass(w)
}

let ids = 0
/** What the browser sends: the file's text for `list` and one request for each of its targets. */
export async function asks(list: RecoveryTargets, over: { account?: Address; key?: typeof file; passkey?: SoftwarePasskey; owner?: Address; nonce?: string; text?: Partial<RecoveryTargets>; skip?: number; swap?: number; later?: number } = {}) {
  const key = over.key ?? file
  const pass = over.passkey ?? fresh
  const newOwner = over.owner ?? recoveryPasskeyOwner(pass.x, pass.y).address
  const said = { domain: 'app.mamoru.lol', account: over.account ?? HOME, guardian: key.address as Address, newOwner, nonce: over.nonce ?? `attempt-${String(++ids).padStart(12, '0')}`, issuedAt: new Date(Date.now()).toISOString() }
  const message = everyRecoveryMessage({ ...said, ...list, ...over.text })
  const requests = await Promise.all(
    list.targets
      .filter((t) => t.chainId !== over.skip)
      .map(async (t) => {
        const recoveryNonce = t.chainId === over.later ? String(BigInt(t.recoveryNonce) + 1n) : t.recoveryNonce
        const signature = await key.signTypedData(recoveryTypedData({ chainId: t.chainId, safe: t.safe, newOwners: [t.chainId === over.swap ? (other.address as Address) : newOwner], nonce: BigInt(recoveryNonce), module: t.module }))
        return { chainId: t.chainId, safe: t.safe, module: t.module, recoveryNonce, signature }
      }),
  )
  return { guardian: key.address, newPasskey: words(pass), proof: { message, signature: await key.signMessage({ message }) }, nonce: said.nonce, issuedAt: said.issuedAt, domain: said.domain, requests }
}

let alones = 0
/** What the browser sends for one Safe alone, once the file signed it. */
export async function asksAlone(a: AloneRecovery, passkeys: { x: Hex; y: Hex }[], over: { account?: Address; nonce?: string; request?: Partial<AloneRecovery>; key?: typeof file } = {}) {
  const key = over.key ?? file
  const said = { domain: 'app.mamoru.lol', account: over.account ?? HOME, guardian: key.address as Address, nonce: over.nonce ?? `alone-${String(++alones).padStart(14, '0')}`, issuedAt: new Date(Date.now()).toISOString() }
  const message = aloneRecoveryMessage({ ...said, ...a })
  const r = { ...a, ...over.request }
  const signature = await key.signTypedData(recoveryTypedData({ chainId: r.target.chainId, safe: r.target.safe, newOwners: r.owners, newThreshold: BigInt(r.threshold), nonce: BigInt(r.target.recoveryNonce), module: r.target.module }))
  const { account: _account, ...rest } = said
  return { ...rest, proof: { message, signature: await key.signMessage({ message }) }, ...a, signature: signature as Hex, passkeys }
}
export const quietly = async <T>(f: () => Promise<T>): Promise<T> => {
  const spies = [spyOn(console, 'error').mockImplementation(() => {}), spyOn(console, 'log').mockImplementation(() => {})]
  try {
    return await f()
  } finally {
    for (const s of spies) s.mockRestore()
  }
}
