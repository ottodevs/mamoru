import { describe, expect, test } from 'bun:test'
import { decodeFunctionData, encodeFunctionResult, getAddress, pad, type Hex, type PublicClient, type TransactionReceipt } from 'viem'
import { privateKeyToAccount } from 'viem/accounts'
import type { Address } from '@mamoru/domain'
import { address, baseRegistry, safeAbi } from '@mamoru/registry'
import { isRemoveOwnerOnly, ownersAfterRemove } from '@mamoru/account/backup-owner'
import { PASSKEY_SCALARS, SoftwarePasskey } from '../../../packages/scenarios/webauthn/index.ts'
import { BackupOwnerRefusal, BackupOwnerRelay, type BackupAccount, type BackupInFlight, type BackupSubmitBody } from '../src/backup-owner.ts'
import { rawNode } from './raw-node.ts'

// otto/mamoru#594: the relay's other owner change: `removeOwner(prev, owner, 1)`, built from a fresh read, never for the
// passkey signer, never one that leaves this Safe without two methods (two owners, or one and a guardian here), sent only
// for the owner the Worker named, and settled in flight by the owner's absence.

const SIGNER = address('SafeWebAuthnSharedSigner', baseRegistry)
const SAFE = getAddress(`0x${'5a'.repeat(20)}`) as Address
const RELAYER = getAddress(`0x${'ee'.repeat(20)}`) as Address
const ONE_KEY = getAddress(`0x5a7e${'c1'.repeat(18)}`) as Address
const TEAM = getAddress(`0x5a7e${'c2'.repeat(18)}`) as Address
const FILE = getAddress(`0x5a7e${'f1'.repeat(18)}`) as Address
const passkey = new SoftwarePasskey(PASSKEY_SCALARS.a1)
const wallet = privateKeyToAccount('0x8b3a350cf5c34c9194ca85829a2df0ec3153be0318b5e2d3348e872092edffba').address
const wallet2 = privateKeyToAccount('0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d').address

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
const b64url = (b: Uint8Array | string) => Buffer.from(b).toString('base64url')
function assertion(safeTxHash: Hex, prepareId: string, named: Partial<Pick<BackupSubmitBody, 'namedRemove' | 'namedBackup'>>): BackupSubmitBody {
  const a = passkey.assert(safeTxHash)
  return { prepareId, ...named, authenticatorData: b64url(Buffer.from(a.authenticatorData.slice(2), 'hex')), clientDataJSON: b64url(a.clientDataJSON), signature: b64url(der(a.r, a.s)) }
}

/** `during`: what happens while a transaction is simulated, and while a signed one waits for its turn. `send`: another relayer than the one here. `undone`: what is mined changes nothing. */
type World = { owners?: Address[]; guardians?: Address[]; undone?: boolean; during?: { simulating?: () => void; queued?: () => void; /** The Safe's threshold does not come. */ unread?: boolean }; send?: ReturnType<typeof rawNode>['send'] }
function world(o: World = {}) {
  const safe = { owners: o.owners ?? [wallet, SIGNER], nonce: 3n, guardians: o.guardians ?? [] }
  const chain = { block: 100n, relayerNonce: 7 }
  const records = new Map<string, BackupInFlight>()
  const sent: Hex[] = []
  const client = {
    getBlockNumber: async () => chain.block,
    getTransactionCount: async () => chain.relayerNonce,
    getCode: async () => '0x6080',
    readContract: async ({ functionName }: { functionName: string }) => {
      switch (functionName) {
        case 'getOwners':
          return safe.owners
        case 'getThreshold':
          if (o.during?.unread) throw new Error('HTTP 503')
          return 1n
        case 'nonce':
          return safe.nonce
        case 'getModulesPaginated':
          return [[], '0x0000000000000000000000000000000000000001']
        case 'getStorageAt':
          return pad('0x00', { size: 32 })
        case 'isModuleEnabled':
          return safe.guardians.length > 0
        case 'getGuardians':
          return safe.guardians
        case 'threshold':
          return safe.guardians.length ? 1n : 0n
        case 'getRecoveryRequest':
          return { guardiansApprovalCount: 0n, newThreshold: 0n, executeAfter: 0n, newOwners: [] }
        default:
          throw new Error(functionName)
      }
    },
    call: async () => (o.during?.simulating?.(), { data: encodeFunctionResult({ abi: safeAbi, functionName: 'execTransaction', result: true }) }),
  } as unknown as PublicClient
  /** The guardians that stopped counting. */
  const uncounted = new Set<string>()
  const relay = new BackupOwnerRelay({
    chainId: 8453,
    registry: baseRegistry,
    confirmations: 0n,
    client,
    relayer: () => RELAYER,
    uncounted: (g) => g === ONE_KEY || uncounted.has(g),
    inFlight: { get: (k) => records.get(k), set: (k, r) => void records.set(k, r), clear: (k) => void records.delete(k) },
    send: async (tx, onSigned) => {
      if (o.send) return o.send(tx, onSigned)
      o.during?.queued?.()
      // When it throws nothing leaves.
      onSigned(`0x${'ab'.repeat(32)}`, chain.relayerNonce)
      sent.push(tx.data)
      if (o.undone) {
        chain.relayerNonce += 1
        return { hash: `0x${'ab'.repeat(32)}`, receipt: { status: 'reverted', blockNumber: chain.block, logs: [] } as unknown as TransactionReceipt }
      }
      const exec = decodeFunctionData({ abi: safeAbi, data: tx.data })
      const inner = decodeFunctionData({ abi: safeAbi, data: exec.args![2] as Hex })
      expect(inner.functionName).toBe('removeOwner')
      safe.owners = ownersAfterRemove(safe.owners, getAddress(inner.args![1] as Address))
      safe.nonce += 1n
      chain.relayerNonce += 1
      chain.block += 1n
      return { hash: `0x${'ab'.repeat(32)}`, receipt: { status: 'success', blockNumber: chain.block - 1n, logs: [] } as unknown as TransactionReceipt }
    },
  })
  const account: BackupAccount = { accountKey: 'acct-5a7e', safe: SAFE, role: 'home', webauthn: passkey }
  return { safe, relay, account, sent, records, uncounted }
}

const refusal = async (p: Promise<unknown>) => {
  try {
    await p
  } catch (e) {
    if (e instanceof BackupOwnerRefusal) return e.code
    throw e
  }
  return 'none'
}

describe('#594: the relay removes an owner', () => {
  test('prepares exactly removeOwner(prev, owner, 1) from a fresh read, with the set it leaves', async () => {
    const w = world({ owners: [wallet2, wallet, SIGNER] })
    const p = await w.relay.prepare(w.account, { remove: wallet })
    expect(p).toMatchObject({ op: 'remove', prev: wallet2, backup: wallet, owners: [wallet2, wallet, SIGNER], expectedOwners: [wallet2, SIGNER], tx: { nonce: '3' } })
    expect(isRemoveOwnerOnly({ to: p.tx.to, value: 0n, data: p.tx.data, operation: 0, nonce: 3n }, SAFE, wallet2, wallet)).toBe(true)
  })

  test('never the passkey signer, never an owner it does not have', async () => {
    const w = world()
    expect(await refusal(w.relay.prepare(w.account, { remove: SIGNER }))).toBe('SIGNER_REMOVE_SELF')
    expect(await refusal(w.relay.prepare(w.account, { remove: wallet2 }))).toBe('SIGNER_ABSENT')
  })

  test("this Safe's own rule: the last second signer goes only while a guardian is here", async () => {
    expect(await refusal(world().relay.prepare(world().account, { remove: wallet }))).toBe('SIGNER_LAST_METHOD')
    const w = world({ guardians: [FILE] })
    expect((await w.relay.prepare(w.account, { remove: wallet })).expectedOwners).toEqual([SIGNER])
  })

  test("the team's Safe that one key controls is no way back to count on: beside it the last second signer stays (#615)", async () => {
    for (const role of ['home', 'remote', 'sibling'] as const) {
      const remove = (guardians: Address[], owners = [wallet, SIGNER]) => {
        const w = world({ guardians, owners })
        return refusal(w.relay.prepare({ ...w.account, role }, { remove: wallet, ...(role === 'home' ? {} : { intendedOwners: owners.filter((o) => o !== wallet) }) }))
      }
      expect([role, await remove([ONE_KEY])]).toEqual([role, 'SIGNER_LAST_METHOD'])
      expect([role, await remove([FILE, ONE_KEY])]).toEqual([role, 'none'])
      expect([role, await remove([ONE_KEY], [wallet2, wallet, SIGNER])]).toEqual([role, 'none'])
    }
  })

  test("the team's Safe that stops counting between the prepare and the send: the last second signer stays, and nothing is sent (#615)", async () => {
    for (const role of ['home', 'remote', 'sibling'] as const) {
      const sends = async (guardians: Address[], stops: boolean, owners = [wallet, SIGNER]) => {
        const w = world({ guardians, owners })
        const by = { ...w.account, role }
        const p = await w.relay.prepare(by, { remove: wallet, ...(role === 'home' ? {} : { intendedOwners: owners.filter((o) => o !== wallet) }) })
        if (stops) w.uncounted.add(TEAM)
        return [role, await refusal(w.relay.submit(by, assertion(p.safeTxHash, p.prepareId, { namedRemove: wallet }))), w.sent.length]
      }
      expect(await sends([TEAM], true)).toEqual([role, 'SIGNER_LAST_METHOD', 0])
      expect(await sends([TEAM], false)).toEqual([role, 'none', 1])
      // The file beside it, or another signer, is enough.
      expect(await sends([FILE, TEAM], true)).toEqual([role, 'none', 1])
      expect(await sends([TEAM], true, [wallet2, wallet, SIGNER])).toEqual([role, 'none', 1])
    }
  })

  test("the same while it is simulated, while the home is read again and while it waits for its turn: nothing is recorded or sent (#615)", async () => {
    for (const role of ['home', 'remote', 'sibling'] as const) {
      for (const when of ['simulating', 'queued', 'beforeSend'] as const) {
        const sends = async (guardians: Address[]) => {
          const during: World['during'] = {}
          const w = world({ guardians, during })
          const stops = () => void w.uncounted.add(TEAM)
          const by = { ...w.account, role, ...(when === 'beforeSend' ? { beforeSend: async () => stops() } : {}) }
          const p = await w.relay.prepare(by, { remove: wallet, ...(role === 'home' ? {} : { intendedOwners: [SIGNER] }) })
          if (when !== 'beforeSend') during[when] = stops
          return [role, when, await refusal(w.relay.submit(by, assertion(p.safeTxHash, p.prepareId, { namedRemove: wallet }))), w.sent.length, w.records.size, w.safe.owners.length]
        }
        expect(await sends([TEAM])).toEqual([role, when, 'SIGNER_LAST_METHOD', 0, 0, 2])
        expect(await sends([FILE, TEAM])).toEqual([role, when, 'none', 1, 0, 1])
      }
    }
  })

  test("one that was mined without the removal is sent again only while a way back stays, asked once it is signed (#615)", async () => {
    const quiet = console.error
    console.error = () => {}
    try {
      for (const when of ['before', 'queued', 'unread', 'never'] as const) {
        const during: World['during'] = {}
        const w = world({ guardians: [TEAM], during, undone: true })
        const p = await w.relay.prepare(w.account, { remove: wallet })
        expect(await refusal(w.relay.submit(w.account, assertion(p.safeTxHash, p.prepareId, { namedRemove: wallet })))).toBe('BACKUP_PENDING')
        if (when === 'before') w.uncounted.add(TEAM)
        if (when === 'queued') during.queued = () => void w.uncounted.add(TEAM)
        if (when === 'unread') during.unread = true
        expect([when, await w.relay.settleInFlight(w.account.accountKey)]).toEqual([when, expect.objectContaining({ kind: 'pending' })])
        const again = when === 'never'
        expect([when, w.sent.length, w.records.get(w.account.accountKey)?.resends]).toEqual([when, again ? 2 : 1, again ? 1 : undefined])
        // It waits, and goes when there is a way back again.
        w.uncounted.clear()
        Object.assign(during, { queued: undefined, unread: false })
        await w.relay.settleInFlight(w.account.accountKey)
        expect([when, w.sent.length]).toEqual([when, again ? 3 : 2])
      }
    } finally {
      console.error = quiet
    }
  })

  test('over the real relayer: what is refused once it is signed does not leave, and one the node may have is not said to have changed nothing (#615)', async () => {
    const quiet = console.error
    console.error = () => {}
    const chain = rawNode()
    try {
      const sends = async (reading: (w: ReturnType<typeof world>) => void, takes = true) => {
        chain.raw.length = 0
        const w = world({ guardians: [TEAM], send: chain.send })
        const p = await w.relay.prepare(w.account, { remove: wallet })
        Object.assign(chain.node, { reading: async () => reading(w), takes })
        const code = await refusal(w.relay.submit(w.account, assertion(p.safeTxHash, p.prepareId, { namedRemove: wallet })))
        return [code, chain.raw.map((r) => r.hash), [...w.records.values()].map((r) => r.hash)] as const
      }
      expect(await sends((w) => void w.uncounted.add(TEAM))).toEqual(['SIGNER_LAST_METHOD', [], []])
      const fails = () => {
        throw new Error('execution reverted')
      }
      expect(await sends(fails)).toEqual(['BACKUP_SEND_FAILED', [], []])
      const [code, left, recorded] = await sends(() => {}, false)
      expect([code, left.length]).toEqual(['BACKUP_PENDING', 1])
      expect(recorded).toEqual(left)
    } finally {
      chain.stop()
      console.error = quiet
    }
  })

  test('a follower must end with the home set it was given', async () => {
    const w = world({ owners: [wallet2, wallet, SIGNER] })
    const follower = { ...w.account, role: 'remote' as const }
    expect(await refusal(w.relay.prepare(follower, { remove: wallet }))).toBe('BACKUP_HOME_FIRST')
    expect(await refusal(w.relay.prepare(follower, { remove: wallet, intendedOwners: [wallet, SIGNER] }))).toBe('BACKUP_ORDER_MISMATCH')
    expect((await w.relay.prepare(follower, { remove: wallet, intendedOwners: [wallet2, SIGNER] })).expectedOwners).toEqual([wallet2, SIGNER])
  })

  test('sent only for the owner the Worker named; settled by its absence; a second submit of the same approval is refused', async () => {
    const w = world({ owners: [wallet2, wallet, SIGNER] })
    const p = await w.relay.prepare(w.account, { remove: wallet })
    // the add's name does not send a removal, nor another owner's
    expect(await refusal(w.relay.submit(w.account, assertion(p.safeTxHash, p.prepareId, { namedBackup: wallet })))).toBe('BACKUP_NOT_NAMED')
    const p2 = await w.relay.prepare(w.account, { remove: wallet })
    expect(await refusal(w.relay.submit(w.account, assertion(p2.safeTxHash, p2.prepareId, { namedRemove: wallet2 })))).toBe('BACKUP_NOT_NAMED')
    expect(w.sent).toEqual([])
    const p3 = await w.relay.prepare(w.account, { remove: wallet })
    const done = await w.relay.submit(w.account, assertion(p3.safeTxHash, p3.prepareId, { namedRemove: wallet }))
    expect(done).toMatchObject({ state: 'done', op: 'remove', backup: wallet, owners: [wallet2, SIGNER] })
    expect(w.sent.length).toBe(1)
    expect(w.records.size).toBe(0)
    expect(await refusal(w.relay.submit(w.account, assertion(p3.safeTxHash, p3.prepareId, { namedRemove: wallet })))).toBe('PREPARE_NOT_FOUND')
  })
})
