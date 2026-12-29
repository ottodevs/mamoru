import { describe, expect, test } from 'bun:test'
import { concat, decodeFunctionData, encodeAbiParameters, getAddress, isAddressEqual, keccak256, pad, toHex, zeroAddress, type Hex } from 'viem'
import { privateKeyToAccount } from 'viem/accounts'
import type { Address } from '@mamoru/domain'
import { address, baseRegistry, ethereumRegistry, monadRegistry, safeAbi, type Registry } from '@mamoru/registry'
import { recoveryModuleCode } from '../../scenarios/recovery-module/index.ts'
import {
  cancelRecoveryTx,
  finalizeRecoveryCall,
  guardianChangeCalls,
  guardianChangeProblem,
  guardianChangeTx,
  guardianMethods,
  guardianSetupMismatch,
  guardianStatusJson,
  isCancelRecoveryOnly,
  isGuardianChangeOnly,
  isRevokeGuardianOnly,
  longestWaitSeconds,
  planGuardian,
  preparedGuardianChange,
  preparedModule,
  readGuardian,
  readRecoveryWait,
  RECOVERY_MODULE,
  RECOVERY_WAIT_OFFSET,
  recoveryHash,
  recoveryModule,
  recoveryModulePin,
  recoveryModules,
  recoveryRequestCall,
  recoveryWaits,
  revokeGuardianTx,
  setUpWaitSeconds,
  socialRecoveryModuleAbi,
  waitText,
  type GuardianChange,
  type GuardianRead,
} from './index.ts'
import { finalizedToPasskey } from './recovery.ts'

// otto/mamoru#615: the recovery module, and so the wait, is what each account has on chain. Everything here is asked of an
// account on the 14-day deployment too, and of a move from the 7-day one to it.

const DAY = 86_400
const LONG: Address = '0x9BacD92F4687Db306D7ded5d4513a51EA05df25b'
const SAFE = getAddress(`0x${'5a'.repeat(20)}`) as Address
const FILE = privateKeyToAccount('0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d').address
const TEAM = getAddress(`0x${'7e'.repeat(20)}`) as Address
const OTHER = getAddress(`0x${'0b'.repeat(20)}`) as Address
const SENTINEL: Address = '0x0000000000000000000000000000000000000001'
const SAFE7579 = address('Safe7579', baseRegistry)
const SIGNER = address('SafeWebAuthnSharedSigner', baseRegistry)
/** Base with the 14-day deployment as the one new set-ups use: what the owner's choice of a longer wait would be. */
const later: Registry = { ...baseRegistry, recoveryModules: baseRegistry.recoveryModules.map(({ setUp: _, ...m }) => (m.address === LONG ? { ...m, setUp: true as const } : m)) }

type Read = Extract<GuardianRead, { kind: 'safe' }>
const read = (over: Partial<Read> = {}): Read => ({ kind: 'safe', owners: [SIGNER], threshold: 1n, nonce: 4n, modules: [SAFE7579], moreModules: false, guard: zeroAddress, module: RECOVERY_MODULE, recoveryModulesOn: [], moduleEnabled: false, guardians: [], guardianThreshold: 0n, recoveryNonce: 0n, request: null, ...over })
const on = (module: Address, guardians: Address[], over: Partial<Read> = {}) => read({ module, recoveryModulesOn: [module], moduleEnabled: true, modules: [module, SAFE7579], guardians, guardianThreshold: guardians.length ? 1n : 0n, ...over })
const target = { chainId: 8453, safe: SAFE, role: 'home' as const }
const names = (change: GuardianChange) =>
  guardianChangeCalls(SAFE, change, { registry: later }).map((c) => {
    const d = isAddressEqual(c.to, SAFE) ? decodeFunctionData({ abi: safeAbi, data: c.data }) : decodeFunctionData({ abi: socialRecoveryModuleAbi, data: c.data })
    return [c.to, d.functionName, ...(d.args ?? [])]
  })

describe('the deployments and their waits (#615)', () => {
  test('a finalize is known by the event of the module the recovery waited on, for that Safe, that owner alone, threshold 1 and the request that was signed', () => {
    const log = (o: { module?: Address; safe?: Address; owners?: Address[]; threshold?: bigint; nonce?: bigint } = {}) => ({
      address: o.module ?? LONG,
      // An indexed array is hashed as its elements, one word each. The first topic is the one the deployed code has.
      topics: ['0x8f02bbdd0d302f6cdd4a448157ae4156c07384b648beae077292ba804d60ad5a', pad(o.safe ?? SAFE), keccak256(concat((o.owners ?? [FILE]).map((a) => pad(a))))] as Hex[],
      data: encodeAbiParameters([{ type: 'uint256' }, { type: 'uint256' }], [o.threshold ?? 1n, o.nonce ?? 4n]),
    })
    const says = (l: ReturnType<typeof log>, module?: Address) => finalizedToPasskey([l], SAFE, FILE, 4n, module)
    expect([says(log(), LONG), says(log({ module: RECOVERY_MODULE }))]).toEqual([true, true])
    for (const l of [log({ module: RECOVERY_MODULE }), log({ safe: OTHER }), log({ owners: [OTHER] }), log({ owners: [FILE, OTHER] }), log({ threshold: 2n }), log({ nonce: 3n }), { ...log(), data: '0x' as Hex }]) expect(says(l, LONG)).toBe(false)
    expect(finalizedToPasskey([], SAFE, FILE, 4n, LONG)).toBe(false)
    for (const m of [RECOVERY_MODULE, LONG]) expect(recoveryModuleCode(m)).toContain(log().topics[0]!.slice(2))
  })

  test('7 days on every network, 14 on Base and Ethereum only, 7 for new set-ups', () => {
    const waits = (r: Registry) => recoveryModules(r).map((m) => [m.address, m.waitSeconds / DAY, m.setUp === true])
    expect(waits(baseRegistry)).toEqual([[RECOVERY_MODULE, 7, true], [LONG, 14, false]])
    expect(waits(ethereumRegistry)).toEqual(waits(baseRegistry))
    expect(waits(monadRegistry)).toEqual([[RECOVERY_MODULE, 7, true]])
    for (const r of [baseRegistry, ethereumRegistry, monadRegistry]) expect([recoveryModule(r), setUpWaitSeconds(r)]).toEqual([RECOVERY_MODULE, 7 * DAY])
    expect([recoveryModule(later), setUpWaitSeconds(later)]).toEqual([LONG, 14 * DAY])
    expect(recoveryModulePin(OTHER, baseRegistry)).toBeNull()
    // Whichever one new set-ups use: an owner can turn the other on outside Mamoru.
    expect([baseRegistry, ethereumRegistry, monadRegistry, later].map(longestWaitSeconds)).toEqual([14 * DAY, 14 * DAY, 7 * DAY, 14 * DAY])
  })

  test('the wait in words', () => {
    expect([7 * DAY, 14 * DAY, DAY, 36 * 3600, 3600].map(waitText)).toEqual(['7 days', '14 days', '1 day', '36 hours', '1 hour'])
  })

  test('read from the code: the two deployments differ in the one word that is the wait', async () => {
    const node = { getCode: async ({ address: a }: { address: Address }) => recoveryModuleCode(a) }
    expect(await readRecoveryWait(node, RECOVERY_MODULE, monadRegistry)).toBe(7 * DAY)
    for (const r of [baseRegistry, ethereumRegistry]) expect([await readRecoveryWait(node, RECOVERY_MODULE, r), await readRecoveryWait(node, LONG, r)]).toEqual([7 * DAY, 14 * DAY])
    const [seven, fourteen] = [recoveryModuleCode(RECOVERY_MODULE)!, recoveryModuleCode(LONG)!]
    const at = 2 + RECOVERY_WAIT_OFFSET * 2
    expect(seven.slice(0, at) + seven.slice(at + 64)).toBe(fourteen.slice(0, at) + fourteen.slice(at + 64))
    // A registry that says another wait than the code is refused.
    const wrong = { ...baseRegistry, recoveryModules: baseRegistry.recoveryModules.map((m) => ({ ...m, waitSeconds: 15 * DAY })) }
    await expect(readRecoveryWait(node, LONG, wrong)).rejects.toThrow('waits 1209600 s, not the 1296000 s')
  })

  test('a module that is not the pinned code, has none, or is not one of ours has no wait', async () => {
    const client = (code?: Hex) => ({ getCode: async () => code })
    await expect(readRecoveryWait(client('0x6001'), LONG, baseRegistry)).rejects.toThrow('not the pinned code')
    await expect(readRecoveryWait(client(), LONG, baseRegistry)).rejects.toThrow('no code')
    await expect(readRecoveryWait(client('0x6001'), OTHER, baseRegistry)).rejects.toThrow('not a recovery module')
    await expect(readRecoveryWait(client('0x6001'), LONG, monadRegistry)).rejects.toThrow('not a recovery module')
  })

  test('a failed read of the wait is asked again', async () => {
    let calls = 0
    const wait = recoveryWaits({ getCode: async () => (calls++, undefined) }, baseRegistry)
    for (let i = 0; i < 2; i++) await expect(wait(LONG)).rejects.toThrow()
    expect(calls).toBe(2)
  })
})

describe('what an account has on is what is read', () => {
  const client = (modules: Address[]) => {
    const asked: Address[] = []
    return {
      asked,
      getCode: async () => '0x01' as Hex,
      readContract: async (a: { address: Address; functionName: string; args?: readonly unknown[] }): Promise<unknown> => {
        if (!isAddressEqual(a.address, SAFE)) asked.push(a.address)
        switch (a.functionName) {
          case 'getOwners': return [SIGNER]
          case 'getThreshold': return 1n
          case 'getModulesPaginated': return [modules, SENTINEL]
          case 'getStorageAt': return pad('0x', { size: 32 })
          case 'isModuleEnabled': return modules.some((m) => isAddressEqual(m, a.args![0] as Address))
          case 'getGuardians': return isAddressEqual(a.address, LONG) ? [FILE] : []
          case 'threshold': return isAddressEqual(a.address, LONG) ? 1n : 0n
          case 'nonce': return 3n
          case 'getRecoveryRequest': return { guardiansApprovalCount: 0n, newThreshold: 0n, executeAfter: 0n, newOwners: [] }
        }
        throw new Error(a.functionName)
      },
    }
  }
  test('the 14-day module when that is the one on, the set-up one when none is, the named one when asked', async () => {
    const long = client([LONG, SAFE7579])
    expect(await readGuardian(long as never, SAFE)).toMatchObject({ module: LONG, recoveryModulesOn: [LONG], moduleEnabled: true, guardians: [FILE] })
    expect(long.asked.every((a) => a === LONG)).toBe(true)
    expect(await readGuardian(long as never, SAFE, baseRegistry, RECOVERY_MODULE)).toMatchObject({ module: RECOVERY_MODULE, recoveryModulesOn: [LONG], moduleEnabled: false, guardians: [] })
    expect(await readGuardian(client([SAFE7579]) as never, SAFE)).toMatchObject({ module: RECOVERY_MODULE, recoveryModulesOn: [], moduleEnabled: false })
    expect(await readGuardian(client([RECOVERY_MODULE, LONG]) as never, SAFE)).toMatchObject({ recoveryModulesOn: [RECOVERY_MODULE, LONG] })
  })

  test('the status says the module and its wait in seconds', () => {
    expect(guardianStatusJson(8453, SAFE, on(LONG, [FILE]), 14 * DAY)).toMatchObject({ module: LONG.toLowerCase(), waitSeconds: 14 * DAY })
  })
})

describe('every action on the module the account has', () => {
  test('a request, its finalize, the cancel and the removal go to the 14-day module; the 7-day one refuses them', () => {
    const p = { chainId: 8453, safe: SAFE, newOwners: [OTHER], nonce: 2n }
    expect(recoveryHash({ ...p, module: LONG })).not.toBe(recoveryHash(p))
    expect(recoveryRequestCall({ ...p, module: LONG, guardian: FILE, guardians: [FILE], signature: '0x01' }).to).toBe(LONG)
    expect(finalizeRecoveryCall(SAFE, LONG).to).toBe(LONG)
    const cancel = cancelRecoveryTx(5n, LONG)
    expect([isCancelRecoveryOnly(cancel, LONG), isCancelRecoveryOnly(cancel)]).toEqual([true, false])
    const revoke = revokeGuardianTx(SENTINEL, FILE, 0n, 5n, LONG)
    expect([isRevokeGuardianOnly(revoke, SENTINEL, FILE, 0n, LONG), isRevokeGuardianOnly(revoke, SENTINEL, FILE, 0n)]).toEqual([true, false])
  })

  test('neither deployment can be a guardian or a new owner', () => {
    for (const bad of [RECOVERY_MODULE, LONG]) {
      expect(() => guardianChangeCalls(SAFE, { module: LONG, enable: true, add: [bad] })).toThrow('cannot be the guardian')
      expect(() => recoveryRequestCall({ chainId: 8453, safe: SAFE, newOwners: [bad], nonce: 0n, guardian: FILE, guardians: [FILE], signature: '0x01' })).toThrow('cannot be a new owner')
    }
  })
})

describe('moving an account to the module of new set-ups, in the approval that adds a guardian', () => {
  const empty = read({ module: LONG, recoveryModulesOn: [RECOVERY_MODULE] })
  const plan = (r: Read, want: Address[], next: GuardianRead | null = empty, reg = later, beside: Address[] = [FILE, TEAM]) => planGuardian([target], [r], want, reg, { beside, ...(next ? { onSetUpModule: [next] } : {}) })[0]!

  test('takes every guardian along, empties and turns off the old module, and turns on the new one, all in one transaction', () => {
    const s = plan(on(RECOVERY_MODULE, [FILE]), [TEAM])
    if (s.kind !== 'setup') throw new Error(s.kind)
    expect(s.change).toEqual({ module: LONG, enable: true, add: [FILE, TEAM], from: { module: RECOVERY_MODULE, prev: SENTINEL, guardians: [FILE] } })
    expect(names(s.change)).toEqual([
      [RECOVERY_MODULE, 'revokeGuardianWithThreshold', SENTINEL, FILE, 0n],
      [SAFE, 'disableModule', SENTINEL, RECOVERY_MODULE],
      [SAFE, 'enableModule', LONG],
      [LONG, 'addGuardianWithThreshold', FILE, 1n],
      [LONG, 'addGuardianWithThreshold', TEAM, 1n],
    ])
    expect(s.tx).toMatchObject({ to: address('MultiSendCallOnly_141', baseRegistry), operation: 1, value: 0n, nonce: 4n })
    expect(isGuardianChangeOnly(s.tx, SAFE, s.change, later)).toBe(true)
  })

  test('two guardians leave with the threshold the module allows at each step, and the module before it is the one named', () => {
    const s = plan(on(RECOVERY_MODULE, [FILE, TEAM], { modules: [SAFE7579, RECOVERY_MODULE] }), [FILE])
    if (s.kind !== 'setup') throw new Error(s.kind)
    expect(names(s.change).slice(0, 3)).toEqual([
      [RECOVERY_MODULE, 'revokeGuardianWithThreshold', SENTINEL, FILE, 1n],
      [RECOVERY_MODULE, 'revokeGuardianWithThreshold', SENTINEL, TEAM, 0n],
      [SAFE, 'disableModule', SAFE7579, RECOVERY_MODULE],
    ])
  })

  test('today no account moves: the set-up module is the one they have; without a read of the new one it stays where it is', () => {
    expect(plan(on(RECOVERY_MODULE, [FILE]), [FILE], null, baseRegistry).kind).toBe('present')
    expect(plan(on(RECOVERY_MODULE, [FILE]), [FILE], empty, baseRegistry).kind).toBe('present')
    expect(plan(on(RECOVERY_MODULE, [FILE]), [TEAM], null)).toMatchObject({ kind: 'setup', enables: false, change: { module: RECOVERY_MODULE, add: [TEAM] } })
    expect(plan(on(LONG, [FILE]), [FILE]).kind).toBe('present')
  })

  test('refused: a recovery waits, two recovery modules on, or the new module already holds something for this Safe', () => {
    const request = { approvals: 1n, newThreshold: 1n, executeAfter: 9n, newOwners: [OTHER] }
    const why = (s: ReturnType<typeof plan>) => (s.kind === 'blocked' ? s.reason : s.kind)
    expect(why(plan(on(RECOVERY_MODULE, [FILE], { request }), [TEAM]))).toBe('RECOVERY_PENDING')
    expect(why(plan(on(RECOVERY_MODULE, [FILE], { recoveryModulesOn: [RECOVERY_MODULE, LONG], modules: [RECOVERY_MODULE, LONG] }), [TEAM]))).toBe('UNKNOWN_MODULE')
    expect(why(plan(on(RECOVERY_MODULE, [FILE]), [TEAM], { ...empty, guardians: [OTHER] }))).toBe('MODULE_STATE')
    expect(why(plan(on(RECOVERY_MODULE, [FILE]), [TEAM], { ...empty, request }))).toBe('MODULE_STATE')
    expect(why(plan(on(RECOVERY_MODULE, [FILE]), [TEAM], { kind: 'unread', error: 'x' }))).toBe('NOT_READ')
    expect(why(plan(on(RECOVERY_MODULE, [FILE, OTHER]), [TEAM]))).toBe('OTHER_GUARDIANS')
  })

  test('a move that loses a guardian, or that is not one, is never built', () => {
    const from = { module: RECOVERY_MODULE, prev: SENTINEL, guardians: [FILE] }
    expect(() => guardianChangeCalls(SAFE, { module: LONG, enable: true, add: [TEAM], from })).toThrow('would be lost')
    expect(() => guardianChangeCalls(SAFE, { module: RECOVERY_MODULE, enable: true, add: [FILE], from })).toThrow('does not change')
    expect(() => guardianChangeCalls(SAFE, { module: LONG, enable: false, add: [FILE], from })).toThrow('does not change')
    expect(() => guardianChangeCalls(SAFE, { module: LONG, enable: true, add: [] })).toThrow()
    expect(() => guardianChangeCalls(SAFE, { module: LONG, enable: true, add: [FILE, FILE] })).toThrow()
  })
})

describe('what the Worker and the browser check before a passkey signs', () => {
  const change: GuardianChange = { module: LONG, enable: true, add: [FILE, TEAM], from: { module: RECOVERY_MODULE, prev: SENTINEL, guardians: [FILE] } }
  const tx = guardianChangeTx(SAFE, change, 4n, { registry: later })
  const p = { guardian: TEAM, guardians: change.add, enables: true, module: LONG, from: change.from }
  const asked = { want: [TEAM], has: [FILE] }

  test('exactly the change it says, with nobody but who was asked for and who was there', () => {
    expect(guardianSetupMismatch(tx, SAFE, p, asked, later)).toBeNull()
    expect(guardianSetupMismatch(tx, SAFE, p, { want: [TEAM] }, later)).toBeNull()
    expect(guardianSetupMismatch(tx, SAFE, p, { want: [TEAM, OTHER], has: [FILE] }, later)).toBe('it leaves out a guardian that was asked for')
    expect(preparedGuardianChange(tx, SAFE, p, later)).toEqual(change)
    // The 14-day module is known here, but new set-ups do not use it.
    expect(guardianSetupMismatch(tx, SAFE, p, asked, baseRegistry)).toBe('the module is not the one new set-ups use')
    for (const over of [{ guardians: [TEAM] }, { from: undefined }, { enables: false }, { module: RECOVERY_MODULE }, { from: { ...change.from, prev: OTHER } }]) expect(guardianSetupMismatch(tx, SAFE, { ...p, ...over }, asked, later)).toBe('not the guardian setup alone')
    expect(guardianSetupMismatch({ ...tx, value: 1n }, SAFE, p, asked, later)).toBe('not the guardian setup alone')
    expect(guardianSetupMismatch(tx, SAFE, { ...p, module: OTHER }, asked, later)).toBe('the module is not a recovery module of this network')
    expect(guardianSetupMismatch(tx, SAFE, { ...p, guardians: ['x'] }, asked, later)).toBe('its guardians are malformed')
    expect(guardianSetupMismatch(tx, SAFE, { ...p, from: { module: OTHER, prev: SENTINEL, guardians: [] } }, asked, later)).toBe('the module it leaves is malformed')
    expect(guardianChangeProblem({ ...change, from: { ...change.from!, module: OTHER } }, asked, later)).toBe('the module it leaves is not a recovery module of this network')
  })

  test('nobody is added because the account is said to have them: only who was asked for, and who the same transaction revokes on the module it leaves', () => {
    const why = (c: GuardianChange, has?: Address[], want = [FILE]) => guardianSetupMismatch(guardianChangeTx(SAFE, c, 4n, { registry: later }), SAFE, { guardian: FILE, guardians: c.add, enables: c.enable, module: c.module, from: c.from }, { want, ...(has ? { has } : {}) }, later)
    const nobody = 'it adds a guardian nobody asked for'
    // No module left: whatever is said of the ones the account has, and whether its module is on already or not.
    for (const enable of [true, false]) for (const has of [undefined, [], [OTHER], [FILE, OTHER]]) expect(why({ module: LONG, enable, add: [FILE, OTHER] }, has)).toBe(nobody)
    expect(why({ module: LONG, enable: false, add: [TEAM] }, [FILE], [FILE, TEAM])).toBeNull()
    const from = (guardians: Address[]) => ({ module: RECOVERY_MODULE, prev: SENTINEL, guardians })
    // A move: one that is not revoked there is nobody's, and one that is said to be there is refused by whoever read the Safe.
    expect(why({ module: LONG, enable: true, add: [FILE, OTHER], from: from([FILE]) }, [FILE, OTHER])).toBe(nobody)
    expect(why({ module: LONG, enable: true, add: [FILE, OTHER], from: from([OTHER]) }, [])).toBe('it takes along a guardian the account does not have')
    expect(why({ module: LONG, enable: true, add: [FILE, OTHER], from: from([OTHER]) }, [OTHER])).toBeNull()
    // Nor does it leave one behind without saying so.
    expect(why({ module: LONG, enable: true, add: [TEAM], from: from([]) }, [FILE], [TEAM])).toBe('it loses a guardian the account has')
  })

  test('an older operator names no module and no list: the 7-day module and the one guardian', () => {
    const old = guardianChangeTx(SAFE, { module: RECOVERY_MODULE, enable: true, add: [FILE] }, 4n)
    expect(guardianSetupMismatch(old, SAFE, { guardian: FILE, enables: true }, { want: [FILE], has: [] })).toBeNull()
    expect(guardianSetupMismatch(old, SAFE, { guardian: FILE }, { want: [FILE], has: [] })).toBeNull()
    expect([preparedModule(undefined), preparedModule(LONG.toLowerCase()), preparedModule(OTHER), preparedModule(null), preparedModule(toHex(1))]).toEqual([RECOVERY_MODULE, LONG, null, null, null])
  })
})

describe('two guardians, either alone', () => {
  test('two ways to recover, and losing one leaves the other', () => {
    expect(guardianMethods(on(LONG, [FILE, TEAM]))).toEqual({ signing: 1, recovery: 2, ok: true })
    expect(guardianMethods(on(LONG, [FILE, TEAM], { guardianThreshold: 2n }))).toMatchObject({ recovery: 1 })
  })
})
