import { describe, expect, spyOn, test } from 'bun:test'
import { encodeAbiParameters, getAddress, keccak256, pad, toHex, TransactionNotFoundError, TransactionReceiptNotFoundError, zeroAddress, type Hex, type PublicClient } from 'viem'
import { privateKeyToAccount } from 'viem/accounts'
import type { AccountContext, Address } from '@mamoru/domain'
import { address, baseRegistry } from '@mamoru/registry'
import { POLICIES } from '@mamoru/policy'
import { RECOVERY_MODULE } from '@mamoru/account/guardian'
import { recoveryPasskeyOwner, type RecoveryStateMessage } from '@mamoru/account/guardian/recovery'
import { accountSetup, counterfactualAddress } from '@mamoru/account/recovery'
import { webAuthnSigner } from '@mamoru/account/safe'
import { PASSKEY_SCALARS, SoftwarePasskey } from '../../../packages/scenarios/webauthn/index.ts'
import { FINALIZE_MISSES, RECOVERY_GAS, RECOVERY_OPEN_EVERY_S, type RecoveryRecord } from '../src/guardian-recovery.ts'
import { HttpError, Operator, type OperatorConfig } from '../src/operator.ts'
import type { Relayer } from '../src/relayer.ts'
import type { AccountState, StateStore } from '../src/state.ts'

// otto/mamoru#613 (spec 018, T5): one recovery of an account that has its home on Base and a Safe on Ethereum, by the operator that
// keeps both records. Two networks that each keep their own Safe, module and final block; both relays are the real ones.

const SIGNER = address('SafeWebAuthnSharedSigner', baseRegistry)
const passkey = new SoftwarePasskey(PASSKEY_SCALARS.a1)
const fresh = new SoftwarePasskey(PASSKEY_SCALARS.a2)
const K3 = recoveryPasskeyOwner(fresh.x, fresh.y).address
const file = privateKeyToAccount('0x3b1f7c9e2d5a4f60c8e9b2a17d4c6e5f0a9b8c7d6e5f4a3b2c1d0e9f8a7b6c5d')
const stranger = getAddress(`0x${'5a7e'.repeat(10)}`) as Address
const ctx: AccountContext = {
  accountKey: 'k',
  chainId: 8453,
  address: counterfactualAddress(accountSetup([SIGNER], 7n, webAuthnSigner(passkey.x, passkey.y))),
  owners: [SIGNER],
  saltNonce: '7',
  passkey: { credentialId: 'unit', x: toHex(passkey.x, { size: 32 }), y: toHex(passkey.y, { size: 32 }) },
}
const record: RecoveryRecord = {
  chainId: 8453, safe: ctx.address, guardian: file.address, owner: K3, x: toHex(fresh.x, { size: 32 }), y: toHex(fresh.y, { size: 32 }), recoveryNonce: '0', ownersBefore: [SIGNER], requestedAt: '2026-12-04T10:00:00Z',
  executeAfter: '4000', state: 'waiting', challenge: 'attempt-1',
}
type Held = { owners: Address[]; nonce: bigint; request: { newOwners: Address[]; executeAfter: bigint } | null }

/** One network: what its Safe holds in each block, by the block's hash, and what its relayer was asked to send. */
function network(id: number) {
  const hashOf = (n: bigint) => toHex((BigInt(id) << 64n) + n, { size: 32 })
  const n = { now: 5_000n, head: 100n, final: 90n, down: false, lost: false, sent: [] as { gas?: bigint; only?: unknown }[], canceled: [] as { nonce: bigint; blockNumber: bigint }[] }
  const before: Held = { owners: [SIGNER], nonce: 1n, request: { newOwners: [K3], executeAfter: 4_000n } }
  const held = new Map<string, Held>([[hashOf(n.final), before], [hashOf(n.head), before]])
  const receipts = new Map<Hex, object>()
  /** A block more, with what it changes. */
  const mine = (change: Partial<Held> = {}) => {
    const was = held.get(hashOf(n.head))!
    n.head += 1n
    held.set(hashOf(n.head), { ...was, ...change })
    return n.head
  }
  const at = (a: { blockHash?: Hex }) => {
    if (n.down) throw new Error('HTTP 503')
    const h = held.get(a.blockHash ?? hashOf(n.head))
    if (!h) throw new Error('block not found')
    return h
  }
  const client = {
    getBlock: async (a?: { blockTag?: string; blockNumber?: bigint }) => {
      if (n.down) throw new Error('HTTP 503')
      const number = a?.blockNumber ?? (a?.blockTag === 'finalized' ? n.final : n.head)
      return { number, hash: hashOf(number), timestamp: n.now }
    },
    getBlockNumber: async () => n.head,
    getCode: async (a: { blockHash?: Hex }) => (at(a), '0x6080'),
    getTransactionCount: async () => n.sent.length,
    getTransactionReceipt: async ({ hash }: { hash: Hex }) => receipts.get(hash) ?? Promise.reject(new TransactionReceiptNotFoundError({ hash })),
    getTransaction: async ({ hash }: { hash: Hex }) => Promise.reject(new TransactionNotFoundError({ hash })),
    getLogs: async ({ fromBlock, toBlock }: { fromBlock: bigint; toBlock: bigint }) => n.canceled.filter((l) => l.blockNumber >= fromBlock && l.blockNumber <= toBlock).map(({ nonce, blockNumber }) => ({ address: RECOVERY_MODULE, eventName: 'RecoveryCanceled', args: { wallet: ctx.address, nonce }, blockNumber, blockHash: hashOf(blockNumber), transactionHash: hashOf(blockNumber + 1_000n) })),
    call: async () => ({ data: '0x' }),
    readContract: async ({ functionName, args, ...a }: { functionName: string; args?: readonly unknown[]; blockHash?: Hex }) => {
      const h = at(a)
      switch (functionName) {
        case 'getOwners': return h.owners
        case 'getThreshold': return 1n
        case 'nonce': return h.nonce
        case 'getModulesPaginated': return [[RECOVERY_MODULE], '0x0000000000000000000000000000000000000001']
        case 'getStorageAt': return pad('0x00', { size: 32 })
        case 'isModuleEnabled': return args![0] === RECOVERY_MODULE
        case 'getGuardians': return [file.address]
        case 'threshold': return 1n
        case 'getRecoveryRequest': return h.request ? { guardiansApprovalCount: 1n, newThreshold: 1n, ...h.request } : { guardiansApprovalCount: 0n, newThreshold: 0n, executeAfter: 0n, newOwners: [] }
        default: throw new Error(functionName)
      }
    },
  } as unknown as PublicClient
  /** So many blocks more, the same in the last one. */
  const jump = (blocks: bigint) => {
    const was = held.get(hashOf(n.head))!
    n.head += blocks
    held.set(hashOf(n.head), was)
  }
  /** The one thing these relayers send: the finalize. */
  const send = async (gas: bigint | undefined, onSigned: ((hash: Hex, nonce: number) => void) | undefined, only: unknown) => {
    const hash = toHex((BigInt(id) << 128n) + BigInt(n.sent.length), { size: 32 })
    onSigned?.(hash, (only as { nonce: number } | undefined)?.nonce ?? n.sent.length)
    n.sent.push({ gas, only })
    if (n.lost) throw new Error('the answer was lost')
    const block = mine({ owners: at({}).request!.newOwners, request: null })
    const log = { address: RECOVERY_MODULE, topics: [keccak256(toHex('RecoveryFinalized(address,address[],uint256,uint256)')), pad(ctx.address), keccak256(pad(K3))], data: encodeAbiParameters([{ type: 'uint256' }, { type: 'uint256' }], [1n, 0n]) }
    const receipt = { status: 'success', transactionHash: hash, blockNumber: block, blockHash: hashOf(block), logs: [log] }
    receipts.set(hash, receipt)
    return { hash, receipt }
  }
  /** Its owner cancels the request that waits. */
  const cancel = () => {
    n.canceled.push({ nonce: 0n, blockNumber: mine({ request: null }) })
  }
  /** All of it is final now. */
  const settle = () => void (n.final = n.head)
  return { n, client, mine, jump, send, cancel, settle }
}

type Told = Pick<RecoveryStateMessage, 'state' | 'chainId'>
function world(o: { flag?: boolean; other?: Partial<RecoveryRecord> | null; home?: Partial<RecoveryRecord> | null } = {}) {
  const [base, eth] = [network(8453), network(1)]
  const told: Told[] = []
  const scope = { on: o.flag ?? true }
  const relayer = { address: stranger, send: (_tx: unknown, _a: unknown, _b: unknown, onSigned?: (hash: Hex, nonce: number) => void, only?: unknown) => base.send(undefined, onSigned, only) } as unknown as Relayer
  const acc: AccountState = { accountKey: ctx.accountKey, ctx, trusted: true, active: false, grants: [], revoked: [], managedTokenIds: [], depositsAfter: '0', historyFromBlock: '0', epoch: 0, ops: [], seq: 0 }
  if (o.home !== null) acc.guardianRecovery = { ...record, ...o.home }
  if (o.other !== null) acc.recoveryElsewhere = { 1: { guardianRecovery: { ...record, chainId: 1, ...o.other } } }
  const store = { state: { accounts: { [ctx.accountKey]: acc } }, save: () => {} } as unknown as StateStore
  const cfg = {
    chainId: 8453, registry: baseRegistry, blockTimeMs: 200, live: true, rpcUrl: '', bundlerUrl: '', policy: POLICIES['conservador-live-v2']!, reviewMs: 1, waitBlockMs: 1, maxWaitBlocks: 1, recoveryWitnesses: 'none',
    opsFlags: () => ({ second_passkey_live: true }), opsScopedFlags: () => ({ approve_any_passkey: [ctx.accountKey], ...(scope.on ? { guardian_recovery: [ctx.accountKey] } : {}) }), tellRecovery: async (m: RecoveryStateMessage) => void told.push({ state: m.state, chainId: m.chainId }),
  } as unknown as OperatorConfig
  const op = new Operator(cfg, base.client, relayer, store)
  op.siblingBackup = {
    client: eth.client, relayer: () => zeroAddress, witnesses: () => 'none', send: (async (_tx, onSigned, most, _turn, only) => (await eth.send(most, onSigned, only)) as never) as NonNullable<typeof op.siblingBackup>['send'],
    busy: async () => false, forget: () => {}, unsettled: async () => null, spendLost: async () => {}, sentFor: () => false,
  } as unknown as typeof op.siblingBackup
  const other = () => acc.recoveryElsewhere?.[1]?.guardianRecovery
  /** The two records, and how many finalizes each network was sent. */
  const now = () => [acc.guardianRecovery?.state, other()?.state, base.n.sent.length, eth.n.sent.length]
  return { op, acc, base, eth, told, scope, other, now, locked: () => op.ownerSetLock(ctx.accountKey) === null }
}
/** One pass, and the alerts it gave. */
async function pass(w: ReturnType<typeof world>): Promise<string[]> {
  const [err, log] = [spyOn(console, 'error').mockImplementation(() => {}), spyOn(console, 'log').mockImplementation(() => {})]
  try {
    await w.op.tickGuardianRecoveries()
    return err.mock.calls.map((c) => c.map(String).join(' '))
  } finally {
    err.mockRestore()
    log.mockRestore()
  }
}
const code = (p: Promise<unknown>) => p.then(() => 'OK', (e: unknown) => (e instanceof HttpError ? e.code : Promise.reject(e)))

describe('one recovery on two Safes (spec 018, T5)', () => {
  test('RC-30, RC-31: the home first; the other only once the home is recovered and final; bound when both are, and only then the lock goes', async () => {
    const w = world()
    // Both dates are over: only the home's is sent.
    await pass(w)
    expect(w.now()).toEqual(['done', 'waiting', 1, 0])
    await pass(w)
    expect(w.now()).toEqual(['done', 'waiting', 1, 0])
    w.base.settle()
    await pass(w)
    expect(w.now()).toEqual(['home_ready', 'done', 1, 1])
    expect(w.eth.n.sent).toEqual([{ gas: RECOVERY_GAS, only: undefined }])
    expect([w.told, w.locked()]).toEqual([[{ state: 'home_ready', chainId: 8453 }], true])
    // Shown by a block that can still go.
    await pass(w)
    expect([w.now(), w.locked()]).toEqual([['home_ready', 'done', 1, 1], true])
    w.eth.settle()
    // The home sees it there first, and is complete; the other one's own record follows it.
    const said = await pass(w)
    expect(said.filter((l) => l.startsWith('[alert]'))).toEqual([expect.stringContaining('chain 8453 complete; final block 101'), expect.stringMatching(/chain 1: final block 101 shows the new passkey \S+ as the one owner there$/)])
    expect(w.other()?.finalBlock).toBe(Number(w.eth.n.final))
    expect(w.now()).toEqual(['bound', 'bound', 1, 1])
    expect(w.told).toEqual([{ state: 'home_ready', chainId: 8453 }, { state: 'bound', chainId: 8453 }])
    expect(w.locked()).toBe(false)
    // Nothing more is said or sent.
    expect(await pass(w)).toEqual([])
    expect(w.told).toHaveLength(2)
  })

  test('anyone finalized the other one: it is followed the same, before and after the home', async () => {
    const w = world()
    w.acc.recoveryElsewhere![1]!.guardianRecoveryDone = { ...record, chainId: 1, state: 'bound', told: 'bound', owner: stranger }
    w.eth.mine({ owners: [K3], request: null })
    w.eth.settle()
    await pass(w)
    expect(w.now()).toEqual(['done', 'done', 1, 0])
    const said = await pass(w)
    expect([w.now(), w.locked()]).toEqual([['done', 'recovered', 1, 0], true])
    expect(said).toEqual([expect.stringMatching(/chain 1: final block 101 shows the new passkey \S+ as the one owner there; its other Safes are not all done$/)])
    expect(w.acc.recoveryElsewhere![1]!.guardianRecoveryDone).toBeUndefined()
    // Ops takes no finished one unless all is asked for.
    const release = w.op.releaseGuardianRecovery(ctx.accountKey, 'checked with the person', false, false, 1)
    expect(await release).toEqual({ released: [], kept: 'recovered' })
    w.base.settle()
    await pass(w)
    expect(w.now()).toEqual(['bound', 'bound', 1, 0])
    expect([w.told, w.locked()]).toEqual([[{ state: 'bound', chainId: 8453 }], false])
  })

  test('once recovered there is nothing to read of it, and only the home of the same passkey takes it along', async () => {
    const w = world({ home: { executeAfter: '9000' }, other: { state: 'recovered' } })
    w.base.n.now = 3_000n
    await pass(w)
    w.eth.n.down = true
    expect(await pass(w)).toEqual([])
    expect(w.other()?.state).toBe('recovered')

    const x = world({ home: { state: 'home_ready' }, other: { state: 'recovered', owner: stranger } })
    x.eth.mine({ owners: [K3], request: null })
    x.eth.settle()
    await pass(x)
    expect([x.now(), x.locked()]).toEqual([['bound', 'recovered', 0, 0], true])
    // Nor one of the same passkey from another attempt.
    const z = world({ home: { state: 'home_ready' }, other: { state: 'recovered', challenge: 'attempt-0' } })
    z.eth.mine({ owners: [K3], request: null })
    z.eth.settle()
    await pass(z)
    expect([z.now(), z.locked()]).toEqual([['bound', 'recovered', 0, 0], true])

    // A record of another chain is not followed as this one's.
    const y = world({ other: { chainId: 8453 } })
    y.eth.mine({ owners: [K3], request: null })
    await pass(y)
    expect(y.other()?.state).toBe('waiting')
  })

  test('the home is bound by what Ethereum shows, before the other record gets there: that one is bound with it', async () => {
    const w = world({ home: { state: 'bound', told: 'bound' } })
    w.eth.mine({ owners: [K3], request: null })
    w.eth.settle()
    await pass(w)
    expect(w.locked()).toBe(true)
    await pass(w)
    expect([w.other(), w.locked()]).toEqual([expect.objectContaining({ state: 'bound', told: 'bound' }), false])
  })

  test('nothing is finalized elsewhere while no record of the same attempt says that the home is recovered', async () => {
    for (const home of [null, { state: 'waiting', executeAfter: '9000' }, { state: 'done' }, { state: 'home_ready', challenge: 'attempt-2' }, { state: 'home_ready', challenge: undefined }, { state: 'home_ready', owner: stranger }] as const) {
      const w = world({ home: home as Partial<RecoveryRecord> | null })
      w.base.n.now = home && 'executeAfter' in home ? 3_000n : 5_000n
      await pass(w)
      expect([home, w.eth.n.sent.length, w.other()?.state]).toEqual([home, 0, 'waiting'])
      expect(w.locked()).toBe(true)
      // What others do there is followed all the same.
      w.eth.mine({ owners: [K3], request: null })
      await pass(w)
      expect([home, w.other()?.state]).toEqual([home, 'done'])
    }
    const both = world({ home: { state: 'home_ready', challenge: undefined }, other: { challenge: undefined } })
    await pass(both)
    expect(both.eth.n.sent).toHaveLength(0)
    // The account as another operator keeps it: its own record is not the home's.
    const w = world({ home: { state: 'home_ready' } })
    w.acc.ctx = { ...ctx, remote: true } as unknown as AccountContext
    await pass(w)
    expect(w.eth.n.sent).toHaveLength(0)
  })

  test('RC-30: the record of an account that has its home elsewhere, on its own chain, is not the home', async () => {
    const w = world({ other: null })
    w.acc.ctx = { ...ctx, remote: true } as unknown as AccountContext
    await pass(w)
    expect([w.acc.guardianRecovery?.state, w.base.n.sent.length]).toEqual(['waiting', 0])
  })

  test('with a Safe on Monad too the home is never bound by what Ethereum shows', async () => {
    const w = world({ home: { state: 'home_ready' } })
    w.acc.remote = {} as unknown as AccountState['remote']
    w.eth.mine({ owners: [K3], request: null })
    w.eth.settle()
    for (let i = 0; i < 3; i++) await pass(w)
    expect([w.now(), w.locked()]).toEqual([['home_ready', 'recovered', 0, 0], true])
  })

  test('the finalize on Ethereum is kept once it is signed, and another goes only at its nonce', async () => {
    const w = world({ home: { state: 'home_ready' } })
    w.eth.n.lost = true
    await pass(w)
    // The count of what is mined is of a world where none of it is.
    w.eth.client.getTransactionCount = async () => 0
    const { txs, at, nonce } = w.other()!.finalize!
    expect([nonce, txs.length]).toEqual([0, 1])
    Object.assign(w.other()!.finalize!, { missed: { since: '2026-12-04T10:00:00Z', times: FINALIZE_MISSES } })
    await pass(w)
    expect(w.eth.n.sent).toEqual([{ gas: RECOVERY_GAS, only: undefined }, { gas: RECOVERY_GAS, only: { nonce: 0, beside: txs } }])
    const again = w.other()!.finalize!
    expect([again.at, again.nonce, again.txs.length, again.txs[0]]).toEqual([at, 0, 2, txs[0]!])
  })

  test('the events of Ethereum are looked for with its own blocks, and in its own pages of a pass', async () => {
    const w = world({ other: { openIn: 100 } })
    w.base.n.now = w.eth.n.now = 3_000n
    // Seen waiting again no sooner than after five minutes of its blocks.
    w.eth.jump(BigInt(RECOVERY_OPEN_EVERY_S / 12 - 1))
    await pass(w)
    expect(w.other()?.openIn).toBe(100)
    w.eth.jump(1n)
    await pass(w)
    expect(w.other()?.openIn).toBe(125)
    // More than one pass reads.
    w.eth.jump(30_000n)
    w.eth.cancel()
    await pass(w)
    expect(w.other()?.seen).toBeUndefined()
    await pass(w)
    expect(w.other()?.seen?.kind).toBe('cancelled')
  })

  test('what is final only after more than an hour is not told as late once it is', async () => {
    const w = world({ home: { state: 'home_ready' } })
    await pass(w)
    w.other()!.finalize!.at = '2026-12-04T10:00:00Z'
    w.eth.settle()
    // The home stays home ready in that pass.
    w.acc.remote = {} as unknown as AccountState['remote']
    const said = await pass(w)
    expect([w.other()?.state, said.filter((l) => l.includes('chain 1'))]).toEqual(['recovered', [expect.stringMatching(/chain 1: final block 101 shows the new passkey/)]])
  })

  test('each Safe says its own of a recovery for other owners', async () => {
    const w = world()
    for (const x of [w.base, w.eth]) x.mine({ request: { newOwners: [stranger], executeAfter: 9_000n } })
    const said = [...(await pass(w)), ...(await pass(w))]
    expect(said).toEqual([expect.stringMatching(/chain 8453: a recovery for other owners/), expect.stringMatching(/chain 1: a recovery for other owners/)])
  })

  test('RC-50: with the flag off nothing is sent, and what others finalize is followed', async () => {
    const w = world({ flag: false, home: { state: 'home_ready' } })
    await pass(w)
    expect(w.now()).toEqual(['home_ready', 'waiting', 0, 0])
    w.eth.mine({ owners: [K3], request: null })
    w.eth.settle()
    await pass(w)
    expect(w.other()?.state).toBe('done')
  })

  test('one cancelled on Ethereum: its record goes, the home and its lock stay; and the other way round', async () => {
    const w = world()
    w.base.n.now = 3_000n
    w.eth.cancel()
    w.eth.settle()
    await pass(w)
    await pass(w)
    expect([w.other(), w.acc.recoveryElsewhere?.[1]?.guardianRecoveryEnded?.how, w.acc.guardianRecovery?.state, w.acc.guardianRecoveryEnded, w.locked()]).toEqual([undefined, 'cancelled', 'waiting', undefined, true])

    const h = world()
    h.base.cancel()
    h.base.settle()
    await pass(h)
    await pass(h)
    expect([h.acc.guardianRecovery, h.acc.guardianRecoveryEnded?.how, h.other()?.state, h.eth.n.sent.length, h.locked()]).toEqual([undefined, 'cancelled', 'waiting', 0, true])
  })

  test('Ethereum that does not answer, or is not read here any more, holds the lock and does not stop the home', async () => {
    const w = world()
    w.eth.n.down = true
    await pass(w)
    w.base.settle()
    await pass(w)
    expect([w.now(), w.locked()]).toEqual([['home_ready', 'waiting', 1, 0], true])
    const gone = world()
    gone.op.siblingBackup = null
    const said = await pass(gone)
    expect(said.filter((l) => l.includes('not followed'))).toEqual([expect.stringContaining('chain 1: not followed, that network is not read here')])
    expect([gone.now(), gone.locked()]).toEqual([['done', 'waiting', 1, 0], true])
  })

  test('RC-24: the progress names both Safes, home first, with one date: the latest, once both are on chain', () => {
    const w = world({ other: { executeAfter: '4500' } })
    const progress = () => w.op.recoveryProgress(ctx, { newOwner: K3 })
    expect(progress()).toMatchObject({ state: 'waiting', readyAt: '4500', targets: [{ chainId: 8453, state: 'waiting', executeAfter: '4000' }, { chainId: 1, state: 'waiting', executeAfter: '4500' }] })
    w.acc.guardianRecovery!.executeAfter = '4600'
    expect(progress()?.readyAt).toBe('4600')
    Object.assign(w.other()!, { state: 'sending', executeAfter: '0' })
    expect(progress()).toMatchObject({ state: 'waiting', readyAt: null, targets: [{ state: 'waiting' }, { state: 'sending', executeAfter: null }] })
    w.acc.recoveryElsewhere![1]!.guardianRecovery = { ...record, chainId: 1, owner: stranger }
    expect(progress()?.targets).toHaveLength(1)
    w.acc.recoveryElsewhere = { 1: { guardianRecoveryEnded: { chainId: 1, safe: ctx.address, owner: K3, requestedAt: record.requestedAt, executeAfter: '4000', how: 'cancelled' } } }
    expect(progress()?.targets.map((t) => t.state)).toEqual(['waiting', 'cancelled'])
  })

  test('ops releases the record of the network it names, by what that network shows', async () => {
    const w = world()
    const release = (chainId?: number) => w.op.releaseGuardianRecovery(ctx.accountKey, 'checked with the person', true, false, chainId)
    expect(await code(release(143))).toBe('NO_RECOVERY_RECORD')
    // It waits there.
    expect(await code(release(1))).not.toBe('OK')
    expect(w.other()).toBeDefined()
    w.eth.mine({ request: null })
    // Another write of the account failed while it was read: what is on it now is what that put back, and it is asked for again.
    const slow = code(release(1))
    w.acc.recoveryElsewhere = structuredClone(w.acc.recoveryElsewhere)
    expect([await slow, w.other()?.state, w.acc.recoverySigned]).toEqual(['RECOVERY_CHANGED', 'waiting', undefined])
    const spy = spyOn(console, 'error').mockImplementation(() => {})
    expect(await release(1)).toEqual({ released: ['waiting'], kept: null })
    spy.mockRestore()
    expect([w.other(), w.acc.guardianRecovery?.state, w.locked()]).toEqual([undefined, 'waiting', true])
    // What is kept there is of another network: what this one shows says nothing of it.
    w.acc.recoveryElsewhere = { 1: { guardianRecovery: { ...record, chainId: 143 } } }
    expect(await code(release(1))).toBe('RECOVERY_CHANGED')
    w.op.siblingBackup = null
    w.acc.recoveryElsewhere = { 1: { guardianRecovery: { ...record, chainId: 1 } } }
    expect(await code(release(1))).toBe('RECOVERY_READ_UNAVAILABLE')
  })

  test('a pass that fails on one of them is told by its network; one that fails before it begins does not stop the next', async () => {
    type Relay = { advance: () => Promise<unknown>; events: { begin: () => void } }
    const w = world()
    const relay = (w.op as unknown as { recoveryRelayOf(c: number): Relay }).recoveryRelayOf(1)
    const { advance } = relay
    relay.advance = async () => Promise.reject(new Error('disk'))
    w.other()!.unknownAt = new Date(Date.now() - 2 * 3_600_000).toISOString()
    expect((await pass(w)).filter((l) => l.includes('the pass that asks for it failed'))).toEqual([expect.stringContaining('chain 1: still not known how it ended')])
    relay.advance = advance
    const { begin } = relay.events
    relay.events.begin = () => {
      throw new Error('not now')
    }
    await expect(pass(w)).rejects.toThrow('not now')
    relay.events.begin = begin
    w.base.settle()
    expect((await pass(w)).filter((l) => l.includes('is still at'))).toEqual([])
    expect(w.now()[0]).toBe('home_ready')
  })
})
