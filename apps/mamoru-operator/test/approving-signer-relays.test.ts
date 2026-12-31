// otto/mamoru#613 (spec 018 RC-03 to RC-06): every owner operation, through the class that really sends it: the operator,
// GuardianRelay, BackupOwnerRelay and BridgeOut, over fake chains (owner-world.ts for Base, `ethereum` below). The chains
// accept any owner transaction they are asked about, so what refuses here is the check under test and nothing else.
import { describe, expect, test } from 'bun:test'
import { mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { decodeFunctionData, keccak256, slice, toHex, type Hex, type PublicClient, type TransactionReceipt } from 'viem'
import { privateKeyToAccount } from 'viem/accounts'
import type { AccountContext, Address, OwnerSignature } from '@mamoru/domain'
import { address, baseRegistry, ethereumRegistry, monadRegistry, safeAbi, type Registry } from '@mamoru/registry'
import { backupOwnerChallenge } from '@mamoru/account/backup-owner'
import { browserOwnerSignature, liveAccountFromContext } from '@mamoru/account/live'
import { v4CreateSetup, v4HomeSession, v4Remote, ownerStateOf } from '@mamoru/account/one-auth'
import { decodeContractSignature, passkeyOwner, SIGNER_FACTORY, SIGNER_FACTORY_CODEHASH, SIGNER_PROXY_CREATION_CODE, SIGNER_SINGLETON, signerFactoryAbi } from '@mamoru/account/passkey-owner'
import { remoteInput, remoteSafe } from '@mamoru/account/remote'
import { webAuthnSigner } from '@mamoru/account/safe'
import { allFlagsOff, liveWmonUsdcMonadV6, ONE_AUTH_V4_REMOTE, oneAuthV4Deployment } from '@mamoru/policy'
import { pinTestA1 } from '../../../packages/account/one-auth/pin-fixture.ts'
import { factorySpec } from '../../../packages/scenarios/monad/webauthn-factory.ts'
import { SoftwarePasskey } from '../../../packages/scenarios/webauthn/index.ts'
import { BACKUP_CONFIRM_POLL_MS } from '../src/backup-owner.ts'
import { ACROSS_SPOKE_POOL, BridgeOut, DAILY_BUDGET_WEI, LOST_NONCE_RETRY_MS, L1_USDC, MAX_GAS_PRICE_WEI, STOP_MOST_WEI, STOP_NEXT_MS, STOP_TURN_MS, STOPS_DAY_WEI, USEROP_VERIFY_GAS, type AccountAbstraction } from '../src/bridge-out.ts'
import { GUARDIAN_CHANGE_GAS } from '../src/guardian.ts'
import { SIGNED_KEPT } from '../src/relayer.ts'
import type { Operator, OperatorConfig } from '../src/operator.ts'
import { RpcRefused } from '../src/paymaster.ts'
import { answerAggregate3 } from './fake-multicall.ts'
import { ctx, odd as K2, passkey as K1, quiet, RELAYER, SAFE, sign, TO, world } from './owner-world.ts'

const SHARED = address('SafeWebAuthnSharedSigner', baseRegistry) as Address
const P2 = passkeyOwner(K2.x, K2.y).address
const K3 = new SoftwarePasskey(toHex(0x5a7e0003n, { size: 32 }))
const K4 = new SoftwarePasskey(toHex(0x5a7e0004n, { size: 32 }))
const FILE = privateKeyToAccount('0x8b3a350cf5c34c9194ca85829a2df0ec3153be0318b5e2d3348e872092edffba')
const WALLET = privateKeyToAccount('0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d')
/** Another way to sign, so what takes one away still leaves two. */
const SPARE = `0x${'5a'.repeat(20)}` as Address
const TRUE = `0x${'1'.padStart(64, '0')}` as Hex
const EXECUTION_SUCCESS = '0x442e715f626346e8c54381002da614f62bee8d27386535b2521ec8540898556e'
const key = (k: { x: bigint; y: bigint }) => ({ x: toHex(k.x, { size: 32 }), y: toHex(k.y, { size: 32 }) })
const named = (k: { x: bigint; y: bigint }): AccountContext => ({ ...ctx, approver: key(k) })
const flags = (any: boolean, second = false): Partial<OperatorConfig> => ({
  opsFlags: () => ({ ...allFlagsOff(), second_passkey_live: second }),
  opsScopedFlags: () => ({ approve_any_passkey: any ? ['k'] : [], guardian_recovery: ['k'] }),
})
const refusal = (p: Promise<unknown>) => p.then(() => null, (e: { status?: number; code?: string }) => ({ status: e.status, code: e.code }))
const NOT_OWNER = { status: 409, code: 'SIGNER_NOT_OWNER' }
const UNREAD = { status: 503, code: 'OWNER_CHECK_UNAVAILABLE' }
const NOT_FOUND = { status: 404, code: 'PREPARE_NOT_FOUND' }
const NOT_OFFERED = { status: 409, code: 'GUARDIAN_NOT_OFFERED' }
/** The signature of an execTransaction, and the owner it is from. */
const signatureOf = (data: Hex) => decodeFunctionData({ abi: safeAbi, data }).args![9] as Hex
const signerOf = (signature: Hex) => decodeContractSignature(signature).signer

/** The factory's runtime code, cut from its creation code with its one immutable (the singleton) in place. */
const factoryCode = (() => {
  const proxy = SIGNER_PROXY_CREATION_CODE.slice(2).toLowerCase()
  const init = factorySpec().input.slice(2 + 64).toLowerCase().replaceAll(proxy, 'P')
  const full = init.replaceAll(`7f${'0'.repeat(64)}`, `7f${'0'.repeat(24)}${SIGNER_SINGLETON.slice(2).toLowerCase()}`).replaceAll('P', proxy)
  const code = `0x${full.slice(270, full.length - 4556)}` as Hex
  if (keccak256(code) !== SIGNER_FACTORY_CODEHASH) throw new Error('not the factory runtime code')
  return code
})()

/** Ethereum: the account's Safe there with 150 USDC and 1 ETH, its owners, BridgeOut's relayer, bundler and paymaster. */
function ethereum(o: { owners?: Address[]; userOps?: boolean; dir?: string; relayer?: Address } = {}) {
  const dir = o.dir ?? mkdtempSync(join(tmpdir(), 'mamoru-approver-l1-'))
  const s = {
    owners: (o.owners ?? [P2, SHARED]) as Address[] | 'down',
    nonce: 0n,
    code: new Map<string, Hex>([[SIGNER_FACTORY.toLowerCase(), factoryCode]]),
    lag: new Map<string, number>(),
    createOk: true,
    createThrows: false,
    /** The simulation of a handleOps: it reverts, or Multicall3 answers that it failed inside. */
    opReverts: false as boolean | 'inside',
    /** The Safe refuses its execTransaction. */
    refuses: false,
    /** How many times more the bundler refuses a userOp in validation, and with what. */
    notValid: 0,
    refusal: { code: -32507, detail: '' },
    gasPrice: 1_000_000n,
    /** What the node says a send of the relayer takes. */
    takes: 90_000n,
    /** What the bundler answers an estimate (null: it gives none, like the operator's own); it refuses by throwing. */
    measure: null as ((signature: Hex) => Record<string, bigint>) | null,
    /** Runs once, as BridgeOut reads the head under its lock: a change behind the check of the submit. */
    behind: null as (() => void) | null,
    asked: [] as string[],
    sent: [] as { to: string; data: Hex; gas?: bigint }[],
    /** The nonce each had to have, if one. */
    only: [] as unknown[],
    ops: [] as { signature: Hex }[],
    estimated: [] as { signature: Hex }[],
    sims: [] as string[],
    /** Runs once, as the next simulation answers. */
    afterSim: null as (() => void) | null,
    order: [] as string[],
    /** The send, by its place, that leaves and whose wait for a receipt fails; `receipt`: what the node has for any transaction. */
    timesOut: 0,
    /** The node refuses a send before it is signed. */
    unsigned: false,
    receipt: null as TransactionReceipt | null,
    /** The nonce the relayer signs with; its place, unless said. */
    nonceOf: null as number | null,
    /** What the state of one block says, by its hash: a relayer's nonce, the account's in the EntryPoint, and the Safe's code. */
    count: (_hash: unknown, _from: string) => 1,
    /** How many the nodes have of the relayer, with those that wait. */
    pending: 99,
    opNonce: (_hash: unknown) => 0n,
    /** The one the next userOp is signed with. */
    opNow: 0n,
    codeAt: (_hash: unknown): Hex => '0x60',
  }
  const l1 = {
    getBalance: async () => 10n ** 18n,
    getGasPrice: async () => s.gasPrice,
    estimateFeesPerGas: async () => ({ maxFeePerGas: 1_000_000n, maxPriorityFeePerGas: 1_000_000n }),
    getBlockNumber: async () => {
      s.behind?.()
      s.behind = null
      return 100n
    },
    getBlock: async () => ({ number: 100n, hash: toHex(100n, { size: 32 }), timestamp: BigInt(Math.floor(Date.now() / 1000)) }),
    getTransactionCount: async (a: { address: string; blockHash?: Hex; requireCanonical?: boolean }) => (a.requireCanonical ? s.count(a.blockHash, a.address) : s.pending),
    estimateGas: async () => s.takes,
    getLogs: async () => [],
    getTransactionReceipt: async () => s.receipt ?? Promise.reject(new Error('none')),
    getCode: async ({ address: a, blockHash }: { address: string; blockHash?: Hex }) => {
      if (blockHash) return s.codeAt(blockHash)
      const at = a.toLowerCase()
      s.asked.push(`code:${at}`)
      const behind = s.lag.get(at) ?? 0
      if (behind > 0 && s.code.get(at) !== '0x') {
        s.lag.set(at, behind - 1)
        return '0x'
      }
      return s.code.get(at) ?? '0x60'
    },
    simulateContract: async () => ({ result: [3_000_000_000n, 0n, 0, 0n] }),
    readContract: async ({ functionName, address: at, blockHash }: { functionName: string; address: string; blockHash?: Hex }) => {
      if (functionName === 'getOwners') {
        s.asked.push('getOwners')
        if (s.owners === 'down') throw new Error('HTTP 503')
        return s.owners
      }
      if (functionName === 'getThreshold') return (s.asked.push('getThreshold'), 1n)
      if (functionName === 'balanceOf') return at.toLowerCase() === L1_USDC.toLowerCase() ? 150_000_000n : 0n
      if (functionName === 'nonce') return s.nonce
      if (functionName === 'getNonce') return blockHash ? s.opNonce(blockHash) : s.opNow
      if (functionName === 'latestRoundData') return [1n, 300_000_000_000n, 0n, BigInt(Math.floor(Date.now() / 1000)), 1n]
      if (functionName === 'getPermissionIDs') return []
      if (functionName === 'isPermissionEnabled') return true
      if (functionName === 'getModulesPaginated') return [[], '0x0000000000000000000000000000000000000001']
      if (functionName === 'getStorageAt') return `0x${'0'.repeat(64)}`
      throw new Error(functionName)
    },
    call: async ({ to, data }: { to: string; data: Hex }) => {
      if (to.toLowerCase() !== address('Multicall3', ethereumRegistry).toLowerCase()) {
        s.order.push('simulate')
        if (s.refuses) throw new Error('execution reverted: GS026')
        simulated()
        return { data: TRUE }
      }
      const targets: string[] = []
      const answer = answerAggregate3(data, (target) => {
        targets.push(target)
        if (s.opReverts === 'inside' && target.toLowerCase() === address('EntryPointV07', ethereumRegistry).toLowerCase()) throw new Error('execution reverted')
        return target.toLowerCase() === SAFE.toLowerCase() ? TRUE : '0x'
      })
      s.sims.push(targets.join('+'))
      s.order.push('simulate with the proxy')
      if (s.opReverts === true && targets.at(-1)!.toLowerCase() === address('EntryPointV07', ethereumRegistry).toLowerCase()) throw new Error('execution reverted: FailedOp(0, "AA24 signature error")')
      simulated()
      return { data: answer }
    },
  } as unknown as PublicClient
  const simulated = () => {
    const then = s.afterSim
    s.afterSim = null
    then?.()
  }
  const relayer = {
    address: o.relayer ?? RELAYER,
    send: async (tx: { to: Address; data: Hex }, onSent?: (h: Hex) => void, _?: unknown, onSigned?: (h: Hex, n: number) => void, only?: unknown) => {
      const create = tx.to.toLowerCase() === SIGNER_FACTORY.toLowerCase()
      s.order.push(create ? 'createSigner' : 'send')
      if (create && s.createThrows) throw new Error('nonce too low')
      if (s.unsigned) throw new Error('HTTP 503')
      s.sent.push(tx)
      s.only.push(only)
      const hash = toHex(s.sent.length, { size: 32 })
      onSigned?.(hash, s.nonceOf ?? s.sent.length)
      onSent?.(hash)
      if (s.timesOut === s.sent.length) throw new Error('timed out while waiting for the receipt')
      if (tx.to.toLowerCase() !== SAFE.toLowerCase() && !create) s.code.set(SAFE.toLowerCase(), '0x60')
      else if (create) {
        const call = decodeFunctionData({ abi: signerFactoryAbi, data: tx.data })
        if (s.createOk && call.functionName === 'createSigner') s.code.set(passkeyOwner(call.args[0], call.args[1]).address.toLowerCase(), '0x01')
      } else {
        const inner = decodeFunctionData({ abi: safeAbi, data: tx.data })
        const own = inner.functionName === 'execTransaction' && inner.args[0].toLowerCase() === SAFE.toLowerCase() && (inner.args[2] as Hex).length > 10 ? decodeFunctionData({ abi: safeAbi, data: inner.args[2] as Hex }) : null
        if (own?.functionName === 'addOwnerWithThreshold') s.owners = [own.args[0] as Address, ...(s.owners as Address[])]
        s.nonce++
      }
      const status = create && !s.createOk ? 'reverted' : 'success'
      return { hash, receipt: { status, gasUsed: 100_000n, effectiveGasPrice: 1_000_000n, blockNumber: 90n, logs: create ? [] : [{ address: SAFE, topics: [EXECUTION_SUCCESS, `0x${'0'.repeat(64)}`], data: '0x' }] } as unknown as TransactionReceipt }
    },
  }
  const fields = { paymaster: address('EntryPointV07', ethereumRegistry), paymasterVerificationGasLimit: 100_000n, paymasterPostOpGasLimit: 50_000n, paymasterData: '0x' as Hex }
  const aa = {
    bundler: {
      gasPrice: async () => null,
      estimate: async (op: { signature: Hex }) => (s.estimated.push(op), s.measure?.(slice(op.signature, 12)) ?? null),
      send: async (op: { signature: Hex }) => {
        s.ops.push(op)
        s.order.push('userOp')
        if (s.notValid > 0) {
          s.notValid--
          throw new RpcRefused('eth_sendUserOperation', s.refusal.code, s.refusal.detail)
        }
        throw new Error('the bundler stopped answering')
      },
      receipt: async () => (s.receipt ? { txHash: s.receipt.transactionHash } : null),
    },
    paymaster: { name: 'fake', quote: async () => ({ paymaster: fields.paymaster, token: L1_USDC, exchangeRate: 3_000_000_000n, postOpGas: 50_000n }), stub: async () => fields, data: async () => fields, check: () => {} },
  } as unknown as AccountAbstraction
  const quote = async () => {
    const now = Math.floor(Date.now() / 1000)
    // 0.1 USDC of fee, whatever is asked.
    return Response.json({ outputAmount: '149980866', totalRelayFee: { total: '19134' }, timestamp: String(now - 30), fillDeadline: String(now + 14_400), exclusiveRelayer: `0x${'0'.repeat(40)}`, exclusivityDeadline: 0, spokePoolAddress: ACROSS_SPOKE_POOL, estimatedFillTimeSec: 2, isAmountTooLow: false })
  }
  const fetcher = async (url: unknown) => {
    const amount = BigInt(new URL(String(url)).searchParams.get('amount')!)
    const q = (await (await quote()).json()) as Record<string, unknown>
    return Response.json({ ...q, outputAmount: (amount - 19_134n).toString() })
  }
  const bo = new BridgeOut(l1, relayer, dir, fetcher as never, Date.now, undefined, () => true, o.userOps ? aa : null)
  bo.sleep = async () => {}
  bo.siblingCapUsd = () => 1_000_000_000n
  bo.siblingInScope = () => true
  bo.siblingGuardians = async () => null
  return { bo, s, dir }
}

type W = ReturnType<typeof world>
type E = ReturnType<typeof ethereum>
/** Both chains, and the owners the Safe has on them before the row does anything. */
type Both = { w: W; e: E; owners: Address[] }
type ToSign = { prepareId: string; safeTxHash: Hex }
type Row = {
  name: string
  /** What the row needs on either chain before its prepare. */
  before?: (b: Both, c: AccountContext) => Promise<unknown> | void
  prepare: (b: Both, c: AccountContext) => Promise<ToSign>
  submit: (b: Both, c: AccountContext, sig: OwnerSignature) => Promise<unknown>
  /** The signature inside what was sent last. */
  signature: (b: Both) => Hex
  /** The chain its owners are read from, and whether planning it reads them for itself, flag or no flag. */
  on: 'base' | 'ethereum'
  plansOwners?: true
  userOps?: true
  second?: true
  /** Behind the three flags of a recovery (RC-50). */
  offered?: true
  /** The same approval can be sent again after a 503 of unread owners: the operator keeps its prepare, the others drop theirs. */
  resubmits?: true
}

const onBase = (b: Both) => signatureOf(b.w.sent.at(-1)!.data!)
const onEthereum = (b: Both) => signatureOf(b.e.s.sent.at(-1)!.data)
async function proof(k: typeof FILE, kind: 'recovery-file' | 'wallet') {
  const nonce = 'nonce-0000000613'
  const issuedAt = new Date().toISOString()
  const message = backupOwnerChallenge({ account: SAFE, backup: k.address, nonce, issuedAt })
  return { nonce, issuedAt, proof: { kind, address: k.address, message, signature: await k.signMessage({ message }) } }
}
const deep = (b: Both) => void (b.w.knobs.blockHead = 100_000n)
/** By a passkey the Safe has: the first one while it is there. */
const started = async (b: Both) => {
  const [c, k] = b.owners.includes(SHARED) ? [ctx, K1] : [named(K2), K2]
  return b.w.op.submit(c, 'activate', sign((await b.w.op.prepareActivate(c)) as ToSign & never, k))
}

const ROWS: Row[] = [
  { name: 'start', on: 'base', resubmits: true, prepare: ({ w }, c) => w.op.prepareActivate(c), submit: ({ w }, c, g) => w.op.submit(c, 'activate', g), signature: onBase },
  { name: 'stop', on: 'base', resubmits: true, before: started, prepare: ({ w }, c) => w.op.prepareStop(c), submit: ({ w }, c, g) => w.op.submit(c, 'stop', g), signature: onBase },
  { name: 'renew', on: 'base', resubmits: true, before: started, prepare: ({ w }, c) => w.op.prepareRenew(c), submit: ({ w }, c, g) => w.op.submit(c, 'renew', g), signature: onBase },
  { name: 'withdraw', on: 'base', resubmits: true, prepare: async ({ w }, c) => (await w.op.prepareTransfer(c, { to: TO, amountUsdc: '1000000' })).ownerTx, submit: ({ w }, c, g) => w.op.submit(c, 'transfer', g), signature: onBase },
  {
    name: 'set up the recovery file',
    on: 'base',
    offered: true,
    resubmits: true,
    plansOwners: true,
    before: ({ w }) => void (w.knobs.onExec = () => (w.knobs.module = { enabled: true, guardians: [FILE.address], request: null })),
    prepare: async ({ w }, c) => w.op.prepareGuardian(c, { guardian: FILE.address, ...(await proof(FILE, 'recovery-file')) } as never),
    submit: ({ w }, c, g) => w.op.submitGuardian(c, g),
    signature: onBase,
  },
  {
    name: 'remove the recovery file',
    on: 'base',
    resubmits: true,
    plansOwners: true,
    before: ({ w }) => {
      w.knobs.module = { enabled: true, guardians: [FILE.address], request: null }
      w.knobs.onExec = () => (w.knobs.module = { enabled: false, guardians: [], request: null })
    },
    prepare: ({ w }, c) => w.op.prepareGuardianRemove(c, { guardian: FILE.address }),
    submit: ({ w }, c, g) => w.op.submitGuardianRemove(c, g),
    signature: onBase,
  },
  {
    name: 'cancel a recovery',
    on: 'base',
    resubmits: true,
    plansOwners: true,
    second: true,
    before: ({ w }) => {
      const m = { enabled: true, guardians: [FILE.address] as Address[] }
      w.knobs.module = { ...m, request: { newOwners: [WALLET.address], executeAfter: 2_000_000_000n } }
      w.knobs.onExec = () => (w.knobs.module = { ...m, request: null })
    },
    prepare: ({ w }, c) => w.op.prepareCancelRecovery(c),
    submit: ({ w }, c, g) => w.op.submitCancelRecovery(c, g),
    signature: onBase,
  },
  {
    name: 'add a signer',
    on: 'base',
    plansOwners: true,
    before: (b) => (deep(b), void (b.w.knobs.onExec = () => (b.w.knobs.owners = [WALLET.address, ...b.owners]))),
    prepare: async ({ w }, c) => w.op.prepareBackupOwner(c, { backup: WALLET.address, ...(await proof(WALLET, 'wallet')) } as never),
    submit: ({ w }, c, g) => w.op.submitBackupOwner(c, { ...g, namedBackup: WALLET.address } as never),
    signature: onBase,
  },
  {
    name: 'remove a signer',
    on: 'base',
    plansOwners: true,
    before: (b) => {
      deep(b)
      b.w.knobs.owners = [WALLET.address, ...b.owners]
      b.w.knobs.onExec = () => (b.w.knobs.owners = [...b.owners])
    },
    prepare: ({ w }, c) => w.op.prepareBackupOwner(c, { remove: WALLET.address } as never),
    submit: ({ w }, c, g) => w.op.submitBackupOwner(c, { ...g, namedRemove: WALLET.address } as never),
    signature: onBase,
  },
  {
    name: 'add a signer on the Safe on Ethereum',
    on: 'ethereum',
    plansOwners: true,
    before: ({ w, owners }) => void (w.knobs.owners = [WALLET.address, ...owners]),
    prepare: async ({ w, owners }, c) => w.op.prepareBackupOwner(c, { chainId: 1, backup: WALLET.address, intendedOwners: [WALLET.address, ...owners], ...(await proof(WALLET, 'wallet')) } as never),
    submit: ({ w }, c, g) => w.op.submitBackupOwner(c, { ...g, chainId: 1, namedBackup: WALLET.address } as never),
    signature: onEthereum,
  },
  { name: 'move from Ethereum, Mamoru paying', on: 'ethereum', prepare: ({ e }, c) => e.bo.prepare(c), submit: ({ e }, c, g) => e.bo.submit(c, g), signature: onEthereum },
  // The userOp's signature is after its validity window: two uint48.
  { name: 'move from Ethereum, paid in USDC', on: 'ethereum', userOps: true, prepare: ({ e }, c) => e.bo.prepare(c), submit: ({ e }, c, g) => e.bo.submit(c, g), signature: ({ e }) => slice(e.s.ops.at(-1)!.signature, 12) },
  { name: 'convert ETH on Ethereum', on: 'ethereum', prepare: ({ e }, c) => e.bo.prepareConvert(c), submit: ({ e }, c, g) => e.bo.submitConvert(c, g), signature: onEthereum },
  { name: 'enable Mamoru on Ethereum', on: 'ethereum', prepare: ({ e }, c) => e.bo.prepareSibling(c), submit: ({ e }, c, g) => e.bo.submitSibling(c, g), signature: onEthereum },
]

/** One row over fresh chains whose Safe has `owners`, up to its prepare by `c`. */
async function prepared(r: Row, c: AccountContext, cfg = flags(true, r.second || r.offered), owners: Address[] = [P2, SHARED]) {
  const w = world(5_000_000n, cfg)
  w.chain.deployed = true
  w.knobs.owners = [...owners]
  w.knobs.module = { enabled: false, guardians: [], request: null }
  const e = ethereum({ userOps: r.userOps, owners: [...owners] })
  e.bo.approverOf = (x) => w.op.approverOf(x)
  e.bo.homeOwnersNow = (x) => w.op.homeOwnersNow(x)
  if (r.name.includes('on the Safe on Ethereum')) w.op.siblingBackup = e.bo.backupPort()
  const b = { w, e, owners }
  w.op.account(ctx)
  await quiet(async () => r.before?.(b, c))
  w.sent.length = 0
  w.knobs.asked.length = 0
  e.s.asked.length = 0
  const t = await quiet(() => r.prepare(b, c))
  return { ...b, t: t.out }
}
const sends = ({ w, e }: Both) => w.sent.length + e.s.sent.length + e.s.ops.length
const setOwners = (r: Row, { w, e }: Both, owners: Address[] | 'down') => (r.on === 'base' ? (w.knobs.owners = owners) : (e.s.owners = owners))
const ownersOf = (r: Row, { w, e }: Both) => (r.on === 'base' ? (w.knobs.owners as Address[]) : (e.s.owners as Address[]))

/** The V4 stack pinned on Ethereum for the sibling's row. */
async function pinned<T>(f: () => Promise<T>): Promise<T> {
  const unpin = pinTestA1(ethereumRegistry)
  try {
    return await f()
  } finally {
    unpin()
  }
}

describe('RC-06: every owner operation is sent with the signature of the passkey that approved it', () => {
  for (const r of ROWS) {
    test(`${r.name}: by the first passkey, by the second one`, () =>
      pinned(async () => {
        for (const [c, k, owner] of [[ctx, K1, SHARED], [named(K1), K1, SHARED], [named(K2), K2, P2]] as const) {
          const b = await prepared(r, c)
          // How each one ends after its send is its own suite's subject (this Ethereum has no swap or bridge behind it).
          await quiet(() => refusal(r.submit(b, c, sign(b.t as never, k))))
          // A start sends the Safe its gas first.
          expect(sends(b)).toBe(r.name === 'start' ? 2 : 1)
          expect(signerOf(r.signature(b))).toBe(owner)
        }
      }))

    test(`${r.name}: a passkey removed since the prepare, and one that never was an owner, send nothing`, () =>
      pinned(async () => {
        const removed = await prepared(r, named(K2))
        setOwners(r, removed, ownersOf(r, removed).filter((o) => o !== P2))
        expect((await quiet(() => refusal(r.submit(removed, named(K2), sign(removed.t as never, K2))))).out).toEqual(NOT_OWNER)
        expect(sends(removed)).toBe(0)
        const theirs = await prepared(r, ctx)
        expect((await quiet(() => refusal(r.submit(theirs, named(K4), sign(theirs.t as never, K4))))).out).toEqual(NOT_OWNER)
        expect(sends(theirs)).toBe(0)
        expect(await refusal(prepared(r, named(K4)))).toEqual(NOT_OWNER)
      }))

    test(`${r.name}: both flags off: no owner, proxy or factory is read, and the bytes are the ones of before`, () =>
      pinned(async () => {
        // A set-up is not offered then: its bytes are the ones of an operator that has no switch.
        const b = await prepared(r, named(K2), r.offered ? {} : flags(false))
        const asked = r.on === 'base' ? b.w.knobs.asked : b.e.s.asked
        const g = sign(b.t as never, K1)
        let seen: string[] | null = null
        const first = () => (seen ??= [...asked])
        const push = b.w.sent.push.bind(b.w.sent)
        b.w.sent.push = (...x) => (first(), push(...x))
        const push1 = b.e.s.sent.push.bind(b.e.s.sent)
        b.e.s.sent.push = (...x) => (first(), push1(...x))
        await quiet(() => refusal(r.submit(b, named(K2), g)))
        first()
        expect(r.signature(b).toLowerCase()).toBe(browserOwnerSignature(g, b.t.safeTxHash).toLowerCase() as Hex)
        const read = seen!
        for (const a of [SIGNER_FACTORY, P2, passkeyOwner(K1.x, K1.y).address]) expect(read).not.toContain(`code:${a.toLowerCase()}`)
        // A relay plans from the Safe's owners and threshold, read together: no read of the owners alone.
        expect(read.filter((x) => x === 'getOwners')).toHaveLength(r.plansOwners ? read.filter((x) => x === 'getThreshold').length : 0)
      }))

    test(`${r.name}: the owners cannot be read: nobody approves, the first passkey neither; once they can, ${r.resubmits ? 'the same approval goes' : 'that approval is gone and a new one goes'}`, () =>
      pinned(async () => {
        for (const [c, k, owner] of [[ctx, K1, SHARED], [named(K2), K2, P2]] as const) {
          const b = await prepared(r, c)
          const owners = ownersOf(r, b)
          const submit = async (t: ToSign) => (await quiet(() => refusal(r.submit(b, c, sign(t as never, k))))).out
          setOwners(r, b, 'down')
          expect(await submit(b.t)).toMatchObject({ status: 503 })
          expect(sends(b)).toBe(0)
          setOwners(r, b, owners)
          if (!r.resubmits) {
            expect(await submit(b.t)).toEqual({ status: 404, code: 'PREPARE_NOT_FOUND' })
            expect(sends(b)).toBe(0)
          }
          await submit(r.resubmits ? b.t : await r.prepare(b, c))
          expect(sends(b)).toBeGreaterThan(0)
          expect(signerOf(r.signature(b))).toBe(owner)
        }
      }))

    test(`${r.name}: the first passkey gone from the Safe: the second one approves, its proxy there or still to be created; the first one does not`, () =>
      pinned(async () => {
        const owners = [P2, SPARE]
        const there = await prepared(r, named(K2), undefined, owners)
        await go(r, there)
        expect(signerOf(r.signature(there))).toBe(P2)
        expect(targets(there)).not.toContain(SIGNER_FACTORY)
        const none = await uncreated(r, undefined, owners)
        await go(r, none)
        expect(targets(none)[0]).toBe(SIGNER_FACTORY)
        expect(targets(none).at(-1)).toBe(r.userOps ? ('userOp' as never) : SAFE)
        expect(signerOf(r.signature(none))).toBe(P2)
        expect(await refusal(prepared(r, ctx, undefined, owners))).toEqual(NOT_OWNER)
        const theirs = await prepared(r, named(K2), undefined, owners)
        expect((await quiet(() => refusal(r.submit(theirs, ctx, sign(theirs.t as never, K1))))).out).toEqual(NOT_OWNER)
        expect(sends(theirs)).toBe(0)
      }))
  }
})

const code = (r: Row, { w, e }: Both) => (r.on === 'base' ? w.knobs.code : e.s.code)
const lag = (r: Row, { w, e }: Both) => (r.on === 'base' ? w.knobs.lag : e.s.lag)
const targets = ({ w, e }: Both) => [...w.sent, ...e.s.sent].map((x) => x.to).concat(e.s.ops.map(() => 'userOp' as never))
/** The second passkey's proxy has no code yet, and the factory is there to create it. */
async function uncreated(r: Row, cfg?: Partial<OperatorConfig>, owners?: Address[]) {
  const w = await prepared({ ...r, before: async (b, c) => (await r.before?.(b, c), code(r, b).set(P2.toLowerCase(), '0x'), void code(r, b).set(SIGNER_FACTORY.toLowerCase(), factoryCode)) }, named(K2), cfg, owners)
  return w
}
const go = (r: Row, b: Both & { t: ToSign }) => quiet(() => refusal(r.submit(b, named(K2), sign(b.t as never, K2)))).then((x) => x.out)

describe('RC-05: a passkey whose proxy is not on the chain yet', () => {
  for (const r of ROWS) {
    test(`${r.name}: created once, waited for on a node that is behind, then sent`, () =>
      pinned(async () => {
        const b = await uncreated(r)
        // The receipt is in, and the node that is asked answers from three blocks before it.
        lag(r, b).set(P2.toLowerCase(), 3)
        await go(r, b)
        const sent = targets(b)
        expect(sent.filter((x) => x === SIGNER_FACTORY)).toHaveLength(1)
        expect(sent[0]).toBe(SIGNER_FACTORY)
        expect(sent.at(-1)).toBe(r.userOps ? ('userOp' as never) : SAFE)
        expect(signerOf(r.signature(b))).toBe(P2)
        expect(lag(r, b).get(P2.toLowerCase())).toBe(0)
      }))

    test(`${r.name}: one that cannot be created, or is never seen, ends it there`, () =>
      pinned(async () => {
        const reverts = await uncreated(r)
        reverts.w.knobs.createOk = reverts.e.s.createOk = false
        const refused = await go(r, reverts)
        // The operator answers with the op it recorded; the relays and BridgeOut with the refusal itself.
        if (refused) expect(refused).toEqual({ status: 502, code: 'SIGNER_CREATE_FAILED' })
        else expect(reverts.w.state.accounts.k!.ops.at(-1)).toMatchObject({ state: 'failed', code: 'SIGNER_CREATE_FAILED' })
        expect(targets(reverts)).toEqual([SIGNER_FACTORY])
        const unseen = await uncreated(r)
        lag(r, unseen).set(P2.toLowerCase(), 1_000)
        const waited = await go(r, unseen)
        if (waited) expect(waited).toEqual({ status: 503, code: 'OWNER_CHECK_UNAVAILABLE' })
        else expect(unseen.w.state.accounts.k!.ops.at(-1)).toMatchObject({ state: 'failed', code: 'OWNER_CHECK_UNAVAILABLE' })
        expect(targets(unseen)).toEqual([SIGNER_FACTORY])
        // Nothing of the account is left as if it had started.
        expect(unseen.w.state.accounts.k!.guardian).toBeUndefined()
        expect(unseen.w.state.accounts.k!.backupInFlight).toBeUndefined()
      }), 60_000)
  }
})

const row = (name: string) => ROWS.find((r) => r.name === name)!

test('RC-06: no operator source builds or checks an owner signature for the first passkey alone', () => {
  const src = join(import.meta.dir, '../src')
  const direct = readdirSync(src, { recursive: true, encoding: 'utf8' })
    .filter((f) => f.endsWith('.ts'))
    .filter((f) => /\b(browserOwnerSignature|verifyOwnerSignature|browserPasskeyOwnerSignature|verifyPasskeyOwnerSignature)\b/.test(readFileSync(join(src, f), 'utf8')))
  expect(direct).toEqual([])
})

describe('RC-04: what is checked right before the send, by itself', () => {
  const nothing = async (r: Row, b: Both & { t: ToSign }) => {
    const out = await go(r, b)
    expect(sends(b)).toBe(0)
    return out ?? { code: b.w.state.accounts.k!.ops.at(-1)!.code }
  }

  test('the operator: owners, factory or their answer change once its preflight has passed', async () => {
    for (const r of [row('withdraw'), row('stop'), row('start')]) {
      const gone = await prepared(r, named(K2))
      gone.w.knobs.afterSim = () => (gone.w.knobs.owners = [SHARED])
      expect(await nothing(r, gone)).toEqual({ code: 'SIGNER_NOT_OWNER' })
      const factory = await uncreated(r)
      factory.w.knobs.afterSim = () => factory.w.knobs.code.set(SIGNER_FACTORY.toLowerCase(), '0x')
      expect(await nothing(r, factory)).toEqual({ code: 'SIGNER_FACTORY_MISSING' })
      const unread = await prepared(r, named(K2))
      unread.w.knobs.afterSim = () => (unread.w.knobs.owners = 'down')
      expect(await nothing(r, unread)).toEqual({ code: 'OWNER_CHECK_UNAVAILABLE' })
      // The proxy had code when the gas was reserved: an answer that it has none now is a node behind, never a reason to pay.
      const behind = await prepared(r, named(K2))
      behind.w.knobs.code.set(SIGNER_FACTORY.toLowerCase(), factoryCode)
      behind.w.knobs.afterSim = () => behind.w.knobs.code.set(P2.toLowerCase(), '0x')
      expect(await nothing(r, behind)).toEqual({ code: 'OWNER_CHECK_UNAVAILABLE' })
    }
  })

  test('the operator reserves what creating the proxy may cost before it sends anything', async () => {
    const reserved = async (b: Both & { t: ToSign }) => {
      let wei: bigint | null = null
      const push = b.w.sent.push.bind(b.w.sent)
      b.w.sent.push = (...x) => ((wei ??= BigInt(b.w.state.accounts.k!.sponsored!.at(-1)!.wei)), push(...x))
      await go(row('withdraw'), b)
      return wei!
    }
    const without = await reserved(await prepared(row('withdraw'), named(K2)))
    const b = await uncreated(row('withdraw'))
    expect((await reserved(b)) - without).toBeGreaterThanOrEqual(250_000n * b.w.knobs.gasPrice)
  })

  test('a move paid in USDC asks again under its lock: owners, factory, and the flag', async () => {
    const r = row('move from Ethereum, paid in USDC')
    const gone = await prepared(r, named(K2))
    gone.e.s.behind = () => (gone.e.s.owners = [SHARED])
    expect(await nothing(r, gone)).toEqual(NOT_OWNER)
    const factory = await uncreated(r)
    factory.e.s.behind = () => factory.e.s.code.set(SIGNER_FACTORY.toLowerCase(), '0x')
    expect(await nothing(r, factory)).toEqual({ status: 409, code: 'SIGNER_FACTORY_MISSING' })
    const off = await prepared(r, named(K2))
    off.e.s.behind = () => (off.e.bo.approverOf = () => undefined)
    expect(await nothing(r, off)).toEqual(NOT_OWNER)
  })

  test('a move paid in USDC with the proxy still to be created: the signed userOp is simulated with it first, and a refusal costs nothing', async () => {
    const r = row('move from Ethereum, paid in USDC')
    const b = await uncreated(r)
    await go(r, b)
    expect(b.e.s.order).toEqual(['simulate with the proxy', 'createSigner', 'userOp'])
    expect(b.e.s.sims).toEqual([`${SIGNER_FACTORY}+${address('EntryPointV07', ethereumRegistry)}`])
    // Its gas was measured on a signature check that runs: the proxy has no code to run one.
    expect(signerOf(slice(b.e.s.estimated[0]!.signature, 12))).toBe(SHARED)
    const there = await prepared(r, named(K2))
    expect(signerOf(slice(there.e.s.estimated[0]!.signature, 12))).toBe(P2)
    const refused = await uncreated(r)
    refused.e.s.opReverts = true
    expect(await nothing(r, refused)).toEqual({ status: 409, code: 'BRIDGE_SIMULATION' })
  })

  test("a bundler whose node does not show a proxy created just now: asked again for a while, with the same userOp; not for a proxy that was there, nor for another refusal", async () => {
    const r = row('move from Ethereum, paid in USDC')
    const sent = async (b: Both & { t: ToSign }, refuses: number, detail = 'AA24 signature error') => {
      b.e.s.notValid = refuses
      b.e.s.refusal = { code: -32507, detail }
      await go(r, b)
      expect(new Set(b.e.s.ops.map((o) => (o as { signature: Hex }).signature)).size).toBe(1)
      return b.e.s.ops.length
    }
    expect(await sent(await uncreated(r), 2)).toBe(3)
    // Never more than the bound, and one that says it has it already is not asked again.
    expect(await sent(await uncreated(r), 100)).toBe(5)
    expect(await sent(await uncreated(r), 100, 'AA25 invalid account nonce')).toBe(1)
    expect(await sent(await prepared(r, named(K2)), 100)).toBe(1)
  })

  test('a move paid in USDC whose handleOps fails inside a simulation that answers: refused, nothing paid', async () => {
    const r = row('move from Ethereum, paid in USDC')
    const b = await uncreated(r)
    b.e.s.opReverts = 'inside'
    expect(await nothing(r, b)).toEqual({ status: 409, code: 'BRIDGE_SIMULATION' })
  })

  test('a bundler that estimates: asked with an owner the Safe has, or not asked and the fixed limits kept', async () => {
    const r = row('move from Ethereum, paid in USDC')
    const measured = { verificationGasLimit: 400_000n, callGasLimit: 900_000n, preVerificationGas: 90_000n }
    /** Like an outside bundler: it runs the account's validation, which refuses anyone who is not an owner of the Safe or has no code. */
    const limits = async (owners: Address[], made: boolean) => {
      const before = (b: Both) => {
        b.e.s.measure = (signature) => {
          const who = signerOf(signature)
          if (!(b.e.s.owners as Address[]).includes(who) || (who === P2 && !made)) throw new Error('AA23 reverted')
          return measured
        }
      }
      const b = made ? await prepared({ ...r, before }, named(K2), undefined, owners) : await uncreated({ ...r, before }, undefined, owners)
      const op = (b.e.bo as unknown as { prepared: Map<string, { userOp: { op: { verificationGasLimit: bigint; callGasLimit: bigint } } }> }).prepared.get(b.t.prepareId)!.userOp.op
      await go(r, b)
      expect(signerOf(r.signature(b))).toBe(P2)
      return { verify: op.verificationGasLimit, asked: b.e.s.estimated.map((x) => signerOf(slice(x.signature, 12))) }
    }
    expect(await limits([P2, SHARED], true)).toEqual({ verify: 480_000n, asked: [P2] })
    expect(await limits([P2], true)).toEqual({ verify: 480_000n, asked: [P2] })
    expect(await limits([P2, SHARED], false)).toEqual({ verify: 480_000n, asked: [SHARED] })
    // The shared signer is nobody on this Safe: an estimate with it would refuse the move.
    expect(await limits([P2], false)).toEqual({ verify: USEROP_VERIFY_GAS, asked: [] })
  })

  test('the Safe changed while the proxy was created: asked once more, and nothing of the owner is recorded or sent', async () => {
    const REFUSED: Record<string, { status: number; code: string }> = {
      guardian: { status: 400, code: 'GUARDIAN_SIMULATION_FAILED' },
      backup: { status: 400, code: 'BACKUP_SIMULATION_FAILED' },
      bridge: { status: 409, code: 'BRIDGE_SIMULATION' },
    }
    const rows = [['set up the recovery file', 'guardian'], ['remove the recovery file', 'guardian'], ['cancel a recovery', 'guardian'], ['add a signer', 'backup'], ['remove a signer', 'backup'], ['add a signer on the Safe on Ethereum', 'backup'], ['move from Ethereum, Mamoru paying', 'bridge'], ['convert ETH on Ethereum', 'bridge']] as const
    for (const [name, kind] of rows) {
      const r = row(name)
      const b = await uncreated(r)
      const wait = lag(r, b)
      // Two looks for the proxy's code later, the Safe takes nothing from anyone.
      wait.set(P2.toLowerCase(), 2)
      const get = wait.get.bind(wait)
      wait.get = (k) => {
        const left = get(k)
        if (sends(b) && left === 1) b.w.knobs.call = ((b.e.s.refuses = true), 'revert')
        return left
      }
      expect({ name, ...(await go(r, b)) }).toEqual({ name, ...REFUSED[kind]! })
      expect(targets(b)).toEqual([SIGNER_FACTORY])
      const acc = b.w.state.accounts.k!
      expect([acc.guardian, acc.backupInFlight, acc.siblingBackupInFlight]).toEqual([undefined, undefined, undefined])
    }
  })

  test('a recovery that starts while the proxy is created ends a set-up and a removal there', async () => {
    for (const name of ['set up the recovery file', 'remove the recovery file']) {
      const r = row(name)
      const b = await uncreated(r)
      const wait = lag(r, b)
      wait.set(P2.toLowerCase(), 2)
      const get = wait.get.bind(wait)
      wait.get = (k) => {
        const left = get(k)
        if (sends(b) && left === 1) b.w.knobs.module = { ...b.w.knobs.module, request: { executeAfter: 2_000_000_000n, newOwners: [SHARED] } } as never
        return left
      }
      const said = (await quiet(() => r.submit(b, named(K2), sign(b.t as never, K2)).then(() => null, (e: Error & { code?: string }) => e))).out
      expect([name, said?.code, said?.message]).toEqual([name, 'RECOVERY_PENDING', 'a recovery is waiting on this account: cancel it first. This was not sent, and the approval is used up: approve again'])
      expect(targets(b)).toEqual([SIGNER_FACTORY])
      // The proxy was paid for, so the approval is spent.
      expect(await go(r, b)).toEqual(NOT_FOUND)
    }
  })

  test('one of the three /ops flags turned off while the proxy is created ends a set-up there, with nothing recorded; turned off before, it leaves the approval as it was', async () => {
    const r = row('set up the recovery file')
    for (const flag of ['guardian_recovery', 'approve_any_passkey', 'second_passkey_live'] as const) {
      const off = new Set<string>()
      const list = (f: string) => (off.has(f) ? [] : ['k'])
      const cfg = {
        opsFlags: () => ({ ...allFlagsOff(), second_passkey_live: !off.has('second_passkey_live') }),
        opsScopedFlags: () => ({ approve_any_passkey: list('approve_any_passkey'), guardian_recovery: list('guardian_recovery') }),
      }
      const b = await uncreated(r, cfg)
      const send = () => quiet(() => r.submit(b, named(K2), sign(b.t as never, K2)).then(() => null, (e: Error & { code?: string }) => [e.code, e.message])).then((x) => x.out)
      const said = 'recovery cannot be set up for this account now'
      off.add(flag)
      // Without approve_any_passkey the second passkey is nobody here before the switch is looked at.
      const none = flag === 'approve_any_passkey' ? ['BAD_SIGNATURE', 'the passkey signature does not match this account and transaction'] : ['GUARDIAN_NOT_OFFERED', said]
      expect([flag, await send(), targets(b)]).toEqual([flag, none, []])
      off.clear()
      const wait = lag(r, b)
      wait.set(P2.toLowerCase(), 2)
      const get = wait.get.bind(wait)
      wait.get = (k) => {
        const left = get(k)
        if (sends(b) && left === 1) off.add(flag)
        return left
      }
      expect([flag, await send(), targets(b), b.w.state.accounts.k!.guardian]).toEqual([flag, ['GUARDIAN_NOT_OFFERED', `${said}. This was not sent, and the approval is used up: approve again`], [SIGNER_FACTORY], undefined])
      expect(await go(r, b)).toEqual(NOT_FOUND)
    }
  })

  test('with the three flags off a removal and a cancel still go', async () => {
    for (const name of ['remove the recovery file', 'cancel a recovery']) {
      const r = row(name)
      const b = await prepared(r, ctx, { opsFlags: () => allFlagsOff(), opsScopedFlags: () => ({ approve_any_passkey: [], guardian_recovery: [] }) })
      // How it ends is its own suite's subject: here, that it left, with the first passkey's signature.
      await quiet(() => refusal(r.submit(b, ctx, sign(b.t as never, K1))))
      expect([name, targets(b), signerOf(r.signature(b))]).toEqual([name, [SAFE], SHARED])
    }
  })

  test('a signer added on Ethereum: what stops the proxy before it is sent is said as it is', async () => {
    const r = row('add a signer on the Safe on Ethereum')
    const dear = await uncreated(r)
    dear.e.s.gasPrice = MAX_GAS_PRICE_WEI + 1n
    expect(await nothing(r, dear)).toEqual({ status: 503, code: 'BRIDGE_GAS_HIGH' })
    const broken = await uncreated(r)
    broken.e.s.createThrows = true
    expect(await nothing(r, broken)).toEqual({ status: 502, code: 'SIGNER_CREATE_FAILED' })
  })

  test('a move whose proxy fails to be sent is a refusal with a code, and leaves no move behind', async () => {
    for (const r of ROWS.filter((x) => x.name.startsWith('move') || x.name.startsWith('convert'))) {
      const b = await uncreated(r)
      b.e.s.createThrows = true
      expect(await go(r, b)).toEqual({ status: 502, code: 'SIGNER_CREATE_FAILED' })
      expect(sends(b)).toBe(0)
      // The account is free: the next one starts from the beginning and goes through.
      b.e.s.createThrows = false
      const again = { ...b, t: await r.prepare(b, named(K2)) }
      await go(r, again)
      expect(signerOf(r.signature(again))).toBe(P2)
    }
  })

  test('the relays ask their gates before the proxy is paid for', async () => {
    const setup = row('set up the recovery file')
    const g = await uncreated(setup)
    g.w.knobs.afterSim = () => (g.w.op.siblingStarted = () => true)
    expect(await nothing(setup, g)).toEqual({ status: 409, code: 'GUARDIAN_NOT_OFFERED_REMOTE' })
    expect(g.w.state.accounts.k!.guardian).toBeUndefined()
    const follow = row('add a signer on the Safe on Ethereum')
    const f = await uncreated(follow)
    f.e.s.afterSim = () => (f.w.knobs.owners = [P2, SHARED])
    expect(await nothing(follow, f)).toMatchObject({ status: 409 })
  })
})

describe('RC-06: the first passkey is not removed yet, whoever approves', () => {
  const r: Row = {
    ...row('remove a signer'),
    before: (b) => {
      deep(b)
      b.w.knobs.owners = [WALLET.address, P2, SHARED]
      b.w.knobs.onExec = () => (b.w.knobs.owners = [WALLET.address, P2])
    },
    prepare: ({ w }, c) => w.op.prepareBackupOwner(c, { remove: SHARED } as never),
    submit: ({ w }, c, g) => w.op.submitBackupOwner(c, { ...g, namedRemove: SHARED } as never),
  }
  const SELF = { status: 409, code: 'SIGNER_REMOVE_SELF' }

  const FIRST = { status: 409, code: 'SIGNER_FIRST_PASSKEY' }
  /** A removal of it already held, as an operator from before this rule would have left one: the relay itself allows it. */
  const held = async (b: Both, by: AccountContext) => {
    const { live } = b.w.op.account(by, { readOnly: true })
    const relay = (b.w.op as unknown as { backupOwnerRelay(): { prepare(a: unknown, body: unknown): Promise<ToSign> } }).backupOwnerRelay()
    return { ...b, t: await relay.prepare({ accountKey: by.accountKey, safe: live.safe, role: 'home', webauthn: live.webauthn, approver: live.approver }, { remove: SHARED }) }
  }

  test('refused at the prepare and at the submit, for the second one and for itself, with a Safe on another network or without', async () => {
    const monad = { chainId: 143, address: TO, spec: { chainId: 143, policyId: liveWmonUsdcMonadV6.policyId }, ready: true } as never
    for (const other of ['none', 'Monad', 'Ethereum']) {
      const b = await prepared(row('remove a signer'), named(K2))
      b.w.knobs.owners = [WALLET.address, P2, SHARED]
      if (other === 'Monad') b.w.state.accounts.k!.remote = monad
      if (other === 'Ethereum') {
        b.w.op.siblingBackup = b.e.bo.backupPort()
        b.e.s.owners = [WALLET.address, P2, SHARED]
      }
      for (const by of [ctx, named(K1), named(K2)]) expect([other, await refusal(r.prepare(b, by))]).toEqual([other, FIRST])
      const h = await held(b, named(K2))
      expect([other, (await quiet(() => refusal(r.submit(h, named(K2), sign(h.t as never, K2))))).out]).toEqual([other, FIRST])
      expect(sends(b)).toBe(0)
      // Any other signer is removed as before.
      expect((await b.w.op.prepareBackupOwner(named(K2), { remove: WALLET.address } as never)).backup).toBe(WALLET.address)
    }
  })

  test('the flag off: refused by the relay, as before; and the second one never removes itself', async () => {
    expect(await refusal(prepared(r, named(K2), flags(false)))).toEqual(SELF)
    const b = await prepared(row('remove a signer'), named(K2))
    expect(await refusal(b.w.op.prepareBackupOwner(named(K2), { remove: P2 } as never))).toEqual(SELF)
  })

  test('gone from the home outside Mamoru: it approves nothing there, and the second one does', async () => {
    const b = await prepared(row('withdraw'), named(K2), undefined, [WALLET.address, P2])
    expect(await refusal(row('withdraw').prepare(b, ctx))).toEqual(NOT_OWNER)
    await quiet(() => row('withdraw').submit(b, named(K2), sign(b.t as never, K2)))
    expect(signerOf(onBase(b))).toBe(P2)
  })
})

// A Safe not deployed yet starts with the owners the account was created with. After a recovery that is the lost passkey.
describe('RC-40, RC-41: a home that changed its owners, and no Safe on Ethereum yet', () => {
  const P1 = passkeyOwner(K1.x, K1.y).address
  const P3 = passkeyOwner(K3.x, K3.y).address
  const THERE = ['move from Ethereum, Mamoru paying', 'move from Ethereum, paid in USDC', 'convert ETH on Ethereum', 'enable Mamoru on Ethereum'].map(row)
  const UNDEPLOYED = '0x' as Hex
  /** `r` before its prepare: the home has `home`, the Safe on Ethereum has no code. */
  const on = (r: Row, home: Address[] | 'down', cfg = flags(true)) => {
    const w = world(5_000_000n, cfg)
    w.chain.deployed = true
    w.knobs.owners = home
    const e = ethereum({ userOps: r.userOps, owners: [SHARED] })
    e.s.code.set(SAFE.toLowerCase(), UNDEPLOYED)
    e.bo.approverOf = (x) => w.op.approverOf(x)
    e.bo.homeOwnersNow = (x) => w.op.homeOwnersNow(x)
    e.bo.siblingHomeOwners = (x) => w.op.homeOwnersOnChain(x)
    w.op.account(ctx)
    return { w, e, owners: [SHARED] } as Both
  }

  /** Where BridgeOut keeps that prepare. */
  const kept = (b: Both, t: ToSign) => Object.values(b.e.bo as unknown as Record<string, unknown>).filter((x): x is Map<string, { expires: number }> => x instanceof Map && x.has(t.prepareId))

  test('RCS-65: nobody approves there: not the lost passkey, not the new one, whose proxy is no owner of that Safe', async () => {
    await pinned(async () => {
      for (const r of THERE) {
        for (const by of [ctx, named(K1), named(K3)]) {
          const b = on(r, [P3])
          expect([r.name, (await quiet(() => refusal(r.prepare(b, by)))).out]).toEqual([r.name, NOT_OWNER])
          expect(sends(b)).toBe(0)
        }
      }
    })
  })

  test('a recovery that ends between the prepare and the submit: what the lost passkey signed is not sent', async () => {
    await pinned(async () => {
      for (const r of THERE) {
        const b = on(r, [SHARED])
        const t = (await quiet(() => r.prepare(b, ctx))).out
        b.w.knobs.owners = [P3]
        expect([r.name, (await quiet(() => refusal(r.submit(b, ctx, sign(t as never, K1))))).out]).toEqual([r.name, NOT_OWNER])
        expect(sends(b)).toBe(0)
      }
    })
  })

  test('the home not read: refused to try again, never taken for unchanged', async () => {
    await pinned(async () => {
      for (const r of THERE) expect([r.name, (await quiet(() => refusal(r.prepare(on(r, 'down'), ctx)))).out]).toEqual([r.name, UNREAD])
    })
  })

  test('the home not read as the approval is sent: it is kept, and the same signature goes once the home answers', async () => {
    await pinned(async () => {
      for (const r of THERE) {
        for (const any of [true, false]) {
          const b = on(r, [SHARED], flags(any))
          const t = (await quiet(() => r.prepare(b, ctx))).out
          const submit = async () => (await quiet(() => refusal(r.submit(b, ctx, sign(t as never, K1))))).out
          b.w.knobs.owners = 'down'
          for (let i = 0; i < 2; i++) expect([r.name, any, await submit(), sends(b)]).toEqual([r.name, any, UNREAD, 0])
          b.w.knobs.owners = [SHARED]
          await submit()
          expect([r.name, any, sends(b) > 0]).toEqual([r.name, any, true])
          // Once: it is spent now.
          expect([r.name, any, await submit()]).toEqual([r.name, any, NOT_FOUND])
        }
      }
    })
  })

  test('any other answer spends it: refused by the home, expired, or sent twice at once', async () => {
    await pinned(async () => {
      for (const r of THERE) {
        const b = on(r, [SHARED])
        const submit = async (t: ToSign) => (await quiet(() => refusal(r.submit(b, ctx, sign(t as never, K1))))).out
        const refused = (await quiet(() => r.prepare(b, ctx))).out
        b.w.knobs.owners = [P3]
        expect([r.name, await submit(refused)]).toEqual([r.name, NOT_OWNER])
        b.w.knobs.owners = [SHARED]
        expect([r.name, await submit(refused)]).toEqual([r.name, NOT_FOUND])
        // Two at once, both waiting for the home: one of them has it.
        const twice = (await quiet(() => r.prepare(b, ctx))).out
        const answers = await quiet(() => Promise.all([0, 1].map(() => refusal(r.submit(b, ctx, sign(twice as never, K1))))))
        expect([r.name, answers.out.filter((x) => x?.code === 'PREPARE_NOT_FOUND').length]).toEqual([r.name, 1])
        const late = on(r, [SHARED])
        const old = (await quiet(() => r.prepare(late, ctx))).out
        kept(late, old)[0]!.get(old.prepareId)!.expires = 1
        const expired = async () => (await quiet(() => refusal(r.submit(late, ctx, sign(old as never, K1))))).out
        expect([r.name, await expired(), await expired(), sends(late)]).toEqual([r.name, { status: 410, code: 'PREPARE_EXPIRED' }, NOT_FOUND, 0])
      }
    })
  })

  test('the first answer of the home counts: one that is behind it, asked right after, does not bring the owner back', async () => {
    await pinned(async () => {
      for (const r of THERE) {
        for (const any of [true, false]) {
          const b = on(r, [SHARED], flags(any))
          const t = (await quiet(() => r.prepare(b, ctx))).out
          const homes: Address[][] = [[P3]]
          b.e.bo.homeOwnersNow = async () => homes.shift() ?? [SHARED]
          const submit = async () => (await quiet(() => refusal(r.submit(b, ctx, sign(t as never, K1))))).out
          expect([r.name, any, await submit(), sends(b)]).toEqual([r.name, any, NOT_OWNER, 0])
          expect([r.name, any, await submit(), sends(b)]).toEqual([r.name, any, NOT_FOUND, 0])
        }
      }
    })
  })

  test('another account that names the prepare is told it is not known, and does not spend it', async () => {
    await pinned(async () => {
      for (const r of THERE) {
        const b = on(r, [SHARED])
        const t = (await quiet(() => r.prepare(b, ctx))).out
        const by = async (c: typeof ctx) => (await quiet(() => refusal(r.submit(b, c, sign(t as never, K1))))).out
        expect([r.name, await by({ ...ctx, accountKey: 'another' }), sends(b), kept(b, t).length]).toEqual([r.name, NOT_FOUND, 0, 1])
        await by(ctx)
        expect([r.name, sends(b) > 0]).toEqual([r.name, true])
      }
    })
  })

  // A recovery ends for the whole account only when a final block of Ethereum shows no Safe there (spec 018 RC-31), and says so
  // of all that was sent there for it: what is not mined yet can still create that Safe.
  /** What BridgeOut answers of one final block, by its hash. */
  const asks = (e: E, account = ctx.accountKey) => (hash: bigint, timestamp = BigInt(Math.floor(Date.now() / 1000))) => e.bo.backupPort().unsettled(account, SAFE as Address, { hash: toHex(hash, { size: 32 }), timestamp })
  /** The next move of the account from Ethereum: prepared, signed, sent, and its wait for a receipt over at the `timesOut`-th send. */
  const moved = async (r: Row, b: Both, timesOut: number) => {
    const t = (await quiet(() => r.prepare(b, ctx))).out
    b.e.s.timesOut = timesOut
    await quiet(() => refusal(r.submit(b, ctx, sign(t as never, K1))))
  }

  test('a move that was sent and is not known to be mined stays busy whatever is forgotten, and no final block answers for it until its nonce is spent there', async () => {
    await pinned(async () => {
      // The Safe is created first, and then does what was signed. A creation nobody saw mined is written as a move that failed
      // and is not busy, and it can still give the account a Safe there: only the nonce says so.
      for (const r of THERE.filter((x) => !x.userOps)) {
        for (const nonce of [1, 2]) {
          const b = on(r, [SHARED])
          const { s } = b.e
          const port = b.e.bo.backupPort()
          const at = asks(b.e)
          // Prepared and not sent: nothing to wait for.
          await quiet(() => r.prepare(b, ctx))
          expect([r.name, await at(100n), port.sentFor(ctx.accountKey)]).toEqual([r.name, null, false])
          await moved(r, b, nonce)
          expect([r.name, s.sent.length, port.sentFor(ctx.accountKey), port.sentFor('another')]).toEqual([r.name, nonce, true, false])
          // Two blocks of one height: it is in one of them. Only the state of the block that is asked about counts.
          s.count = (hash) => (hash === toHex(95n, { size: 32 }) ? nonce + 1 : nonce)
          for (let i = 0; i < 2; i++) {
            if (nonce === 2) expect([r.name, i, await port.busy(ctx.accountKey)]).toEqual([r.name, i, true])
            expect([r.name, nonce, i, await at(1n << 200n)]).toEqual([r.name, nonce, i, expect.stringContaining(`nonce ${nonce} of the relayer`)])
            expect([r.name, nonce, i, await at(95n), await asks(b.e, 'another')(1n)]).toEqual([r.name, nonce, i, null, null])
            port.forget(ctx.accountKey)
          }
          // It lands, and is seen to: free again.
          if (nonce === 2 && r.name === 'convert ETH on Ethereum') {
            const topic = (a: string) => `0x${a.slice(2).toLowerCase().padStart(64, '0')}`
            s.receipt = { status: 'success', transactionHash: toHex(2n, { size: 32 }), blockNumber: 95n, blockHash: toHex(95n, { size: 32 }), logs: [{ address: L1_USDC, topics: [keccak256(toHex('Transfer(address,address,uint256)')), topic(RELAYER), topic(SAFE)], data: toHex(10n ** 12n, { size: 32 }) }] } as unknown as TransactionReceipt
            await quiet(() => (b.e.bo as unknown as { convertStatus: (k: string) => Promise<unknown> }).convertStatus(ctx.accountKey))
            expect(await port.busy(ctx.accountKey)).toBe(false)
          }
        }
      }
    })
  })

  test('a nonce the network lost is spent by the relayer sending itself nothing, at that nonce and no other: where the node asked has none waiting there, from the day\'s budget, and never one of another key', async () => {
    await pinned(async () => {
      const r = row('convert ETH on Ethereum')
      const b = on(r, [SHARED])
      const { s, bo } = b.e
      const file = join(b.e.dir, 'bridge-out.json')
      const disk = () => JSON.parse(readFileSync(file, 'utf8'))
      const spend = async (e: E = b.e, account = ctx.accountKey) => {
        const before = e.s.sent.length
        const said = await quiet(() => refusal(e.bo.backupPort().spendLost(account)))
        return [said.out, e.s.sent.slice(before)]
      }
      const itself = { to: RELAYER, data: '0x' as Hex, gas: 21_000n }
      s.pending = 41
      expect(await spend()).toEqual([null, []])
      s.nonceOf = 41
      await moved(r, b, 1)
      // A node has it, waiting or mined.
      s.pending = 42
      expect(await spend()).toEqual([null, []])
      // The node has none. It is of no account, and changes nothing of what was sent for this one. The relayer is told which nonce,
      // and what it may take the place of: what this process signed at it for the account, and its own tries since.
      const { onEthereum, spent } = disk()
      s.pending = 41
      const hash = (n: number) => toHex(n, { size: 32 })
      for (const hashes of [[hash(1)], [hash(1), hash(2)]]) {
        expect(await spend()).toEqual([null, [itself]])
        expect(s.only.at(-1)).toEqual({ nonce: 41, beside: hashes, lost: true })
      }
      expect(disk().onEthereum).toEqual(onEthereum)
      expect(BigInt(disk().spent.wei)).toBeGreaterThan(BigInt(spent.wei))
      // Another process remembers none of it, and says so.
      const later = ethereum({ dir: b.e.dir })
      Object.assign(later.s, { pending: 41, nonceOf: 41 })
      expect([await spend(later), later.s.only]).toEqual([[null, [itself]], [{ nonce: 41, beside: [], lost: true }]])
      // One more of the account, at a later nonce: what was signed at the earlier one is not beside it.
      Object.assign(b.e.s, { nonceOf: 44 })
      await moved(r, b, 3)
      s.pending = 44
      expect([await spend(), s.only.at(-1)]).toEqual([[null, [itself]], { nonce: 44, beside: [hash(4)], lost: true }])
      expect(await spend(b.e, 'another account')).toEqual([null, []])
      // What is remembered to send in the place of has an end: the same transaction once, a day of tries, and the last accounts that signed.
      type Memory = { signedFor: Map<string, { nonce: number; hashes: Hex[] }>; lostTried: Map<string, number>; noteSigned: (k: string, nonce: number, hash: Hex) => void }
      const memory = b.e.bo as unknown as Memory
      for (let i = 0; i < 40; i++) memory.noteSigned('k', 7, hash(100 + (i >> 1)))
      expect(memory.signedFor.get('k')).toEqual({ nonce: 7, hashes: Array.from({ length: 20 }, (_, i) => hash(100 + i)) })
      for (let i = 0; i < 40; i++) memory.noteSigned('k', 7, hash(200 + i))
      expect(memory.signedFor.get('k')!.hashes).toEqual(Array.from({ length: 24 }, (_, i) => hash(216 + i)))
      memory.signedFor.clear()
      for (const k of [ctx.accountKey, 'again', ...Array.from({ length: SIGNED_KEPT - 2 }, (_, i) => `other ${i}`), 'again', 'last', 'and one more']) memory.noteSigned(k, 44, hash(1))
      expect([memory.signedFor.size, memory.signedFor.has(ctx.accountKey), memory.signedFor.has('again')]).toEqual([SIGNED_KEPT, false, true])
      // Once its nonce is spent in a final block, nothing of the account is.
      for (const [spent, kept] of [[44, true], [45, false]] as const) {
        memory.noteSigned(ctx.accountKey, 44, hash(5))
        memory.lostTried.set(ctx.accountKey, 1)
        s.count = () => spent
        await asks(b.e)(95n)
        expect([spent, memory.signedFor.has(ctx.accountKey), memory.lostTried.has(ctx.accountKey)]).toEqual([spent, kept, kept])
      }
      // Signed since at a later one, which is not spent.
      memory.noteSigned(ctx.accountKey, 50, hash(6))
      await asks(b.e)(95n)
      expect(memory.signedFor.get(ctx.accountKey)).toEqual({ nonce: 50, hashes: [hash(6)] })
      memory.signedFor.clear()
      memory.lostTried.clear()
      // Not while another send is under way, which may be signing that nonce: the next pass asks again.
      let free = () => {}
      const until = new Promise<void>((done) => (free = done))
      const held = (bo as unknown as { exclusive: (f: () => Promise<void>) => Promise<void> }).exclusive(() => until)
      expect(await spend()).toEqual([expect.objectContaining({ code: 'BRIDGE_BUSY' }), []])
      free()
      await held
      const other = ethereum({ dir: b.e.dir, relayer: '0x5a7e00000000000000000000000000000000beef' as Address })
      other.s.pending = 0
      expect(await spend(other)).toEqual([null, []])
      // The day's budget is spent: refused, and nothing leaves.
      const poor = ethereum({ dir: b.e.dir })
      poor.s.pending = 41
      ;(poor.bo as unknown as { spend: (wei: bigint) => void }).spend(10n ** 18n)
      expect(await spend(poor)).toEqual([expect.anything(), []])
    })
  })

  test('a send that failed before it was signed costs the day nothing; one that was signed keeps its bound until its receipt is known', async () => {
    await pinned(async () => {
      const wei = (e: E) => BigInt((JSON.parse(readFileSync(join(e.dir, 'bridge-out.json'), 'utf8')) as { spent?: { wei: string } }).spent?.wei ?? 0)
      for (const r of THERE.filter((x) => !x.userOps)) {
        const b = on(r, [SHARED])
        await moved(r, b, 1)
        const before = wei(b.e)
        expect([r.name, before > 0n]).toEqual([r.name, true])
        const again = on(r, [SHARED])
        again.e.s.unsigned = true
        await moved(r, again, 0)
        expect([r.name, again.e.s.sent, wei(again.e)]).toEqual([r.name, [], 0n])
      }
      // It failed after midnight: the bound was the day before's, and the new day is not given what it never spent.
      const r = row('convert ETH on Ethereum')
      const b = on(r, [SHARED])
      let now = Date.now()
      Object.assign(b.e.bo, { now: () => now })
      Object.defineProperty(b.e.s, 'unsigned', { get: () => ((now += 24 * 60 * 60_000), true) })
      Object.assign(b.e.s, { nonceOf: 41, pending: 41 })
      ;(b.e.bo as unknown as { onEthereum: (k: string, next: () => object) => void }).onEthereum(ctx.accountKey, () => ({ sent: { [RELAYER]: 41 } }))
      await quiet(() => refusal(b.e.bo.backupPort().spendLost(ctx.accountKey)))
      expect(b.e.s.sent).toEqual([])
      expect(wei(b.e)).toBeGreaterThan(0n)
      // Mined after midnight: the same. What it did not spend of its bound was the day before's.
      const mined = on(r, [SHARED])
      Object.assign(mined.e.bo, { now: () => now })
      Object.assign(mined.e.s, { nonceOf: 41, pending: 41 })
      const day = mined.e.bo as unknown as { onEthereum: (k: string, next: () => object) => void; spend: (wei: bigint) => void; relayer: { send: (...a: unknown[]) => Promise<unknown> } }
      day.onEthereum(ctx.accountKey, () => ({ sent: { [RELAYER]: 41 } }))
      const { send } = day.relayer
      day.relayer.send = async (...a) => {
        const sent = await send(...a)
        now += 24 * 60 * 60_000
        day.spend(10n ** 15n)
        return sent
      }
      expect((await quiet(() => refusal(mined.e.bo.backupPort().spendLost(ctx.accountKey)))).out).toBeNull()
      expect([mined.e.s.sent.length, wei(mined.e)]).toEqual([1, 10n ** 15n])
    })
  })

  test('a try to spend a lost nonce that failed: the next one of the same account an hour later, whether it was signed or not', async () => {
    await pinned(async () => {
      const r = row('convert ETH on Ethereum')
      for (const how of [{ unsigned: true }, { timesOut: 2 }]) {
        const b = on(r, [SHARED])
        const { s, bo, dir } = b.e
        const wei = () => BigInt(JSON.parse(readFileSync(join(dir, 'bridge-out.json'), 'utf8')).spent.wei)
        let now = Date.now()
        Object.assign(bo, { now: () => now })
        const tries = async () => {
          const n = s.order.length
          await quiet(() => refusal(bo.backupPort().spendLost(ctx.accountKey)))
          return s.order.length - n
        }
        s.nonceOf = 41
        await moved(r, b, 1)
        const before = wei()
        Object.assign(s, { pending: 41, ...how })
        expect([how, await tries(), await tries(), await tries()]).toEqual([how, 1, 0, 0])
        expect([how, wei() > before]).toEqual([how, !('unsigned' in how)])
        now += LOST_NONCE_RETRY_MS - 1
        expect([how, await tries()]).toEqual([how, 0])
        now += 1
        Object.assign(s, { unsigned: false, timesOut: 0 })
        // One that went through is followed at once by the next, while a lower one than the lost is still open.
        expect([how, await tries(), await tries()]).toEqual([how, 1, 1])
      }
    })
  })

  test('the highest nonce each relayer signed for the account counts: a later one that is lower, a restart or another key takes none away', async () => {
    await pinned(async () => {
      const r = row('convert ETH on Ethereum')
      const OTHER = '0x5a7e00000000000000000000000000000000beef' as Address
      const b = on(r, [SHARED])
      const waits = (nonce: number, from: Address) => expect.stringContaining(`nonce ${nonce} of the relayer ${from}`)
      // The nonces spent in the state of each block: those under what each relayer has there.
      const spent = (e: E, of: Record<string, number>) => {
        e.s.count = (_, from) => of[from]!
        return asks(e)(95n)
      }
      // The creation signed with 41 is lost; the nodes are back at 40, where the next one is signed, mined and reverted.
      b.e.s.nonceOf = 41
      await moved(r, b, 1)
      b.e.s.nonceOf = 40
      await moved(r, b, 2)
      expect(b.e.s.sent).toHaveLength(2)
      expect([await spent(b.e, { [RELAYER]: 41 }), await spent(b.e, { [RELAYER]: 42 })]).toEqual([waits(41, RELAYER), null])
      // The same journal, read again by the next process, which has another key: what the first one signed is still on its way.
      const next = { ...b, e: ethereum({ owners: [SHARED], dir: b.e.dir, relayer: OTHER }) }
      next.e.bo.homeOwnersNow = async () => [SHARED]
      next.e.s.code.set(SAFE.toLowerCase(), '0x')
      expect([await spent(next.e, { [RELAYER]: 41, [OTHER]: 9 }), await spent(next.e, { [RELAYER]: 42, [OTHER]: 0 })]).toEqual([waits(41, RELAYER), null])
      next.e.s.nonceOf = 7
      await moved(r, next, 1)
      for (const e of [next.e, ethereum({ dir: b.e.dir })]) {
        expect([await spent(e, { [RELAYER]: 41, [OTHER]: 8 }), await spent(e, { [RELAYER]: 42, [OTHER]: 7 }), await spent(e, { [RELAYER]: 42, [OTHER]: 8 })]).toEqual([waits(41, RELAYER), waits(7, OTHER), null])
      }
    })
  })

  test('a userOp of the account is on its way until its nonce is spent in a final block or its time is over, whatever a bundle says', async () => {
    await pinned(async () => {
      const r = THERE.find((x) => x.userOps)!
      const b = on(r, [SHARED])
      const { s } = b.e
      const port = b.e.bo.backupPort()
      // The bundler has it and does not answer.
      s.opNow = 5n
      await moved(r, b, 0)
      port.forget(ctx.accountKey)
      expect(await port.busy(ctx.accountKey)).toBe(true)
      const waits = expect.stringContaining('the userOp 0x')
      expect(await asks(b.e)(89n)).toEqual(waits)
      // Its bundle is mined without it: reverted, or with another one. It says nothing of this one, final or not.
      for (const status of ['reverted', 'success']) {
        s.receipt = { status, transactionHash: toHex(7n, { size: 32 }), blockNumber: 90n, blockHash: toHex(90n, { size: 32 }), logs: [] } as unknown as TransactionReceipt
        await quiet(() => b.e.bo.tick())
        expect([status, await asks(b.e)(90n)]).toEqual([status, waits])
      }
      // Its nonce is spent in one of two blocks of a height, by whatever bundle; the route and the process are gone.
      for (const e of [b.e, ethereum({ dir: b.e.dir, userOps: true })]) {
        e.s.opNonce = (hash) => (hash === toHex(92n, { size: 32 }) ? 6n : 5n)
        expect([await asks(e)(92n), await asks(e)(1n << 200n)]).toEqual([null, waits])
        // Never mined: once a final block is after its time it never will be.
        const now = BigInt(Math.floor(Date.now() / 1000))
        expect([await asks(e)(93n, now + 540n), await asks(e)(93n, now + 660n)]).toEqual([waits, null])
      }
      // Given up, and the next one is signed with a nonce before it, of a node behind: the higher one can still be mined.
      const { routes } = (b.e.bo as unknown as { journal: { routes: Record<string, { state: string }> } }).journal
      routes[ctx.accountKey]!.state = 'failed'
      s.opNow = 4n
      await moved(r, b, 0)
      expect(s.ops).toHaveLength(2)
      const spent = async (n: bigint) => ((s.opNonce = () => n), asks(b.e)(94n))
      expect([await spent(5n), await spent(6n)]).toEqual([waits, null])
      // Each is said by its own hash, whichever is left: the first by its nonce, or the second by its time.
      const file = join(b.e.dir, 'bridge-out.json')
      const [first, second] = JSON.parse(readFileSync(file, 'utf8')).onEthereum[ctx.accountKey].userOps as { hash: Hex; nonce: string; until: number }[]
      expect([first!.nonce, second!.nonce, first!.hash === second!.hash]).toEqual(['5', '4', false])
      expect([await spent(4n), await spent(5n)]).toEqual([expect.stringContaining(first!.hash), expect.stringContaining(first!.hash)])
      const journal = JSON.parse(readFileSync(file, 'utf8'))
      journal.onEthereum[ctx.accountKey].userOps = [{ ...first, until: 1_000 }, { ...second, until: 2_000 }]
      writeFileSync(file, JSON.stringify(journal))
      const later = ethereum({ dir: b.e.dir, userOps: true })
      later.s.opNonce = () => 4n
      expect([await asks(later)(94n, 1_000n), await asks(later)(94n, 1_500n), await asks(later)(94n, 2_001n)]).toEqual([expect.stringContaining(first!.hash), expect.stringContaining(second!.hash), null])
      // A third, with a nonce and a time that are not lower than theirs, says all of them; one valid for longer than it stays.
      journal.routes[ctx.accountKey].state = 'failed'
      const third = { hash: expect.any(String), nonce: '5', until: expect.any(Number) }
      for (const [until, stay] of [[2_000, []], [4e9, [{ ...second, until: 4e9 }]]] as const) {
        journal.onEthereum[ctx.accountKey].userOps[1].until = until
        writeFileSync(file, JSON.stringify(journal))
        const e = ethereum({ dir: b.e.dir, userOps: true })
        e.s.opNow = 5n
        await moved(r, { ...b, e }, 0)
        const { userOps } = JSON.parse(readFileSync(file, 'utf8')).onEthereum[ctx.accountKey]
        expect(userOps).toEqual([...stay, third])
        e.s.opNonce = () => 5n
        expect(await asks(e)(94n)).toEqual(expect.stringContaining(userOps.at(-1).hash))
      }
    })
  })

  // Written by the versions of this change before it was merged: no live operator has one, and it must not stop a move all the same.
  test('evidence of another shape, or that cannot be read, stops no move: every account is marked, on disk too, and what can be read stays', async () => {
    await pinned(async () => {
      const r = THERE.find((x) => x.userOps)!
      const k = ctx.accountKey
      const hash = `0x${'ab'.repeat(32)}`
      const old = { [k]: { sent: { from: RELAYER, nonce: 3 }, userOp: { tx: hash, block: '90', hash } }, only: { sent: { from: RELAYER, nonce: 4 } } }
      const good = { sent: { [RELAYER]: 3 } }
      const bad = [{ userOps: [{ hash, nonce: 'x', until: 1 }] }, { userOps: [{ hash, nonce: '5' }] }, { userOps: {} }, { sent: { from: RELAYER, nonce: 3 } }, { sent: { [RELAYER]: -1 } }, { sent: 3 }, { earlier: 'yes' }, null, 'x', { userOp: { hash, nonce: '5', until: 1 } }]
      const cases = [[{ onEthereum: old }, {}], [{ onEthereum: old, onEthereumVersion: 1 }, {}], [{ onEthereum: { fine: good }, onEthereumVersion: 1 }, {}], ...bad.map((only) => [{ onEthereum: { [k]: good, only }, onEthereumVersion: 2 }, good] as const)] as const
      for (const [written, stays] of cases) {
        const dir = mkdtempSync(join(tmpdir(), 'mamoru-approver-l1-'))
        const file = join(dir, 'bridge-out.json')
        const at = '2026-12-01T00:00:00.000Z'
        writeFileSync(file, JSON.stringify({ routes: { [k]: { id: 'r', safe: SAFE, safeNonce: '0', fromBlock: '1', state: 'failed', amountUsdc: '1', outputUsdc: '1', at } }, siblings: { s: { id: 's', safe: SAFE, state: 'failed', at } }, spent: { day: '', wei: '0' }, moves: {}, ...written }))
        const disk = () => JSON.parse(readFileSync(file, 'utf8'))
        const says = (what: unknown) => expect([JSON.stringify(written), what])
        // Marked as it is read, and once: the next start finds this version's.
        for (let i = 0; i < 2; i++) {
          ethereum({ dir, userOps: true })
          says(disk().onEthereum).toEqual([expect.any(String), expect.objectContaining({ [k]: { ...stays, earlier: true }, s: { earlier: true } })])
          says(Object.keys(disk().onEthereum).sort()).toEqual([expect.any(String), [...new Set([k, 's', ...Object.keys(written.onEthereum)])].sort()])
          for (const v of Object.values(disk().onEthereum)) says(v).toEqual([expect.any(String), expect.objectContaining({ earlier: true })])
          says(disk().onEthereumVersion).toEqual([expect.any(String), 2])
        }
        const e = ethereum({ dir, userOps: true, owners: [SHARED] })
        const b = { ...on(r, [SHARED]), e }
        e.bo.homeOwnersNow = async () => [SHARED]
        e.s.opNow = 5n
        await moved(r, b, 0)
        says([e.s.ops.length, disk().onEthereum[k]]).toEqual([expect.any(String), [1, { ...stays, earlier: true, userOps: [{ hash: expect.any(String), nonce: '5', until: expect.any(Number) }] }]])
      }
    })
  })

  test('what an earlier version sent has no nonce here: with no Safe there a person has to look, and only then', async () => {
    const at = '2026-12-01T00:00:00.000Z'
    const dir = mkdtempSync(join(tmpdir(), 'mamoru-approver-l1-'))
    const file = join(dir, 'bridge-out.json')
    // Written over by each kind of row; one of a conversion that this version would not read back counts too.
    writeFileSync(file, JSON.stringify({ routes: { r: { id: 'r', safe: SAFE, safeNonce: '0', fromBlock: '1', state: 'failed', amountUsdc: '1', outputUsdc: '1', at } }, siblings: { s: { id: 's', safe: SAFE, state: 'failed', at } }, converts: { c: { id: 'c', at } }, spent: { day: '', wei: '0' }, moves: {} }))
    const waits = expect.stringContaining('an earlier version sent something')
    // Kept as this version writes the file, and read again.
    for (let i = 0; i < 2; i++) {
      const e = ethereum({ dir })
      for (const [there, answer] of [['0x', waits], ['0x60', null]] as const) {
        e.s.codeAt = (hash) => (hash === toHex(95n, { size: 32 }) ? there : there === '0x' ? '0x60' : '0x')
        for (const account of ['r', 's', 'c']) expect([i, there, account, await asks(e, account)(95n)]).toEqual([i, there, account, answer])
        expect(await asks(e, 'another')(95n)).toBeNull()
      }
      ;(e.bo as unknown as { save: () => void }).save()
      expect(Object.keys(JSON.parse(readFileSync(file, 'utf8')).onEthereum)).toEqual(['s', 'r', 'c'])
    }
    // A row of this version for which nothing was signed is no such thing: the relayer refused before.
    await pinned(async () => {
      const r = row('convert ETH on Ethereum')
      const b = on(r, [SHARED])
      const t = (await quiet(() => r.prepare(b, ctx))).out
      b.e.s.gasPrice = 10n ** 12n
      await quiet(() => refusal(r.submit(b, ctx, sign(t as never, K1))))
      expect([b.e.s.sent.length, Object.keys(JSON.parse(readFileSync(join(b.e.dir, 'bridge-out.json'), 'utf8')).converts)]).toEqual([0, [ctx.accountKey]])
      const e = ethereum({ dir: b.e.dir })
      e.s.codeAt = () => '0x'
      expect(await asks(e)(95n)).toBeNull()
    })
  })

  test('the relayer gives a change of the Safe there the estimate and 30 % more, and refuses what is over what that kind of change may take', async () => {
    const e = ethereum()
    const { send } = e.bo.backupPort()
    const change = (takes: bigint, most?: bigint) => {
      e.s.takes = takes
      return quiet(() => send({ to: RELAYER, data: '0x5a7e' }, () => {}, most).then(({ hash }) => hash, (x: Error) => x.message)).then((r) => r.out)
    }
    const over = (n: number) => expect.stringContaining(`would take ${n} gas`)
    // An owner's, and what a set-up of the file takes on a fork of Ethereum.
    expect([await change(230_000n), await change(248_000n), await change(248_000n, GUARDIAN_CHANGE_GAS), await change(309_000n, GUARDIAN_CHANGE_GAS), await change(385_000n, GUARDIAN_CHANGE_GAS)]).toEqual([toHex(1n, { size: 32 }), over(248_000), toHex(2n, { size: 32 }), toHex(3n, { size: 32 }), over(385_000)])
    expect(e.s.sent.map((t) => t.gas)).toEqual([299_000n, 322_400n, 401_700n])
  })

  test('a change of the guardians there is asked about once more while nothing else can be sent, and before its gas: what throws then sends nothing', async () => {
    const e = ethereum()
    const { send } = e.bo.backupPort()
    const seen: string[] = []
    const tx = (data: Hex, turn?: () => Promise<void>) => send({ to: RELAYER, data }, () => seen.push(data), GUARDIAN_CHANGE_GAS, turn).then(({ hash }) => hash, (x: Error) => x.message)
    let go = () => {}
    const first = tx('0x5a01', () => new Promise((done) => (go = done)))
    // Another one does not go before it, nor is it asked about.
    expect(await tx('0x5a02', async () => void seen.push('turn of the second'))).toContain('another move from Ethereum is being sent')
    expect([seen, e.s.sent.length]).toEqual([[], 0])
    go()
    expect((await quiet(() => first)).out).toBe(toHex(1n, { size: 32 }))
    // One that is refused then: its gas, which would be too much, is not asked for.
    e.s.takes = 10n ** 9n
    expect(await tx('0x5a03', async () => Promise.reject(new Error('another file is on Base now')))).toBe('another file is on Base now')
    expect([seen, e.s.sent.length]).toEqual([['0x5a01'], 1])
  })

  describe('RC-26: what stops a recovery there', () => {
    const OTHER = `0x5a7e${'00'.repeat(17)}02` as Address
    type Ledger = { spend(wei: bigint): void; committed(): bigint; journal: { stops?: { day: string; safes: Record<string, { n: number; made: number; wei: string }>; told?: number } }; spendStop(day: string, stop: { safe: Address }, n: number, wei: bigint): void; tellStops(day: string): void; day(): string; now: () => number; stopTurnMs: number; stopNextMs: number; l1: { getBalance: () => Promise<bigint> } }
    const inside = (e: ReturnType<typeof ethereum>) => e.bo as unknown as Ledger
    /** What it is told: its hash, or why not; and what ops is. */
    const sender = (e: ReturnType<typeof ethereum>) => async (data: Hex, stop?: { safe: Address; makes?: true }, turn?: () => Promise<void>) => {
      const { out, logged } = await quiet(() => e.bo.backupPort().send({ to: RELAYER, data }, () => {}, GUARDIAN_CHANGE_GAS, turn, undefined, stop).then(({ hash }) => hash, (x: Error & { code?: string }) => x.code ?? x.message))
      return [out, logged.filter((l) => l.startsWith('[alert]')).length] as const
    }
    const nth = (n: number): readonly [string, number] => [toHex(n, { size: 32 }), 0]
    /** 117,000 gas, and twice its price. */
    const DEAREST = STOP_MOST_WEI / 234_000n
    const sent = (e: ReturnType<typeof ethereum>) => e.s.sent.map((s) => s.data)

    test('the first three of a Safe in a day are held neither by the day nor by the price of any other send, and are not on its bill; each may cost ten times that day, and one that is refused is said to ops', async () => {
      const e = ethereum()
      const [tx, day] = [sender(e), inside(e)]
      const me = { safe: SAFE }
      // Dearer than any other send may be.
      e.s.gasPrice = MAX_GAS_PRICE_WEI + 1n
      expect(await tx('0x5a01')).toEqual(['BRIDGE_GAS_HIGH', 0])
      expect(await tx('0x5a02', me)).toEqual(nth(1))
      // The others took all of the day.
      day.spend(DAILY_BUDGET_WEI)
      e.s.gasPrice = 1_000_000n
      expect(await tx('0x5a03')).toEqual(['BRIDGE_BUDGET', 0])
      expect(await tx('0x5a04', me)).toEqual(nth(2))
      expect(day.committed()).toBe(DAILY_BUDGET_WEI)
      // Refused, or never signed: that is none of the three.
      e.s.gasPrice = DEAREST + 1n
      expect(await tx('0x5a05', me)).toEqual(['BRIDGE_GAS_HIGH', 1])
      e.s.gasPrice = DEAREST
      const { getBalance } = day.l1
      day.l1.getBalance = async () => 234_000n * DEAREST - 1n
      expect((await tx('0x5a06', me))[1]).toBeGreaterThan(0)
      day.l1.getBalance = getBalance
      e.s.unsigned = true
      expect(await tx('0x5a07', me)).toEqual(['HTTP 503', 0])
      e.s.unsigned = false
      expect(day.journal.stops!.safes).toEqual({ [SAFE.toLowerCase()]: { n: 2, made: 0, wei: String(2n * 100_000n * 1_000_000n) } })
      expect(await tx('0x5a08', me)).toEqual(nth(3))
      // From the fourth on it is like any other: the day holds it, its price too, and it is on that bill.
      e.s.gasPrice = 1_000_000n
      expect(await tx('0x5a09', me)).toEqual(['BRIDGE_BUDGET', 1])
      day.spend(-DAILY_BUDGET_WEI)
      e.s.gasPrice = MAX_GAS_PRICE_WEI + 1n
      expect(await tx('0x5a10', me)).toEqual(['BRIDGE_GAS_HIGH', 1])
      e.s.gasPrice = 1_000_000n
      expect(await tx('0x5a11', me)).toEqual(nth(4))
      expect(day.committed()).toBe(100_000n * 1_000_000n)
      // Another account has its own three, and so has the making of a signer.
      day.spend(DAILY_BUDGET_WEI)
      expect([await tx('0x5a12', { safe: OTHER }), await tx('0x5a13', { ...me, makes: true })]).toEqual([nth(5), nth(6)])
      expect([await tx('0x5a14', me), await tx('0x5a15', me)]).toEqual([['BRIDGE_BUDGET', 1], ['BRIDGE_BUDGET', 1]])
      expect(day.journal.stops!.safes[SAFE.toLowerCase()]).toMatchObject({ n: 3, made: 1 })
      // On disk: another process counts on from there, until the day is over.
      const again = ethereum({ dir: e.dir })
      const next = sender(again)
      expect(await next('0x5a16', me)).toEqual(['BRIDGE_BUDGET', 1])
      inside(again).now = () => Date.now() + 86_400_000
      inside(again).spend(DAILY_BUDGET_WEI)
      for (let i = 1; i < 4; i++) expect(await next('0x5a17', me)).toEqual(nth(i))
      expect(await next('0x5a18', me)).toEqual(['BRIDGE_BUDGET', 1])
      expect(Object.keys(inside(again).journal.stops!.safes)).toEqual([SAFE.toLowerCase()])
      expect(sent(e)).toEqual(['0x5a02', '0x5a04', '0x5a08', '0x5a11', '0x5a12', '0x5a13'])
    })

    test('what they take in a day is told to ops when it passes what everything else may take, at each double, and when it is so much that who is on it changes, once', async () => {
      const e = ethereum()
      const day = inside(e)
      const told = async (stop: Address, wei: bigint, at = day) => (await quiet(async () => (at.spendStop(at.day(), { safe: stop }, 1, wei), at.tellStops(at.day())))).logged.filter((l) => l.startsWith('[alert]'))
      const D = DAILY_BUDGET_WEI
      // As much is not more.
      expect(await told(SAFE, D)).toEqual([])
      const first = await told(OTHER, 1n)
      expect([first.length, !!first[0]?.includes('took 0.005000000000000001 ETH today') && first[0].includes('2 Safes'), !!first[0]?.includes('only the first')]).toEqual([1, true, false])
      // What a receipt gives back, and what is charged again, is not a second time.
      expect([await told(SAFE, -D), await told(SAFE, D), await told(SAFE, D - 1n)]).toEqual([[], [], []])
      expect((await told(SAFE, 1n)).length).toBe(1)
      // Two doubles in one are one.
      expect((await told(OTHER, 7n * D)).length).toBe(1)
      // On disk, until the day is over.
      const again = inside(ethereum({ dir: e.dir }))
      expect([again.journal.stops?.told, (await told(SAFE, 0n, again)).length]).toEqual([4, 0])
      // Ten times it is no double, and from there on the second and the third of a Safe are not on it.
      expect(await told(SAFE, D - 2n, again)).toEqual([])
      const full = await told(SAFE, 1n, again)
      expect([STOPS_DAY_WEI, full.length, full[0]!.includes('From 0.05 ETH on only the first of each Safe')]).toEqual([10n * D, 1, true])
      expect(await told(SAFE, 6n * D, again)).toEqual([])
      const last = await told(SAFE, 1n, again)
      expect([last.length, last[0]!.includes('only the first of each Safe')]).toEqual([1, true])
      again.now = () => Date.now() + 86_400_000
      expect([(await told(SAFE, D, again)).length, (await told(SAFE, 1n, again)).length]).toEqual([0, 1])
    })

    test('and by what they really took: when the receipt of one is there, or when it was signed and has none', async () => {
      const e = ethereum()
      const [tx, day] = [sender(e), inside(e)]
      // Its receipt says 100,000 of gas at 1,000,000 wei. By what it could take the first is far over the budget, and by what it took just at it.
      e.s.gasPrice = DAILY_BUDGET_WEI / 200_000n + 1n
      day.spendStop(day.day(), { safe: SAFE }, 0, DAILY_BUDGET_WEI - 100_000n * 1_000_000n)
      expect(await tx('0x5e11', { safe: SAFE })).toEqual(nth(1))
      expect(await tx('0x5e12', { safe: OTHER })).toEqual([nth(2)[0], 1])
      expect(day.journal.stops?.told).toBe(1)
      // The bill of the others tells nothing.
      const x = ethereum()
      x.s.gasPrice = 1_000_000n
      await sender(x)('0x5e13')
      expect(inside(x).journal.stops).toBeUndefined()
      const lost = ethereum()
      // By the most it can have cost.
      lost.s.gasPrice = DAILY_BUDGET_WEI / 200_000n + 1n
      lost.s.timesOut = 1
      expect((await sender(lost)('0x5e14', { safe: SAFE }))[1]).toBe(1)
    })

    test('once they took so much in a day, only the first of each Safe is on that ledger: nobody loses it for what others spent', async () => {
      const e = ethereum()
      const [tx, day] = [sender(e), inside(e)]
      e.s.gasPrice = 1_000_000n
      expect(await tx('0x5e01', { safe: SAFE })).toEqual(nth(1))
      day.spend(DAILY_BUDGET_WEI)
      const third = `0x5a7e${'00'.repeat(17)}03` as Address
      // Not yet.
      await quiet(async () => (day.spendStop(day.day(), { safe: third }, 1, STOPS_DAY_WEI - 2n * 100_000n * 1_000_000n), day.tellStops(day.day())))
      // The one that gets there is said to ops.
      expect(await tx('0x5e02', { safe: SAFE })).toEqual([nth(2)[0], 1])
      // The second and the third go as any other send, and the first of another, with its signer, is not held by any of it.
      expect(await tx('0x5e03', { safe: SAFE })).toEqual(['BRIDGE_BUDGET', 1])
      e.s.gasPrice = MAX_GAS_PRICE_WEI + 1n
      expect(await tx('0x5e04', { safe: OTHER, makes: true })).toEqual(nth(3))
      expect(await tx('0x5e05', { safe: OTHER })).toEqual(nth(4))
      e.s.gasPrice = 1_000_000n
      expect(await tx('0x5e06', { safe: OTHER })).toEqual(['BRIDGE_BUDGET', 1])
      day.spend(-DAILY_BUDGET_WEI)
      expect([await tx('0x5e07', { safe: OTHER }), day.committed()]).toEqual([nth(5), 100_000n * 1_000_000n])
      expect(day.journal.stops!.safes[OTHER.toLowerCase()]).toMatchObject({ n: 1, made: 1 })
    })

    test('three signers are made for it in a day apart from the bill of the others, too', async () => {
      const e = ethereum()
      const tx = sender(e)
      inside(e).spend(DAILY_BUDGET_WEI)
      inside(e).stopNextMs = 0
      const make = { safe: SAFE, makes: true } as const
      for (let i = 1; i < 4; i++) {
        expect(await tx('0x5b01', make)).toEqual(nth(i))
        await Bun.sleep(5)
      }
      expect(await tx('0x5b01', make)).toEqual(['BRIDGE_BUDGET', 1])
      // On disk with each of them, and not with what the others spend.
      expect(inside(ethereum({ dir: e.dir })).journal.stops?.safes[SAFE.toLowerCase()]).toMatchObject({ n: 0, made: 3 })
      expect(await tx('0x5b02', { safe: SAFE })).toEqual(nth(4))
    })

    test('they wait for the one that is being sent, in the order they came, and nothing else goes before them', async () => {
      const e = ethereum()
      const tx = sender(e)
      let go = () => {}
      const held = () => new Promise<void>((done) => (go = done))
      const first = tx('0x5c01', undefined, held)
      const waits = [tx('0x5c02', { safe: OTHER }, async () => void (order.push(await tx('0x5c05')))), tx('0x5c03', { safe: SAFE })]
      const order: unknown[] = []
      expect(await tx('0x5c04')).toEqual(['BRIDGE_BUSY', 0])
      expect(sent(e)).toEqual([])
      go()
      expect([await first, ...(await Promise.all(waits))]).toEqual([nth(1), nth(2), nth(3)])
      expect([sent(e), order]).toEqual([['0x5c01', '0x5c02', '0x5c03'], [['BRIDGE_BUSY', 0]]])
      // Nothing waits any more.
      expect(await tx('0x5c06')).toEqual(nth(4))
    })

    test('a bundle of a move holds them too, until it ends or fails', async () => {
      for (const ends of ['after', 'failed'] as const) {
        const e = ethereum()
        const { bundling } = e.bo as unknown as { bundling: Set<Hex> }
        const key = toHex(7, { size: 32 })
        bundling.add(key)
        const waits = sender(e)('0x5c07', { safe: SAFE })
        await Bun.sleep(5)
        expect([ends, sent(e)]).toEqual([ends, []])
        const guard = e.bo.bundlerGuard()
        if (ends === 'after') guard.after(key, 0n, 0n)
        else guard.failed(key, true)
        expect([ends, await Promise.race([waits, Bun.sleep(2_000)])]).toEqual([ends, nth(1)])
      }
    })

    test('one that does not get its turn is refused, said to ops, and does not go later', async () => {
      const e = ethereum()
      const tx = sender(e)
      expect(inside(e).stopTurnMs).toBe(STOP_TURN_MS)
      inside(e).stopTurnMs = 20
      let go = () => {}
      const stuck = tx('0x5d01', undefined, () => new Promise((done) => (go = done)))
      expect(await tx('0x5d02', { safe: SAFE })).toEqual(['BRIDGE_BUSY', 1])
      go()
      await stuck
      expect(await tx('0x5d03', { safe: SAFE })).toEqual(nth(2))
      expect(sent(e)).toEqual(['0x5d01', '0x5d03'])
    })

    test('after a signer is made, what it was made for goes before all that wait; when it does not come they go', async () => {
      for (const comes of [true, false]) {
        const e = ethereum()
        const tx = sender(e)
        expect(inside(e).stopNextMs).toBe(STOP_NEXT_MS)
        inside(e).stopNextMs = comes ? STOP_NEXT_MS : 20
        let go = () => {}
        const makes = tx('0x5e01', { safe: SAFE, makes: true }, () => new Promise((done) => (go = done)))
        const other = tx('0x5e02', { safe: OTHER })
        await Bun.sleep(5)
        go()
        expect(await makes).toEqual(nth(1))
        // It is being prepared: nobody else goes in between.
        expect([await tx('0x5e03'), sent(e)]).toEqual([['BRIDGE_BUSY', 0], ['0x5e01']])
        if (comes) expect(await tx('0x5e04', { safe: SAFE })).toEqual(nth(2))
        expect(await other).toEqual(nth(comes ? 3 : 2))
        expect(sent(e)).toEqual(['0x5e01', ...(comes ? ['0x5e04' as const] : []), '0x5e02'])
      }
      // The same with nobody in the queue yet: what comes in between waits, and what is no stop is refused.
      const e = ethereum()
      const tx = sender(e)
      expect(await tx('0x5f01', { safe: SAFE, makes: true })).toEqual(nth(1))
      expect(await tx('0x5f02')).toEqual(['BRIDGE_BUSY', 0])
      const other = tx('0x5f03', { safe: OTHER })
      expect(await tx('0x5f04', { safe: SAFE })).toEqual(nth(2))
      expect([await other, sent(e)]).toEqual([nth(3), ['0x5f01', '0x5f04', '0x5f03']])
      // The whole of it fits in what the Worker waits for (90 s): one wait, and the time between the two.
      expect(STOP_TURN_MS + STOP_NEXT_MS).toBeLessThanOrEqual(60_000)
    })
  })

  test('RC-33: what is prepared there is dropped with the rest when a recovery ends, of that account alone', async () => {
    await pinned(async () => {
      for (const r of THERE) {
        const b = on(r, [SHARED])
        const t = (await quiet(() => r.prepare(b, ctx))).out
        b.e.bo.backupPort().forget('another')
        expect([r.name, kept(b, t).length]).toEqual([r.name, 1])
        b.e.bo.backupPort().forget(ctx.accountKey)
        expect([r.name, (await quiet(() => refusal(r.submit(b, ctx, sign(t as never, K1))))).out, sends(b)]).toEqual([r.name, NOT_FOUND, 0])
      }
    })
  })

  test('the first passkey approves there while the home has it, as the shared signer or by its own proxy, and before the home is deployed', async () => {
    const r = row('convert ETH on Ethereum')
    for (const home of [[SHARED], [P2, SHARED], [P1]]) expect(await refusal(r.prepare(on(r, home), ctx))).toBeNull()
    const fresh = on(r, 'down')
    fresh.w.chain.deployed = false
    expect(await refusal(r.prepare(fresh, ctx))).toBeNull()
  })

  test('a Safe that is there says by itself who approves: the home is not asked', async () => {
    const r = row('convert ETH on Ethereum')
    const b = on(r, 'down')
    b.e.s.code.delete(SAFE.toLowerCase())
    expect(await refusal(r.prepare(b, ctx))).toBeNull()
  })

  test('approve_any_passkey off and nothing recorded, an owner changed outside Mamoru: the same answers, from the chain', async () => {
    await pinned(async () => {
      for (const r of THERE) {
        for (const by of [ctx, named(K3)]) expect([r.name, (await quiet(() => refusal(r.prepare(on(r, [P3], flags(false)), by)))).out]).toEqual([r.name, NOT_OWNER])
        expect([r.name, (await quiet(() => refusal(r.prepare(on(r, 'down', flags(false)), ctx)))).out]).toEqual([r.name, UNREAD])
        // And between the prepare and the submit.
        for (const [home, want] of [[[P3] as Address[], NOT_OWNER], ['down' as const, UNREAD]] as const) {
          const b = on(r, [SHARED], flags(false))
          const t = (await quiet(() => r.prepare(b, ctx))).out
          b.w.knobs.owners = home
          expect([r.name, (await quiet(() => refusal(r.submit(b, ctx, sign(t as never, K1))))).out]).toEqual([r.name, want])
          expect(sends(b)).toBe(0)
        }
      }
    })
  })

  test('a recovery that ends while the submit is checked: a userOp, which nothing simulates before the bundler has it, is not sent', async () => {
    const r = row('move from Ethereum, paid in USDC')
    for (const any of [true, false]) {
      const b = on(r, [SHARED], flags(any))
      const t = (await quiet(() => r.prepare(b, ctx))).out
      // Before the approval is spent, with the signature, and right before the send.
      const homes: Address[][] = [[SHARED], [SHARED], [P3]]
      b.e.bo.homeOwnersNow = async () => homes.shift() ?? [P3]
      expect([any, (await quiet(() => refusal(r.submit(b, ctx, sign(t as never, K1))))).out]).toEqual([any, NOT_OWNER])
      expect([homes.length, sends(b)]).toEqual([0, 0])
    }
  })

  test('approve_any_passkey off and a Safe that is there: neither the home nor its owners are read', async () => {
    await pinned(async () => {
      for (const r of THERE) {
        const b = on(r, 'down', flags(false))
        b.e.s.code.delete(SAFE.toLowerCase())
        // The set-up of Mamoru on Ethereum reads both for itself: which owners the home has that this Safe lacks (#508).
        let asked = 0
        b.e.bo.homeOwnersNow = async () => (asked++, null)
        if (r.name.startsWith('enable')) b.e.bo.siblingHomeOwners = async () => [SHARED]
        expect([r.name, (await quiet(() => refusal(r.prepare(b, ctx)))).out]).toEqual([r.name, null])
        expect([r.name, asked]).toEqual([r.name, 0])
        if (!r.name.startsWith('enable')) expect(b.e.s.asked).not.toContain('getOwners')
      }
    })
  })
})

describe('RC-26, RC-50: the cancel of a recovery is behind second_passkey_live alone, a set-up behind both, everything else behind approve_any_passkey alone', () => {
  /** Who the second passkey is for this operation under these flags: an owner that approves, or nobody. */
  async function second(r: Row, any: boolean, live: boolean): Promise<'approves' | 'does not'> {
    const b = await prepared(r, named(K2), flags(any, live))
    // Base as it is: with the row's flag off this approval is the first passkey's, and its Safe refuses what another signed.
    if (!(r.second ? live : any)) b.w.knobs.sim = 'revert'
    const out = await go(r, b)
    if (sends(b)) return (expect(signerOf(r.signature(b))).toBe(P2), 'approves')
    expect(out).toEqual(r.offered && any ? NOT_OFFERED : { status: 400, code: 'BAD_SIGNATURE' })
    return 'does not'
  }

  test('the cancel is the only row of its flag', () => {
    expect(ROWS.filter((r) => r.second).map((r) => r.name)).toEqual(['cancel a recovery'])
  })

  for (const r of ROWS) {
    test(`${r.name}: each switch, alone and together`, () =>
      pinned(async () => {
        for (const any of [false, true]) {
          for (const live of [false, true]) expect([any, live, await second(r, any, live)]).toEqual([any, live, (r.offered ? any && live : r.second ? live : any) ? 'approves' : 'does not'])
        }
      }))
  }
})

describe('the flag off, to the letter', () => {
  test('BridgeOut asks the operator nothing about the account: what the operator would refuse is not its refusal', async () => {
    const r = row('move from Ethereum, Mamoru paying')
    const b = await prepared(r, named(K2), flags(false))
    b.w.op.account = () => {
      throw new Error('never asked')
    }
    const again = { ...b, t: await r.prepare(b, named(K2)) }
    const g = sign(again.t as never, K1)
    await quiet(() => r.submit(again, named(K2), g))
    expect(onEthereum(again)).toBe(browserOwnerSignature(g, again.t.safeTxHash).toLowerCase() as Hex)
    // An account this operator has never seen, and one whose context is not the one it knows.
    const fresh = world(0n, flags(false))
    expect(fresh.op.approverOf(named(K2))).toBeUndefined()
    fresh.op.account(ctx)
    expect(fresh.op.approverOf({ ...named(K2), address: TO })).toBeUndefined()
    expect(fresh.op.approverOf({ ...ctx, approver: 'x' as never })).toBeUndefined()
  })
})

describe('the flags off: what the relays share with the operator is what it was', () => {
  test('no wait of a signer change that existed before is cut: its poll fits the operator\'s pause', () => {
    const { op, client, relayer, state } = world(0n)
    const real = new (op.constructor as typeof Operator)((op as unknown as { cfg: OperatorConfig }).cfg, client, relayer, { state, save: () => {} } as never)
    expect(BACKUP_CONFIRM_POLL_MS).toBeLessThanOrEqual((real as unknown as { retryMs: number }).retryMs)
  })

  test('an account with a sibling on Ethereum is on another network before its policy is looked up', () => {
    const w = world(0n)
    w.op.account(ctx)
    const op = w.op as unknown as { otherChainSafe(a: unknown): boolean; enginePolicyOf: () => never }
    const acc = w.state.accounts.k!
    expect(op.otherChainSafe(acc)).toBe(false)
    op.enginePolicyOf = () => {
      throw new Error('no policy')
    }
    expect(() => op.otherChainSafe(acc)).toThrow('no policy')
    w.op.siblingStarted = () => true
    expect(op.otherChainSafe(acc)).toBe(true)
  })
})

describe('an owner change sent once and sent again with the signature it had', () => {
  const EXEC = '0x6a761202deadbeef' as Hex
  /** Signed by the second passkey and broadcast; the relayer's nonce went to another transaction, so it is due again. */
  function due(cfg: Partial<OperatorConfig>) {
    const w = world(0n, cfg)
    w.chain.deployed = true
    w.chain.nonce = 3n
    w.knobs.blockHead = 100_000n
    w.knobs.owners = [P2, SHARED]
    w.op.account(ctx)
    w.state.accounts.k!.backupInFlight = { safe: SAFE, backup: WALLET.address, safeTxHash: `0x${'11'.repeat(32)}`, safeNonce: '3', hash: `0x${'22'.repeat(32)}`, relayerNonce: 4, at: new Date().toISOString(), exec: EXEC }
    return w
  }

  test('a Safe that no longer takes it (a recovery changed its owners): nothing is sent, and it stays held', async () => {
    for (const [call, owners] of [['revert', [TO]], ['down', [TO]], ['revert', [P2, SHARED]]] as const) {
      const w = due(flags(true))
      w.knobs.owners = [...owners]
      w.knobs.call = call
      await quiet(() => w.op.tickBackupInFlight())
      expect(w.sent).toHaveLength(0)
      expect(w.state.accounts.k!.backupInFlight!.resends).toBeUndefined()
    }
  })

  test('the flag turned off meanwhile: the Safe still takes it, so it is sent, byte for byte, whoever its owners are', async () => {
    for (const owners of [[P2, SHARED], [P2]]) {
      const w = due(flags(false))
      w.knobs.owners = owners
      await quiet(() => w.op.tickBackupInFlight())
      expect(w.sent.map((x) => x.data)).toEqual([EXEC])
    }
  })
})

describe('RC-03: the key the operator takes for the creation one', () => {
  test('is the one the account is derived from, whatever Safe of the account it is', () => {
    const D = oneAuthV4Deployment(baseRegistry)!
    const session = `0x${'11'.repeat(20)}` as Address
    const w1 = (r: Registry) => webAuthnSigner(K1.x, K1.y, r)
    const base = { capUsd: 1_000_000_000n, sessionKey: session }
    const created = v4CreateSetup(ctx.owners as Address[], BigInt(ctx.saltNonce), w1(baseRegistry), v4HomeSession({ ...base, deployment: D, generation: 1n, admit: [], remote: null, registry: baseRegistry }), baseRegistry)
    const designC = { chainId: 143, policyId: liveWmonUsdcMonadV6.policyId, sessionKey: session, validAfter: 1_790_000_000, validUntil: 1_821_536_000, capUsdc: '50000000' }
    const v4 = v4Remote({ home: SAFE, owners: ownerStateOf(ctx.owners as Address[], w1(monadRegistry), monadRegistry), domain: 15, homeDomain: 6, ...base, deployment: oneAuthV4Deployment(monadRegistry)!, registry: monadRegistry })
    const kinds: [string, Registry, AccountContext][] = [
      ['home', baseRegistry, ctx],
      ['home created on V4', baseRegistry, { ...ctx, address: created.address, oneAuth: { sessionKey: session, capUsdc: '1000000000', remote: null } as never }],
      ['design-C remote', monadRegistry, { ...ctx, chainId: 143, address: remoteSafe(remoteInput(ctx, designC, monadRegistry)).address, remote: designC }],
      ['V4 remote', monadRegistry, { ...ctx, chainId: 143, address: v4.address, remote: { chainId: 143, policyId: ONE_AUTH_V4_REMOTE, sessionKey: session, validAfter: 0, validUntil: 0, capUsdc: '1000000000', home: SAFE, homeDomain: 6 } }],
    ]
    for (const [kind, registry, c] of kinds) {
      const live = liveAccountFromContext(c, registry)
      const w = world(0n, { registry, chainId: registry.chainId, ...flags(true) })
      const name = (w.op as unknown as { naming(a: { ctx: AccountContext }, l: typeof live, n: undefined): typeof live }).naming
      const out = name.call(w.op, { ctx: c }, live, undefined)
      expect([kind, out.webauthn]).toEqual([kind, live.webauthn])
      expect([kind, out.approver]).toEqual([kind, { x: K1.x, y: K1.y }])
      // From the account's record, whatever key the live account it is handed carries.
      const other = name.call(w.op, { ctx: c }, { ...live, webauthn: webAuthnSigner(K2.x, K2.y, registry) }, undefined)
      expect([kind, other.webauthn, other.approver]).toEqual([kind, live.webauthn, { x: K1.x, y: K1.y }])
    }
  })
})
