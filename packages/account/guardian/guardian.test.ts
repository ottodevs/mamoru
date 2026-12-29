import { describe, expect, test } from 'bun:test'
import { decodeFunctionData, encodeAbiParameters, encodeFunctionData, parseAbi, encodePacked, getAddress, keccak256, recoverTypedDataAddress, stringToHex, toHex, zeroAddress } from 'viem'
import { privateKeyToAccount } from 'viem/accounts'
import type { Address } from '@mamoru/domain'
import { address, baseRegistry, monadRegistry, multiSendCallOnlyAbi, safeAbi } from '@mamoru/registry'
import { webAuthnSigner, type SafeTx } from '../safe/index.ts'
import type { SafeTarget } from '../backup-owner/index.ts'
import {
  canFinalize,
  cancelRecoveryTx,
  deriveRecoveryOwner,
  finalizeRecoveryCall,
  guardianMethods,
  guardianSetupCalls,
  guardianSetupTx,
  handoverTx,
  isHandoverOnly,
  finalizeWithHandoverCall,
  nextRecoveryStep,
  handoverCall,
  checkPasskey,
  RECOVERY_MODULE,
  isCancelRecoveryOnly,
  isGuardianSetupOnly,
  planGuardian,
  recoveryHash,
  recoveryModule,
  recoveryRequestCall,
  recoveryTypedData,
  signRecoveryRequest,
  socialRecoveryModuleAbi,
  type GuardianRead,
} from './index.ts'

const MODULE = '0x088f6cfD8BB1dDb1BB069CCb3fc1A98927D233f2' as Address
// The P-256 generator: a point on the curve.
const P256_GX = 0x6b17d1f2e12c4247f8bce6e563a440f277037d812deb33a0f4a13945d898c296n
const P256_GY = 0x4fe342e2fe1a7f9b8ee7eb4a7c0f9e162bce33576b315ececbb6406837bf51f5n
const P256_P = 0xffffffff00000001000000000000000000000000ffffffffffffffffffffffffn
const SIGNER = address('SafeWebAuthnSharedSigner', baseRegistry)
const SAFE = '0x1111111111111111111111111111111111111111' as Address
const FILE_KEY = '0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d'
const file = privateKeyToAccount(FILE_KEY)
const other = privateKeyToAccount('0x5de4111afa1a4b94908f83103eb1f1706367c2e68ca870fc3fb9a804cdab365a')
const GUARDIAN = file.address

function safeRead(over: Partial<Extract<GuardianRead, { kind: 'safe' }>> = {}): GuardianRead {
  return { kind: 'safe', owners: [SIGNER], threshold: 1n, nonce: 4n, modules: [], moreModules: false, guard: zeroAddress, module: MODULE, recoveryModulesOn: over.moduleEnabled ? [MODULE] : [], moduleEnabled: false, guardians: [], guardianThreshold: 0n, recoveryNonce: 0n, request: null, requests: over.request ? [{ ...over.request, module: MODULE }] : [], ...over }
}

describe('the module', () => {
  test('new set-ups: the same address on Base and Monad; refused on a chain where none was read', () => {
    expect(RECOVERY_MODULE).toBe(MODULE)
    expect(recoveryModule(baseRegistry)).toBe(MODULE)
    expect(recoveryModule(monadRegistry)).toBe(MODULE)
    expect(() => recoveryModule({ ...baseRegistry, chainId: 10, recoveryModules: [] })).toThrow('not read on chain 10')
  })
})

describe('(a)/(b) guardian setup', () => {
  test('enableModule on the Safe, then addGuardianWithThreshold(file, 1) on the module', () => {
    const [enable, add] = guardianSetupCalls(SAFE, GUARDIAN)
    expect(enable!.to).toBe(SAFE)
    expect(decodeFunctionData({ abi: safeAbi, data: enable!.data })).toMatchObject({ functionName: 'enableModule', args: [MODULE] })
    expect(add!.to).toBe(MODULE)
    expect(decodeFunctionData({ abi: socialRecoveryModuleAbi, data: add!.data })).toMatchObject({ functionName: 'addGuardianWithThreshold', args: [GUARDIAN, 1n] })
    expect(guardianSetupCalls(SAFE, GUARDIAN, { moduleEnabled: true })).toEqual([add!])
  })

  test('refuses a guardian that is reserved, the Safe, the module, the passkey signer or an owner', () => {
    for (const g of [zeroAddress, '0x0000000000000000000000000000000000000001', SAFE, MODULE, SIGNER] as Address[]) expect(() => guardianSetupCalls(SAFE, g)).toThrow('cannot be the guardian')
    expect(() => guardianSetupCalls(SAFE, GUARDIAN, { owners: [SIGNER, GUARDIAN] })).toThrow('cannot be the guardian')
  })

  test('the owner transaction: MultiSendCallOnly with both calls, or one plain call; the relay accepts exactly those', () => {
    const tx = guardianSetupTx(SAFE, GUARDIAN, 7n)
    expect(tx).toMatchObject({ to: address('MultiSendCallOnly_141', baseRegistry), operation: 1, value: 0n, nonce: 7n })
    expect(isGuardianSetupOnly(tx, SAFE, GUARDIAN)).toBe(true)
    const single = guardianSetupTx(SAFE, GUARDIAN, 7n, { moduleEnabled: true })
    expect(single).toMatchObject({ to: MODULE, operation: 0 })
    expect(isGuardianSetupOnly(single, SAFE, GUARDIAN)).toBe(true)
    expect(isGuardianSetupOnly(tx, SAFE, other.address)).toBe(false)
    expect(isGuardianSetupOnly({ ...tx, value: 1n }, SAFE, GUARDIAN)).toBe(false)
    expect(isGuardianSetupOnly({ ...tx, data: `${tx.data}00` }, SAFE, GUARDIAN)).toBe(false)
    expect(isGuardianSetupOnly({ ...single, operation: 1 }, SAFE, GUARDIAN)).toBe(false)
    expect(isGuardianSetupOnly({ ...tx, refund: { safeTxGas: 1n, baseGas: 0n, gasPrice: 1n, refundReceiver: SAFE } }, SAFE, GUARDIAN)).toBe(false)
    expect(isGuardianSetupOnly(tx, '0x2222222222222222222222222222222222222222', GUARDIAN)).toBe(false)
  })
})

describe('the invariant with a guardian', () => {
  test('one passkey alone fails; passkey + guardian holds; a guardian that is also an owner or a disabled module does not count', () => {
    expect(guardianMethods(safeRead() as never)).toEqual({ signing: 1, recovery: 0, ok: false })
    expect(guardianMethods(safeRead({ moduleEnabled: true, guardians: [GUARDIAN], guardianThreshold: 1n }) as never)).toEqual({ signing: 1, recovery: 1, ok: true })
    expect(guardianMethods(safeRead({ moduleEnabled: false, guardians: [GUARDIAN], guardianThreshold: 1n }) as never).ok).toBe(false)
    expect(guardianMethods(safeRead({ owners: [SIGNER, GUARDIAN], moduleEnabled: true, guardians: [GUARDIAN], guardianThreshold: 1n }) as never)).toEqual({ signing: 2, recovery: 0, ok: true })
    expect(guardianMethods(safeRead({ owners: [SIGNER, other.address], threshold: 2n, moduleEnabled: true, guardians: [GUARDIAN], guardianThreshold: 1n }) as never)).toEqual({ signing: 2, recovery: 1, ok: true })
  })

  test('an owner derived from the file and the file as guardian are one method, not two', () => {
    const eoa = deriveRecoveryOwner(FILE_KEY, SAFE).address
    const g = { moduleEnabled: true, guardians: [GUARDIAN], guardianThreshold: 1n }
    // Right after finalize: the file's owner alone. Losing or leaking the file takes everything.
    expect(guardianMethods(safeRead({ owners: [eoa], ...g }) as never, [eoa]).ok).toBe(false)
    // Without saying which owners come from the file, the count would wrongly pass.
    expect(guardianMethods(safeRead({ owners: [eoa], ...g }) as never).ok).toBe(true)
    // Hand-over halfway (new passkey added, file owner still there) and done.
    expect(guardianMethods(safeRead({ owners: [SIGNER, eoa], ...g }) as never, [eoa]).ok).toBe(true)
    expect(guardianMethods(safeRead({ owners: [SIGNER], ...g }) as never, [eoa]).ok).toBe(true)
    // A file owner with no guardian is still one method.
    expect(guardianMethods(safeRead({ owners: [SIGNER, eoa] }) as never, [eoa]).ok).toBe(true)
    expect(guardianMethods(safeRead({ owners: [eoa] }) as never, [eoa]).ok).toBe(false)
  })
})

describe('(b) the plan per chain', () => {
  const t = (chainId: number, role: SafeTarget['role'] = 'home'): SafeTarget => ({ chainId, safe: SAFE, role })
  test('one step per chain, never guessed', () => {
    const steps = planGuardian(
      [t(8453), t(143, 'remote'), t(1, 'sibling'), t(8453), t(8453), t(8453), t(8453), t(8453), t(8453), t(8453), t(8453)],
      [
        safeRead(),
        { kind: 'none' },
        { kind: 'unread', error: 'timeout' },
        safeRead({ moduleEnabled: true, guardians: [GUARDIAN], guardianThreshold: 1n }),
        safeRead({ owners: [GUARDIAN, SIGNER] }),
        safeRead({ moduleEnabled: true, guardians: [other.address], guardianThreshold: 1n }),
        safeRead({ moduleEnabled: true, guardians: [GUARDIAN], guardianThreshold: 1n, request: { approvals: 1n, newThreshold: 1n, executeAfter: 1n, newOwners: [other.address] } }),
        safeRead({ guard: other.address }),
        safeRead({ owners: [other.address] }),
        safeRead({ modules: [other.address] }),
        safeRead({ modules: [address('Safe7579', baseRegistry), MODULE], moreModules: true }),
      ],
      GUARDIAN,
    )
    expect(steps.map((s) => (s.kind === 'blocked' ? s.reason : s.kind))).toEqual(['setup', 'at-deploy', 'NOT_READ', 'present', 'GUARDIAN_IS_OWNER', 'OTHER_GUARDIANS', 'RECOVERY_PENDING', 'GUARD_SET', 'NO_PASSKEY_OWNER', 'UNKNOWN_MODULE', 'UNKNOWN_MODULE'])
    const setup = steps[0] as Extract<(typeof steps)[number], { kind: 'setup' }>
    expect(setup.tx.nonce).toBe(4n)
    expect(setup.enables).toBe(true)
    expect(isGuardianSetupOnly(setup.tx, SAFE, GUARDIAN)).toBe(true)
    // The same Safe transaction on two chains has two hashes: each chain needs its own passkey assertion.
    const [b, m] = planGuardian([t(8453), t(143)], [safeRead(), safeRead()], GUARDIAN)
    expect((b as typeof setup).safeTxHash).not.toBe((m as typeof setup).safeTxHash)
  })

  test('module already enabled: only the add', () => {
    const [s] = planGuardian([t(8453)], [safeRead({ moduleEnabled: true, modules: [address('Safe7579', baseRegistry), MODULE] })], GUARDIAN)
    expect(s).toMatchObject({ kind: 'setup', enables: false, tx: { to: MODULE, operation: 0 } })
  })
})

describe('(c) the recovery request', () => {
  test('the typed-data hash is the module getRecoveryHash, computed the way its Solidity does', () => {
    const owners = [other.address]
    const typeHash = keccak256(stringToHex('ExecuteRecovery(address wallet,address[] newOwners,uint256 newThreshold,uint256 nonce)'))
    const domainTypeHash = keccak256(stringToHex('EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)'))
    // The contract's literal constants.
    expect(typeHash).toBe('0x124b64921a7c7e677c6cc3b132eaaa57130bc6fc05ab157f35fe5264a7c198d5')
    expect(domainTypeHash).toBe('0x8b73c3c69bb8fe3d512ecc4cf759cc79239f7b179b0ffacaa9a75d522b39400f')
    const domain = keccak256(
      encodeAbiParameters(
        [{ type: 'bytes32' }, { type: 'bytes32' }, { type: 'bytes32' }, { type: 'uint256' }, { type: 'address' }],
        [domainTypeHash, keccak256(stringToHex('Social Recovery Module')), keccak256(stringToHex('0.0.1')), 143n, MODULE],
      ),
    )
    const struct = keccak256(
      encodeAbiParameters([{ type: 'bytes32' }, { type: 'address' }, { type: 'bytes32' }, { type: 'uint256' }, { type: 'uint256' }], [typeHash, SAFE, keccak256(encodePacked(['address[]'], [owners])), 1n, 3n]),
    )
    expect(recoveryHash({ chainId: 143, safe: SAFE, newOwners: owners, nonce: 3n, module: MODULE })).toBe(keccak256(encodePacked(['bytes2', 'bytes32', 'bytes32'], ['0x1901', domain, struct])))
  })

  test('signed by the file, sent by anyone: multiConfirmRecovery with execute = true', async () => {
    const p = { chainId: 8453, safe: SAFE, newOwners: [other.address], nonce: 0n, module: MODULE }
    const signature = await signRecoveryRequest(file, p)
    expect(await recoverTypedDataAddress({ ...recoveryTypedData(p), signature })).toBe(file.address)
    const call = recoveryRequestCall({ ...p, guardian: file.address, signature, guardians: [file.address] })
    expect(call.to).toBe(MODULE)
    expect(decodeFunctionData({ abi: socialRecoveryModuleAbi, data: call.data })).toMatchObject({
      functionName: 'multiConfirmRecovery',
      args: [SAFE, [other.address], 1n, [{ signer: file.address, signature }], true],
    })
  })

  test('refuses new owners the module would reject at finalize, and a signer that is not a guardian', () => {
    const base = { chainId: 8453, safe: SAFE, nonce: 0n, module: MODULE, guardian: file.address, signature: '0x01' as const, guardians: [file.address] }
    expect(() => recoveryRequestCall({ ...base, newOwners: [] })).toThrow('do not reach')
    expect(() => recoveryRequestCall({ ...base, newOwners: [file.address] })).toThrow('cannot be a new owner')
    expect(() => recoveryRequestCall({ ...base, newOwners: [SAFE] })).toThrow('cannot be a new owner')
    // The shared signer would come back configured with the lost passkey.
    expect(() => recoveryRequestCall({ ...base, newOwners: [SIGNER] })).toThrow('cannot be a new owner')
    expect(() => recoveryRequestCall({ ...base, newOwners: [other.address, getAddress(other.address.toLowerCase())] })).toThrow('twice')
    expect(() => recoveryRequestCall({ ...base, newOwners: [other.address], newThreshold: 2n })).toThrow('do not reach')
    expect(() => recoveryRequestCall({ ...base, newOwners: [other.address], guardians: [SIGNER] })).toThrow('not a guardian')
    expect(() => recoveryRequestCall({ ...base, newOwners: [other.address], signature: '0x' })).toThrow('no signature')
  })

  test('finalize is one call anyone sends, after executeAfter', () => {
    expect(decodeFunctionData({ abi: socialRecoveryModuleAbi, data: finalizeRecoveryCall(SAFE, MODULE).data })).toMatchObject({ functionName: 'finalizeRecovery', args: [SAFE] })
    const r = { approvals: 1n, newThreshold: 1n, executeAfter: 1000n, newOwners: [other.address] }
    expect(canFinalize(r, 999n)).toBe(false)
    expect(canFinalize(r, 1000n)).toBe(true)
    expect(canFinalize(null, 10_000n)).toBe(false)
  })
})

describe('the owner after recovery', () => {
  test('derived from the file key: same on every try, one per account, never the guardian', () => {
    const a = deriveRecoveryOwner(FILE_KEY, SAFE)
    expect(deriveRecoveryOwner(FILE_KEY, SAFE).address).toBe(a.address)
    expect(deriveRecoveryOwner(FILE_KEY, '0x2222222222222222222222222222222222222222').address).not.toBe(a.address)
    expect(deriveRecoveryOwner('0x5de4111afa1a4b94908f83103eb1f1706367c2e68ca870fc3fb9a804cdab365a', SAFE).address).not.toBe(a.address)
    expect(a.address).not.toBe(file.address)
    // Fixed vector: a change of tag or encoding is a change of every recovery owner.
    expect(a.address).toBe(privateKeyToAccount(keccak256(encodePacked(['string', 'bytes32', 'address'], ['mamoru-recovery-owner-v1', FILE_KEY, SAFE]))).address)
    expect(() => deriveRecoveryOwner('0x01', SAFE)).toThrow('32 bytes')
  })

  test('hand-over: one Safe tx, MultiSend delegatecall: configure, add the shared signer, remove the recovery owner', () => {
    const owner = deriveRecoveryOwner(FILE_KEY, SAFE)
    const pk = webAuthnSigner(P256_GX, P256_GY)
    const tx = handoverTx(SAFE, owner.address, pk, 9n)
    expect(tx).toMatchObject({ to: address('MultiSend_141', baseRegistry), operation: 1, value: 0n, nonce: 9n })
    const packed = (decodeFunctionData({ abi: multiSendCallOnlyAbi, data: tx.data }).args[0] as string).toLowerCase()
    expect(packed.slice(2, 44)).toBe(`01${SIGNER.slice(2).toLowerCase()}`)
    expect(packed).toContain(toHex(P256_GY, { size: 32 }).slice(2))
    const add = encodeFunctionData({ abi: safeAbi, functionName: 'addOwnerWithThreshold', args: [SIGNER, 1n] }).slice(2)
    const remove = encodeFunctionData({ abi: safeAbi, functionName: 'removeOwner', args: [SIGNER, owner.address, 1n] }).slice(2).toLowerCase()
    expect(packed.indexOf(add)).toBeGreaterThan(0)
    expect(packed.indexOf(remove)).toBeGreaterThan(packed.indexOf(add))
    expect(packed.split(`00${SAFE.slice(2).toLowerCase()}`).length - 1).toBe(2)
    expect(isHandoverOnly(tx, SAFE, owner.address, pk)).toBe(true)
    expect(isHandoverOnly({ ...tx, value: 1n }, SAFE, owner.address, pk)).toBe(false)
    expect(isHandoverOnly({ ...tx, operation: 0 }, SAFE, owner.address, pk)).toBe(false)
    expect(isHandoverOnly(tx, SAFE, owner.address, webAuthnSigner(P256_GX, P256_P - P256_GY))).toBe(false)
    expect(() => handoverTx(SAFE, SIGNER, pk, 0n)).toThrow('cannot be the recovery owner')
    expect(() => handoverTx(SAFE, zeroAddress, pk, 0n)).toThrow('cannot be the recovery owner')
  })

  test('finalize and hand-over in one relayer transaction: Multicall3.aggregate3, neither may fail', () => {
    const owner = deriveRecoveryOwner(FILE_KEY, SAFE)
    const tx = handoverTx(SAFE, owner.address, webAuthnSigner(P256_GX, P256_GY), 0n)
    const c = finalizeWithHandoverCall(SAFE, MODULE, tx, '0xabcd')
    expect(c.to).toBe(address('Multicall3', baseRegistry))
    const { args } = decodeFunctionData({ abi: parseAbi(['struct Call3 { address target; bool allowFailure; bytes callData; }', 'function aggregate3(Call3[] calls) payable returns ((bool,bytes)[])']), data: c.data })
    const calls = args[0] as readonly { target: string; allowFailure: boolean; callData: string }[]
    expect(calls.map((x) => [x.target, x.allowFailure])).toEqual([[MODULE, false], [SAFE, false]])
    expect(calls[0]!.callData).toBe(finalizeRecoveryCall(SAFE, MODULE).data)
    expect(decodeFunctionData({ abi: safeAbi, data: calls[1]!.callData as `0x${string}` }).functionName).toBe('execTransaction')
    expect(() => finalizeWithHandoverCall(SAFE, MODULE, { ...tx, refund: { safeTxGas: 1n, baseGas: 0n, gasPrice: 1n, refundReceiver: SAFE } }, '0x')).toThrow('no refund')
  })

  test('the new passkey must be a P-256 point with a verifier', () => {
    expect(() => checkPasskey(webAuthnSigner(P256_GX, P256_GY))).not.toThrow()
    expect(() => checkPasskey(webAuthnSigner(P256_GY, P256_GX))).toThrow('not a P-256')
    expect(() => checkPasskey(webAuthnSigner(0n, P256_GY))).toThrow('not a P-256')
    expect(() => checkPasskey({ x: P256_GX, y: P256_GY, verifiers: 0n })).toThrow('no verifier')
    expect(() => checkPasskey({ x: P256_GX, y: P256_GY, verifiers: 1n << 180n })).toThrow('no verifier')
  })
})

describe('what the relayer sends next', () => {
  test('wait, finalize with hand-over, hand-over alone after a lone finalize, re-sign when the nonce moved, foreign request', () => {
    const owner = deriveRecoveryOwner(FILE_KEY, SAFE).address
    const tx = handoverTx(SAFE, owner, webAuthnSigner(P256_GX, P256_GY), 4n)
    const req = (newOwners: Address[]) => ({ approvals: 1n, newThreshold: 1n, executeAfter: 100n, newOwners })
    const g = { moduleEnabled: true, guardians: [GUARDIAN], guardianThreshold: 1n }
    const step = (over: object, now = 0n) => nextRecoveryStep(safeRead({ ...g, ...over }) as never, tx, owner, now).kind
    expect(step({})).toBe('none')
    expect(step({ request: req([owner]) }, 99n)).toBe('wait')
    expect(step({ request: req([owner]) }, 100n)).toBe('finalize-with-handover')
    expect(step({ request: req([owner]), nonce: 5n }, 100n)).toBe('re-sign')
    expect(step({ request: req([other.address]) }, 100n)).toBe('foreign-request')
    expect(step({ owners: [owner] })).toBe('handover')
    expect(step({ owners: [owner], nonce: 5n })).toBe('re-sign')
    expect(handoverCall(SAFE, tx, '0xab').to).toBe(SAFE)
  })
})

describe('(d) the owner cancels', () => {
  test('cancelRecovery() from the Safe, and the relay accepts nothing else under that name', () => {
    const tx = cancelRecoveryTx(5n, MODULE)
    expect(tx).toMatchObject({ to: MODULE, operation: 0, value: 0n, nonce: 5n })
    expect(decodeFunctionData({ abi: socialRecoveryModuleAbi, data: tx.data }).functionName).toBe('cancelRecovery')
    expect(isCancelRecoveryOnly(tx, MODULE)).toBe(true)
    const bad: SafeTx[] = [{ ...tx, operation: 1 }, { ...tx, value: 1n }, { ...tx, to: SAFE }, { ...tx, data: finalizeRecoveryCall(SAFE, MODULE).data }]
    for (const b of bad) expect(isCancelRecoveryOnly(b, MODULE)).toBe(false)
  })
})
