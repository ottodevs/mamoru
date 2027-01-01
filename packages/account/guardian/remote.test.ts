// otto/mamoru#508: the guardian on a V4 remote (presigned nonce-0 transaction, deployed with it in one call) and on a
// design-C remote (in its setup). The fork test runs the same on Monad and Base.
import { describe, expect, test } from 'bun:test'
import { decodeFunctionData, encodeFunctionData, getAddress, parseAbi, type Hex } from 'viem'
import type { Address } from '@mamoru/domain'
import { address, baseRegistry, monadRegistry, multiSendCallOnlyAbi, type Registry } from '@mamoru/registry'
import { oneAuthV4Deployment, V4_DOMAIN_BY_CHAIN } from '@mamoru/policy'
// First: the account modules import one another, and the guardian module must be initialized before its importers.
import { RECOVERY_MODULE, recoveryModule, socialRecoveryModuleAbi, type GuardianRead } from './index.ts'
import { execTransactionData, webAuthnSigner, type SafeTx } from '../safe/index.ts'
import { safeTxHashOf } from '../backup-owner/index.ts'
import { ownerStateOf, v4Remote, type V4Remote } from '../one-auth/index.ts'
import { accountSetup, counterfactualAddress } from '../recovery/index.ts'
import { remoteSafe } from '../remote/index.ts'
import { fixtureInput } from '../remote/fixture.ts'
import { isV4RemoteGuardianCall, MAX_REMOTE_GUARDIAN_SIGNATURE_BYTES, planV4RemoteGuardian, remoteHoldsGuardian, v4RemoteGuardianDeploy, v4RemoteGuardianExec, v4RemoteGuardianHash, v4RemoteGuardianTx } from './remote.ts'

const reg = monadRegistry
const SIGNER = address('SafeWebAuthnSharedSigner', reg)
const FILE: Address = '0x00000000000000000000000000000000000f11e0'
const OTHER: Address = '0x00000000000000000000000000000000000f11e1'
const SIG = `0x${'ab'.repeat(65)}` as Hex
const w = webAuthnSigner(0x1b2c3d4e5f60718293a4b5c6d7e8f90112233445566778899aabbccddeeff00n, 0x0a1b2c3d4e5f60718293a4b5c6d7e8f90112233445566778899aabbccddeeffn, reg)

const remoteFor = (home: Address): V4Remote =>
  v4Remote({ home, owners: ownerStateOf([SIGNER], w, reg), domain: V4_DOMAIN_BY_CHAIN[143]!, homeDomain: V4_DOMAIN_BY_CHAIN[8453]!, sessionKey: '0x00000000000000000000000000000000005e55e5', capUsd: 1_000_000_000n, deployment: oneAuthV4Deployment(reg)!, registry: reg })
const r = remoteFor('0x0000000000000000000000000000000000A11CE0')
const aggregate3 = parseAbi(['struct Call3 { address target; bool allowFailure; bytes callData; }', 'function aggregate3(Call3[] calls) payable returns ((bool success, bytes returnData)[] returnData)'])

const safeRead = (over: Partial<Extract<GuardianRead, { kind: 'safe' }>> = {}): GuardianRead => ({
  kind: 'safe',
  owners: [SIGNER],
  threshold: 1n,
  nonce: 0n,
  modules: [address('Safe7579', reg)],
  moreModules: false,
  guard: '0x0000000000000000000000000000000000000000',
  module: RECOVERY_MODULE,
  recoveryModulesOn: over.moduleEnabled ? [RECOVERY_MODULE] : [],
  moduleEnabled: false,
  guardians: [],
  guardianThreshold: 0n,
  recoveryNonce: 0n,
  request: null,
  requests: over.request ? [{ ...over.request, module: RECOVERY_MODULE }] : [],
  ...over,
})

describe('V4 remote guardian transaction (#508)', () => {
  const tx = v4RemoteGuardianTx(r, [SIGNER], FILE, reg)

  test('nonce 0, through MultiSendCallOnly: enableModule on the remote, then addGuardianWithThreshold(file, 1)', () => {
    expect(tx).toMatchObject({ nonce: 0n, value: 0n, operation: 1, to: address('MultiSendCallOnly_141', reg) })
    expect(tx.refund).toBeUndefined()
    const packed = decodeFunctionData({ abi: multiSendCallOnlyAbi, data: tx.data }).args[0] as Hex
    const add = encodeFunctionData({ abi: socialRecoveryModuleAbi, functionName: 'addGuardianWithThreshold', args: [getAddress(FILE), 1n] })
    expect(packed.toLowerCase()).toContain(r.address.slice(2).toLowerCase())
    expect(packed.toLowerCase()).toContain(RECOVERY_MODULE.slice(2).toLowerCase())
    expect(packed.toLowerCase().endsWith(add.slice(2).toLowerCase())).toBe(true)
  })

  test('the hash is rebuilt from owners and guardian: it commits to the remote, its chain, nonce 0 and the guardian', () => {
    expect(v4RemoteGuardianHash(r, [SIGNER], FILE, reg)).toBe(safeTxHashOf(r.address, 143, tx))
    expect(() => v4RemoteGuardianHash({ ...r, chainId: 8453 }, [SIGNER], FILE, reg)).toThrow('registry of chain 143')
    expect(v4RemoteGuardianHash(r, [SIGNER], OTHER, reg)).not.toBe(v4RemoteGuardianHash(r, [SIGNER], FILE, reg))
    const other = remoteFor('0x0000000000000000000000000000000000A11CE1')
    expect(other.address).not.toBe(r.address)
    expect(v4RemoteGuardianHash(other, [SIGNER], FILE, reg)).not.toBe(v4RemoteGuardianHash(r, [SIGNER], FILE, reg))
  })

  test('a guardian the module or the account would refuse is refused', () => {
    for (const bad of [SIGNER, r.address, RECOVERY_MODULE, '0x0000000000000000000000000000000000000000', '0x0000000000000000000000000000000000000001'] as Address[]) {
      expect(() => v4RemoteGuardianTx(r, [SIGNER], bad, reg)).toThrow()
      expect(() => v4RemoteGuardianHash(r, [SIGNER], bad, reg)).toThrow()
      expect(() => v4RemoteGuardianDeploy(r, [SIGNER], bad, SIG, reg)).toThrow()
    }
  })

  test('deploy: Multicall3.aggregate3 [V4 createCall, execTransaction(tx, signature)], neither may fail', () => {
    const call = v4RemoteGuardianDeploy(r, [SIGNER], FILE, SIG, reg)
    expect(call.to).toBe(address('Multicall3', reg))
    const [calls] = decodeFunctionData({ abi: aggregate3, data: call.data }).args as unknown as [{ target: Address; allowFailure: boolean; callData: Hex }[]]
    expect(calls).toEqual([
      { target: r.createCall.to, allowFailure: false, callData: r.createCall.data },
      { target: r.address, allowFailure: false, callData: execTransactionData(tx, SIG) },
    ])
    expect(v4RemoteGuardianExec(r, [SIGNER], FILE, SIG, reg)).toEqual({ to: r.address, data: execTransactionData(tx, SIG) })
    for (const bad of ['0x', '0x1234', `0x${'ab'.repeat(MAX_REMOTE_GUARDIAN_SIGNATURE_BYTES + 1)}`, `0x${'zz'.repeat(65)}`] as Hex[]) {
      expect(() => v4RemoteGuardianDeploy(r, [SIGNER], FILE, bad, reg)).toThrow()
      expect(() => v4RemoteGuardianExec(r, [SIGNER], FILE, bad, reg)).toThrow()
    }
  })

  test('relay allowlist: exactly the deploy or the exec for this remote, owners and guardian; never throws', () => {
    const ok = (c: { to: Address; data: Hex }) => isV4RemoteGuardianCall(c, r, [SIGNER], FILE, reg)
    expect(ok(v4RemoteGuardianDeploy(r, [SIGNER], FILE, SIG, reg))).toBe(true)
    expect(ok(v4RemoteGuardianExec(r, [SIGNER], FILE, SIG, reg))).toBe(true)
    // Another guardian, another remote's createCall, an exec on another Safe.
    expect(ok(v4RemoteGuardianDeploy(r, [SIGNER], OTHER, SIG, reg))).toBe(false)
    const other = remoteFor('0x0000000000000000000000000000000000A11CE1')
    expect(ok(v4RemoteGuardianDeploy({ address: r.address, chainId: 143, createCall: other.createCall }, [SIGNER], FILE, SIG, reg))).toBe(false)
    expect(ok({ to: other.address, data: execTransactionData(tx, SIG) })).toBe(false)
    // Any other Safe transaction, an allowFailure entry, a third call, trailing bytes, a signature out of bounds, junk.
    const send1: SafeTx = { to: OTHER, value: 1n, data: '0x', operation: 0, nonce: 0n }
    expect(ok({ to: r.address, data: execTransactionData(send1, SIG) })).toBe(false)
    const enc = (calls: { target: Address; allowFailure: boolean; callData: Hex }[]) => ({ to: address('Multicall3', reg), data: encodeFunctionData({ abi: aggregate3, functionName: 'aggregate3', args: [calls] }) })
    const create = { target: r.createCall.to, allowFailure: false, callData: r.createCall.data }
    const exec = { target: r.address, allowFailure: false, callData: execTransactionData(tx, SIG) }
    expect(ok(enc([create, exec]))).toBe(true)
    expect(ok(enc([create, { ...exec, allowFailure: true }]))).toBe(false)
    expect(ok(enc([{ ...create, allowFailure: true }, exec]))).toBe(false)
    expect(ok(enc([create, exec, exec]))).toBe(false)
    expect(ok(enc([exec]))).toBe(false)
    expect(ok({ to: OTHER, data: enc([create, exec]).data })).toBe(false)
    expect(ok({ to: r.address, data: `${execTransactionData(tx, SIG)}00` as Hex })).toBe(false)
    expect(ok({ to: r.address, data: execTransactionData(tx, `0x${'ab'.repeat(MAX_REMOTE_GUARDIAN_SIGNATURE_BYTES + 1)}`) })).toBe(false)
    expect(ok({ to: r.address, data: execTransactionData(tx, '0x') })).toBe(false)
    expect(ok({ to: '0x1234' as Address, data: '0x' })).toBe(false)
    expect(ok({ to: r.address, data: '0xdeadbeef' })).toBe(false)
    expect(isV4RemoteGuardianCall({ ...v4RemoteGuardianExec(r, [SIGNER], FILE, SIG, reg), value: 1n }, r, [SIGNER], FILE, reg)).toBe(false)
    expect(isV4RemoteGuardianCall({ ...v4RemoteGuardianExec(r, [SIGNER], FILE, SIG, reg), value: 0n }, r, [SIGNER], FILE, reg)).toBe(true)
    expect(isV4RemoteGuardianCall(v4RemoteGuardianExec(r, [SIGNER], FILE, SIG, reg), { ...r, chainId: 8453 }, [SIGNER], FILE, reg)).toBe(false)
    expect(() => v4RemoteGuardianExec({ ...r, chainId: 8453 }, [SIGNER], FILE, SIG, reg)).toThrow('registry of chain 143')
    expect(() => v4RemoteGuardianDeploy({ ...r, chainId: 8453 }, [SIGNER], FILE, SIG, reg)).toThrow('registry of chain 143')
  })
})

describe('planV4RemoteGuardian and the bridge rule (#508)', () => {
  test('not deployed: presign the nonce-0 transaction (never a deploy userOp)', () => {
    const step = planV4RemoteGuardian(r, [SIGNER], { kind: 'none' }, FILE, reg)
    expect(step).toEqual({ kind: 'presign', tx: v4RemoteGuardianTx(r, [SIGNER], FILE, reg), safeTxHash: v4RemoteGuardianHash(r, [SIGNER], FILE, reg) })
    expect(() => planV4RemoteGuardian({ ...r, chainId: 8453 }, [SIGNER], { kind: 'none' }, FILE, reg)).toThrow('registry of chain 143')
  })

  test('deployed: #512 rules; the bridge only to a remote that holds the file, with nothing waiting', () => {
    const bare = safeRead()
    expect(planV4RemoteGuardian(r, [SIGNER], bare, FILE, reg)).toMatchObject({ kind: 'setup', tx: v4RemoteGuardianTx(r, [SIGNER], FILE, reg) })
    expect(planV4RemoteGuardian(r, [SIGNER], safeRead({ nonce: 3n }), FILE, reg)).toMatchObject({ kind: 'setup', tx: { nonce: 3n } })
    expect(remoteHoldsGuardian(bare, r, [SIGNER], FILE, reg)).toBe(false)
    const held = safeRead({ nonce: 1n, modules: [RECOVERY_MODULE, address('Safe7579', reg)], moduleEnabled: true, guardians: [getAddress(FILE)], guardianThreshold: 1n })
    expect(planV4RemoteGuardian(r, [SIGNER], held, FILE, reg)).toMatchObject({ kind: 'present' })
    expect(remoteHoldsGuardian(held, r, [SIGNER], FILE, reg)).toBe(true)
    expect(remoteHoldsGuardian(held, r, [SIGNER], OTHER, reg)).toBe(false)
    const waiting = { ...held, requests: [{ module: RECOVERY_MODULE, approvals: 1n, newThreshold: 1n, executeAfter: 1n, newOwners: [OTHER] }] } as GuardianRead
    expect(remoteHoldsGuardian(waiting, r, [SIGNER], FILE, reg)).toBe(false)
    expect(planV4RemoteGuardian(r, [SIGNER], waiting, FILE, reg)).toMatchObject({ kind: 'blocked', reason: 'RECOVERY_PENDING' })
    expect(remoteHoldsGuardian({ ...held, moduleEnabled: false } as GuardianRead, r, [SIGNER], FILE, reg)).toBe(false)
    expect(remoteHoldsGuardian({ ...held, guardianThreshold: 2n } as GuardianRead, r, [SIGNER], FILE, reg)).toBe(false)
    expect(remoteHoldsGuardian({ ...held, guardians: [getAddress(FILE), OTHER] } as GuardianRead, r, [SIGNER], FILE, reg)).toBe(false)
    expect(remoteHoldsGuardian({ ...held, modules: [...(held as { modules: Address[] }).modules, OTHER] } as GuardianRead, r, [SIGNER], FILE, reg)).toBe(false)
    expect(remoteHoldsGuardian({ kind: 'none' }, r, [SIGNER], FILE, reg)).toBe(false)
    // A finalized recovery leaves the guardian listed but changes the owners; another chain's registry; threshold 2.
    expect(remoteHoldsGuardian({ ...held, owners: [OTHER] } as GuardianRead, r, [SIGNER], FILE, reg)).toBe(false)
    expect(remoteHoldsGuardian(held, r, [SIGNER, OTHER], FILE, reg)).toBe(false)
    expect(remoteHoldsGuardian({ ...held, owners: [SIGNER, OTHER], threshold: 2n } as GuardianRead, r, [SIGNER, OTHER], FILE, reg)).toBe(false)
    expect(remoteHoldsGuardian(held, { ...r, chainId: 8453 }, [SIGNER], FILE, reg)).toBe(false)
    // The same owners in another order (Safe's addOwner prepends) hold; a duplicate or an empty list never does.
    const two = { ...held, owners: [OTHER, SIGNER] } as GuardianRead
    expect(remoteHoldsGuardian(two, r, [SIGNER, OTHER], FILE, reg)).toBe(true)
    expect(remoteHoldsGuardian(two, r, [SIGNER, SIGNER], FILE, reg)).toBe(false)
    expect(remoteHoldsGuardian({ ...held, owners: [SIGNER, SIGNER] } as GuardianRead, r, [SIGNER], FILE, reg)).toBe(false)
    expect(remoteHoldsGuardian(held, r, [], FILE, reg)).toBe(false)
    expect(remoteHoldsGuardian({ kind: 'unread', error: 'x' }, r, [SIGNER], FILE, reg)).toBe(false)
    expect(planV4RemoteGuardian(r, [SIGNER], { kind: 'unread', error: 'x' }, FILE, reg)).toMatchObject({ kind: 'blocked', reason: 'NOT_READ' })
    // One whose home has none holds none: also with the module still on, and not with one that is on besides it.
    const none = { ...held, guardians: [], guardianThreshold: 0n } as GuardianRead
    expect([bare, none, held, { ...none, recoveryModulesOn: [RECOVERY_MODULE, OTHER] } as GuardianRead].map((x) => remoteHoldsGuardian(x, r, [SIGNER], [], reg))).toEqual([true, true, false, false])
  })
})

describe('design-C remote with the guardian in its setup (#508)', () => {
  test('the setup carries the guardian; the address commits to it; owners and sessions unchanged', () => {
    const input = fixtureInput()
    const plain = remoteSafe(input)
    const withG = remoteSafe({ ...input, guardian: FILE })
    expect(withG.address).not.toBe(plain.address)
    expect(remoteSafe({ ...input, guardian: FILE }).address).toBe(withG.address)
    expect(remoteSafe({ ...input, guardian: OTHER }).address).not.toBe(withG.address)
    expect(withG.setup.guardian).toEqual({ module: RECOVERY_MODULE, guardian: getAddress(FILE) })
    expect(plain.setup.guardian).toBeUndefined()
    expect(withG.setup.owners).toEqual(plain.setup.owners)
    expect(withG.permissionIds).toEqual(plain.permissionIds)
    // The module refuses a guardian that is an owner, and so does the setup.
    expect(() => remoteSafe({ ...input, guardian: input.owners[1]! })).toThrow()
  })
})

describe('another module for new set-ups (#615)', () => {
  test('moves no address: an account created with its guardian commits to the module of then, on every network', () => {
    const long = baseRegistry.recoveryModules.find((m) => m.address !== RECOVERY_MODULE)!
    const later = (r: Registry): Registry => ({ ...r, recoveryModules: [...r.recoveryModules.filter((m) => m.address === RECOVERY_MODULE).map(({ setUp: _, ...m }) => m), { ...long, setUp: true }] })
    const home = (x: Registry) => counterfactualAddress(accountSetup([SIGNER], 7n, w, x, [], FILE), x)
    const v4 = (x: Registry) => v4Remote({ home: '0x0000000000000000000000000000000000A11CE0', owners: ownerStateOf([SIGNER], w, x), domain: V4_DOMAIN_BY_CHAIN[143]!, homeDomain: V4_DOMAIN_BY_CHAIN[8453]!, sessionKey: '0x00000000000000000000000000000000005e55e5', capUsd: 1_000_000_000n, deployment: oneAuthV4Deployment(reg)!, registry: x }).address
    // It takes the registry of its policy's chain itself, which is `reg`: `x` is put in that one, and taken out again.
    const designC = (x: Registry) => {
      const was = { ...reg }
      Object.assign(reg, x)
      try {
        return remoteSafe({ ...fixtureInput(), guardian: FILE }).address
      } finally {
        Object.assign(reg, was)
      }
    }
    for (const [r, address] of [[baseRegistry, home], [reg, home], [reg, v4], [reg, designC]] as const) {
      expect([recoveryModule(r), recoveryModule(later(r))]).toEqual([RECOVERY_MODULE, long.address])
      expect(address(later(r))).toBe(address(r))
    }
    // It is in there: without the guardian the address is another one.
    expect(counterfactualAddress(accountSetup([SIGNER], 7n, w, baseRegistry), baseRegistry)).not.toBe(home(baseRegistry))
    expect(remoteSafe(fixtureInput()).address).not.toBe(designC(reg))
    // And the design-C one is derived from what is put in `reg`: another factory there moves it.
    const factory = { ...reg, entries: reg.entries.map((e) => (e.name === 'SafeProxyFactory_141' ? { ...e, address: OTHER } : e)) }
    expect(designC(factory)).not.toBe(designC(reg))
  })
})
