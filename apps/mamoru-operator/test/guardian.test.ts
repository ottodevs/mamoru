import { describe, expect, test } from 'bun:test'
import { decodeFunctionData, encodeFunctionResult, getAddress, pad, toHex, zeroAddress, type Hex, type PublicClient, type TransactionReceipt } from 'viem'
import { privateKeyToAccount } from 'viem/accounts'
import type { AccountContext, Address, OwnerSignature } from '@mamoru/domain'
import { address, baseRegistry, safeAbi } from '@mamoru/registry'
import { POLICIES } from '@mamoru/policy'
import { backupOwnerChallenge } from '@mamoru/account/backup-owner'
import { accountSetup, counterfactualAddress } from '@mamoru/account/recovery'
import { webAuthnSigner } from '@mamoru/account/safe'
import { cancelRecoveryTx, guardianSetupTx, isCancelRecoveryOnly, isGuardianSetupOnly, RECOVERY_MODULE, socialRecoveryModuleAbi } from '@mamoru/account/guardian'
import { recoveryModuleCode } from '../../../packages/scenarios/recovery-module/index.ts'
import { PASSKEY_SCALARS, SoftwarePasskey } from '../../../packages/scenarios/webauthn/index.ts'
import { BackupOwnerRefusal } from '../src/backup-owner.ts'
import { GUARDIAN_MAX_PREPARED, GUARDIAN_PREPARE_TTL_MS, GUARDIAN_SETUP_TTL_MS, GuardianRelay, type GuardianAccount } from '../src/guardian.ts'
import { HttpError, Operator, type OperatorConfig } from '../src/operator.ts'
import { RemotePeer } from '../src/remote-peer.ts'
import type { Relayer } from '../src/relayer.ts'
import type { AccountState, StateStore } from '../src/state.ts'

// otto/mamoru#512: the operator side of the recovery file as guardian on an existing account (setup and the passkey's
// cancel), on a Safe and a SocialRecoveryModule answered by a fake node, with the software passkey. The same flow against
// the deployed module on Base and Monad forks is packages/account/guardian/guardian.fork.test.ts (planGuardian, cancel).

const SIGNER = address('SafeWebAuthnSharedSigner', baseRegistry)
const SAFE7579 = address('Safe7579', baseRegistry)
const SAFE = getAddress(`0x${'5a'.repeat(20)}`) as Address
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
function world(o: Partial<Chain> & { sendFails?: 'before' | 'after'; simulate?: boolean; unread?: boolean } = {}) {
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
          return functionName === 'nonce' ? chain.nonce : 0n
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
    chain.nonce += 1n
  }
  const relay = new GuardianRelay({
    chainId: 8453,
    registry: baseRegistry,
    client,
    relayer: () => RELAYER,
    now: () => now,
    send: async (tx) => {
      sent.push(tx.data)
      if (o.sendFails === 'before') throw new Error('provider refused')
      run(tx.data)
      if (o.sendFails === 'after') throw new Error('receipt timed out')
      return { hash: `0x${'ab'.repeat(32)}`, receipt: { status: 'success', logs: [] } as unknown as TransactionReceipt }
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
    // Spent by the owner's own signature alone, and then whatever became of it.
    w.chain.nonce = 4n
    for (const why of ['GUARDIAN_STALE', 'PREPARE_NOT_FOUND']) expect(await refusal(w.relay.submit(account, 'setup', assertion(passkey, p.safeTxHash, p.prepareId)))).toBe(why)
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
  const send = (w: ReturnType<typeof world>, a: GuardianAccount, p: { action: 'setup' | 'cancel' | 'remove'; safeTxHash: Hex; prepareId: string }) => w.relay.submit(a, p.action, assertion(passkey, p.safeTxHash, p.prepareId))

  /** The next call of that step waits there, with the chain read already: `there` once it is, `go` lets it on. */
  const paused = (w: ReturnType<typeof world>, step: 'checkTeams' | 'signerOf') => {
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

  test('two reads that do not agree on the nonce: no cancel is refused, none ends another, and the chain says which one is good', async () => {
    const waits = { ...on, request, owners: [SIGNER, walletKey.address] }
    // A node was ahead when a set-up was asked for, half an hour of it, and then somebody opens a recovery.
    const w = world({ nonce: 5n })
    await w.relay.prepareSetup(account, await proofFor())
    Object.assign(w.chain, { ...on, request, nonce: 4n })
    const c = await w.relay.prepareCancel(account)
    expect([c.tx.nonce, w.relay.held()]).toEqual(['4', 2])
    expect([(await send(w, account, c)).state, w.sent.length, w.chain.request]).toEqual(['done', 1, null])
    // The owner holds a good one, and another tab asks a node that is ahead. Or the good one is the later, and the other was slow to come.
    for (const [good, wrong] of [[5n, 6n], [6n, 5n]] as const) {
      const x = world({ ...waits, nonce: good })
      const mine = await x.relay.prepareCancel(account)
      x.chain.nonce = wrong
      const theirs = await x.relay.prepareCancel(account)
      x.chain.nonce = good
      expect([mine.prepareId === theirs.prepareId, x.relay.held()]).toEqual([false, 2])
      expect(await refusal(send(x, account, theirs))).toBe('GUARDIAN_STALE')
      expect([(await send(x, account, mine)).state, x.sent.length, x.chain.request]).toEqual(['done', 1, null])
    }
    // Two at most: the last one asked for, and the highest of the others.
    const x = world(waits)
    const ids: Record<string, string> = {}
    for (const [nonce, left] of [[5n, [5]], [7n, [5, 7]], [6n, [6, 7]], [4n, [4, 7]], [7n, [4, 7]], [8n, [7, 8]]] as const) {
      x.chain.nonce = nonce
      const p = await x.relay.prepareCancel(account)
      expect(ids[p.tx.nonce] === undefined || ids[p.tx.nonce] === p.prepareId).toBe(true)
      ids[p.tx.nonce] = p.prepareId
      const known = []
      for (const [n, id] of Object.entries(ids)) if ((await refusal(x.relay.submit(account, 'cancel', assertion(other, `0x${'00'.repeat(32)}`, id)))) === 'BAD_SIGNATURE') known.push(Number(n))
      expect([nonce, known, x.relay.held()]).toEqual([nonce, [...left], left.length])
    }
  })

  test('a cancel that was slow to come ends no removal prepared since; a set-up or a removal that was, is told so by the Safe as it is then', async () => {
    const w = world({ ...on, request, owners: [SIGNER, walletKey.address] })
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

    // A removal that read the Safe before it moved: the fresh one stays, and is the one that is sent.
    Object.assign(w.chain, { ...on, nonce: 7n })
    const late = paused(w, 'signerOf')
    const stale = refusal(remove())
    await late.there
    w.chain.nonce = 8n
    const fresh = await remove()
    late.go()
    expect([await stale, w.relay.held()]).toEqual(['GUARDIAN_STALE', 2])
    expect([(await send(w, account, fresh)).state, w.sent.length, w.chain.guardians]).toEqual(['done', 2, []])
  })

  test('what is held at a nonce the Safe does not have stops no set-up and no removal: the Safe is read again, and only what it says does', async () => {
    const o: Parameters<typeof world>[0] = { nonce: 5n, owners: [SIGNER, walletKey.address] }
    const w = world(o)
    const ahead = await w.relay.prepareSetup(account, await proofFor())
    // Not read again: nothing is prepared and what was held is held.
    w.chain.nonce = 4n
    const checked = paused(w, 'checkTeams')
    const down = refusal(w.relay.prepareSetup(account, await proofFor()))
    await checked.there
    o.unread = true
    checked.go()
    expect([await down, w.relay.held()]).toEqual(['GUARDIAN_READ_UNAVAILABLE', 1])
    o.unread = false
    const p = await w.relay.prepareSetup(account, await proofFor())
    expect([p.tx.nonce, w.relay.held(), await refusal(send(w, account, ahead))]).toEqual(['4', 1, 'PREPARE_NOT_FOUND'])
    expect((await send(w, account, p)).state).toBe('done')
    // Every cancel held at a nonce that is not the Safe's stays beside it, below or above.
    for (const held of [[6n], [9n], [6n, 7n], [6n, 9n]]) {
      const cancels = []
      for (const nonce of held) {
        Object.assign(w.chain, { ...on, request, nonce })
        cancels.push(await w.relay.prepareCancel(account))
      }
      Object.assign(w.chain, { request: null, nonce: 8n })
      const r = await w.relay.prepareRemove(account, { guardian: fileKey.address })
      expect([r.tx.nonce, w.relay.held()]).toEqual(['8', held.length + 1])
      for (const c of cancels) expect(await refusal(w.relay.submit(account, 'cancel', assertion(other, c.safeTxHash, c.prepareId)))).toBe('BAD_SIGNATURE')
      w.relay.forget(account.accountKey)
      expect(w.relay.held()).toBe(0)
    }
    // One that comes while the Safe is read again is asked about too.
    Object.assign(w.chain, { ...on, request, nonce: 10n })
    await w.relay.prepareCancel(account)
    Object.assign(w.chain, { request: null, nonce: 9n })
    const relay = w.relay as unknown as { read: (safe: Address) => Promise<unknown> }
    const read = relay.read.bind(w.relay)
    let reads = 0
    relay.read = async (safe) => {
      const r = await read(safe)
      if (++reads !== 2) return r
      Object.assign(w.chain, { request, nonce: 11n })
      await w.relay.prepareCancel(account)
      return r
    }
    expect(await refusal(w.relay.prepareRemove(account, { guardian: fileKey.address }))).toBe('RECOVERY_PENDING')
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
          Object.assign(x.chain, { ...on, request })
          await x.relay.prepareCancel({ ...account, accountKey: 'acct-2' })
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
    const both = await Promise.all([1, 2].map(() => refusal(send(w, account, mine))))
    expect([both.sort(), w.sent.length, w.relay.held()]).toEqual([['OK', 'PREPARE_NOT_FOUND'], 1, 0])
  })

  test('a cancel that is held keeps its place: not a set-up that was already being prepared, nor a removal, nor the same cancel again', async () => {
    const w = world()
    // The set-up has read the Safe with nothing waiting, and is still at its last check. A recovery that starts does not move the nonce.
    const setup = paused(w, 'checkTeams')
    const late = refusal(w.relay.prepareSetup(account, await proofFor()))
    await setup.there
    Object.assign(w.chain, { ...on, request })
    const c = await w.relay.prepareCancel(account)
    setup.go()
    expect(await late).toBe('RECOVERY_PENDING')
    // Another tab, or a loop: the same one, and its time starts again.
    w.tick(GUARDIAN_PREPARE_TTL_MS - 1)
    const again = await w.relay.prepareCancel(account)
    expect([again.prepareId, again.safeTxHash, again.expiresAt, w.relay.held()]).toEqual([c.prepareId, c.safeTxHash, new Date(T0 + 2 * GUARDIAN_PREPARE_TTL_MS - 1).toISOString(), 1])
    w.tick(GUARDIAN_PREPARE_TTL_MS - 1)
    expect((await send(w, account, c)).state).toBe('done')
    // One the chain could not run any more, since the Safe did something else, is another one, and the chain refuses it.
    Object.assign(w.chain, { request })
    const old = await w.relay.prepareCancel(account)
    w.chain.nonce += 1n
    const now = await w.relay.prepareCancel(account)
    expect([now.prepareId === old.prepareId, w.relay.held()]).toEqual([false, 2])
    expect([await refusal(send(w, account, old)), (await send(w, account, now)).state]).toEqual(['GUARDIAN_STALE', 'done'])
  })

  test('a removal does not take the place of a cancel either, and gives its own up to one; the time of a cancel over, it can', async () => {
    const w = world({ ...on, owners: [SIGNER, walletKey.address] })
    const r = await w.relay.prepareRemove(account, { guardian: fileKey.address })
    w.chain.request = request
    const c = await w.relay.prepareCancel(account)
    expect([await refusal(send(w, account, r)), w.relay.held()]).toEqual(['PREPARE_NOT_FOUND', 1])
    // The recovery ended some other way, with the cancel still held: there is none to finish first, and that has a code of its own.
    w.chain.request = null
    expect(await refusal(w.relay.prepareRemove(account, { guardian: fileKey.address }))).toBe('GUARDIAN_CANCEL_HELD')
    w.tick(GUARDIAN_PREPARE_TTL_MS)
    expect(await refusal(w.relay.prepareRemove(account, { guardian: fileKey.address }))).toBe('GUARDIAN_CANCEL_HELD')
    w.tick(1)
    expect((await w.relay.prepareRemove(account, { guardian: fileKey.address })).action).toBe('remove')
    expect(await refusal(send(w, account, c))).toBe('PREPARE_NOT_FOUND')
  })

  test('one is held for an account, and each kind has its own places: set-ups that wait for a download stop no removal and no cancel', async () => {
    const w = world({ owners: [SIGNER, walletKey.address] })
    const who = (n: number) => ({ ...account, accountKey: `acct-${n}` })
    const remove = (n: number) => w.relay.prepareRemove(who(n), { guardian: fileKey.address })
    const off = { enabled: false, modules: [SAFE7579], guardians: [], threshold: 0n, request: null }
    for (let i = 0; i < 2; i++) for (let n = 0; n < GUARDIAN_MAX_PREPARED; n++) await w.relay.prepareSetup(who(n), await proofFor())
    // Its own is not counted when an account prepares again with every place taken: that is the loop above.
    expect(w.relay.held()).toBe(GUARDIAN_MAX_PREPARED)
    expect(await refusal(w.relay.prepareSetup(who(-1), await proofFor()))).toBe('GUARDIAN_BUSY')
    await expect(w.relay.prepareSetup(who(-1), await proofFor())).rejects.toThrow('30 minutes at most')
    // Every place for a removal too, and then both are full at once.
    Object.assign(w.chain, on)
    for (let i = 0; i < 2; i++) for (let n = 0; n < GUARDIAN_MAX_PREPARED; n++) await remove(1000 + n)
    expect(w.relay.held()).toBe(2 * GUARDIAN_MAX_PREPARED)
    expect(await refusal(remove(-1))).toBe('GUARDIAN_BUSY')
    await expect(remove(-1)).rejects.toThrow(' 5 minutes at most')
    // One of the set-ups gives its place up to a removal only while there is one of those free.
    expect([await refusal(remove(0)), w.relay.held()]).toEqual(['GUARDIAN_BUSY', 2 * GUARDIAN_MAX_PREPARED])
    // Cancels have no limit: more than the places of the others, with both full.
    w.chain.request = request
    const cancels = []
    for (let n = 0; n <= GUARDIAN_MAX_PREPARED; n++) cancels.push([who(2000 + n), await w.relay.prepareCancel(who(2000 + n))] as const)
    const mine = await w.relay.prepareCancel(who(0))
    expect(w.relay.held()).toBe(3 * GUARDIAN_MAX_PREPARED + 1)
    expect((await send(w, who(0), mine)).state).toBe('done')
    w.chain.nonce = 3n
    w.chain.request = request
    expect((await send(w, ...cancels.at(-1)!)).state).toBe('done')
    // Whoever prepares next, for any account, clears the ones whose time is over: a cancel's in five minutes.
    w.chain.request = request
    w.tick(GUARDIAN_PREPARE_TTL_MS + 1)
    await w.relay.prepareCancel(who(5000))
    expect(w.relay.held()).toBe(1 + GUARDIAN_MAX_PREPARED - 1) // This one, and the set-ups but the one that gave its place to a cancel.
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
  const relayer = { address: RELAYER, send: (tx: { to: Address; data: Hex }) => deps.send(tx) } as unknown as Relayer
  const client = deps.client
  const state = { accounts: {} as Record<string, AccountState> }
  const store = { state, save: () => {} } as unknown as StateStore
  const cfg = { chainId: 8453, registry: baseRegistry, blockTimeMs: 2_000, live: true, rpcUrl: '', bundlerUrl: '', policy: POLICIES['conservador-live-v2']!, reviewMs: 1, waitBlockMs: 1, maxWaitBlocks: 1 } as OperatorConfig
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
    peer.guard = (k) => op.guardianBlocksRemote(k)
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
    const { op, acc, w } = operator({ sendFails: 'before' })
    const p = await op.prepareGuardian(ctx, await gateBody())
    const code = await op.submitGuardian(ctx, assertion(passkey, p.safeTxHash, p.prepareId)).then(() => 'OK', (e: HttpError) => e.code)
    expect(code).toBe('GUARDIAN_SEND_FAILED')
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
  })

  test('a pending record does not strand the account: the setup can be tried again at the same nonce', async () => {
    const { op, acc, w } = operator({ sendFails: 'before' })
    const p = await op.prepareGuardian(ctx, await gateBody())
    await op.submitGuardian(ctx, assertion(passkey, p.safeTxHash, p.prepareId)).catch(() => null)
    expect(acc.guardian?.pending).toBeDefined()
    const q = await op.prepareGuardian(ctx, await gateBody())
    expect(q.tx.nonce).toBe('3')
    expect(w.sent).toHaveLength(1)
  })

  test('a pending record that landed late is confirmed by the status read', async () => {
    const { op, acc, w } = operator({ sendFails: 'before' })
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
      ;(op as unknown as { guardianRelay: () => unknown }).guardianRelay = () => ({ submit: async () => ({ state: 'done', action: 'remove', status: { state: 'not-read' }, ...(remaining ? { remaining } : {}) }) })
      await op.submitGuardianRemove(ctx, {} as never)
      expect(!!acc.guardian).toBe(stays)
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
