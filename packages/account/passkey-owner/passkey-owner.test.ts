import { describe, expect, test } from 'bun:test'
import { concat, decodeFunctionData, encodeFunctionResult, getAddress, hexToBytes, numberToHex, pad, parseAbi, size, toHex, type Hex } from 'viem'
import { privateKeyToAccount } from 'viem/accounts'
import type { Address } from '@mamoru/domain'
import { address, baseRegistry, ethereumRegistry, monadRegistry, safeAbi } from '@mamoru/registry'
import { PASSKEY_SCALARS, SoftwarePasskey } from '../../scenarios/webauthn/index.ts'
import { browserOwnerSignature, encodeWebAuthnSignature, safeContractSignature, verifyOwnerSignature } from '../live/index.ts'
import { planGuardian, type GuardianRead } from '../guardian/index.ts'
import { webAuthnSigner } from '../safe/index.ts'
import { backupOwnerChallenge, planBackupOwner, planRemoveOwner, verifyBackupProof, type BackupProof, type SafeRead } from '../backup-owner/index.ts'
import {
  afterCreateSigner,
  inOneCall,
  approvalSignature,
  approves,
  approvingSigner,
  browserPasskeyOwnerSignature,
  browserWebAuthnParts,
  createSignerCall,
  decodeContractSignature,
  passkeyOwner,
  passkeyOwnerAddress,
  passkeyProofChallenge,
  passkeySafeSignature,
  safeSignatures,
  SIGNER_FACTORY,
  SIGNER_SINGLETON,
  signerFactory,
  signerFactoryAbi,
  signerFactoryDeployed,
  verifyApproval,
  verifyPasskeyOwnerSignature,
  verifyPasskeyProof,
} from './index.ts'

const A = new SoftwarePasskey(PASSKEY_SCALARS.a1)
const B = new SoftwarePasskey(PASSKEY_SCALARS.a2)
const SIGNER = address('SafeWebAuthnSharedSigner', baseRegistry)
const SAFE = getAddress('0x5262a1b0c0ffee00000000000000000000025ed0') as Address
const HASH = `0x${'ab'.repeat(32)}` as Hex

/** A browser's view of an assertion: DER signature, raw clientDataJSON, all base64url. */
function browserAssertion(p: SoftwarePasskey, challenge: Hex) {
  const a = p.assert(challenge)
  const int = (v: bigint) => {
    let b = hexToBytes(numberToHex(v, { size: 32 }))
    while (b.length > 1 && b[0] === 0 && b[1]! < 0x80) b = b.subarray(1)
    if (b[0]! >= 0x80) b = Uint8Array.from([0, ...b])
    return Uint8Array.from([0x02, b.length, ...b])
  }
  const body = Uint8Array.from([...int(a.r), ...int(a.s)])
  const der = Uint8Array.from([0x30, body.length, ...body])
  const b64 = (u: Uint8Array) => Buffer.from(u).toString('base64url')
  return { authenticatorData: b64(hexToBytes(a.authenticatorData)), clientDataJSON: b64(new TextEncoder().encode(a.clientDataJSON)), signature: b64(der) }
}

describe('the second passkey owner address (#496)', () => {
  test('matches SafeWebAuthnSignerFactory.getSigner on Base (read once from the chain and pinned here)', () => {
    // getSigner(x, y, packVerifiers(0x100, P256Verifier)) on Base mainnet, block of 2026-12-04, for the two lab keys.
    expect(passkeyOwner(A.x, A.y).address).toBe(getAddress('0xE541a8B40a9Ed41267d5d0177388B399e63c346f') as Address)
    expect(passkeyOwner(B.x, B.y).address).toBe(getAddress('0x8C006Cad2e57A7C9790D4aA76D14dbe0AFB6532D') as Address)
    expect(SIGNER_SINGLETON).toBe(getAddress('0x270D7E4a57E6322f336261f3EaE2BADe72E68d72') as Address)
  })

  test('one passkey is the same owner on Base, Monad and Ethereum (#494)', () => {
    const on = [baseRegistry, monadRegistry, ethereumRegistry].map((r) => passkeyOwner(B.x, B.y, r).address)
    expect(new Set(on).size).toBe(1)
    expect([baseRegistry, monadRegistry, ethereumRegistry].map((r) => signerFactory(r))).toEqual([SIGNER_FACTORY, SIGNER_FACTORY, SIGNER_FACTORY])
  })

  test('the registry says where the factory has code; Monad is not pinned until the replay lands', () => {
    expect(signerFactoryDeployed(baseRegistry)).toBe(true)
    expect(signerFactoryDeployed(monadRegistry)).toBe(false)
    const elsewhere = { ...baseRegistry, entries: baseRegistry.entries.map((e) => (e.name === 'SafeWebAuthnSignerFactory' ? { ...e, address: getAddress('0x1111111111111111111111111111111111111111') as Address } : e)) }
    expect(() => signerFactory(elsewhere)).toThrow(/not 0xF7488/)
  })

  test('another key or other verifiers give another address; nothing out of range is accepted', () => {
    const k = webAuthnSigner(B.x, B.y)
    expect(passkeyOwnerAddress({ ...k, verifiers: k.verifiers + 1n })).not.toBe(passkeyOwnerAddress(k))
    expect(passkeyOwnerAddress({ ...k, x: k.x ^ 1n })).not.toBe(passkeyOwnerAddress(k))
    expect(() => passkeyOwnerAddress({ ...k, verifiers: 1n << 176n })).toThrow(/out of range/)
    expect(() => passkeyOwnerAddress({ ...k, x: 0n })).toThrow(/out of range/)
  })

  test('createSigner call names the key and its verifiers', () => {
    const o = passkeyOwner(B.x, B.y)
    const c = createSignerCall(o.webauthn)
    expect(c.to).toBe(SIGNER_FACTORY)
    expect(decodeFunctionData({ abi: signerFactoryAbi, data: c.data }).args).toEqual([B.x, B.y, o.webauthn.verifiers])
    for (const r of [ethereumRegistry, monadRegistry]) expect(createSignerCall(o.webauthn, r).to).toBe(SIGNER_FACTORY)
  })
})

describe('second passkey signatures', () => {
  const owner = passkeyOwner(B.x, B.y)

  test('a browser assertion becomes a contract signature from the proxy, and checks out off chain', async () => {
    const sig = browserPasskeyOwnerSignature(browserAssertion(B, HASH), HASH, owner)
    expect(decodeContractSignature(sig).signer).toBe(owner.address)
    expect(await verifyPasskeyOwnerSignature(sig, HASH, owner)).toBe(true)
    // Another hash, another key, or the shared signer's slot: no.
    expect(await verifyPasskeyOwnerSignature(sig, `0x${'cd'.repeat(32)}`, owner)).toBe(false)
    expect(await verifyPasskeyOwnerSignature(sig, HASH, passkeyOwner(A.x, A.y))).toBe(false)
    expect(await verifyPasskeyOwnerSignature(sig, HASH, { ...owner, address: passkeyOwner(A.x, A.y).address })).toBe(false)
    // The shared-signer check refuses a proxy signature (it names another signer).
    expect(await verifyOwnerSignature(sig, HASH, { x: B.x, y: B.y })).toBe(false)
  })

  test('the assertion must be over the hash it is used for', () => {
    expect(() => browserPasskeyOwnerSignature(browserAssertion(B, `0x${'cd'.repeat(32)}`), HASH, owner)).toThrow(/challenge/)
  })

  test('a lone signature equals safeContractSignature; several are sorted by owner with their data after the static parts', () => {
    const pa = A.assert(HASH)
    const pb = B.assert(HASH)
    const one = passkeySafeSignature(owner.address, pb)
    expect(safeSignatures([{ signer: owner.address, kind: 'contract', data: encodeWebAuthnSignature(pb) }])).toBe(one)
    expect(one).toBe(safeContractSignature(owner.address, encodeWebAuthnSignature(pb)))

    const da = encodeWebAuthnSignature(pa)
    const db = encodeWebAuthnSignature(pb)
    const blob = safeSignatures([
      { signer: owner.address, kind: 'contract', data: db },
      { signer: SIGNER, kind: 'contract', data: da },
    ])
    // 0x8C00… (proxy B) sorts before 0x94a4… (shared signer).
    const [first, second] = BigInt(owner.address) < BigInt(SIGNER) ? [{ s: owner.address, d: db }, { s: SIGNER, d: da }] : [{ s: SIGNER, d: da }, { s: owner.address, d: db }]
    const expected = concat([
      pad(first.s, { size: 32 }), numberToHex(130, { size: 32 }), '0x00',
      pad(second.s, { size: 32 }), numberToHex(130 + 32 + size(first.d), { size: 32 }), '0x00',
      numberToHex(size(first.d), { size: 32 }), first.d,
      numberToHex(size(second.d), { size: 32 }), second.d,
    ])
    expect(blob).toBe(expected)
    expect(() => safeSignatures([{ signer: SIGNER, kind: 'contract', data: da }, { signer: SIGNER, kind: 'contract', data: da }])).toThrow(/one signature per owner/)
    expect(() => safeSignatures([])).toThrow(/no signature/)
  })

  test('an EOA owner signature sits in place, 65 bytes, between contract ones', async () => {
    const eoa = privateKeyToAccount(`0x${'42'.repeat(32)}`)
    const sig = await eoa.sign({ hash: HASH })
    const blob = safeSignatures([
      { signer: SIGNER, kind: 'contract', data: encodeWebAuthnSignature(A.assert(HASH)) },
      { signer: eoa.address, kind: 'ecdsa', signature: sig },
    ])
    const lowFirst = BigInt(eoa.address) < BigInt(SIGNER)
    const bytes = hexToBytes(blob)
    expect(toHex(bytes.subarray(lowFirst ? 0 : 65, lowFirst ? 65 : 130))).toBe(sig)
    expect(() => safeSignatures([{ signer: eoa.address, kind: 'ecdsa', signature: `0x${'00'.repeat(64)}` }])).toThrow(/65 bytes/)
  })
})

describe('a second passkey as backup owner, through the #493 plan', () => {
  const owner = passkeyOwner(B.x, B.y)
  const issuedAt = '2026-12-04T10:00:00.000Z'
  const nonce = 'n0nce-for-the-test'
  const message = backupOwnerChallenge({ account: SAFE, backup: owner.address, nonce, issuedAt })
  const proofOf = (p: SoftwarePasskey, text = message): Extract<BackupProof, { kind: 'passkey' }> => ({
    kind: 'passkey',
    address: owner.address,
    message: text,
    signature: encodeWebAuthnSignature(p.assert(passkeyProofChallenge(text))),
    passkey: { x: numberToHex(B.x, { size: 32 }), y: numberToHex(B.y, { size: 32 }) },
  })
  const expect_ = { account: SAFE, nonce, issuedAt, now: Date.parse(issuedAt) + 1000 }

  test('the passkey proves possession over the EIP-191 hash of the challenge text', async () => {
    expect(await verifyPasskeyProof(proofOf(B))).toBe(true)
    const v = await verifyBackupProof(proofOf(B), expect_)
    expect(v).toEqual({ kind: 'passkey', address: owner.address, verified: true })
  })

  test('refused: another key signed, the key does not give this address, another text', async () => {
    await expect(verifyBackupProof(proofOf(A), expect_)).rejects.toThrow(/passkey signature/)
    const wrongKey = { ...proofOf(B), passkey: { x: numberToHex(A.x, { size: 32 }), y: numberToHex(A.y, { size: 32 }) } }
    await expect(verifyBackupProof(wrongKey, expect_)).rejects.toThrow(/passkey signature/)
    const other = backupOwnerChallenge({ account: SAFE, backup: owner.address, nonce: 'another-nonce', issuedAt })
    await expect(verifyBackupProof(proofOf(B, other), expect_)).rejects.toThrow(/not the one/)
    await expect(verifyBackupProof({ ...proofOf(B), passkey: { x: '0xzz' as Hex, y: '0x01' } }, expect_)).rejects.toThrow(/passkey signature/)
  })

  test('the plan adds the proxy with the passkey signing, threshold 1, on every deployed chain', async () => {
    const backup = await verifyBackupProof(proofOf(B), expect_)
    const read: SafeRead = { kind: 'safe', owners: [SIGNER], threshold: 1n, nonce: 7n, modules: [], moreModules: false, guard: '0x0000000000000000000000000000000000000000' }
    const plan = planBackupOwner([{ chainId: 8453, safe: SAFE, role: 'home' }, { chainId: 143, safe: SAFE, role: 'remote' }], [read, { ...read, nonce: 0n }], backup)
    expect(plan.steps.map((s) => s.kind)).toEqual(['add', 'add'])
    for (const s of plan.steps) {
      if (s.kind !== 'add') throw new Error('add')
      expect(s.expectedOwners).toEqual([owner.address, SIGNER])
      expect(decodeFunctionData({ abi: safeAbi, data: s.tx.data }).args).toEqual([owner.address, 1n])
    }
  })
})

describe('the approving signer (otto/mamoru#613, spec 018)', () => {
  const shared = approvingSigner(A, null, [SIGNER])
  const proxy = approvingSigner(A, B, [SIGNER])

  test('RC-01, RC-03: the creation key is the shared signer where the Safe has it, any other key always its own proxy', () => {
    expect(shared).toEqual({ kind: 'shared', address: SIGNER, webauthn: webAuthnSigner(A.x, A.y) })
    expect(approvingSigner(A, undefined, [proxy.address, SIGNER])).toEqual(shared)
    expect(approvingSigner(A, { x: A.x, y: A.y }, [SIGNER.toLowerCase() as Address])).toEqual(shared)
    // Owners that were not read change nothing for the creation passkey.
    expect(approvingSigner(A, null, null)).toEqual(shared)
    expect(proxy).toEqual({ kind: 'proxy', ...passkeyOwner(B.x, B.y) })
    // Half a match is another key.
    expect(approvingSigner(A, { x: A.x, y: B.y }, [SIGNER]).kind).toBe('proxy')
    for (const r of [monadRegistry, ethereumRegistry]) expect(approvingSigner(A, B, [SIGNER], r).address).toBe(proxy.address)
  })

  test('RCS-16: a creation key the Safe has only as its proxy approves as that proxy; one it does not have at all approves nothing', async () => {
    const own = passkeyOwner(A.x, A.y)
    const again = approvingSigner(A, null, [own.address, proxy.address])
    expect(again).toEqual({ kind: 'proxy', ...own })
    const sig = approvalSignature(browserAssertion(A, HASH), HASH, again)
    expect(await verifyApproval(sig, HASH, again)).toBe(true)
    // The same assertion as the shared signer's is another Safe signature, and neither passes as the other.
    expect(await verifyApproval(sig, HASH, shared)).toBe(false)
    expect(await verifyApproval(approvalSignature(browserAssertion(A, HASH), HASH, shared), HASH, again)).toBe(false)
    // Both on the Safe: the shared signer, whose bytes never change.
    expect(approvingSigner(A, null, [own.address, SIGNER])).toEqual(shared)
    const none = approvingSigner(A, null, [proxy.address])
    expect(approves(none, [proxy.address])).toBe(false)
  })

  test('the creation passkey signs the very bytes it did before', async () => {
    const sig = browserAssertion(A, HASH)
    expect(approvalSignature(sig, HASH, shared)).toBe(browserOwnerSignature(sig, HASH))
    expect(await verifyApproval(approvalSignature(sig, HASH, shared), HASH, shared)).toBe(true)
  })

  test('RC-04: one passkey\'s assertion never passes as the other\'s, in either direction', async () => {
    const byA = browserAssertion(A, HASH)
    const byB = browserAssertion(B, HASH)
    expect(await verifyApproval(approvalSignature(byB, HASH, proxy), HASH, proxy)).toBe(true)
    expect(await verifyApproval(approvalSignature(byA, HASH, proxy), HASH, proxy)).toBe(false)
    expect(await verifyApproval(approvalSignature(byB, HASH, shared), HASH, shared)).toBe(false)
    // A signature made for one signer is not the other's, whoever made the assertion.
    expect(await verifyApproval(approvalSignature(byB, HASH, proxy), HASH, shared)).toBe(false)
    expect(await verifyApproval(approvalSignature(byA, HASH, shared), HASH, proxy)).toBe(false)
  })

  test('RC-04: an assertion over another hash is refused before a signature is built', () => {
    const other = `0x${'cd'.repeat(32)}` as Hex
    for (const s of [shared, proxy]) expect(() => approvalSignature(browserAssertion(B, other), HASH, s)).toThrow()
  })

  test('RCS-05: only an owner the Safe has approves', () => {
    expect(approves(proxy, [proxy.address, SIGNER])).toBe(true)
    expect(approves(proxy, [proxy.address.toLowerCase() as Address])).toBe(true)
    expect(approves(proxy, [SIGNER])).toBe(false)
    expect(approves(shared, [proxy.address])).toBe(false)
    expect(approves(shared, [])).toBe(false)
  })

  test('RC-05: createSigner and the call in one Multicall3 call where neither may fail, and the call\'s own answer', () => {
    const call = { to: SAFE, data: '0x1234' as Hex }
    const w = afterCreateSigner(proxy, call, ethereumRegistry)
    expect(w.to).toBe(address('Multicall3', ethereumRegistry))
    const abi = [
      {
        type: 'function',
        name: 'aggregate3',
        stateMutability: 'payable',
        inputs: [{ name: 'calls', type: 'tuple[]', components: [{ name: 'target', type: 'address' }, { name: 'allowFailure', type: 'bool' }, { name: 'callData', type: 'bytes' }] }],
        outputs: [{ name: 'returnData', type: 'tuple[]', components: [{ name: 'success', type: 'bool' }, { name: 'returnData', type: 'bytes' }] }],
      },
    ] as const
    const create = createSignerCall(proxy.webauthn, ethereumRegistry)
    expect(decodeFunctionData({ abi, data: w.data }).args[0]).toEqual([
      { target: create.to, allowFailure: false, callData: create.data },
      { target: SAFE, allowFailure: false, callData: '0x1234' },
    ])
    expect(w.result(encodeFunctionResult({ abi, functionName: 'aggregate3', result: [{ success: true, returnData: '0xaa' }, { success: true, returnData: '0xbb' }] }))).toBe('0xbb')
    expect(() => w.result('0x')).toThrow()
    // An answer that says one of them failed is no answer, whatever it carries.
    for (const result of [[{ success: true, returnData: '0x' }, { success: false, returnData: '0x' }], [{ success: false, returnData: '0x' }, { success: true, returnData: '0xbb' }], [{ success: true, returnData: '0xbb' }]] as const) {
      expect(() => w.result(encodeFunctionResult({ abi, functionName: 'aggregate3', result }))).toThrow(/failed/)
    }
  })

  test('spec 018 RC-28: several calls in one, in order and with none that may fail; what each returned, or nothing when one did not succeed', () => {
    const calls = [{ to: SAFE, data: '0x1234' as Hex }, { to: SIGNER, data: '0x' as Hex }, { to: SAFE, data: '0x56' as Hex }]
    const w = inOneCall(calls, ethereumRegistry)
    const abi = parseAbi(['struct Call3 { address target; bool allowFailure; bytes callData; }', 'struct Result { bool success; bytes returnData; }', 'function aggregate3(Call3[] calls) payable returns (Result[] returnData)'])
    expect(w.to).toBe(address('Multicall3', ethereumRegistry))
    expect(decodeFunctionData({ abi, data: w.data }).args[0]).toEqual(calls.map((c) => ({ target: c.to, allowFailure: false, callData: c.data })))
    const answer = (...of: [boolean, Hex][]) => encodeFunctionResult({ abi, functionName: 'aggregate3', result: of.map(([success, returnData]) => ({ success, returnData })) })
    expect(w.results(answer([true, '0xaa'], [true, '0x'], [true, '0xbb']))).toEqual(['0xaa', '0x', '0xbb'])
    for (const bad of [answer([true, '0xaa'], [false, '0x'], [true, '0xbb']), answer([true, '0xaa'], [true, '0xbb']), answer([true, '0x'], [true, '0x'], [true, '0x'], [true, '0xbb'])]) expect(() => w.results(bad)).toThrow(/failed/)
    for (const none of [undefined, '0x' as Hex]) expect(() => w.results(none)).toThrow()
    // One that may fail is no failure of the whole, and only that one.
    const may = inOneCall(calls.map((c, i) => (i === 1 ? { ...c, mayFail: true as const } : c)), ethereumRegistry)
    expect(decodeFunctionData({ abi, data: may.data }).args[0].map((c) => c.allowFailure)).toEqual([false, true, false])
    const failed = () => may.results(answer([true, '0xaa'], [false, '0x'], [true, '0xbb']))
    expect(failed).not.toThrow()
    expect(failed()).toEqual(['0xaa', '0x', '0xbb'])
    expect(() => may.results(answer([true, '0xaa'], [true, '0x'], [false, '0x']))).toThrow('a call inside it failed')
  })

  test('RC-06: a Safe the creation passkey is no longer an owner of still plans its owner changes, for the passkey that is', () => {
    const file = getAddress(`0x${'f1'.repeat(20)}`) as Address
    const next = getAddress(`0x${'b2'.repeat(20)}`) as Address
    const target = { chainId: 8453, safe: SAFE, role: 'home' as const }
    const read = { kind: 'safe' as const, owners: [proxy.address, next], threshold: 1n, nonce: 7n, modules: [], moreModules: false, guard: '0x0000000000000000000000000000000000000000' as Address }
    const add = (approver?: Address) => planBackupOwner([target], [read], { kind: 'wallet', address: file, verified: true } as never, baseRegistry, approver).steps[0]!
    expect(add()).toMatchObject({ kind: 'blocked', reason: 'NO_PASSKEY_OWNER' })
    expect(add(proxy.address)).toMatchObject({ kind: 'add', expectedOwners: [file, proxy.address, next] })
    expect(planRemoveOwner(target, read, next)).toMatchObject({ kind: 'blocked', reason: 'NO_PASSKEY_OWNER' })
    expect(planRemoveOwner(target, read, next, baseRegistry, proxy.address)).toMatchObject({ kind: 'remove', expectedOwners: [proxy.address] })
    // The passkey that signs never removes itself; the creation passkey's signer is still not removable here.
    expect(planRemoveOwner(target, read, proxy.address, baseRegistry, proxy.address)).toMatchObject({ kind: 'blocked', reason: 'PASSKEY_SIGNER' })
    // A first passkey that was stolen: the second one removes it. Nobody but the signer of the removal is protected.
    const both = { ...read, owners: [proxy.address, SIGNER] }
    expect(planRemoveOwner(target, both, SIGNER, baseRegistry, proxy.address)).toMatchObject({ kind: 'remove', prev: proxy.address, expectedOwners: [proxy.address] })
    expect(planRemoveOwner(target, both, SIGNER)).toMatchObject({ kind: 'blocked', reason: 'PASSKEY_SIGNER' })
    expect(planRemoveOwner(target, both, SIGNER, baseRegistry, SIGNER)).toMatchObject({ kind: 'blocked', reason: 'PASSKEY_SIGNER' })
    const g: GuardianRead = { ...read, guardians: [], guardianThreshold: 0n, moduleEnabled: false, recoveryModulesOn: [], request: null, requests: [], moduleNonce: 0n } as never
    expect(planGuardian([target], [g], file)[0]).toMatchObject({ kind: 'blocked', reason: 'NO_PASSKEY_OWNER' })
    expect(planGuardian([target], [g], file, baseRegistry, { approver: proxy.address })[0]).toMatchObject({ kind: 'setup', enables: true })
  })

  test('RC-03: the owner that signs is one Safe\'s, so a plan that names it takes one Safe', () => {
    const wallet = { kind: 'wallet', address: getAddress(`0x${'f1'.repeat(20)}`), verified: true } as never
    const two = [{ chainId: 8453, safe: SAFE, role: 'home' as const }, { chainId: 1, safe: SAFE, role: 'sibling' as const }]
    // The creation passkey, added again on the first Safe as its proxy and still the shared signer on the second.
    const read = (owners: Address[]) => ({ kind: 'safe' as const, owners, threshold: 1n, nonce: 0n, modules: [], moreModules: false, guard: '0x0000000000000000000000000000000000000000' as Address, guardians: [], guardianThreshold: 0n, moduleEnabled: false, recoveryModulesOn: [], request: null, requests: [], moduleNonce: 0n }) as never
    const reads = [read([proxy.address]), read([SIGNER])]
    for (const approver of [proxy.address, SIGNER]) {
      expect(() => planBackupOwner(two, reads, wallet, baseRegistry, approver)).toThrow(/one target/)
      expect(() => planGuardian(two, reads, getAddress(`0x${'f1'.repeat(20)}`), baseRegistry, { approver })).toThrow(/one target/)
    }
    expect(planBackupOwner(two, reads, wallet).steps.map((s) => s.kind)).toEqual(['blocked', 'add'])
    expect(planGuardian(two, reads, getAddress(`0x${'f1'.repeat(20)}`)).map((s) => s.kind)).toEqual(['blocked', 'setup'])
  })
})
