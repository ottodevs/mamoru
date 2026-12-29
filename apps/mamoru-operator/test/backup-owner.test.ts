import { describe, expect, test } from 'bun:test'
import { decodeFunctionData, encodeFunctionData, encodeFunctionResult, getAddress, pad, type Hex, type PublicClient, type TransactionReceipt } from 'viem'
import { privateKeyToAccount } from 'viem/accounts'
import { secondsToBlocks, type Address } from '@mamoru/domain'
import { address, baseRegistry, ethereumRegistry, monadRegistry, safeAbi, type Registry } from '@mamoru/registry'
import { backupOwnerChallenge, isAddOwnerOnly } from '@mamoru/account/backup-owner'
import { encodeWebAuthnSignature } from '@mamoru/account/live'
import { passkeyOwner, passkeyProofChallenge } from '@mamoru/account/passkey-owner'
import { PASSKEY_SCALARS, SoftwarePasskey } from '../../../packages/scenarios/webauthn/index.ts'
import { BACKUP_CONFIRM_POLL_MS, BACKUP_CONFIRM_SECONDS, BACKUP_CONFIRM_WAIT_MS, BACKUP_MAX_RESENDS, BACKUP_PREPARE_TTL_MS, BackupOwnerRefusal, BackupOwnerRelay, EXECUTION_SUCCESS_TOPIC, executed, type BackupAccount, type BackupInFlight, type BackupSubmitBody } from '../src/backup-owner.ts'

// otto/mamoru#507: the operator side of the backup owner relay, on a Safe answered by a fake node. The passkey is the
// software authenticator, so the signature path is the one a browser assertion takes (browserOwnerSignature +
// verifyOwnerSignature). The Base fork run of the same class, behind the Worker's routes, is test/backup-owner-fork.test.ts
// in apps/mamoru-app.

const SIGNER = address('SafeWebAuthnSharedSigner', baseRegistry)
const SAFE = getAddress(`0x${'5a'.repeat(20)}`) as Address
const RELAYER = getAddress(`0x${'ee'.repeat(20)}`) as Address
const passkey = new SoftwarePasskey(PASSKEY_SCALARS.a1)
const other = new SoftwarePasskey(PASSKEY_SCALARS.a2)
const backupKey = privateKeyToAccount('0x8b3a350cf5c34c9194ca85829a2df0ec3153be0318b5e2d3348e872092edffba')
const strangerKey = privateKeyToAccount('0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d')
const T0 = Date.parse('2026-12-03T10:00:00Z')
/** BACKUP_CONFIRM_SECONDS in Base blocks (200 ms), and the blocks Base makes while a submit sleeps one poll. */
const BACKUP_CONFIRMATIONS = secondsToBlocks(8453, BACKUP_CONFIRM_SECONDS)
const BLOCKS_PER_POLL = secondsToBlocks(8453, BACKUP_CONFIRM_POLL_MS / 1000)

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
/** `namedBackup`: what the Worker adds, the backup it named for this account (#539). */
function assertion(key: SoftwarePasskey, safeTxHash: Hex, prepareId: string, namedBackup: Address | null = backupKey.address): BackupSubmitBody {
  const a = key.assert(safeTxHash)
  return { prepareId, ...(namedBackup ? { namedBackup } : {}), authenticatorData: b64url(Buffer.from(a.authenticatorData.slice(2), 'hex')), clientDataJSON: b64url(a.clientDataJSON), signature: b64url(der(a.r, a.s)) }
}

/**
 * A Safe on a fake node: owners, threshold, nonce; `send` runs an add the way Safe does (new owner first, nonce + 1).
 * sendFails: 'before' nothing is signed; 'after' the add lands and the receipt wait fails; 'unmined' it is signed and
 * broadcast, the receipt wait fails and nothing is mined yet (`mine()` lands it later, `useRelayerNonce()` drops it).
 */
function world(o: { owners?: Address[]; threshold?: bigint; code?: boolean; simulate?: boolean; sendFails?: 'before' | 'after' | 'unmined'; unreadable?: boolean; chainId?: number; registry?: Registry } = {}) {
  const safe = { owners: o.owners ?? [SIGNER], threshold: o.threshold ?? 1n, nonce: 3n, code: o.code ?? true }
  /** `gate`: the next head read waits on it (a read that answers late); `stalled`: no block is produced while a submit waits; `readAt`: the blocks the in-flight reads asked for. */
  const chain = { block: 100n, relayerNonce: 7, unreadable: o.unreadable ?? false, gate: null as Promise<void> | null, stalled: false, slept: 0, readAt: [] as bigint[] }
  let now = T0
  const sent: Hex[] = []
  const records = new Map<string, BackupInFlight>()
  let mempool: Hex | null = null
  const client = {
    getBlockNumber: async () => {
      const g = chain.gate
      chain.gate = null
      const head = chain.block
      if (g) await g
      return head
    },
    getTransactionCount: async () => {
      if (chain.unreadable) throw new Error('header not found')
      return chain.relayerNonce
    },
    getCode: async () => (safe.code ? '0x6080' : '0x'),
    readContract: async ({ functionName, blockNumber }: { functionName: string; blockNumber?: bigint }) => {
      if (blockNumber !== undefined && functionName === 'nonce') chain.readAt.push(blockNumber)
      if (chain.unreadable && functionName === 'getOwners') throw new Error('header not found')
      switch (functionName) {
        case 'getOwners':
          return safe.owners
        case 'getThreshold':
          return safe.threshold
        case 'nonce':
          return safe.nonce
        case 'getModulesPaginated':
          return [[], '0x0000000000000000000000000000000000000001']
        case 'getStorageAt':
          return pad('0x00', { size: 32 })
        default:
          throw new Error(functionName)
      }
    },
    call: async () => ({ data: encodeFunctionResult({ abi: safeAbi, functionName: 'execTransaction', result: o.simulate ?? true }) }),
  } as unknown as PublicClient
  const add = (data: Hex) => {
    // The relay sends execTransaction(to=SAFE, data=addOwnerWithThreshold(backup,1), ...): read the backup out of it.
    const exec = decodeFunctionData({ abi: safeAbi, data })
    const inner = decodeFunctionData({ abi: safeAbi, data: exec.args![2] as Hex })
    safe.owners = [getAddress(inner.args![0] as Address), ...safe.owners]
    safe.nonce += 1n
  }
  const relay = new BackupOwnerRelay({
    uncounted: () => false,
    chainId: o.chainId ?? 8453,
    registry: o.registry ?? baseRegistry,
    // otto/mamoru#508: another chain's depth in blocks differs; these tests mine past it at once.
    ...(o.chainId && o.chainId !== 8453 ? { confirmations: 0n } : {}),
    client,
    relayer: () => RELAYER,
    now: () => now,
    // Base's blocks of one poll, while a submit waits for its add to be deep enough (none when stalled).
    sleep: async () => {
      chain.slept += 1
      if (!chain.stalled) chain.block += BLOCKS_PER_POLL
    },
    inFlight: { get: (k) => records.get(k), set: (k, r) => void records.set(k, r), clear: (k) => void records.delete(k) },
    send: async (tx, onSigned) => {
      sent.push(tx.data)
      if (o.sendFails === 'before') throw new Error('provider refused')
      onSigned(`0x${'ab'.repeat(32)}`, chain.relayerNonce)
      if (o.sendFails === 'unmined') {
        mempool = tx.data
        throw new Error('receipt timed out')
      }
      add(tx.data)
      chain.relayerNonce += 1
      chain.block += 1n
      if (o.sendFails === 'after') throw new Error('receipt timed out')
      return { hash: `0x${'ab'.repeat(32)}`, receipt: { status: 'success', logs: [], blockNumber: chain.block } as unknown as TransactionReceipt }
    },
  })
  const mine = () => {
    if (mempool) add(mempool)
    mempool = null
    chain.relayerNonce += 1
    chain.block += 1n
  }
  /** Another relayer transaction takes the add's relayer nonce: the add can never be mined. */
  const useRelayerNonce = () => {
    mempool = null
    chain.relayerNonce += 1
    chain.block += 1n
  }
  return { safe, chain, relay, sent, records, mine, useRelayerNonce, tick: (ms: number) => (now += ms), sendMode: (m: typeof o.sendFails) => (o.sendFails = m) }
}

const account: BackupAccount = { accountKey: 'acct-1', safe: SAFE, role: 'home', webauthn: { x: passkey.x, y: passkey.y } }

async function proofFor(key = backupKey, o: { account?: Address; nonce?: string; issuedAt?: string } = {}) {
  const nonce = o.nonce ?? 'nonce-0000000001'
  const issuedAt = o.issuedAt ?? new Date(T0).toISOString()
  const message = backupOwnerChallenge({ account: o.account ?? SAFE, backup: key.address, nonce, issuedAt })
  return { backup: key.address, nonce, issuedAt, proof: { kind: 'wallet', address: key.address, message, signature: await key.signMessage({ message }) } }
}

async function refusal(p: Promise<unknown>): Promise<string> {
  try {
    await p
  } catch (e) {
    if (e instanceof BackupOwnerRefusal) return e.code
    throw e
  }
  throw new Error('not refused')
}

describe('backup owner relay, operator side (#507)', () => {
  test('prepares only addOwnerWithThreshold(backup, 1) on the Safe itself, sends it with the passkey signature, owners [backup, signer]', async () => {
    const w = world()
    const p = await w.relay.prepare(account, await proofFor())
    expect(p.tx).toEqual({ to: SAFE, value: '0', data: encodeFunctionData({ abi: safeAbi, functionName: 'addOwnerWithThreshold', args: [backupKey.address, 1n] }), operation: 0, nonce: '3' })
    expect(isAddOwnerOnly({ ...p.tx, value: 0n, nonce: 3n }, SAFE, backupKey.address)).toBe(true)
    expect(p.expectedOwners).toEqual([backupKey.address, SIGNER])
    const done = await w.relay.submit(account, assertion(passkey, p.safeTxHash, p.prepareId))
    expect(done).toMatchObject({ state: 'done', owners: [backupKey.address, SIGNER], backup: backupKey.address })
    expect(w.sent).toHaveLength(1)
    // execTransaction's selector, to the Safe
    expect(w.sent[0]!.slice(0, 10)).toBe(encodeFunctionData({ abi: safeAbi, functionName: 'execTransaction', args: [SAFE, 0n, '0x', 0, 0n, 0n, 0n, SAFE, SAFE, '0x'] }).slice(0, 10))
  })

  test('#496: a second passkey is a backup like any other: its proxy is added, the first passkey signing', async () => {
    const w = world()
    const owner = passkeyOwner(other.x, other.y, baseRegistry)
    const nonce = 'nonce-0000000496'
    const issuedAt = new Date(T0).toISOString()
    const message = backupOwnerChallenge({ account: SAFE, backup: owner.address, nonce, issuedAt })
    const proof = (by: SoftwarePasskey) => ({
      kind: 'passkey',
      address: owner.address,
      message,
      signature: encodeWebAuthnSignature(by.assert(passkeyProofChallenge(message))),
      passkey: { x: `0x${other.x.toString(16).padStart(64, '0')}`, y: `0x${other.y.toString(16).padStart(64, '0')}` },
    })
    // Signed by the first passkey instead of the second: not a proof for this proxy.
    expect(await refusal(w.relay.prepare(account, { backup: owner.address, nonce, issuedAt, proof: proof(passkey) }))).toBe('BACKUP_PROOF_BAD_SIGNATURE')
    const p = await w.relay.prepare(account, { backup: owner.address, nonce, issuedAt, proof: proof(other) })
    expect(p.expectedOwners).toEqual([owner.address, SIGNER])
    // The second passkey cannot sign the add itself (it is not an owner yet, and this relay takes the shared signer only).
    expect(await refusal(w.relay.submit(account, assertion(other, p.safeTxHash, p.prepareId, owner.address)))).toBe('BAD_SIGNATURE')
    const q = await w.relay.prepare(account, { backup: owner.address, nonce, issuedAt, proof: proof(other) })
    expect(await w.relay.submit(account, assertion(passkey, q.safeTxHash, q.prepareId, owner.address))).toMatchObject({ state: 'done', owners: [owner.address, SIGNER] })
  })

  test('a prepare id is single use: replayed after a send, refused; nothing more is sent', async () => {
    const w = world()
    const p = await w.relay.prepare(account, await proofFor())
    const sig = assertion(passkey, p.safeTxHash, p.prepareId)
    await w.relay.submit(account, sig)
    expect(await refusal(w.relay.submit(account, sig))).toBe('PREPARE_NOT_FOUND')
    expect(w.sent).toHaveLength(1)
  })

  test('expired prepare refused, and spent by the refusal', async () => {
    const w = world()
    const p = await w.relay.prepare(account, await proofFor())
    w.tick(BACKUP_PREPARE_TTL_MS + 1)
    const sig = assertion(passkey, p.safeTxHash, p.prepareId)
    expect(await refusal(w.relay.submit(account, sig))).toBe('PREPARE_EXPIRED')
    expect(await refusal(w.relay.submit(account, sig))).toBe('PREPARE_NOT_FOUND')
    expect(w.sent).toHaveLength(0)
  })

  test("another account's prepare is not found; another passkey's signature is refused before any send", async () => {
    const w = world()
    const p = await w.relay.prepare(account, await proofFor())
    expect(await refusal(w.relay.submit({ ...account, accountKey: 'acct-2' }, assertion(passkey, p.safeTxHash, p.prepareId)))).toBe('PREPARE_NOT_FOUND')
    const q = await w.relay.prepare(account, await proofFor())
    expect(await refusal(w.relay.submit(account, assertion(other, q.safeTxHash, q.prepareId)))).toBe('BAD_SIGNATURE')
    expect(w.sent).toHaveLength(0)
  })

  test('the proof is checked again: missing, for another account, from another key, too old', async () => {
    const w = world()
    expect(await refusal(w.relay.prepare(account, { backup: backupKey.address }))).toBe('BACKUP_PROOF_MISSING')
    expect(await refusal(w.relay.prepare(account, await proofFor(backupKey, { account: getAddress(`0x${'66'.repeat(20)}`) })))).toBe('BACKUP_PROOF_WRONG_MESSAGE')
    const forged = await proofFor(strangerKey)
    expect(await refusal(w.relay.prepare(account, { ...forged, backup: backupKey.address }))).toBe('BACKUP_PROOF_MISMATCH')
    const wrongSigner = await proofFor()
    const { message } = wrongSigner.proof
    expect(await refusal(w.relay.prepare(account, { ...wrongSigner, proof: { ...wrongSigner.proof, signature: await strangerKey.signMessage({ message }) } }))).toBe('BACKUP_PROOF_BAD_SIGNATURE')
    expect(await refusal(w.relay.prepare(account, await proofFor(backupKey, { issuedAt: new Date(T0 - 11 * 60_000).toISOString() })))).toBe('BACKUP_PROOF_EXPIRED')
  })

  test('refused: the passkey signer, the Safe itself, already an owner, threshold not 1, no passkey owner, not deployed', async () => {
    expect(await refusal(world().relay.prepare(account, { ...(await proofFor()), backup: SIGNER }))).toBe('BACKUP_NOT_ALLOWED')
    expect(await refusal(world().relay.prepare(account, { ...(await proofFor()), backup: SAFE }))).toBe('BACKUP_NOT_ALLOWED')
    expect(await refusal(world({ owners: [backupKey.address, SIGNER] }).relay.prepare(account, await proofFor()))).toBe('BACKUP_PRESENT')
    expect(await refusal(world({ owners: [strangerKey.address, SIGNER], threshold: 2n }).relay.prepare(account, await proofFor()))).toBe('BACKUP_BLOCKED')
    expect(await refusal(world({ owners: [strangerKey.address] }).relay.prepare(account, await proofFor()))).toBe('BACKUP_BLOCKED')
    expect(await refusal(world({ code: false }).relay.prepare(account, await proofFor()))).toBe('BACKUP_SAFE_NOT_DEPLOYED')
  })

  test('a Safe other than the home needs the owner set the home ended with, in the same order', async () => {
    const remote: BackupAccount = { ...account, role: 'remote' }
    expect(await refusal(world().relay.prepare(remote, await proofFor()))).toBe('BACKUP_HOME_FIRST')
    expect(await refusal(world().relay.prepare(remote, { ...(await proofFor()), intendedOwners: [SIGNER, backupKey.address] }))).toBe('BACKUP_ORDER_MISMATCH')
    const ok = await world().relay.prepare(remote, { ...(await proofFor()), intendedOwners: [backupKey.address, SIGNER] })
    expect(ok.expectedOwners).toEqual([backupKey.address, SIGNER])
  })

  test('#508: a following Safe (Monad design C, Ethereum) adds the home\'s newest owner with no proof of its own, the passkey signing that chain\'s hash', async () => {
    for (const [chainId, registry, role] of [[143, monadRegistry, 'remote'], [1, ethereumRegistry, 'sibling']] as const) {
      const w = world({ chainId, registry })
      const follower: BackupAccount = { ...account, role }
      const p = await w.relay.prepare(follower, { backup: backupKey.address, intendedOwners: [backupKey.address, SIGNER] })
      expect(p.chainId).toBe(chainId)
      expect(p.expectedOwners).toEqual([backupKey.address, SIGNER])
      // the same tx on Base hashes differently: a Base signature does not pass here
      const base = await world().relay.prepare(account, await proofFor())
      expect(base.safeTxHash).not.toBe(p.safeTxHash)
      expect(await refusal(w.relay.submit(follower, assertion(passkey, base.safeTxHash, p.prepareId)))).toBe('BAD_SIGNATURE')
      const q = await w.relay.prepare(follower, { backup: backupKey.address, intendedOwners: [backupKey.address, SIGNER] })
      const done = await w.relay.submit(follower, assertion(passkey, q.safeTxHash, q.prepareId))
      expect(done).toMatchObject({ state: 'done', chainId, owners: [backupKey.address, SIGNER] })
      // in sync now: nothing more to add
      expect(await refusal(w.relay.prepare(follower, { backup: backupKey.address, intendedOwners: [backupKey.address, SIGNER] }))).toBe('BACKUP_PRESENT')
    }
  })

  test('#508: a following Safe adds nothing but the home\'s newest owner: another backup, a set two adds away, a reserved address', async () => {
    const remote: BackupAccount = { ...account, role: 'remote' }
    const w = world({ chainId: 143, registry: monadRegistry })
    expect(await refusal(w.relay.prepare(remote, { backup: strangerKey.address, intendedOwners: [backupKey.address, SIGNER] }))).toBe('BACKUP_ORDER_MISMATCH')
    expect(await refusal(w.relay.prepare(remote, { backup: backupKey.address, intendedOwners: [backupKey.address, strangerKey.address, SIGNER] }))).toBe('BACKUP_ORDER_MISMATCH')
    expect(await refusal(w.relay.prepare(remote, { backup: SIGNER, intendedOwners: [SIGNER, SIGNER] }))).toBe('BACKUP_NOT_ALLOWED')
    expect(w.relay.held()).toBe(0)
  })

  test('a Safe that moved since the prepare is not sent to; a simulation that fails sends nothing', async () => {
    const w = world()
    const p = await w.relay.prepare(account, await proofFor())
    w.safe.nonce += 1n
    expect(await refusal(w.relay.submit(account, assertion(passkey, p.safeTxHash, p.prepareId)))).toBe('BACKUP_STALE')
    const s = world({ simulate: false })
    const q = await s.relay.prepare(account, await proofFor())
    expect(await refusal(s.relay.submit(account, assertion(passkey, q.safeTxHash, q.prepareId)))).toBe('BACKUP_SIMULATION_FAILED')
    expect([...w.sent, ...s.sent]).toHaveLength(0)
  })

  test('a send that errored: done when the chain shows the owner, failed when it does not', async () => {
    const landed = world({ sendFails: 'after' })
    const p = await landed.relay.prepare(account, await proofFor())
    expect(await landed.relay.submit(account, assertion(passkey, p.safeTxHash, p.prepareId))).toMatchObject({ state: 'done', owners: [backupKey.address, SIGNER] })
    const lost = world({ sendFails: 'before' })
    const q = await lost.relay.prepare(account, await proofFor())
    expect(await refusal(lost.relay.submit(account, assertion(passkey, q.safeTxHash, q.prepareId)))).toBe('BACKUP_SEND_FAILED')
  })

  test('#498: sent and not mined when the receipt wait fails: pending, recorded, and every later prepare or submit refused until the chain settles it', async () => {
    const w = world({ sendFails: 'unmined' })
    const p = await w.relay.prepare(account, await proofFor())
    expect(await refusal(w.relay.submit(account, assertion(passkey, p.safeTxHash, p.prepareId)))).toBe('BACKUP_PENDING')
    expect(w.records.get(account.accountKey)).toMatchObject({ safe: SAFE, backup: backupKey.address, safeTxHash: p.safeTxHash, safeNonce: '3', relayerNonce: 7 })
    expect(await refusal(w.relay.prepare(account, await proofFor()))).toBe('BACKUP_PENDING')
    // an unreadable chain settles nothing
    w.chain.unreadable = true
    expect(await w.relay.resolveInFlight(account.accountKey)).toMatchObject({ kind: 'pending' })
    w.chain.unreadable = false
    expect(w.records.has(account.accountKey)).toBe(true)
    // mined later: landed, and the record is gone
    w.mine()
    expect(await w.relay.resolveInFlight(account.accountKey)).toEqual({ kind: 'landed', owners: [backupKey.address, SIGNER] })
    expect(w.records.has(account.accountKey)).toBe(false)
    expect(await w.relay.resolveInFlight(account.accountKey)).toBeNull()
  })

  test("#498: the relayer's nonce used without the add does not drop it (the signed add still runs from anyone): it is sent again, at most BACKUP_MAX_RESENDS times", async () => {
    const w = world({ sendFails: 'unmined' })
    const p = await w.relay.prepare(account, await proofFor())
    expect(await refusal(w.relay.submit(account, assertion(passkey, p.safeTxHash, p.prepareId)))).toBe('BACKUP_PENDING')
    const first = w.records.get(account.accountKey)!
    expect(first.exec).toBe(w.sent[0]!)
    w.useRelayerNonce()
    expect(await w.relay.resolveInFlight(account.accountKey)).toMatchObject({ kind: 'pending', resend: true })
    expect(w.records.has(account.accountKey)).toBe(true)
    // the tick's step sends the same exec again; it lands
    w.sendMode(undefined)
    expect(await w.relay.settleInFlight(account.accountKey)).toEqual({ kind: 'landed', owners: [backupKey.address, SIGNER] })
    expect(w.sent).toHaveLength(2)
    expect(w.sent[1]).toBe(first.exec)
    expect(w.records.has(account.accountKey)).toBe(false)
    // never mined however often it is sent: after BACKUP_MAX_RESENDS, exhausted and still held
    const x = world({ sendFails: 'unmined' })
    const q0 = await x.relay.prepare(account, await proofFor())
    expect(await refusal(x.relay.submit(account, assertion(passkey, q0.safeTxHash, q0.prepareId)))).toBe('BACKUP_PENDING')
    for (let i = 0; i < BACKUP_MAX_RESENDS; i++) {
      x.useRelayerNonce()
      expect(await x.relay.settleInFlight(account.accountKey)).toMatchObject({ kind: 'pending' })
    }
    x.useRelayerNonce()
    expect(await x.relay.settleInFlight(account.accountKey)).toMatchObject({ kind: 'exhausted' })
    expect(x.records.get(account.accountKey)?.resends).toBe(BACKUP_MAX_RESENDS)
  })

  test('#498: no resend while the add is still being sent, and none without the signed calldata', async () => {
    const w = world({ sendFails: 'unmined' })
    const p = await w.relay.prepare(account, await proofFor())
    expect(await refusal(w.relay.submit(account, assertion(passkey, p.safeTxHash, p.prepareId)))).toBe('BACKUP_PENDING')
    w.useRelayerNonce()
    const rec = w.records.get(account.accountKey)!
    w.records.set(account.accountKey, { ...rec, exec: undefined as unknown as Hex })
    expect(await w.relay.settleInFlight(account.accountKey)).toMatchObject({ kind: 'exhausted' })
    expect(w.sent).toHaveLength(1)
    // two settles at once: one sends, the other does not
    w.records.set(account.accountKey, rec)
    const both = await Promise.all([w.relay.settleInFlight(account.accountKey), w.relay.settleInFlight(account.accountKey)])
    expect(w.sent).toHaveLength(2)
    expect(both.every((o) => o?.kind === 'pending')).toBe(true)
  })

  test("#498: an add in flight is dropped only when the Safe's nonce moved past it without the backup", async () => {
    const v = world({ sendFails: 'unmined' })
    const q = await v.relay.prepare(account, await proofFor())
    expect(await refusal(v.relay.submit(account, assertion(passkey, q.safeTxHash, q.prepareId)))).toBe('BACKUP_PENDING')
    v.safe.nonce += 1n
    expect(await v.relay.resolveInFlight(account.accountKey)).toMatchObject({ kind: 'dropped' })
  })

  test('#498: a send refused before it was signed leaves no record', async () => {
    const w = world({ sendFails: 'before' })
    const p = await w.relay.prepare(account, await proofFor())
    expect(await refusal(w.relay.submit(account, assertion(passkey, p.safeTxHash, p.prepareId)))).toBe('BACKUP_SEND_FAILED')
    expect(w.records.size).toBe(0)
  })

  test('#539: a settle whose read started before another settle sent the add again sends nothing (its outcome is about the earlier send)', async () => {
    const w = world({ sendFails: 'unmined' })
    const p = await w.relay.prepare(account, await proofFor())
    expect(await refusal(w.relay.submit(account, assertion(passkey, p.safeTxHash, p.prepareId)))).toBe('BACKUP_PENDING')
    w.useRelayerNonce()
    let answer!: () => void
    w.chain.gate = new Promise((r) => (answer = r))
    // A reads the chain and its answer comes late; B reads, sends again, and finishes first
    const a = w.relay.settleInFlight(account.accountKey)
    const b = await w.relay.settleInFlight(account.accountKey)
    expect(b).toMatchObject({ kind: 'pending' })
    expect(w.sent).toHaveLength(2)
    expect(w.records.get(account.accountKey)?.resends).toBe(1)
    answer()
    expect(await a).toMatchObject({ kind: 'pending', why: 'sent again meanwhile' })
    expect(w.sent).toHaveLength(2)
    expect(w.records.get(account.accountKey)?.resends).toBe(1)
  })

  test('#539: a later prepare (another backup) replaces the held one: the earlier backup, though still named, is not sent', async () => {
    const w = world()
    const p = await w.relay.prepare(account, await proofFor())
    await w.relay.prepare(account, await proofFor(strangerKey))
    expect(await refusal(w.relay.submit(account, assertion(passkey, p.safeTxHash, p.prepareId)))).toBe('PREPARE_NOT_FOUND')
    expect(w.sent).toHaveLength(0)
  })

  test('#539: only the add of the backup the Worker named is sent; missing or another, refused and spent, nothing sent', async () => {
    const w = world()
    const p = await w.relay.prepare(account, await proofFor())
    expect(await refusal(w.relay.submit(account, assertion(passkey, p.safeTxHash, p.prepareId, strangerKey.address)))).toBe('BACKUP_NOT_NAMED')
    expect(await refusal(w.relay.submit(account, assertion(passkey, p.safeTxHash, p.prepareId)))).toBe('PREPARE_NOT_FOUND')
    const q = await w.relay.prepare(account, await proofFor())
    expect(await refusal(w.relay.submit(account, assertion(passkey, q.safeTxHash, q.prepareId, null)))).toBe('BACKUP_NOT_NAMED')
    expect(w.sent).toHaveLength(0)
    const r = await w.relay.prepare(account, await proofFor())
    expect(await w.relay.submit(account, assertion(passkey, r.safeTxHash, r.prepareId))).toMatchObject({ state: 'done' })
  })

  test(`#539: an add in flight is settled ${BACKUP_CONFIRMATIONS} blocks under the head; a submit waits for its block to be that deep, else pending`, async () => {
    const w = world()
    const p = await w.relay.prepare(account, await proofFor())
    expect(await w.relay.submit(account, assertion(passkey, p.safeTxHash, p.prepareId))).toMatchObject({ state: 'done', owners: [backupKey.address, SIGNER] })
    // mined at 101: done once the head is 101 + BACKUP_CONFIRMATIONS, read there
    expect(w.chain.slept).toBe(Number(BACKUP_CONFIRMATIONS / BLOCKS_PER_POLL))
    expect(w.chain.readAt.at(-1)).toBe(101n)
    expect(w.records.size).toBe(0)
    // no block comes: after BACKUP_CONFIRM_WAIT_MS it answers pending and keeps the record (the tick settles it later)
    const s = world()
    s.chain.stalled = true
    const q = await s.relay.prepare(account, await proofFor())
    expect(await refusal(s.relay.submit(account, assertion(passkey, q.safeTxHash, q.prepareId)))).toBe('BACKUP_PENDING')
    expect(s.chain.slept).toBe(BACKUP_CONFIRM_WAIT_MS / BACKUP_CONFIRM_POLL_MS)
    expect(s.records.has(account.accountKey)).toBe(true)
    s.chain.block += BACKUP_CONFIRMATIONS
    expect(await s.relay.resolveInFlight(account.accountKey)).toMatchObject({ kind: 'landed' })
    expect(s.chain.readAt.at(-1)).toBe(s.chain.block - BACKUP_CONFIRMATIONS)
  })

  test('#539: the depth fits in the submit wait; Base is 30 blocks (200 ms, measured 4 Dec: 10,000 blocks in 2,000 s); a chain without a block time refuses to build', () => {
    expect(BACKUP_CONFIRM_SECONDS * 1000).toBeLessThanOrEqual(BACKUP_CONFIRM_WAIT_MS - BACKUP_CONFIRM_POLL_MS)
    expect(BACKUP_CONFIRMATIONS).toBe(30n)
    const deps = { uncounted: () => false, registry: baseRegistry, client: {} as PublicClient, relayer: () => RELAYER, send: async () => ({}) as never, inFlight: { get: () => undefined, set: () => {}, clear: () => {} } }
    // chainOf's own refusal, not any other error of the constructor (ChainDescriptor.blockTimeMs is a required number)
    expect(() => new BackupOwnerRelay({ ...deps, chainId: 999_999 })).toThrow('chain id 999999 is not in SUPPORTED_CHAINS')
  })

  test('executed() wants the Safe and the exact hash in ExecutionSuccess', () => {
    const hash = `0x${'12'.repeat(32)}` as Hex
    const log = (addr: Address, h: Hex) => ({ address: addr, topics: [EXECUTION_SUCCESS_TOPIC], data: `${h}${'0'.repeat(64)}` })
    expect(executed({ status: 'success', logs: [log(SAFE, hash)] } as never, SAFE, hash)).toBe(true)
    expect(executed({ status: 'success', logs: [log(RELAYER, hash)] } as never, SAFE, hash)).toBe(false)
    expect(executed({ status: 'success', logs: [log(SAFE, `0x${'34'.repeat(32)}`)] } as never, SAFE, hash)).toBe(false)
    expect(executed({ status: 'reverted', logs: [log(SAFE, hash)] } as never, SAFE, hash)).toBe(false)
  })
})
