import { describe, expect, test } from 'bun:test'
import { decodeFunctionData, encodeAbiParameters, encodeEventTopics, getAddress, keccak256, pad, parseAbi, type Hex } from 'viem'
import { privateKeyToAccount } from 'viem/accounts'
import type { Address } from '@mamoru/domain'
import { address, baseRegistry, ethereumRegistry } from '@mamoru/registry'
import { PASSKEY_SCALARS, SoftwarePasskey } from '../../scenarios/webauthn/index.ts'
import { passkeyOwner, signerFactoryAbi, SIGNER_FACTORY } from '../passkey-owner/index.ts'
import { RECOVERY_MODULE, recoveryTypedData, socialRecoveryModuleAbi, type GuardianRead } from './index.ts'
import {
  finalizedToPasskey,
  finalizeToPasskeyCall,
  finalizeWithSignersCall,
  hasOwners,
  isRequestFor,
  parsePasskeyKey,
  planRecovery,
  recoveredHoldsRule,
  recoveryPasskeyOwner,
  recoveryRequestMessage,
  recoveryRequestSigner,
  requestToOwnersCall,
  requestToPasskeyCall,
  verifyRecoveryRequestProof,
  type RecoveryRequestText,
} from './recovery.ts'

// otto/mamoru#497: the pure parts of a recovery by the recovery file for a new passkey: the signed request text, the
// EIP-712 signer, the relayer's two transactions and the plan the operator follows. The chain is in the fork test
// (apps/mamoru-operator/test/guardian-recovery-fork.test.ts).

const file = privateKeyToAccount('0x3b1f7c9e2d5a4f60c8e9b2a17d4c6e5f0a9b8c7d6e5f4a3b2c1d0e9f8a7b6c5d')
const stranger = privateKeyToAccount('0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d')
const fresh = new SoftwarePasskey(PASSKEY_SCALARS.a2)
const owner = recoveryPasskeyOwner(fresh.x, fresh.y)
const SAFE = getAddress('0x00000000000000000000000000000000005afe97') as Address
const SIGNER = address('SafeWebAuthnSharedSigner', baseRegistry)
const T0 = Date.parse('2026-12-04T10:00:00Z')
const text: RecoveryRequestText = { domain: 'app.mamoru.lol', account: SAFE, guardian: file.address, newOwner: owner.address, chainIds: [8453], waitSeconds: 7 * 86_400, nonce: 'n'.repeat(43), issuedAt: new Date(T0).toISOString() }
const multicall3Abi = parseAbi(['struct Call3 { address target; bool allowFailure; bytes callData; }', 'function aggregate3(Call3[] calls) payable returns ((bool success, bytes returnData)[])'])

const read = (over: Partial<Extract<GuardianRead, { kind: 'safe' }>> = {}): Extract<GuardianRead, { kind: 'safe' }> => ({
  kind: 'safe',
  owners: [SIGNER],
  threshold: 1n,
  nonce: 3n,
  guard: '0x0000000000000000000000000000000000000000',
  modules: [],
  moreModules: false,
  moduleEnabled: true,
  guardians: [file.address],
  guardianThreshold: 1n,
  recoveryNonce: 0n,
  request: null,
  requests: over.request ? [{ ...over.request, module: RECOVERY_MODULE }] : [],
  ...over,
} as Extract<GuardianRead, { kind: 'safe' }>)

describe('recovery with the recovery file for a new passkey (#497)', () => {
  test('the new owner is the passkey proxy of #496, the same address the factory gives', () => {
    expect(owner.address).toBe(passkeyOwner(fresh.x, fresh.y).address)
    expect(() => recoveryPasskeyOwner(1n, 2n)).toThrow()
    expect(parsePasskeyKey({ x: `0x${fresh.x.toString(16)}`, y: `0x${fresh.y.toString(16)}` })).toEqual({ x: fresh.x, y: fresh.y })
    expect(parsePasskeyKey({ x: '12', y: '0x01' })).toBeNull()
    expect(parsePasskeyKey(null)).toBeNull()
  })

  test('the request text says what happens and names site, account, file, new owner, chains, nonce and time', () => {
    const m = recoveryRequestMessage(text)
    expect(m.startsWith('app.mamoru.lol wants you to start a recovery of your Mamoru account with your recovery file:\n' + file.address)).toBe(true)
    expect(m).toContain('after 7 days')
    expect(m).toContain(`Account: ${SAFE}`)
    expect(m).toContain(`New owner: ${owner.address}`)
    expect(m).toContain('Chain IDs: 8453')
    expect(() => recoveryRequestMessage({ ...text, domain: 'evil.example/x' })).toThrow()
    expect(() => recoveryRequestMessage({ ...text, nonce: 'short' })).toThrow()
    expect(() => recoveryRequestMessage({ ...text, chainIds: [] })).toThrow()
  })

  test('the request text checks out only when signed by the file, unchanged, recent', async () => {
    const message = recoveryRequestMessage(text)
    const ok = { message, signature: await file.signMessage({ message }) }
    await verifyRecoveryRequestProof(ok, text, T0 + 60_000)
    await expect(verifyRecoveryRequestProof({ message, signature: await stranger.signMessage({ message }) }, text, T0)).rejects.toThrow('not signed by this recovery file')
    await expect(verifyRecoveryRequestProof(ok, { ...text, newOwner: stranger.address }, T0)).rejects.toThrow('not this request')
    await expect(verifyRecoveryRequestProof(ok, { ...text, domain: 'beta.mamoru.lol' }, T0)).rejects.toThrow('not this request')
    await expect(verifyRecoveryRequestProof(ok, text, T0 + 11 * 60_000)).rejects.toThrow('expired')
    await expect(verifyRecoveryRequestProof({ message, signature: '0x1234' }, text, T0)).rejects.toThrow('not signed')
  })

  test('the EIP-712 signer is recovered for exactly the chain, Safe, owner and nonce it was signed for', async () => {
    const p = { chainId: 8453, safe: SAFE, newOwner: owner.address, nonce: 4n, module: RECOVERY_MODULE }
    const sig = await file.signTypedData(recoveryTypedData({ chainId: 8453, safe: SAFE, newOwners: [owner.address], nonce: 4n, module: RECOVERY_MODULE }))
    expect(await recoveryRequestSigner(p, sig)).toBe(file.address)
    expect(await recoveryRequestSigner({ ...p, nonce: 5n }, sig)).not.toBe(file.address)
    expect(await recoveryRequestSigner({ ...p, chainId: 143 }, sig)).not.toBe(file.address)
    expect(await recoveryRequestSigner(p, '0xdead')).toBeNull()
  })

  test('the request transaction: multiConfirmRecovery for [proxy] with execute, then createSigner, neither allowed to fail', async () => {
    const sig = (await file.signTypedData(recoveryTypedData({ chainId: 8453, safe: SAFE, newOwners: [owner.address], nonce: 0n, module: RECOVERY_MODULE }))) as Hex
    const call = requestToPasskeyCall({ chainId: 8453, safe: SAFE, owner, guardian: file.address, signature: sig, guardians: [file.address], nonce: 0n, module: RECOVERY_MODULE })
    expect(call.to).toBe(address('Multicall3', baseRegistry))
    const [calls] = decodeFunctionData({ abi: multicall3Abi, data: call.data }).args as [{ target: Address; allowFailure: boolean; callData: Hex }[]]
    expect(calls.map((c) => [c.target, c.allowFailure])).toEqual([
      [RECOVERY_MODULE, false],
      [SIGNER_FACTORY, false],
    ])
    const req = decodeFunctionData({ abi: socialRecoveryModuleAbi, data: calls[0]!.callData })
    expect(req.functionName).toBe('multiConfirmRecovery')
    expect(req.args).toEqual([SAFE, [owner.address], 1n, [{ signer: file.address, signature: sig }], true])
    const mk = decodeFunctionData({ abi: signerFactoryAbi, data: calls[1]!.callData })
    expect(mk.args).toEqual([fresh.x, fresh.y, owner.webauthn.verifiers])
    // The file is not a guardian here, or the owner is not this passkey's proxy: nothing is built.
    expect(() => requestToPasskeyCall({ chainId: 8453, safe: SAFE, owner, guardian: stranger.address, signature: sig, guardians: [file.address], nonce: 0n, module: RECOVERY_MODULE })).toThrow()
    expect(() => requestToPasskeyCall({ chainId: 8453, safe: SAFE, owner: { ...owner, address: stranger.address }, guardian: file.address, signature: sig, guardians: [file.address], nonce: 0n, module: RECOVERY_MODULE })).toThrow()
  })

  test('the finalize transaction: createSigner then finalizeRecovery', () => {
    const call = finalizeToPasskeyCall(SAFE, RECOVERY_MODULE, owner)
    const [calls] = decodeFunctionData({ abi: multicall3Abi, data: call.data }).args as [{ target: Address; allowFailure: boolean; callData: Hex }[]]
    expect(calls.map((c) => c.target)).toEqual([SIGNER_FACTORY, RECOVERY_MODULE])
    expect(decodeFunctionData({ abi: socialRecoveryModuleAbi, data: calls[1]!.callData })).toMatchObject({ functionName: 'finalizeRecovery', args: [SAFE] })
  })

  test('the plan: wait, finalize after executeAfter, never a request for other owners, done and none from the chain', () => {
    const request = { approvals: 1n, newThreshold: 1n, executeAfter: 1_000n, newOwners: [owner.address] }
    expect(planRecovery(read({ request }), owner.address, 999n)).toEqual({ kind: 'wait', executeAfter: 1_000n })
    expect(planRecovery(read({ request }), owner.address, 1_000n)).toEqual({ kind: 'finalize', executeAfter: 1_000n })
    expect(planRecovery(read({ request: { ...request, newOwners: [stranger.address] } }), owner.address, 2_000n)).toMatchObject({ kind: 'foreign', newOwners: [stranger.address] })
    expect(planRecovery(read({ request: { ...request, newThreshold: 2n, newOwners: [owner.address, stranger.address] } }), owner.address, 2_000n).kind).toBe('foreign')
    expect(planRecovery(read(), owner.address, 2_000n)).toEqual({ kind: 'none' })
    expect(planRecovery(read({ owners: [owner.address] }), owner.address, 2_000n)).toEqual({ kind: 'done' })
    // Those owners came by hand and its request waits still: it is not over. One for others is not of this recovery.
    expect([999n, 1_000n].map((now) => planRecovery(read({ owners: [owner.address], request }), owner.address, now).kind)).toEqual(['wait', 'finalize'])
    expect(planRecovery(read({ owners: [owner.address], request: { ...request, newOwners: [stranger.address] } }), owner.address, 2_000n)).toEqual({ kind: 'done' })
    expect(isRequestFor(null, owner.address)).toBe(false)
    expect(recoveredHoldsRule(read({ owners: [owner.address] }), owner.address, file.address)).toBe(true)
    expect(recoveredHoldsRule(read({ owners: [owner.address], guardians: [] }), owner.address, file.address)).toBe(false)
    expect(recoveredHoldsRule(read(), owner.address, file.address)).toBe(false)
  })

  test('RC-37: for the owners of a home, each passkey of them is made with it, and the plan and the event name them all', async () => {
    const second = recoveryPasskeyOwner(new SoftwarePasskey(PASSKEY_SCALARS.a1).x, new SoftwarePasskey(PASSKEY_SCALARS.a1).y)
    const to = { owners: [owner.address, second.address, stranger.address], threshold: 2 }
    const signedFor = { chainId: 1, safe: SAFE, newOwners: to.owners, newThreshold: 2n, nonce: 4n, module: RECOVERY_MODULE }
    const sig = (await file.signTypedData(recoveryTypedData(signedFor))) as Hex
    const p = { chainId: 1, safe: SAFE, guardian: file.address, signature: sig, guardians: [file.address], nonce: 4n, module: RECOVERY_MODULE, registry: ethereumRegistry }
    expect(await recoveryRequestSigner({ ...p, newOwner: to }, sig)).toBe(file.address)
    expect(await recoveryRequestSigner({ ...p, newOwner: { ...to, threshold: 1 } }, sig)).not.toBe(file.address)
    const calls = (data: Hex) => (decodeFunctionData({ abi: multicall3Abi, data }).args as [{ target: Address; allowFailure: boolean; callData: Hex }[]])[0]
    const sent = calls(requestToOwnersCall({ ...p, to, signers: [owner, second] }).data)
    expect(sent.map((c) => [c.target, c.allowFailure])).toEqual([[RECOVERY_MODULE, false], [SIGNER_FACTORY, false], [SIGNER_FACTORY, false]])
    expect(decodeFunctionData({ abi: socialRecoveryModuleAbi, data: sent[0]!.callData }).args).toEqual([SAFE, to.owners, 2n, [{ signer: file.address, signature: sig }], true])
    expect(sent.slice(1).map((c) => decodeFunctionData({ abi: signerFactoryAbi, data: c.callData }).args![0])).toEqual([owner.webauthn.x, second.webauthn.x])
    expect(calls(finalizeWithSignersCall(SAFE, RECOVERY_MODULE, [second], ethereumRegistry).data).map((c) => c.target)).toEqual([SIGNER_FACTORY, RECOVERY_MODULE])
    // A key that is none of the owners, or whose address is another.
    expect(() => requestToOwnersCall({ ...p, to: { owners: [owner.address], threshold: 1 }, signers: [second] })).toThrow('not this passkey')
    expect(() => finalizeWithSignersCall(SAFE, RECOVERY_MODULE, [{ ...second, address: owner.address }], ethereumRegistry)).toThrow('not this passkey')

    const request = { approvals: 1n, newThreshold: 2n, executeAfter: 1_000n, newOwners: to.owners }
    const turned = [...to.owners].reverse()
    expect([planRecovery(read({ request }), to, 999n).kind, planRecovery(read({ request }), to, 1_000n).kind]).toEqual(['wait', 'finalize'])
    for (const other of [{ ...request, newThreshold: 1n }, { ...request, newOwners: turned }, { ...request, newOwners: to.owners.slice(0, 2) }]) expect(planRecovery(read({ request: other }), to, 1_000n).kind).toBe('foreign')
    expect(hasOwners({ owners: turned, threshold: 2n }, to)).toBe(true)
    expect(hasOwners({ owners: turned, threshold: 1n }, to)).toBe(false)
    for (const owners of [turned.slice(1), [...turned, SAFE], [SAFE, ...turned.slice(1)]]) expect(hasOwners({ owners, threshold: 2n }, to)).toBe(false)

    // The hash of an indexed array is of its elements alone, without where it begins and how long it is.
    const hashed = (owners: Address[]) => keccak256(`0x${encodeAbiParameters([{ type: 'address[]' }], [owners]).slice(2 + 128)}`)
    const log = (owners: Address[], threshold: bigint, nonce: bigint) => ({ address: RECOVERY_MODULE as Address, topics: [encodeEventTopics({ abi: socialRecoveryModuleAbi, eventName: 'RecoveryFinalized' })[0]!, pad(SAFE), hashed(owners)], data: encodeAbiParameters([{ type: 'uint256' }, { type: 'uint256' }], [threshold, nonce]) })
    const of = (l: ReturnType<typeof log>) => finalizedToPasskey([l], SAFE, to, 4n, RECOVERY_MODULE)
    expect([log(to.owners, 2n, 4n), log(to.owners, 1n, 4n), log(turned, 2n, 4n), log(to.owners, 2n, 5n), log([owner.address], 2n, 4n)].map(of)).toEqual([true, false, false, false, false])
  })
})
