import { describe, expect, spyOn, test } from 'bun:test'
import { decodeFunctionData, encodeFunctionResult, getAddress, keccak256, pad, stringToHex, toHex, zeroAddress, type Hex, type PublicClient, type TransactionReceipt } from 'viem'
import { privateKeyToAccount } from 'viem/accounts'
import type { AccountContext, Address, OwnerSignature } from '@mamoru/domain'
import { address, baseRegistry, safeAbi } from '@mamoru/registry'
import { POLICIES } from '@mamoru/policy'
import { backupOwnerChallenge, safeTxHashOf } from '@mamoru/account/backup-owner'
import { accountSetup, counterfactualAddress } from '@mamoru/account/recovery'
import { webAuthnSigner } from '@mamoru/account/safe'
import { cancelRecoveryTx, guardianSetupTx, isCancelRecoveryOnly, isGuardianSetupOnly, RECOVERY_MODULE, socialRecoveryModuleAbi } from '@mamoru/account/guardian'
import { approvingSigner, passkeyOwner } from '@mamoru/account/passkey-owner'
import { recoveryModuleCode } from '../../../packages/scenarios/recovery-module/index.ts'
import { PASSKEY_SCALARS, SoftwarePasskey } from '../../../packages/scenarios/webauthn/index.ts'
import { UNREAD } from '../src/approver.ts'
import { BackupOwnerRefusal } from '../src/backup-owner.ts'
import { GUARDIAN_MAX_OWN, GUARDIAN_MAX_PREPARED, GUARDIAN_PREPARE_TTL_MS, GUARDIAN_SETUP_TTL_MS, GuardianRelay, type GuardianAccount, type GuardianAction } from '../src/guardian.ts'
import { HttpError, Operator, type OperatorConfig } from '../src/operator.ts'
import { RemotePeer } from '../src/remote-peer.ts'
import type { Relayer } from '../src/relayer.ts'
import type { AccountState, StateStore } from '../src/state.ts'
import { twoLike } from './guardian-world.ts'

// otto/mamoru#512: the operator side of the recovery file as guardian on an existing account (setup and the passkey's
// cancel), on a Safe and a SocialRecoveryModule answered by a fake node, with the software passkey. The same flow against
// the deployed module on Base and Monad forks is packages/account/guardian/guardian.fork.test.ts (planGuardian, cancel).

const SIGNER = address('SafeWebAuthnSharedSigner', baseRegistry)
const SAFE7579 = address('Safe7579', baseRegistry)
const SAFE = getAddress(`0x${'5a'.repeat(20)}`) as Address
const EXECUTION_SUCCESS = keccak256(stringToHex('ExecutionSuccess(bytes32,uint256)'))
const RELAYER = getAddress(`0x${'ee'.repeat(20)}`) as Address
const passkey = new SoftwarePasskey(PASSKEY_SCALARS.a1)
const other = new SoftwarePasskey(PASSKEY_SCALARS.a2)
const fileKey = privateKeyToAccount('0x8b3a350cf5c34c9194ca85829a2df0ec3153be0318b5e2d3348e872092edffba')
const walletKey = privateKeyToAccount('0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d')
const T0 = Date.parse('2026-12-04T10:00:00Z')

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
function assertion(key: SoftwarePasskey, safeTxHash: Hex, prepareId: string): OwnerSignature {
  const a = key.assert(safeTxHash)
  return { prepareId, authenticatorData: b64url(Buffer.from(a.authenticatorData.slice(2), 'hex')), clientDataJSON: b64url(a.clientDataJSON), signature: b64url(der(a.r, a.s)) }
}

type Chain = { code: boolean; owners: Address[]; nonce: bigint; modules: Address[]; enabled: boolean; guardians: Address[]; threshold: bigint; request: { newOwners: Address[]; executeAfter: bigint } | null }

/** A Safe and the module on a fake node. `send` runs a setup or a cancel the way the chain would (nonce + 1). */
function world(o: Partial<Chain> & { sendFails?: 'before' | 'lost' | 'after' | 'undone'; simulate?: boolean; unread?: boolean } = {}) {
  const chain: Chain = { code: true, owners: [SIGNER], nonce: 3n, modules: [SAFE7579], enabled: false, guardians: [], threshold: 0n, request: null, ...o }
  let now = T0
  const sent: Hex[] = []
  const client = {
    getCode: async ({ address }: { address: Address }) => recoveryModuleCode(address) ?? (chain.code ? '0x6080' : '0x'),
    readContract: async ({ address: to, functionName, args }: { address: Address; functionName: string; args?: readonly unknown[] }) => {
      if (o.unread) throw new Error('HTTP 429')
      switch (functionName) {
        case 'getOwners':
          return chain.owners
        case 'getThreshold':
          return 1n
        case 'nonce':
          return recoveryModuleCode(to) ? 0n : chain.nonce
        case 'getModulesPaginated':
          return [chain.modules, '0x0000000000000000000000000000000000000001']
        case 'getStorageAt':
          return pad('0x00', { size: 32 })
        case 'isModuleEnabled':
          return chain.enabled && args![0] === RECOVERY_MODULE
        case 'getGuardians':
          return chain.guardians
        case 'threshold':
          return chain.threshold
        case 'getRecoveryRequest':
          return chain.request && to === RECOVERY_MODULE ? { guardiansApprovalCount: 1n, newThreshold: 1n, executeAfter: chain.request.executeAfter, newOwners: chain.request.newOwners } : { guardiansApprovalCount: 0n, newThreshold: 0n, executeAfter: 0n, newOwners: [] }
        default:
          throw new Error(functionName)
      }
    },
    call: async () => ({ data: encodeFunctionResult({ abi: safeAbi, functionName: 'execTransaction', result: o.simulate ?? true }) }),
  } as unknown as PublicClient
  // The module's nonce read shares the name with the Safe's: the Safe's is what the relay plans with.
  const run = (data: Hex) => {
    const exec = decodeFunctionData({ abi: safeAbi, data })
    const to = getAddress(exec.args![0] as Address)
    const does = to === RECOVERY_MODULE ? decodeFunctionData({ abi: socialRecoveryModuleAbi, data: exec.args![2] as Hex }) : null
    if (does?.functionName === 'cancelRecovery') chain.request = null
    else if (does?.functionName === 'revokeGuardianWithThreshold') Object.assign(chain, { guardians: chain.guardians.filter((g) => g !== does.args![1]), threshold: does.args![2] })
    else {
      chain.enabled = true
      if (!chain.modules.includes(RECOVERY_MODULE)) chain.modules = [RECOVERY_MODULE, ...chain.modules]
      chain.guardians = [fileKey.address]
      chain.threshold = 1n
    }
    const hash = safeTxHashOf(SAFE, 8453, { to, value: 0n, data: exec.args![2] as Hex, operation: exec.args![3] as 0 | 1, nonce: chain.nonce })
    chain.nonce += 1n
    return { address: SAFE, topics: [EXECUTION_SUCCESS, hash], data: pad('0x00', { size: 32 }) }
  }
  const relay = new GuardianRelay({
    chainId: 8453,
    registry: baseRegistry,
    client,
    relayer: () => RELAYER,
    now: () => now,
    send: async (tx, onSigned) => {
      if (o.sendFails === 'before') throw new Error('provider refused')
      // As the relayer does: signed, told, and right after that broadcast.
      onSigned?.(`0x${'ab'.repeat(32)}`)
      sent.push(tx.data)
      if (o.sendFails === 'lost') throw new Error('no receipt')
      if (o.sendFails === 'undone') return { hash: `0x${'ab'.repeat(32)}`, receipt: { status: 'reverted', logs: [] } as unknown as TransactionReceipt }
      const log = run(tx.data)
      if (o.sendFails === 'after') throw new Error('receipt timed out')
      return { hash: `0x${'ab'.repeat(32)}`, receipt: { status: 'success', logs: [log] } as unknown as TransactionReceipt }
    },
  })
  return { chain, relay, sent, tick: (ms: number) => (now += ms) }
}

const account: GuardianAccount = { accountKey: 'acct-1', safe: SAFE, webauthn: { x: passkey.x, y: passkey.y } }

async function proofFor(key = fileKey, o: { account?: Address; kind?: 'recovery-file' | 'wallet'; issuedAt?: string } = {}) {
  const nonce = 'nonce-0000000001'
  const issuedAt = o.issuedAt ?? new Date(T0).toISOString()
  const message = backupOwnerChallenge({ account: o.account ?? SAFE, backup: key.address, nonce, issuedAt })
  return { guardian: key.address, nonce, issuedAt, proof: { kind: o.kind ?? 'recovery-file', address: key.address, message, signature: await key.signMessage({ message }) } }
}

async function refusal(p: Promise<unknown>): Promise<string> {
  try {
    await p
  } catch (e) {
    if (e instanceof BackupOwnerRefusal || e instanceof HttpError) return e.code
    throw e
  }
  return 'OK'
}

describe('recovery file as guardian, operator relay (#512)', () => {
  test('setup: prepares only enableModule + addGuardianWithThreshold(file, 1), sends it with the passkey signature; owners unchanged', async () => {
    const w = world()
    const p = await w.relay.prepareSetup(account, await proofFor())
    expect(p).toMatchObject({ action: 'setup', guardian: fileKey.address, enables: true, chainId: 8453, safe: SAFE })
    const tx = { ...p.tx, value: 0n, nonce: 3n }
    expect(tx).toEqual({ ...guardianSetupTx(SAFE, fileKey.address, 3n, { registry: baseRegistry }), value: 0n })
    expect(isGuardianSetupOnly(tx, SAFE, fileKey.address, baseRegistry)).toBe(true)
    const done = await w.relay.submit(account, 'setup', assertion(passkey, p.safeTxHash, p.prepareId))
    expect(done.status).toMatchObject({ state: 'deployed', owners: [SIGNER.toLowerCase()], moduleEnabled: true, guardians: [fileKey.address.toLowerCase()], guardianThreshold: '1', request: null, methods: { signing: 1, recovery: 1, ok: true } })
    expect(w.sent).toHaveLength(1)
    expect(w.chain.owners).toEqual([SIGNER])
  })

  test('setup with the module already on: the add alone', async () => {
    const w = world({ enabled: true, modules: [RECOVERY_MODULE, SAFE7579] })
    const p = await w.relay.prepareSetup(account, await proofFor())
    expect(p.enables).toBe(false)
    expect(p.tx.to).toBe(RECOVERY_MODULE)
  })

  test('refused when a guardian already exists, this one or another, or a recovery waits', async () => {
    expect(await refusal(world({ enabled: true, modules: [RECOVERY_MODULE, SAFE7579], guardians: [fileKey.address], threshold: 1n }).relay.prepareSetup(account, await proofFor()))).toBe('GUARDIAN_PRESENT')
    expect(await refusal(world({ enabled: true, modules: [RECOVERY_MODULE, SAFE7579], guardians: [walletKey.address], threshold: 1n }).relay.prepareSetup(account, await proofFor()))).toBe('GUARDIAN_BLOCKED')
    expect(await refusal(world({ enabled: true, modules: [RECOVERY_MODULE, SAFE7579], guardians: [walletKey.address], threshold: 1n, request: { newOwners: [walletKey.address], executeAfter: 9n } }).relay.prepareSetup(account, await proofFor()))).toBe('GUARDIAN_BLOCKED')
  })

  test('refused: the file is an owner, an unknown module, not deployed, not read', async () => {
    expect(await refusal(world({ owners: [fileKey.address, SIGNER] }).relay.prepareSetup(account, await proofFor()))).toBe('GUARDIAN_BLOCKED')
    expect(await refusal(world({ modules: [SAFE7579, walletKey.address] }).relay.prepareSetup(account, await proofFor()))).toBe('GUARDIAN_BLOCKED')
    expect(await refusal(world({ code: false }).relay.prepareSetup(account, await proofFor()))).toBe('GUARDIAN_SAFE_NOT_DEPLOYED')
    expect(await refusal(world({ unread: true }).relay.prepareSetup(account, await proofFor()))).toBe('GUARDIAN_READ_UNAVAILABLE')
  })

  test('the proof: missing, for another address, a wallet, for another account, too old', async () => {
    const w = world()
    expect(await refusal(w.relay.prepareSetup(account, { guardian: fileKey.address }))).toBe('GUARDIAN_PROOF_MISSING')
    expect(await refusal(w.relay.prepareSetup(account, { ...(await proofFor(walletKey)), guardian: fileKey.address }))).toBe('GUARDIAN_PROOF_MISMATCH')
    expect(await refusal(w.relay.prepareSetup(account, await proofFor(fileKey, { kind: 'wallet' })))).toBe('GUARDIAN_PROOF_MISMATCH')
    expect(await refusal(w.relay.prepareSetup(account, await proofFor(fileKey, { account: getAddress(`0x${'5b'.repeat(20)}`) })))).toBe('GUARDIAN_PROOF_WRONG_MESSAGE')
    expect(await refusal(w.relay.prepareSetup(account, await proofFor(fileKey, { issuedAt: new Date(T0 - 11 * 60_000).toISOString() })))).toBe('GUARDIAN_PROOF_EXPIRED')
    for (const g of [zeroAddress, SAFE, SIGNER, RECOVERY_MODULE]) expect(await refusal(w.relay.prepareSetup(account, { ...(await proofFor()), guardian: g }))).toBe('GUARDIAN_NOT_ALLOWED')
    expect(w.relay.held()).toBe(0)
  })

  test('submit: another passkey, single use, expiry, stale nonce, a refusing simulation; nothing sent', async () => {
    const w = world()
    const p = await w.relay.prepareSetup(account, await proofFor())
    expect(await refusal(w.relay.submit(account, 'setup', assertion(other, p.safeTxHash, p.prepareId)))).toBe('BAD_SIGNATURE')
    // Nothing was sent, so nothing was spent: neither by another's signature nor by the owner's own on a Safe that is not as it was.
    w.chain.nonce = 4n
    for (const why of ['GUARDIAN_STALE', 'GUARDIAN_STALE']) expect(await refusal(w.relay.submit(account, 'setup', assertion(passkey, p.safeTxHash, p.prepareId)))).toBe(why)
    w.chain.nonce = 3n
    const p2 = await w.relay.prepareSetup(account, await proofFor())
    // A setup prepare is not a cancel.
    expect(await refusal(w.relay.submit(account, 'cancel', assertion(passkey, p2.safeTxHash, p2.prepareId)))).toBe('PREPARE_NOT_FOUND')
    const p3 = await w.relay.prepareSetup(account, await proofFor())
    w.tick(GUARDIAN_SETUP_TTL_MS + 1)
    expect(await refusal(w.relay.submit(account, 'setup', assertion(passkey, p3.safeTxHash, p3.prepareId)))).toBe('PREPARE_EXPIRED')
    const p4 = await w.relay.prepareSetup(account, await proofFor(fileKey, { issuedAt: new Date(T0 + GUARDIAN_SETUP_TTL_MS + 1).toISOString() }))
    w.chain.nonce = 4n
    expect(await refusal(w.relay.submit(account, 'setup', assertion(passkey, p4.safeTxHash, p4.prepareId)))).toBe('GUARDIAN_STALE')
    const s = world({ simulate: false })
    const p5 = await s.relay.prepareSetup(account, await proofFor())
    expect(await refusal(s.relay.submit(account, 'setup', assertion(passkey, p5.safeTxHash, p5.prepareId)))).toBe('GUARDIAN_SIMULATION_FAILED')
    expect(w.sent).toHaveLength(0)
    expect(s.sent).toHaveLength(0)
  })

  test('a setup signed at once can be sent half an hour later, on the Safe as it is then; a cancel and a removal in five minutes', async () => {
    const w = world()
    const p = await w.relay.prepareSetup(account, await proofFor())
    expect(p.expiresAt).toBe(new Date(T0 + 30 * 60_000).toISOString())
    const signed = assertion(passkey, p.safeTxHash, p.prepareId)
    w.tick(GUARDIAN_SETUP_TTL_MS)
    expect((await w.relay.submit(account, 'setup', signed)).state).toBe('done')
    // Meanwhile somebody else became a guardian, a recovery started, or the Safe did something else: the signature is good and nothing is sent.
    const on = { enabled: true, modules: [RECOVERY_MODULE, SAFE7579], threshold: 1n }
    for (const [then, why] of [[{ ...on, guardians: [walletKey.address] }, 'GUARDIAN_STALE'], [{ ...on, guardians: [walletKey.address], request: { newOwners: [walletKey.address], executeAfter: 9n } }, 'RECOVERY_PENDING'], [{ nonce: 4n }, 'GUARDIAN_STALE'], [{ owners: [walletKey.address] }, 'GUARDIAN_STALE']] as const) {
      const x = world()
      const q = await x.relay.prepareSetup(account, await proofFor())
      x.tick(GUARDIAN_SETUP_TTL_MS)
      Object.assign(x.chain, then)
      expect([why, await refusal(x.relay.submit(account, 'setup', assertion(passkey, q.safeTxHash, q.prepareId)))]).toEqual([why, why])
      expect(x.sent).toEqual([])
    }
    const waits = world({ ...on, guardians: [fileKey.address], request: { newOwners: [walletKey.address], executeAfter: 9_999n } })
    const c = await waits.relay.prepareCancel(account)
    waits.tick(GUARDIAN_PREPARE_TTL_MS + 1)
    expect(await refusal(waits.relay.submit(account, 'cancel', assertion(passkey, c.safeTxHash, c.prepareId)))).toBe('PREPARE_EXPIRED')
    const held = world({ ...on, guardians: [fileKey.address], owners: [SIGNER, walletKey.address] })
    const r = await held.relay.prepareRemove(account, { guardian: fileKey.address })
    held.tick(GUARDIAN_PREPARE_TTL_MS + 1)
    expect(await refusal(held.relay.submit(account, 'remove', assertion(passkey, r.safeTxHash, r.prepareId)))).toBe('PREPARE_EXPIRED')
  })

  const on = { enabled: true, modules: [RECOVERY_MODULE, SAFE7579], guardians: [fileKey.address], threshold: 1n }
  const request = { newOwners: [walletKey.address], executeAfter: 9_999n }
  const send = (w: ReturnType<typeof world>, a: GuardianAccount, p: { action: GuardianAction; safeTxHash: Hex; prepareId: string }) => w.relay.submit(a, p.action, assertion(passkey, p.safeTxHash, p.prepareId))

  /** The next call of that step waits there, with the chain read already: `there` once it is, `go` lets it on. */
  const paused = (w: ReturnType<typeof world>, step: 'checkTeams' | 'signerOf' | 'simulate') => {
    const relay = w.relay as unknown as Record<string, (...a: unknown[]) => Promise<unknown>>
    const real = relay[step]!
    let arrived = () => {}
    let go = () => {}
    const there = new Promise<void>((r) => (arrived = r))
    const on = new Promise<void>((r) => (go = r))
    relay[step] = async (...a) => {
      relay[step] = real
      arrived()
      await on
      return real.apply(relay, a)
    }
    return { there, go }
  }

  /** Each held one that the owner could still send, by its id. */
  const isHeld = async (w: ReturnType<typeof world>, a: GuardianAccount, p: { action: GuardianAction; prepareId: string }) => (await refusal(w.relay.submit(a, p.action, assertion(other, `0x${'00'.repeat(32)}`, p.prepareId)))) === 'BAD_SIGNATURE'
  /** What a node says of the Safe for the next reads, and then as it is again. */
  const wrong = async <T>(w: ReturnType<typeof world>, says: Partial<Chain>, ask: () => Promise<T>): Promise<T> => {
    const is = Object.fromEntries(Object.keys(says).map((k) => [k, w.chain[k as keyof Chain]]))
    Object.assign(w.chain, says)
    try {
      return await ask()
    } finally {
      Object.assign(w.chain, is)
    }
  }
  const two = [SIGNER, walletKey.address]
  const waits = { ...on, request, owners: two, nonce: 5n }

  test('a set-up held at a nonce the Safe never had: the cancel of a recovery that starts then is prepared and sent', async () => {
    const w = world({ nonce: 5n })
    const ahead = await w.relay.prepareSetup(account, await proofFor())
    Object.assign(w.chain, { ...on, request, nonce: 4n })
    const c = await w.relay.prepareCancel(account)
    expect([c.tx.nonce, w.relay.held(), await isHeld(w, account, ahead)]).toEqual(['4', 2, true])
    expect([(await send(w, account, c)).state, w.sent.length, w.chain.request]).toEqual(['done', 1, null])
  })

  test('the good cancel stays whatever nonces other tabs are answered: 7, 5, 4; 6; and an old one that comes while it is being sent', async () => {
    const w = world(waits)
    const ask = (nonce: bigint) => wrong(w, { nonce }, () => w.relay.prepareCancel(account))
    const high = await ask(7n)
    const mine = await w.relay.prepareCancel(account)
    const low = await ask(4n)
    await ask(6n)
    expect([w.relay.held(), await isHeld(w, account, high), await isHeld(w, account, mine), await isHeld(w, account, low)]).toEqual([4, true, true, true])
    // The ones of a wrong nonce are refused by the Safe as it is, as often as they are sent, and stay until their time is over.
    for (const p of [high, low, high]) expect(await refusal(send(w, account, p))).toBe('GUARDIAN_STALE')
    const checking = paused(w, 'signerOf')
    const sending = send(w, account, mine)
    await checking.there
    for (const n of [4n, 7n, 4n, 8n, 6n]) await ask(n)
    checking.go()
    expect([(await sending).state, w.sent.length, w.chain.request]).toEqual(['done', 1, null])
    // Both ways round.
    for (const [good, bad] of [[5n, 6n], [6n, 5n]] as const) {
      const x = world({ ...waits, nonce: good })
      const p = await x.relay.prepareCancel(account)
      const theirs = await wrong(x, { nonce: bad }, () => x.relay.prepareCancel(account))
      expect(await refusal(send(x, account, theirs))).toBe('GUARDIAN_STALE')
      expect([(await send(x, account, p)).state, x.sent.length]).toEqual(['done', 1])
    }
  })

  test('before it is spent, a read that is wrong costs a cancel nothing: another nonce, or no recovery seen; the same signature goes next', async () => {
    for (const [says, first] of [[{ nonce: 6n }, 'GUARDIAN_STALE'], [{ nonce: 4n }, 'GUARDIAN_STALE'], [{ request: null }, 'NO_RECOVERY_PENDING']] as const) {
      const w = world(waits)
      const p = await w.relay.prepareCancel(account)
      expect([first, await refusal(wrong(w, says, () => send(w, account, p))), w.sent.length, w.relay.held()]).toEqual([first, first, 0, 1])
      expect([(await send(w, account, p)).state, w.sent.length, w.chain.request]).toEqual(['done', 1, null])
    }
  })

  test('past the most an account can have, the one of its kind that was asked for longest ago goes, and no other', async () => {
    const w = world(waits)
    const cancels: Awaited<ReturnType<typeof w.relay.prepareCancel>>[] = []
    const ask = (nonce: number) => wrong(w, { nonce: BigInt(nonce) }, () => w.relay.prepareCancel(account))
    for (let n = 0; n < GUARDIAN_MAX_OWN; n++) cancels.push(await ask(10 + n))
    // Asked for again, the first of them is not the oldest any more.
    expect((await ask(10)).prepareId).toBe(cancels[0]!.prepareId)
    // Nor does one that is held already take the place of any other.
    expect((await ask(12)).prepareId).toBe(cancels[2]!.prepareId)
    expect(w.relay.held()).toBe(GUARDIAN_MAX_OWN)
    await ask(99)
    expect([await Promise.all(cancels.map((c) => isHeld(w, account, c))), w.relay.held()]).toEqual([cancels.map((_, n) => n !== 1), GUARDIAN_MAX_OWN])
    // Its removals are counted on their own, and another account's not at all.
    w.chain.request = null
    const r = await world({ ...waits, request: null }).relay.prepareRemove(account, { guardian: fileKey.address })
    expect(r.action).toBe('remove')
    const x = world({ ...waits, request: null })
    const first = await x.relay.prepareRemove(account, { guardian: fileKey.address })
    const theirs = await x.relay.prepareRemove({ ...account, accountKey: 'acct-2' }, { guardian: fileKey.address })
    for (let n = 1; n < GUARDIAN_MAX_OWN; n++) await x.relay.prepareRemove(account, { guardian: fileKey.address })
    expect([await isHeld(x, account, first), x.relay.held()]).toEqual([true, GUARDIAN_MAX_OWN + 1])
    await x.relay.prepareRemove(account, { guardian: fileKey.address })
    expect([await isHeld(x, account, first), await isHeld(x, { ...account, accountKey: 'acct-2' }, theirs), x.relay.held()]).toEqual([false, true, GUARDIAN_MAX_OWN + 1])
  })

  test('a cancel or a removal that was slow to come ends no removal prepared since; the one that is old is refused when it is sent', async () => {
    const w = world({ ...on, request, owners: two })
    const remove = () => w.relay.prepareRemove(account, { guardian: fileKey.address })
    const slow = paused(w, 'signerOf')
    const old = w.relay.prepareCancel(account)
    await slow.there
    // The recovery was cancelled elsewhere, and a removal prepared since.
    Object.assign(w.chain, { request: null, nonce: 4n })
    const r = await remove()
    slow.go()
    await old
    expect(w.relay.held()).toBe(2)
    expect([(await send(w, account, r)).state, w.sent.length, w.chain.guardians]).toEqual(['done', 1, []])

    // A removal that read the Safe before it moved, with no cancel held.
    const x = world({ ...on, owners: two, nonce: 7n })
    const again = () => x.relay.prepareRemove(account, { guardian: fileKey.address })
    const late = paused(x, 'signerOf')
    const stale = again()
    await late.there
    x.chain.nonce = 8n
    const fresh = await again()
    late.go()
    expect([await refusal(send(x, account, await stale)), x.relay.held()]).toEqual(['GUARDIAN_STALE', 2])
    expect([(await send(x, account, fresh)).state, x.sent.length, x.chain.guardians]).toEqual(['done', 1, []])
  })

  test('a recovery that starts while the signature is checked: no set-up and no removal is sent, on either way of finding the signer', async () => {
    for (const approver of [undefined, account.webauthn]) {
      const a: GuardianAccount = { ...account, ...(approver ? { approver } : {}) }
      for (const action of ['setup', 'remove'] as const) {
        const w = world(action === 'setup' ? {} : { ...on, owners: two })
        const p = action === 'setup' ? await w.relay.prepareSetup(a, await proofFor()) : await w.relay.prepareRemove(a, { guardian: fileKey.address })
        const checking = paused(w, 'signerOf')
        const sending = refusal(send(w, a, p))
        await checking.there
        // Nobody asks for its cancel, and the nonce is the same.
        Object.assign(w.chain, { request })
        checking.go()
        expect([!!approver, action, await sending, w.sent.length, w.relay.held()]).toEqual([!!approver, action, 'RECOVERY_PENDING', 0, 1])
      }
    }
  })

  test('a recovery that only the first read of a send shows: no set-up and no removal is sent, on either way of finding the signer', async () => {
    for (const approver of [undefined, account.webauthn]) {
      const a: GuardianAccount = { ...account, ...(approver ? { approver } : {}) }
      for (const action of ['setup', 'remove'] as const) {
        const w = world(action === 'setup' ? {} : { ...on, owners: two })
        const p = action === 'setup' ? await w.relay.prepareSetup(a, await proofFor()) : await w.relay.prepareRemove(a, { guardian: fileKey.address })
        w.chain.request = request
        const checking = paused(w, 'signerOf')
        const sending = refusal(send(w, a, p))
        await checking.there
        // A node that is behind, or a recovery that ended: the nonce is the same either way.
        w.chain.request = null
        checking.go()
        expect([!!approver, action, await sending, w.sent.length, w.relay.held()]).toEqual([!!approver, action, 'RECOVERY_PENDING', 0, 1])
        expect([(await send(w, a, p)).state, w.sent.length]).toEqual(['done', 1])
      }
    }
  })

  test('a removal whose Safe has no other way back by the time it is sent stays unsent, at the same nonce', async () => {
    const w = world({ ...on, owners: two })
    const p = await w.relay.prepareRemove(account, { guardian: fileKey.address })
    expect([await wrong(w, { owners: [SIGNER] }, () => refusal(send(w, account, p))), w.sent.length, w.relay.held()]).toEqual(['GUARDIAN_LAST_METHOD', 0, 1])
    // With another guardian beside it, what was signed is not the removal of this one any more.
    expect([await wrong(w, { guardians: [walletKey.address, fileKey.address] }, () => refusal(send(w, account, p))), w.sent.length, w.relay.held()]).toEqual(['GUARDIAN_STALE', 0, 1])
    expect([(await send(w, account, p)).state, w.sent.length]).toEqual(['done', 1])
  })

  test('a set-up or a removal that is there already by the time it is sent is done, with nothing sent and the approval still held', async () => {
    for (const [from, there, prepare] of [
      [{}, { ...on, nonce: 4n }, async (w) => w.relay.prepareSetup(account, await proofFor())],
      [{ ...on, owners: two }, { guardians: [], threshold: 0n, nonce: 4n }, (w) => w.relay.prepareRemove(account, { guardian: fileKey.address })],
    ] as [Partial<Chain>, Partial<Chain>, (w: ReturnType<typeof world>) => ReturnType<typeof w.relay.prepareSetup>][]) {
      const w = world(from)
      const p = await prepare(w)
      const done = await wrong(w, there, () => send(w, account, p))
      expect([p.action, done.state, done.txHash, w.sent.length, await isHeld(w, account, p)]).toEqual([p.action, 'done', undefined, 0, true])
      // At the nonce that was signed for, or before it, that is an old block: the file not set up yet, or not taken off yet.
      for (const nonce of [3n, 2n]) {
        expect([p.action, await wrong(w, { ...there, nonce }, () => refusal(send(w, account, p))), w.sent.length, await isHeld(w, account, p)]).toEqual([p.action, 'GUARDIAN_STALE', 0, true])
      }
      // Nor is it done when either read shows a recovery beside it.
      for (const [one, two] of [[{ ...there, request }, from], [from, { ...there, request }]] as const) {
        const checking = paused(w, 'signerOf')
        const is = { ...w.chain }
        Object.assign(w.chain, one)
        const sending = refusal(send(w, account, p))
        await checking.there
        Object.assign(w.chain, is, two)
        checking.go()
        expect([p.action, await sending, w.sent.length, await isHeld(w, account, p)]).toEqual([p.action, 'RECOVERY_PENDING', 0, true])
        Object.assign(w.chain, is)
      }
      // It was one node that said so: the same approval goes.
      expect([(await send(w, account, p)).state, w.sent.length]).toEqual(['done', 1])
    }
  })

  test('sent, with no receipt, and the Safe read at an old block after it: not known, never done', async () => {
    const w = world({ ...on, owners: two, sendFails: 'after' })
    const p = await w.relay.prepareRemove(account, { guardian: fileKey.address })
    const relay = w.relay as unknown as { deps: { send: (...a: unknown[]) => Promise<unknown> } }
    const real = relay.deps.send
    relay.deps.send = (...a) => (Object.assign(w.chain, { guardians: [], threshold: 0n, nonce: 2n }), real(...a))
    expect(await refusal(send(w, account, p))).toBe('GUARDIAN_UNKNOWN')
  })

  test('a cancel is done only when it ran: undone or not sent, the read of every module says whether the recovery still waits', async () => {
    for (const sendFails of ['undone', 'before'] as const) {
      const said = async (then: Partial<Chain>) => {
        const w = world({ ...waits, sendFails })
        const p = await w.relay.prepareCancel(account)
        const relay = w.relay as unknown as { deps: { send: (...a: unknown[]) => Promise<unknown> } }
        const real = relay.deps.send
        relay.deps.send = (...a) => (Object.assign(w.chain, then), real(...a))
        const e = await send(w, account, p).then(() => null, (e: BackupOwnerRefusal) => e)
        return [e?.code, e?.message, await refusal(send(w, account, p))]
      }
      const fate = `the cancel ${sendFails === 'undone' ? 'was sent and did not go through' : 'was not sent'}, and the approval is used up`
      expect(await said({})).toEqual(['GUARDIAN_SEND_FAILED', `the recovery still waits: ${fate}. Approve again now`, 'PREPARE_NOT_FOUND'])
      expect(await said({ request: null })).toEqual(['NO_RECOVERY_PENDING', `no recovery waits there, by what was read just now: ${fate}. If your account still shows one, cancel it again in a minute`, 'PREPARE_NOT_FOUND'])
    }
    // It left, and no receipt came back: the chain shows none, which may be this one or the end of the recovery.
    const w = world({ ...waits, sendFails: 'after' })
    const p = await w.relay.prepareCancel(account)
    await expect(send(w, account, p)).rejects.toMatchObject({ code: 'GUARDIAN_UNKNOWN', txHash: `0x${'ab'.repeat(32)}` })
  })

  const theirProxy = passkeyOwner(other.x, other.y, baseRegistry).address
  /** The account approved by a passkey whose proxy has no code yet: `during` runs as it is created, unless its creation is the real one. */
  const creates = (w: ReturnType<typeof world>, during: (() => unknown) | 'real'): GuardianAccount => {
    const relay = w.relay as unknown as { signerOf: (a: GuardianAccount, owners: readonly Address[]) => Promise<unknown>; createSigner: () => Promise<void>; simulate: () => Promise<void> }
    relay.signerOf = async (a, owners) => {
      const signer = approvingSigner(a.webauthn, a.approver, owners, baseRegistry)
      return { signer, create: signer }
    }
    relay.simulate = async () => {}
    if (during !== 'real') relay.createSigner = async () => void during()
    return { ...account, approver: { x: other.x, y: other.y } }
  }

  test('whatever stops a send once a proxy was paid for says that the approval is used up, and never to try again', async () => {
    const no = new HttpError(409, 'GUARDIAN_BUSY', 'your account is still being updated after its last owner change: try again later')
    const cases: ['setup' | 'cancel' | 'remove', string, string, (w: ReturnType<typeof world>, o: NonNullable<Parameters<typeof world>[0]>) => void, ((p: unknown) => void)?][] = [
      ['setup', 'RECOVERY_PENDING', 'a recovery is waiting on this account: cancel it first', (w) => (w.chain.request = request)],
      ['remove', 'RECOVERY_PENDING', 'a recovery is waiting on this account: cancel it first', (w) => (w.chain.request = request)],
      ['cancel', 'NO_RECOVERY_PENDING', 'nothing was cancelled: no recovery waits there, by what was read just now. If your account still shows one, cancel it again in a minute', (w) => (w.chain.request = null)],
      ['cancel', 'GUARDIAN_STALE', 'your Safe is not as it was when this was prepared', (w) => (w.chain.nonce += 1n)],
      ['remove', 'GUARDIAN_LAST_METHOD', 'removing the recovery file would leave one way to sign and no way to recover: add another signer first', (w) => (w.chain.owners = [theirProxy])],
      ['setup', 'GUARDIAN_READ_UNAVAILABLE', 'your Safe could not be read just now', (_, o) => (o.unread = true)],
      ['setup', 'SIGNER_CREATE_FAILED', 'your passkey could not be made ready on this network', () => {
        throw new BackupOwnerRefusal(502, 'SIGNER_CREATE_FAILED', 'your passkey could not be made ready on this network')
      }],
      ['cancel', 'OWNER_CHECK_UNAVAILABLE', UNREAD.message.split(':')[0]!, () => {
        throw new BackupOwnerRefusal(UNREAD.status, UNREAD.code, UNREAD.message)
      }],
      ['setup', 'GUARDIAN_BUSY', 'your account is still being updated after its last owner change', () => {}, () => {
        throw no
      }],
      ['setup', 'GUARDIAN_SEND_FAILED', 'this could not be finished', () => {}, () => {
        throw new Error('ENOSPC: no space left on device')
      }],
    ]
    const error = console.error
    console.error = () => {}
    try {
      for (const [action, code, why, during, onSend] of cases) {
        const o: NonNullable<Parameters<typeof world>[0]> = { ...(action === 'setup' ? {} : on), ...(action === 'cancel' ? { request } : {}), owners: [SIGNER, theirProxy] }
        const w = world(o)
        const a = creates(w, () => during(w, o))
        const p = action === 'setup' ? await w.relay.prepareSetup(a, await proofFor()) : action === 'cancel' ? await w.relay.prepareCancel(a) : await w.relay.prepareRemove(a, { guardian: fileKey.address })
        const submit = () => w.relay.submit(a, action, assertion(other, p.safeTxHash, p.prepareId), onSend)
        const e = await submit().then(() => null, (e: BackupOwnerRefusal) => e)
        expect([code, e?.code, e?.message]).toEqual([code, code, `${why}. This was not sent, and the approval is used up: approve again`])
        o.unread = false
        expect([code, w.sent.length, await refusal(submit())]).toEqual([code, 0, 'PREPARE_NOT_FOUND'])
      }
      // The proxy's own transaction, with no answer: it may be there.
      const w = world({ owners: [SIGNER, theirProxy], sendFails: 'before' })
      const a = creates(w, 'real')
      const p = await w.relay.prepareSetup(a, await proofFor())
      await expect(w.relay.submit(a, 'setup', assertion(other, p.safeTxHash, p.prepareId))).rejects.toMatchObject({ code: 'SIGNER_CREATE_FAILED', message: 'your passkey could not be made ready on this network. This was not sent, and the approval is used up: approve again' })
    } finally {
      console.error = error
    }
  })

  test('RC-26: only what stops a recovery says so to whoever sends it, the signer of its passkey included', async () => {
    const error = console.error
    console.error = () => {}
    try {
      const signs = [SIGNER, theirProxy]
      for (const [action, o, prepare, stops] of [
        ['cancel', { ...waits, owners: signs }, async (w: ReturnType<typeof world>, a: GuardianAccount) => w.relay.prepareCancel(a), true],
        ['setup', { owners: signs }, async (w: ReturnType<typeof world>, a: GuardianAccount) => w.relay.prepareSetup(a, await proofFor()), false],
        ['remove', { ...waits, request: null, owners: signs }, async (w: ReturnType<typeof world>, a: GuardianAccount) => w.relay.prepareRemove(a, { guardian: fileKey.address }), false],
      ] as const)
        for (const made of [true, false]) {
          const w = world({ ...o, owners: [...o.owners] })
          const deps = (w.relay as unknown as { deps: { send: (...a: unknown[]) => Promise<unknown> } }).deps
          const send = deps.send
          const asked: unknown[] = []
          deps.send = async (...a) => (asked.push(!!a[3]), made ? send(...a) : Promise.reject(new Error('provider refused')))
          const a = made ? account : creates(w, 'real')
          const p = await prepare(w, a)
          const done = await w.relay.submit(a, action, assertion(made ? passkey : other, p.safeTxHash, p.prepareId)).then(() => 'done', (e: BackupOwnerRefusal) => e.code)
          expect([action, made, done, asked]).toEqual([action, made, made ? 'done' : 'SIGNER_CREATE_FAILED', [stops]])
        }
    } finally {
      console.error = error
    }
  })

  test('RC-26: ops is told when what stops a recovery never left, for whatever reason that nobody gave; and its owner is told why when what pays for it gives one', async () => {
    const err = spyOn(console, 'error').mockImplementation(() => {})
    const alerts = () => err.mock.calls.map((c) => c.map(String).join(' ')).filter((l) => l.startsWith('[alert]') && l.includes('was not sent'))
    try {
      for (const [action, o, told] of [
        ['cancel', { ...waits, sendFails: 'before' }, 1],
        // Signed: it can be there, and that is for its chain to say.
        ['cancel', { ...waits, sendFails: 'lost' }, 0],
        ['setup', { sendFails: 'before' }, 0],
      ] as const) {
        err.mockClear()
        const w = world(o)
        const p = action === 'cancel' ? await w.relay.prepareCancel(account) : await w.relay.prepareSetup(account, await proofFor())
        const code = await refusal(w.relay.submit(account, action, assertion(passkey, p.safeTxHash, p.prepareId)))
        expect([action, o.sendFails, code, alerts().length]).toEqual([action, o.sendFails, o.sendFails === 'lost' ? 'GUARDIAN_UNKNOWN' : 'GUARDIAN_SEND_FAILED', told])
        if (told) expect(alerts()[0]).toMatch(/the cancel of a recovery on 0x.+ chain 8453 was not sent, and its owner has to approve it again: .*provider refused/)
      }
      // The signer of its passkey first.
      const dear = () => new HttpError(503, 'BRIDGE_GAS_HIGH', 'Ethereum gas is too high right now, try later')
      for (const [action, why, code, told] of [
        ['cancel', () => new Error('provider refused'), 'SIGNER_CREATE_FAILED', 1],
        // Whoever refuses it says so to ops.
        ['cancel', dear, 'BRIDGE_GAS_HIGH', 0],
        ['setup', dear, 'BRIDGE_GAS_HIGH', 0],
        ['setup', () => new Error('provider refused'), 'SIGNER_CREATE_FAILED', 0],
      ] as const) {
        err.mockClear()
        const w = world({ ...(action === 'cancel' ? waits : {}), owners: [SIGNER, theirProxy] })
        ;(w.relay as unknown as { deps: { send: () => Promise<unknown> } }).deps.send = () => Promise.reject(why())
        const a = creates(w, 'real')
        const p = action === 'cancel' ? await w.relay.prepareCancel(a) : await w.relay.prepareSetup(a, await proofFor())
        const e = await w.relay.submit(a, action, assertion(other, p.safeTxHash, p.prepareId)).then(() => null, (x: BackupOwnerRefusal) => x)
        expect([action, e?.code, alerts().length]).toEqual([action, code, told])
        if (code === 'BRIDGE_GAS_HIGH') expect(e?.message).toBe('Ethereum gas is too high right now, try later. This was not sent, and the approval is used up: approve again')
      }
    } finally {
      err.mockRestore()
    }
  })

  test('eight that come back late, the last one asked for first: by when each was asked for, an old one never ends a newer one', async () => {
    const w = world(waits)
    // Each waits at the same step with a nonce of its own, so none is the same as another.
    const relay = w.relay as unknown as { read: (safe: Address) => Promise<{ nonce: bigint }> }
    const read = relay.read.bind(w.relay)
    const asked: { go: () => void; p: ReturnType<typeof w.relay.prepareCancel> }[] = []
    const late = (n: number) => {
      let go = () => {}
      const on = new Promise<void>((r) => (go = r))
      relay.read = async (safe) => {
        const r = await read(safe)
        await on
        return { ...r, nonce: BigInt(n) }
      }
      asked.push({ go, p: w.relay.prepareCancel(account, { module: RECOVERY_MODULE }) })
      relay.read = read
    }
    for (let n = 0; n < GUARDIAN_MAX_OWN; n++) late(10 + n)
    const mine = await w.relay.prepareCancel(account)
    // All but the oldest have a place beside it, and that one has none: it is told, and ends nothing.
    const held = []
    for (const x of asked.toReversed().slice(0, -1)) {
      x.go()
      held.push(await x.p)
    }
    asked[0]!.go()
    await expect(asked[0]!.p).rejects.toMatchObject({ status: 503, code: 'GUARDIAN_BUSY', message: 'newer approvals of your account were asked for meanwhile: try again' })
    expect([w.relay.held(), await Promise.all([mine, ...held].map((c) => isHeld(w, account, c)))]).toEqual([GUARDIAN_MAX_OWN, Array(GUARDIAN_MAX_OWN).fill(true)])
    // The next one takes the place of the one asked for longest ago, which came back last.
    await wrong(w, { nonce: 99n }, () => w.relay.prepareCancel(account))
    expect([await isHeld(w, account, held.at(-1)!), await isHeld(w, account, held.at(-2)!), await isHeld(w, account, mine)]).toEqual([false, true, true])
    // One that is slow and is the same as one that is held only starts its time again: it does not become an old one.
    late(5)
    for (let n = 0; n < GUARDIAN_MAX_OWN - 2; n++) await wrong(w, { nonce: BigInt(50 + n) }, () => w.relay.prepareCancel(account))
    expect(await isHeld(w, account, mine)).toBe(true)
    const again = await w.relay.prepareCancel(account)
    asked.at(-1)!.go()
    expect([(await asked.at(-1)!.p).prepareId, again.prepareId]).toEqual([mine.prepareId, mine.prepareId])
    for (let n = 0; n < GUARDIAN_MAX_OWN - 1; n++) await wrong(w, { nonce: BigInt(70 + n) }, () => w.relay.prepareCancel(account))
    expect([(await send(w, account, mine)).state, w.sent.length]).toEqual(['done', 1])
  })

  test('a Safe that is not read when it is sent spends nothing: the same approval goes a minute later; one whose time ends meanwhile does not', async () => {
    const o: Parameters<typeof world>[0] = { ...on, owners: [SIGNER, walletKey.address] }
    const cases = [['setup', { ...o, enabled: false, modules: [SAFE7579], guardians: [], threshold: 0n }], ['cancel', { ...o, request }], ['remove', o]] as const
    for (const [action, at] of cases) {
      const prepare = async (w: ReturnType<typeof world>) => (action === 'setup' ? w.relay.prepareSetup(account, await proofFor()) : action === 'cancel' ? w.relay.prepareCancel(account) : w.relay.prepareRemove(account, { guardian: fileKey.address }))
      const node = { ...at } as NonNullable<Parameters<typeof world>[0]>
      const w = world(node)
      const p = await prepare(w)
      node.unread = true
      expect([action, await refusal(send(w, account, p)), w.relay.held(), w.sent.length]).toEqual([action, 'GUARDIAN_READ_UNAVAILABLE', 1, 0])
      node.unread = false
      expect([action, (await send(w, account, p)).state, w.sent.length]).toEqual([action, 'done', 1])
      // Its time ends between the first look and the last, with nobody else there to clear it and with somebody.
      for (const clears of [false, true]) {
        const x = world({ ...at } as Parameters<typeof world>[0])
        const q = await prepare(x)
        const signer = paused(x, 'signerOf')
        const sent = refusal(send(x, account, q))
        await signer.there
        x.tick((action === 'setup' ? GUARDIAN_SETUP_TTL_MS : GUARDIAN_PREPARE_TTL_MS) + 1)
        if (clears) {
          await wrong(x, { ...on, request }, () => x.relay.prepareCancel({ ...account, accountKey: 'acct-2' }))
        }
        signer.go()
        expect([action, clears, await sent, x.sent.length]).toEqual([action, clears, clears ? 'PREPARE_NOT_FOUND' : 'PREPARE_EXPIRED', 0])
      }
      // A cancel that was asked for again meanwhile has its new time.
      if (action !== 'cancel') continue
      const y = world({ ...at } as Parameters<typeof world>[0])
      const q = await prepare(y)
      const signer = paused(y, 'signerOf')
      y.tick(GUARDIAN_PREPARE_TTL_MS)
      const sent = refusal(send(y, account, q))
      await signer.there
      await prepare(y)
      y.tick(1)
      signer.go()
      expect([await sent, y.sent.length]).toEqual(['OK', 1])
    }
  })

  test('whoever knows the id of a cancel and cannot sign it spends nothing; two good sends at once are one', async () => {
    const w = world({ ...on, request })
    const mine = await w.relay.prepareCancel(account)
    // Another session of the account asks for it too, gets the same one, and sends it with another passkey or with no signature at all.
    for (let i = 0; i < 3; i++) {
      const theirs = await w.relay.prepareCancel(account)
      expect(theirs.prepareId).toBe(mine.prepareId)
      expect(await refusal(w.relay.submit(account, 'cancel', assertion(other, theirs.safeTxHash, theirs.prepareId)))).toBe('BAD_SIGNATURE')
      expect(await refusal(w.relay.submit(account, 'cancel', { prepareId: theirs.prepareId } as OwnerSignature))).toBe('BAD_SIGNATURE')
    }
    // The first is at its last check, with every read good, when the second goes.
    const last = paused(w, 'simulate')
    const first = refusal(send(w, account, mine))
    await last.there
    expect([(await send(w, account, mine)).state, w.sent.length]).toEqual(['done', 1])
    last.go()
    expect([await first, w.sent.length, w.relay.held()]).toEqual(['PREPARE_NOT_FOUND', 1, 0])
    // Both let on in the same moment, with nothing left to ask but whether it is still held.
    const x = world({ ...on, request })
    const c = await x.relay.prepareCancel(account)
    const one = paused(x, 'simulate')
    const a = refusal(send(x, account, c))
    await one.there
    const next = paused(x, 'simulate')
    const b = refusal(send(x, account, c))
    await next.there
    one.go()
    next.go()
    expect([[await a, await b].sort(), x.sent.length]).toEqual([['OK', 'PREPARE_NOT_FOUND'], 1])
  })

  test('the gate is asked last, and one that says no leaves the approval as it was, with nothing recorded and nothing sent', async () => {
    const w = world()
    const p = await w.relay.prepareSetup(account, await proofFor())
    const asked: string[] = []
    const last = paused(w, 'simulate')
    const submit = (gate: () => void) => w.relay.submit(account, 'setup', assertion(passkey, p.safeTxHash, p.prepareId), () => asked.push('record'), () => (asked.push('gate'), gate()))
    const no = refusal(submit(() => {
      throw new BackupOwnerRefusal(409, 'GUARDIAN_NOT_OFFERED_REMOTE', 'no')
    }))
    await last.there
    expect(asked).toEqual([])
    last.go()
    expect([await no, asked, w.sent.length, w.relay.held()]).toEqual(['GUARDIAN_NOT_OFFERED_REMOTE', ['gate'], 0, 1])
    expect([(await submit(() => {})).state, asked, w.sent.length, w.relay.held()]).toEqual(['done', ['gate', 'gate', 'record'], 1, 0])
  })

  test('the first read of a send says neither that it is done nor that it cannot be; of a recovery it does', async () => {
    for (const [action, says] of [['cancel', { request: null }], ['cancel', { nonce: 9n }], ['remove', { guardians: [], threshold: 0n }], ['remove', { nonce: 9n }]] as const) {
      const w = world({ ...on, owners: two, ...(action === 'cancel' ? { request } : {}) })
      const p = action === 'cancel' ? await w.relay.prepareCancel(account) : await w.relay.prepareRemove(account, { guardian: fileKey.address })
      // Wrong until the signer is asked for, which is after the first read and before the second.
      const is = Object.fromEntries(Object.keys(says).map((k) => [k, w.chain[k as keyof Chain]]))
      Object.assign(w.chain, says)
      const checking = paused(w, 'signerOf')
      const sending = send(w, account, p)
      await checking.there
      Object.assign(w.chain, is)
      checking.go()
      expect([action, (await sending).state, w.sent.length]).toEqual([action, 'done', 1])
    }
  })

  test('a cancel that is held keeps its place: not a set-up that was already being prepared, nor a removal, nor the same cancel again', async () => {
    const w = world()
    // The set-up has read the Safe with nothing waiting, and is still at its last check. A recovery that starts does not move the nonce.
    const setup = paused(w, 'checkTeams')
    const late = w.relay.prepareSetup(account, await proofFor())
    await setup.there
    Object.assign(w.chain, { ...on, guardians: [walletKey.address], request })
    const c = await w.relay.prepareCancel(account)
    setup.go()
    // Held beside it, and refused as long as the recovery is there.
    const added = await late
    expect([w.relay.held(), await refusal(send(w, account, added))]).toEqual([2, 'RECOVERY_PENDING'])
    // Another tab, or a loop: the same one, and its time starts again.
    w.tick(GUARDIAN_PREPARE_TTL_MS - 1)
    const again = await w.relay.prepareCancel(account)
    expect([again.prepareId, again.safeTxHash, again.expiresAt, w.relay.held()]).toEqual([c.prepareId, c.safeTxHash, new Date(T0 + 2 * GUARDIAN_PREPARE_TTL_MS - 1).toISOString(), 2])
    w.tick(GUARDIAN_PREPARE_TTL_MS - 1)
    expect((await send(w, account, c)).state).toBe('done')
    // One the Safe could not run any more, since it did something else, is another one, and the Safe as it is refuses it.
    Object.assign(w.chain, { request })
    const old = await w.relay.prepareCancel(account)
    w.chain.nonce += 1n
    const now = await w.relay.prepareCancel(account)
    expect([now.prepareId === old.prepareId, w.relay.held()]).toEqual([false, 3])
    expect([await refusal(send(w, account, old)), (await send(w, account, now)).state]).toEqual(['GUARDIAN_STALE', 'done'])
  })

  test('a removal and a cancel are held side by side: with the recovery waiting only the cancel is sent, and once it is gone only the removal', async () => {
    const w = world({ ...on, owners: [SIGNER, walletKey.address] })
    const r = await w.relay.prepareRemove(account, { guardian: fileKey.address })
    w.chain.request = request
    const c = await w.relay.prepareCancel(account)
    expect([await refusal(send(w, account, r)), await refusal(w.relay.prepareRemove(account, { guardian: fileKey.address })), w.relay.held()]).toEqual(['RECOVERY_PENDING', 'RECOVERY_PENDING', 2])
    // The recovery ended some other way: the cancel has nothing to do, and says so with nothing sent.
    w.chain.request = null
    expect([await refusal(send(w, account, c)), w.sent.length, w.relay.held()]).toEqual(['NO_RECOVERY_PENDING', 0, 2])
    expect([(await send(w, account, r)).state, w.sent.length, w.chain.guardians]).toEqual(['done', 1, []])
    w.tick(GUARDIAN_PREPARE_TTL_MS + 1)
    expect(await refusal(send(w, account, c))).toBe('PREPARE_EXPIRED')
  })

  test('each kind has its own places, by account: set-ups that wait for a download stop no removal and no cancel', async () => {
    const w = world({ owners: [SIGNER, walletKey.address] })
    const who = (n: number) => ({ ...account, accountKey: `acct-${n}` })
    const remove = (n: number) => w.relay.prepareRemove(who(n), { guardian: fileKey.address })
    const off = { enabled: false, modules: [SAFE7579], guardians: [], threshold: 0n, request: null }
    // Accounts take the places, whatever each of them has held.
    for (let n = 0; n < GUARDIAN_MAX_PREPARED / GUARDIAN_MAX_OWN; n++) for (let i = 0; i < GUARDIAN_MAX_OWN; i++) await w.relay.prepareSetup(who(n), await proofFor())
    expect([w.relay.held(), await refusal(w.relay.prepareSetup(who(-1), await proofFor()))]).toEqual([GUARDIAN_MAX_PREPARED, 'OK'])
    for (const n of [-1, ...Array(GUARDIAN_MAX_PREPARED).keys()]) w.relay.forget(who(n).accountKey)
    for (let n = 0; n < GUARDIAN_MAX_PREPARED; n++) await w.relay.prepareSetup(who(n), await proofFor())
    // An account that has a place prepares again with every place taken, and takes no other.
    await w.relay.prepareSetup(who(0), await proofFor())
    expect(w.relay.held()).toBe(GUARDIAN_MAX_PREPARED + 1)
    await expect(w.relay.prepareSetup(who(-1), await proofFor())).rejects.toMatchObject({ code: 'GUARDIAN_BUSY', message: 'too many approvals are waiting: try again later' })
    // Every place for a removal too, and then both are full at once.
    Object.assign(w.chain, on)
    for (let n = 0; n < GUARDIAN_MAX_PREPARED; n++) await remove(1000 + n)
    await remove(1000)
    expect(w.relay.held()).toBe(2 * GUARDIAN_MAX_PREPARED + 2)
    // Not an account with a place for a set-up either.
    expect([await refusal(remove(-1)), await refusal(remove(0)), w.relay.held()]).toEqual(['GUARDIAN_BUSY', 'GUARDIAN_BUSY', 2 * GUARDIAN_MAX_PREPARED + 2])
    // Cancels have no limit: more than the places of the others, with both full.
    w.chain.request = request
    const cancels = []
    for (let n = 0; n <= GUARDIAN_MAX_PREPARED; n++) cancels.push([who(2000 + n), await w.relay.prepareCancel(who(2000 + n))] as const)
    const mine = await w.relay.prepareCancel(who(0))
    expect(w.relay.held()).toBe(3 * GUARDIAN_MAX_PREPARED + 4)
    expect((await send(w, who(0), mine)).state).toBe('done')
    w.chain.nonce = 3n
    w.chain.request = request
    expect((await send(w, ...cancels.at(-1)!)).state).toBe('done')
    // Nor closes: that is an owner stopping a recovery too.
    w.chain.request = null
    const closing = { module: RECOVERY_MODULE, guardian: fileKey.address, recoveryNonce: 0n } as unknown as Parameters<typeof w.relay.prepareClose>[1]
    const held = w.relay.held()
    for (let n = 0; n <= GUARDIAN_MAX_PREPARED; n++) expect(await refusal(w.relay.prepareClose(who(4000 + n), closing))).toBe('OK')
    expect(w.relay.held()).toBe(held + GUARDIAN_MAX_PREPARED + 1)
    // Whoever prepares next, for any account, clears the ones whose time is over: a cancel's in five minutes.
    w.chain.request = request
    w.tick(GUARDIAN_PREPARE_TTL_MS + 1)
    await w.relay.prepareCancel(who(5000))
    expect(w.relay.held()).toBe(1 + GUARDIAN_MAX_PREPARED + 1) // This one, and the set-ups.
    Object.assign(w.chain, off)
    w.tick(GUARDIAN_SETUP_TTL_MS + 1)
    await w.relay.prepareSetup(who(-1), await proofFor(fileKey, { issuedAt: new Date(T0 + GUARDIAN_SETUP_TTL_MS).toISOString() }))
    expect(w.relay.held()).toBe(1)
  })

  test('a send that errors but landed is done; one that did not land is a failure', async () => {
    const after = world({ sendFails: 'after' })
    const p = await after.relay.prepareSetup(account, await proofFor())
    expect((await after.relay.submit(account, 'setup', assertion(passkey, p.safeTxHash, p.prepareId))).state).toBe('done')
    const before = world({ sendFails: 'before' })
    const q = await before.relay.prepareSetup(account, await proofFor())
    expect(await refusal(before.relay.submit(account, 'setup', assertion(passkey, q.safeTxHash, q.prepareId)))).toBe('GUARDIAN_SEND_FAILED')
  })

  test('cancel: only while a recovery waits; exactly cancelRecovery(), signed by the passkey; the request is gone', async () => {
    const pending = { enabled: true, modules: [RECOVERY_MODULE, SAFE7579], guardians: [fileKey.address], threshold: 1n }
    expect(await refusal(world(pending).relay.prepareCancel(account))).toBe('NO_RECOVERY_PENDING')
    const w = world({ ...pending, request: { newOwners: [walletKey.address], executeAfter: 9_999n } })
    const p = await w.relay.prepareCancel(account)
    expect(p.action).toBe('cancel')
    const tx = { ...p.tx, value: 0n, nonce: 3n }
    expect(tx).toEqual({ ...cancelRecoveryTx(3n, RECOVERY_MODULE), value: 0n })
    expect(isCancelRecoveryOnly(tx, RECOVERY_MODULE)).toBe(true)
    expect(await refusal(w.relay.submit(account, 'cancel', assertion(other, p.safeTxHash, p.prepareId)))).toBe('BAD_SIGNATURE')
    const q = await w.relay.prepareCancel(account)
    const done = await w.relay.submit(account, 'cancel', assertion(passkey, q.safeTxHash, q.prepareId))
    expect(done.status).toMatchObject({ state: 'deployed', request: null })
    expect(w.sent).toHaveLength(1)
  })

  test('status is read from chain', async () => {
    expect(await world({ code: false }).relay.status(account)).toEqual({ state: 'not-deployed', chainId: 8453, safe: SAFE.toLowerCase() })
    expect(await world({ unread: true }).relay.status(account)).toEqual({ state: 'not-read', chainId: 8453, safe: SAFE.toLowerCase() })
    expect(await world().relay.status(account)).toMatchObject({ state: 'deployed', moduleEnabled: false, guardians: [], methods: { ok: false } })
  })
})

// ---- the gate, the record, and no other-chain Safe after a guardian ------------------------------------------------------

const ctx: AccountContext = {
  accountKey: 'k',
  chainId: 8453,
  address: counterfactualAddress(accountSetup([SIGNER], 7n, webAuthnSigner(passkey.x, passkey.y))),
  owners: [SIGNER],
  saltNonce: '7',
  passkey: { credentialId: 'unit', x: toHex(passkey.x, { size: 32 }), y: toHex(passkey.y, { size: 32 }) },
}

function operator(o: Parameters<typeof world>[0] = {}) {
  const w = world(o)
  const deps = (w.relay as unknown as { deps: { client: PublicClient; send: Relayer['send'] } }).deps
  // The operator's relayer runs on the same fake chain.
  const relayer = { address: RELAYER, send: (tx: { to: Address; data: Hex }, _value: unknown, _gas: unknown, onSigned: () => void) => deps.send(tx, onSigned) } as unknown as Relayer
  const client = deps.client
  const state = { accounts: {} as Record<string, AccountState> }
  const store = { state, save: () => {} } as unknown as StateStore
  const cfg = { chainId: 8453, registry: baseRegistry, blockTimeMs: 2_000, live: true, rpcUrl: '', bundlerUrl: '', policy: POLICIES['conservador-live-v2']!, reviewMs: 1, waitBlockMs: 1, maxWaitBlocks: 1, recoveryWitnesses: twoLike(() => client) } as OperatorConfig
  const op = new Operator(cfg, client, relayer, store)
  const acc: AccountState = { accountKey: ctx.accountKey, ctx, trusted: true, active: true, grants: [], revoked: [], managedTokenIds: [], depositsAfter: '0', historyFromBlock: '0', epoch: 0, ops: [], seq: 0 }
  state.accounts[ctx.accountKey] = acc
  return { op, acc, w }
}

async function gateBody() {
  const nonce = 'gate-nonce-000001'
  const issuedAt = new Date().toISOString()
  const message = backupOwnerChallenge({ account: ctx.address as Address, backup: fileKey.address, nonce, issuedAt })
  return { guardian: fileKey.address, nonce, issuedAt, proof: { kind: 'recovery-file', address: fileKey.address, message, signature: await fileKey.signMessage({ message }) } }
}

describe('guardian gate and what it blocks after (#512)', () => {
  test('a Base account with no other Safe is offered the setup', async () => {
    const { op } = operator()
    expect((await op.prepareGuardian(ctx, await gateBody())).action).toBe('setup')
  })

  test('refused: a Safe on another network, a sibling, an owner change running, a guardian set at creation', async () => {
    const a = operator()
    a.acc.remote = { chainId: 143, address: getAddress(`0x${'4e'.repeat(20)}`) as Hex, spec: { chainId: 143, policyId: 'x', sessionKey: zeroAddress, validAfter: 0, validUntil: 1, capUsdc: '0' }, permissionIds: [] }
    expect(await refusal(a.op.prepareGuardian(ctx, await gateBody()))).toBe('GUARDIAN_NOT_OFFERED_REMOTE')
    const b = operator()
    b.op.siblingStarted = () => true
    expect(await refusal(b.op.prepareGuardian(ctx, await gateBody()))).toBe('GUARDIAN_NOT_OFFERED_REMOTE')
    const c = operator()
    c.acc.oneAuth = { ownerMove: { owners: [SIGNER], step: 'draining', at: '', updatedAt: '' } } as unknown as AccountState['oneAuth']
    expect(await refusal(c.op.prepareGuardian(ctx, await gateBody()))).toBe('GUARDIAN_BUSY')
    const d = operator()
    d.acc.ctx = { ...ctx, guardian: fileKey.address }
    expect(await refusal(d.op.prepareGuardian(ctx, await gateBody()))).toBe('GUARDIAN_PRESENT')
  })

  test('a confirmed setup is recorded; from then on no sibling and no remote Safe is set up', async () => {
    const { op, acc, w } = operator()
    expect(op.guardianBlocksRemote(ctx.accountKey)).toBeNull()
    const p = await op.prepareGuardian(ctx, await gateBody())
    expect((await op.submitGuardian(ctx, assertion(passkey, p.safeTxHash, p.prepareId))).state).toBe('done')
    expect(w.sent).toHaveLength(1)
    expect(acc.guardian?.address).toBe(fileKey.address)
    expect(op.guardianBlocksRemote(ctx.accountKey)).not.toBeNull()
    ;(op as unknown as { oneAuthOnly: () => boolean }).oneAuthOnly = () => true
    expect(op.siblingInScope(ctx)).toBe(false)
    const peer = new RemotePeer(143, 'http://127.0.0.1:1', 's', async () => {
      throw new Error('never asked')
    })
    peer.guard = (k, c, step) => op.remoteMayStart(k, c, step)
    await expect(peer.key(ctx)).rejects.toThrow('recovery guardian')
    await expect(peer.provision({ ...ctx, accountKey: `${ctx.accountKey}@143` })).rejects.toThrow('recovery guardian')
    await expect(peer.migrateV4({ ...ctx, accountKey: `${ctx.accountKey}@143` }, 'prepare', {})).rejects.toThrow('recovery guardian')
    // The guard of another account does not trip.
    expect(op.guardianBlocksRemote('other')).toBeNull()
  })

  test('a guardian found on chain but not recorded (lost state) is recorded at the status read', async () => {
    const { op, acc, w } = operator()
    Object.assign(w.chain, { enabled: true, modules: [RECOVERY_MODULE, SAFE7579], guardians: [fileKey.address], threshold: 1n })
    expect(acc.guardian).toBeUndefined()
    await op.guardianStatus(ctx)
    expect(acc.guardian?.address).toBe(fileKey.address)
    expect(op.guardianBlocksRemote(ctx.accountKey)).not.toBeNull()
  })

  test('a send that fails without landing leaves a pending record (fail closed); a status read clears it once the nonce moved on', async () => {
    // Before it was signed nothing can land, and there is nothing to record.
    const unsent = operator({ sendFails: 'before' })
    const u = await unsent.op.prepareGuardian(ctx, await gateBody())
    expect(await unsent.op.submitGuardian(ctx, assertion(passkey, u.safeTxHash, u.prepareId)).then(() => 'OK', (e: HttpError) => e.code)).toBe('GUARDIAN_SEND_FAILED')
    expect([unsent.acc.guardian, unsent.op.guardianBlocksRemote(ctx.accountKey)]).toEqual([undefined, null])
    const { op, acc, w } = operator({ sendFails: 'lost' })
    const p = await op.prepareGuardian(ctx, await gateBody())
    const code = await op.submitGuardian(ctx, assertion(passkey, p.safeTxHash, p.prepareId)).then(() => 'OK', (e: HttpError) => e.code)
    expect(code).toBe('GUARDIAN_UNKNOWN')
    expect(acc.guardian).toMatchObject({ address: fileKey.address, pending: { nonce: '3' } })
    expect(op.guardianBlocksRemote(ctx.accountKey)).not.toBeNull()
    // Still nonce 3, no guardian: it could still land, the record stays.
    await op.guardianStatus(ctx)
    expect(acc.guardian?.pending).toBeDefined()
    // The Safe spent nonce 3 on something else: it can never land.
    w.chain.nonce = 4n
    await op.guardianStatus(ctx)
    expect(acc.guardian).toBeUndefined()
    expect(op.guardianBlocksRemote(ctx.accountKey)).toBeNull()
  })

  test('the gate is asked again right before the broadcast: a sibling started meanwhile stops the setup, nothing is sent', async () => {
    const { op, acc, w } = operator()
    const p = await op.prepareGuardian(ctx, await gateBody())
    // The sibling starts while the passkey's signature and the simulation are checked (the simulation is the await).
    const client = (w.relay as unknown as { deps: { client: { call: () => Promise<unknown> } } }).deps.client
    const call = client.call
    client.call = async () => {
      op.siblingStarted = () => true
      return call()
    }
    const code = await op.submitGuardian(ctx, assertion(passkey, p.safeTxHash, p.prepareId)).then(() => 'OK', (e: HttpError) => e.code)
    expect(code).toBe('GUARDIAN_NOT_OFFERED_REMOTE')
    expect(w.sent).toHaveLength(0)
    expect(acc.guardian).toBeUndefined()
    // Also while the relayer waits for its turn, its gas and its fees: the last thing before the broadcast is the gate.
    const late = operator()
    const q = await late.op.prepareGuardian(ctx, await gateBody())
    const deps = (late.w.relay as unknown as { deps: { send: (...a: unknown[]) => Promise<unknown> } }).deps
    const send = deps.send
    deps.send = async (...a) => {
      late.op.siblingStarted = () => true
      return send(...a)
    }
    expect(await late.op.submitGuardian(ctx, assertion(passkey, q.safeTxHash, q.prepareId)).then(() => 'OK', (e: HttpError) => e.code)).toBe('GUARDIAN_NOT_OFFERED_REMOTE')
    expect([late.w.sent, late.acc.guardian]).toEqual([[], undefined])
  })

  test('a pending record does not strand the account: the setup can be tried again at the same nonce', async () => {
    const { op, acc, w } = operator({ sendFails: 'lost' })
    const p = await op.prepareGuardian(ctx, await gateBody())
    await op.submitGuardian(ctx, assertion(passkey, p.safeTxHash, p.prepareId)).catch(() => null)
    expect(acc.guardian?.pending).toBeDefined()
    const q = await op.prepareGuardian(ctx, await gateBody())
    expect(q.tx.nonce).toBe('3')
    expect(w.sent).toHaveLength(1)
  })

  test('a pending record that landed late is confirmed by the status read', async () => {
    const { op, acc, w } = operator({ sendFails: 'lost' })
    const p = await op.prepareGuardian(ctx, await gateBody())
    await op.submitGuardian(ctx, assertion(passkey, p.safeTxHash, p.prepareId)).catch(() => null)
    Object.assign(w.chain, { enabled: true, modules: [RECOVERY_MODULE, SAFE7579], guardians: [fileKey.address], threshold: 1n, nonce: 4n })
    await op.guardianStatus(ctx)
    expect(acc.guardian).toMatchObject({ address: fileKey.address })
    expect(acc.guardian?.pending).toBeUndefined()
  })

  test('a guardian found on chain on an account that already runs a Safe elsewhere is not recorded: those Safes keep running', async () => {
    const { op, acc, w } = operator()
    acc.remote = { chainId: 143, address: getAddress(`0x${'4e'.repeat(20)}`) as Hex, spec: { chainId: 143, policyId: 'x', sessionKey: zeroAddress, validAfter: 0, validUntil: 1, capUsdc: '0' }, permissionIds: [] }
    Object.assign(w.chain, { enabled: true, modules: [RECOVERY_MODULE, SAFE7579], guardians: [fileKey.address], threshold: 1n })
    await op.guardianStatus(ctx)
    expect(acc.guardian).toBeUndefined()
    expect(op.guardianBlocksRemote(ctx.accountKey)).toBeNull()
  })

  test('a guardian set at creation does not block the Ethereum sibling (its setup carries it); a relayed one does', async () => {
    const { op, acc } = operator()
    ;(op as unknown as { oneAuthOnly: () => boolean }).oneAuthOnly = () => true
    acc.ctx = { ...ctx, guardian: fileKey.address }
    expect(op.siblingInScope(ctx)).toBe(true)
    acc.guardian = { address: fileKey.address, at: '' }
    expect(op.siblingInScope(ctx)).toBe(false)
  })

  test('otto/mamoru#615: a removal that ran and could not be read after it takes the record with it; one that leaves a guardian does not', async () => {
    for (const [remaining, stays] of [['0', false], ['1', true], [undefined, true]] as const) {
      const { op, acc } = operator()
      acc.guardian = { address: fileKey.address, at: '' }
      ;(op as unknown as { guardianRelay: () => unknown }).guardianRelay = () => ({ removalOf: () => fileKey.address, submit: async () => ({ state: 'done', action: 'remove', status: { state: 'not-read' }, ...(remaining ? { remaining } : {}) }) })
      await op.submitGuardianRemove(ctx, {} as never)
      expect(!!acc.guardian).toBe(stays)
    }
  })

  test('otto/mamoru#615: with every Safe recovered it takes the record with it once two providers do not show that guardian', async () => {
    for (const [what, shown, stays] of [['gone', [], false], ['there', [fileKey.address], true], ['not read', null, true]] as const) {
      const { op, acc, w } = operator({ enabled: true, modules: [RECOVERY_MODULE, SAFE7579], guardians: [...(shown ?? [])], threshold: BigInt(shown?.length ?? 0), unread: !shown })
      ;(op as unknown as { cfg: OperatorConfig }).cfg.recoversEverySafe = true
      acc.guardian = { address: fileKey.address, at: '' }
      ;(op as unknown as { guardianRelay: () => unknown }).guardianRelay = () => ({ removalOf: () => fileKey.address, submit: async (_a: unknown, _b: unknown, _c: unknown, onSend: (o: { guardian: string; nonce: bigint }) => void) => (onSend({ guardian: fileKey.address, nonce: w.chain.nonce - 1n }), { state: 'done', action: 'remove', status: { state: 'not-read' }, remaining: '0' }) })
      await op.submitGuardianRemove(ctx, {} as never)
      expect([what, !!acc.guardian]).toEqual([what, stays])
    }
  })

  test('the cancel has no gate: an account with a remote still cancels', async () => {
    const { op, acc, w } = operator()
    acc.remote = { chainId: 143, address: getAddress(`0x${'4e'.repeat(20)}`) as Hex, spec: { chainId: 143, policyId: 'x', sessionKey: zeroAddress, validAfter: 0, validUntil: 1, capUsdc: '0' }, permissionIds: [] }
    Object.assign(w.chain, { enabled: true, modules: [RECOVERY_MODULE, SAFE7579], guardians: [fileKey.address], threshold: 1n, request: { newOwners: [walletKey.address], executeAfter: 9n } })
    expect((await op.prepareCancelRecovery(ctx)).action).toBe('cancel')
  })
})

// Security panel round 2: a trusted Safe as guardian. No proof is signed; the relay reads the address on chain first.
describe('a trusted Safe as guardian, operator relay', () => {
  const TRUSTED = getAddress(`0x5a7e${'c0'.repeat(18)}`) as Address
  /** SafeProxy 1.4.1 runtime code, as SafeProxyFactory 1.4.1 on Base deploys it. */
  const PROXY_141: Hex = '0x608060405273ffffffffffffffffffffffffffffffffffffffff600054167fa619486e0000000000000000000000000000000000000000000000000000000060003514156050578060005260206000f35b3660008037600080366000845af43d6000803e60008114156070573d6000fd5b3d6000f3fea264697066735822122003d1488ee65e08fa41e58e888a9865554c535f2c77126a82cb4c0f917f31441364736f6c63430007060033'
  const SINGLETON_141 = '0x29fcB43b46531BcA003ddC8FCB67FFE91900C762' as Address
  const HANDLER_141 = '0xfd0732Dc9E303f09fCEf3a7388Ad10A83459Ec99' as Address
  type Guard = { code?: Hex; singleton?: Address; handler?: Address | null; safe?: boolean; owners?: Address[]; threshold?: bigint; unread?: boolean; modules?: Address[]; contractOwner?: Address }
  function withTrusted(g: Guard = {}) {
    const w = world({ owners: [SIGNER, walletKey.address] })
    const deps = (w.relay as unknown as { deps: { client: PublicClient } }).deps
    const base = deps.client as unknown as { getCode: (a: { address: Address }) => Promise<Hex>; readContract: (a: { address: Address; functionName: string }) => Promise<unknown> }
    const owners = () => g.owners ?? [getAddress(`0x5a7e${'01'.repeat(18)}`), getAddress(`0x5a7e${'02'.repeat(18)}`)]
    deps.client = {
      ...base,
      getCode: async (a: { address: Address }) =>
        a.address === TRUSTED ? (g.unread ? Promise.reject(new Error('HTTP 429')) : (g.code ?? PROXY_141)) : a.address === SAFE ? base.getCode(a) : g.contractOwner && a.address === g.contractOwner ? '0x6080' : (recoveryModuleCode(a.address) ?? '0x'),
      getStorageAt: async ({ slot }: { slot: Hex }) => (BigInt(slot) === 0n ? pad(g.singleton ?? SINGLETON_141, { size: 32 }) : g.handler === null ? pad('0x00', { size: 32 }) : pad(g.handler ?? HANDLER_141, { size: 32 })),
      readContract: async (a: { address: Address; functionName: string }) => {
        if (a.address !== TRUSTED) return base.readContract(a)
        if (g.safe === false) throw new Error('execution reverted')
        if (a.functionName === 'getOwners') return owners()
        if (a.functionName === 'getThreshold') return g.threshold ?? 2n
        if (a.functionName === 'getModulesPaginated') return [g.modules ?? [], '0x0000000000000000000000000000000000000001']
        throw new Error(a.functionName)
      },
    } as unknown as PublicClient
    return { ...w, guard: g }
  }
  const body = { guardian: TRUSTED, proof: { kind: 'safe' } }

  test('a genuine Safe (proxy, singleton, fallback handler) of other people: the setup is prepared for it', async () => {
    const w = withTrusted()
    const p = await w.relay.prepareSetup(account, body)
    expect(p).toMatchObject({ action: 'setup', guardian: TRUSTED, enables: true })
    expect(isGuardianSetupOnly({ ...p.tx, value: 0n, nonce: BigInt(p.tx.nonce) }, SAFE, TRUSTED, baseRegistry)).toBe(true)
  })
  test('refused: no code, a look-alike contract, another singleton, no or another fallback handler, no usable threshold, unreadable', async () => {
    const no = async (g: Guard) => refusal(withTrusted(g).relay.prepareSetup(account, body))
    expect(await no({ code: '0x' })).toBe('GUARDIAN_NOT_A_SAFE')
    expect(await no({ code: '0x6080604052' })).toBe('GUARDIAN_NOT_A_SAFE')
    expect(await no({ singleton: getAddress(`0x5a7e${'99'.repeat(18)}`) })).toBe('GUARDIAN_NOT_A_SAFE')
    expect(await no({ handler: null })).toBe('GUARDIAN_NO_ERC1271')
    expect(await no({ handler: getAddress(`0x5a7e${'98'.repeat(18)}`) })).toBe('GUARDIAN_NO_ERC1271')
    expect(await no({ safe: false })).toBe('GUARDIAN_NOT_A_SAFE')
    expect(await no({ threshold: 0n })).toBe('GUARDIAN_NOT_A_SAFE')
    expect(await no({ threshold: 3n })).toBe('GUARDIAN_NOT_A_SAFE')
    expect(await no({ unread: true })).toBe('GUARDIAN_READ_UNAVAILABLE')
  })
  test('refused: a Safe the account itself or one of its own signers controls', async () => {
    const no = async (g: Guard) => refusal(withTrusted(g).relay.prepareSetup(account, body))
    expect(await no({ owners: [SAFE, getAddress(`0x5a7e${'02'.repeat(18)}`)] })).toBe('GUARDIAN_NOT_INDEPENDENT')
    expect(await no({ owners: [walletKey.address], threshold: 1n })).toBe('GUARDIAN_NOT_INDEPENDENT')
  })
  test('refused: a module enabled on that Safe, or a contract (another Safe) among its owners', async () => {
    const no = async (g: Guard) => refusal(withTrusted(g).relay.prepareSetup(account, body))
    expect(await no({ modules: [getAddress(`0x5a7e${'77'.repeat(18)}`)] })).toBe('GUARDIAN_HAS_MODULES')
    const nested = getAddress(`0x5a7e${'01'.repeat(18)}`)
    expect(await no({ contractOwner: nested })).toBe('GUARDIAN_NOT_INDEPENDENT')
  })
  test('checked again right before the send: a Safe that changed after the prepare is refused, nothing is sent', async () => {
    const w = withTrusted()
    const p = await w.relay.prepareSetup(account, body)
    w.guard.modules = [getAddress(`0x5a7e${'77'.repeat(18)}`)]
    expect(await refusal(w.relay.submit(account, 'setup', assertion(passkey, p.safeTxHash, p.prepareId)))).toBe('GUARDIAN_HAS_MODULES')
    expect(w.sent).toHaveLength(0)
  })
  test('and again once a proxy was created: a module turned on meanwhile, nothing is sent and the approval is used up', async () => {
    const w = withTrusted()
    const proxy = passkeyOwner(other.x, other.y, baseRegistry).address
    w.chain.owners = [SIGNER, proxy]
    const a: GuardianAccount = { ...account, approver: { x: other.x, y: other.y } }
    const relay = w.relay as unknown as { signerOf: (a: GuardianAccount, owners: readonly Address[]) => Promise<unknown>; createSigner: () => Promise<void>; simulate: () => Promise<void> }
    relay.signerOf = async (a, owners) => {
      const signer = approvingSigner(a.webauthn, a.approver, owners, baseRegistry)
      return { signer, create: signer }
    }
    relay.simulate = async () => {}
    relay.createSigner = async () => void (w.guard.modules = [getAddress(`0x5a7e${'77'.repeat(18)}`)])
    const p = await w.relay.prepareSetup(a, body)
    const recorded: unknown[] = []
    const submit = () => w.relay.submit(a, 'setup', assertion(other, p.safeTxHash, p.prepareId), (x) => recorded.push(x))
    await expect(submit()).rejects.toMatchObject({ code: 'GUARDIAN_HAS_MODULES', message: expect.stringMatching(/This was not sent, and the approval is used up: approve again$/) })
    expect([w.sent, recorded, await refusal(submit())]).toEqual([[], [], 'PREPARE_NOT_FOUND'])
  })
  test('the status says whether the guardians are independent, read live', async () => {
    const w = withTrusted()
    w.chain.enabled = true
    w.chain.guardians = [TRUSTED]
    w.chain.threshold = 1n
    expect((await w.relay.status(account)) as { guardiansIndependent?: boolean }).toMatchObject({ guardiansIndependent: true })
    w.guard.owners = [walletKey.address]
    expect((await w.relay.status(account)) as { guardiansIndependent?: boolean }).toMatchObject({ guardiansIndependent: false })
    const f = world()
    // This fake node answers code for any address: only the account's Safe has code here, the file's key none.
    const fd = (f.relay as unknown as { deps: { client: { getCode: (a: { address: Address }) => Promise<Hex> } } }).deps.client
    const code0 = fd.getCode.bind(fd)
    fd.getCode = async (a) => (a.address === SAFE ? code0(a) : (recoveryModuleCode(a.address) ?? '0x'))
    f.chain.enabled = true
    f.chain.guardians = [fileKey.address]
    f.chain.threshold = 1n
    expect((await f.relay.status(account)) as { guardiansIndependent?: boolean }).toMatchObject({ guardiansIndependent: true })
  })
  test('a recovery-file proof without its signature never passes as a Safe', async () => {
    const w = withTrusted()
    expect(await refusal(w.relay.prepareSetup(account, { guardian: TRUSTED, proof: { kind: 'recovery-file' } }))).toBe('GUARDIAN_PROOF_MISSING')
  })
})
