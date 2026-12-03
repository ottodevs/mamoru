import { describe, expect, test } from 'bun:test'
import { decodeFunctionData, encodeAbiParameters, encodePacked, getAddress, keccak256, recoverTypedDataAddress, stringToHex, toHex, zeroAddress } from 'viem'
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
  isCancelRecoveryOnly,
  isGuardianSetupOnly,
  planGuardian,
  recoveryHash,
  recoveryModule,
  recoveryOwnerMessage,
  recoveryRequestCall,
  recoveryTypedData,
  signRecoveryRequest,
  socialRecoveryModuleAbi,
  type GuardianRead,
} from './index.ts'

const MODULE = '0x088f6cfD8BB1dDb1BB069CCb3fc1A98927D233f2' as Address
const SIGNER = address('SafeWebAuthnSharedSigner', baseRegistry)
const SAFE = '0x1111111111111111111111111111111111111111' as Address
const file = privateKeyToAccount('0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d')
const other = privateKeyToAccount('0x5de4111afa1a4b94908f83103eb1f1706367c2e68ca870fc3fb9a804cdab365a')
const GUARDIAN = file.address

function safeRead(over: Partial<Extract<GuardianRead, { kind: 'safe' }>> = {}): GuardianRead {
  return { kind: 'safe', owners: [SIGNER], threshold: 1n, nonce: 4n, modules: [], moreModules: false, guard: zeroAddress, moduleEnabled: false, guardians: [], guardianThreshold: 0n, recoveryNonce: 0n, request: null, ...over }
}

describe('the module in the registry', () => {
  test('same address on Base and Monad', () => {
    expect(recoveryModule(baseRegistry)).toBe(MODULE)
    expect(recoveryModule(monadRegistry)).toBe(MODULE)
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
})

describe('(b) the plan per chain', () => {
  const t = (chainId: number, role: SafeTarget['role'] = 'home'): SafeTarget => ({ chainId, safe: SAFE, role })
  test('one step per chain, never guessed', () => {
    const steps = planGuardian(
      [t(8453), t(143, 'remote'), t(1, 'sibling'), t(8453), t(8453), t(8453), t(8453), t(8453), t(8453)],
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
      ],
      GUARDIAN,
    )
    expect(steps.map((s) => (s.kind === 'blocked' ? s.reason : s.kind))).toEqual(['setup', 'at-deploy', 'NOT_READ', 'present', 'GUARDIAN_IS_OWNER', 'OTHER_GUARDIANS', 'RECOVERY_PENDING', 'GUARD_SET', 'NO_PASSKEY_OWNER'])
    const setup = steps[0] as Extract<(typeof steps)[number], { kind: 'setup' }>
    expect(setup.tx.nonce).toBe(4n)
    expect(setup.enables).toBe(true)
    expect(isGuardianSetupOnly(setup.tx, SAFE, GUARDIAN)).toBe(true)
    // The same Safe transaction on two chains has two hashes: each chain needs its own passkey assertion.
    const [b, m] = planGuardian([t(8453), t(143)], [safeRead(), safeRead()], GUARDIAN)
    expect((b as typeof setup).safeTxHash).not.toBe((m as typeof setup).safeTxHash)
  })

  test('module already enabled: only the add', () => {
    const [s] = planGuardian([t(8453)], [safeRead({ moduleEnabled: true })], GUARDIAN)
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
    expect(recoveryHash({ chainId: 143, safe: SAFE, newOwners: owners, nonce: 3n })).toBe(keccak256(encodePacked(['bytes2', 'bytes32', 'bytes32'], ['0x1901', domain, struct])))
  })

  test('signed by the file, sent by anyone: multiConfirmRecovery with execute = true', async () => {
    const p = { chainId: 8453, safe: SAFE, newOwners: [other.address], nonce: 0n }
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
    const base = { chainId: 8453, safe: SAFE, nonce: 0n, guardian: file.address, signature: '0x01' as const, guardians: [file.address] }
    expect(() => recoveryRequestCall({ ...base, newOwners: [] })).toThrow('do not reach')
    expect(() => recoveryRequestCall({ ...base, newOwners: [file.address] })).toThrow('cannot be a new owner')
    expect(() => recoveryRequestCall({ ...base, newOwners: [SAFE] })).toThrow('cannot be a new owner')
    expect(() => recoveryRequestCall({ ...base, newOwners: [other.address, getAddress(other.address.toLowerCase())] })).toThrow('twice')
    expect(() => recoveryRequestCall({ ...base, newOwners: [other.address], newThreshold: 2n })).toThrow('do not reach')
    expect(() => recoveryRequestCall({ ...base, newOwners: [other.address], guardians: [SIGNER] })).toThrow('not a guardian')
    expect(() => recoveryRequestCall({ ...base, newOwners: [other.address], signature: '0x' })).toThrow('no signature')
  })

  test('finalize is one call anyone sends, after executeAfter', () => {
    expect(decodeFunctionData({ abi: socialRecoveryModuleAbi, data: finalizeRecoveryCall(SAFE).data })).toMatchObject({ functionName: 'finalizeRecovery', args: [SAFE] })
    const r = { approvals: 1n, newThreshold: 1n, executeAfter: 1000n, newOwners: [other.address] }
    expect(canFinalize(r, 999n)).toBe(false)
    expect(canFinalize(r, 1000n)).toBe(true)
    expect(canFinalize(null, 10_000n)).toBe(false)
  })
})

describe('the owner after recovery', () => {
  test('derived from the file: same on every try, one per account, never the guardian', async () => {
    const a = await deriveRecoveryOwner(file, SAFE)
    expect((await deriveRecoveryOwner(file, SAFE)).address).toBe(a.address)
    expect((await deriveRecoveryOwner(file, '0x2222222222222222222222222222222222222222')).address).not.toBe(a.address)
    expect((await deriveRecoveryOwner(other, SAFE)).address).not.toBe(a.address)
    expect(a.address).not.toBe(file.address)
    expect(recoveryOwnerMessage(SAFE)).toContain(SAFE)
  })

  test('hand-over: configure the new passkey (delegatecall) and swap the recovery owner for the shared signer', async () => {
    const owner = await deriveRecoveryOwner(file, SAFE)
    const pk = webAuthnSigner(11n, 22n)
    const tx = handoverTx(SAFE, owner.address, pk, 9n)
    expect(tx).toMatchObject({ to: address('MultiSend_141', baseRegistry), operation: 1, value: 0n, nonce: 9n })
    const { args } = decodeFunctionData({ abi: multiSendCallOnlyAbi, data: tx.data })
    const packed = args[0] as string
    // operation byte of each entry: 1 (delegatecall configure), then 0 (call swapOwner on the Safe).
    expect(packed.slice(2, 4)).toBe('01')
    expect(packed.toLowerCase()).toContain(SIGNER.slice(2).toLowerCase())
    const swap = `00${SAFE.slice(2).toLowerCase()}`
    expect(packed.toLowerCase()).toContain(swap)
    expect(packed.toLowerCase()).toContain(toHex(22n, { size: 32 }).slice(2))
    expect(() => handoverTx(SAFE, owner.address, { x: 0n, y: 1n, verifiers: 0n }, 0n)).toThrow('no public key')
  })
})

describe('(d) the owner cancels', () => {
  test('cancelRecovery() from the Safe, and the relay accepts nothing else under that name', () => {
    const tx = cancelRecoveryTx(5n)
    expect(tx).toMatchObject({ to: MODULE, operation: 0, value: 0n, nonce: 5n })
    expect(decodeFunctionData({ abi: socialRecoveryModuleAbi, data: tx.data }).functionName).toBe('cancelRecovery')
    expect(isCancelRecoveryOnly(tx)).toBe(true)
    const bad: SafeTx[] = [{ ...tx, operation: 1 }, { ...tx, value: 1n }, { ...tx, to: SAFE }, { ...tx, data: finalizeRecoveryCall(SAFE).data }]
    for (const b of bad) expect(isCancelRecoveryOnly(b)).toBe(false)
  })
})
