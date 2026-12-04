import { describe, expect, test } from 'bun:test'
import { concat, decodeFunctionData, getAddress, hexToBytes, numberToHex, pad, size, toHex, type Hex } from 'viem'
import { privateKeyToAccount } from 'viem/accounts'
import type { Address } from '@mamoru/domain'
import { address, baseRegistry, ethereumRegistry, monadRegistry, safeAbi } from '@mamoru/registry'
import { PASSKEY_SCALARS, SoftwarePasskey } from '../../scenarios/webauthn/index.ts'
import { encodeWebAuthnSignature, safeContractSignature, verifyOwnerSignature } from '../live/index.ts'
import { webAuthnSigner } from '../safe/index.ts'
import { backupOwnerChallenge, planBackupOwner, verifyBackupProof, type BackupProof, type SafeRead } from '../backup-owner/index.ts'
import {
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
