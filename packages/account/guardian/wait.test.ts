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
  longerModule,
  longestWaitSeconds,
  planGuardian,
  preparedGuardianChange,
  preparedModule,
  preparedWaitMismatch,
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
  type ModuleHolds,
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
const read = (over: Partial<Read> = {}): Read => ({ kind: 'safe', owners: [SIGNER], threshold: 1n, nonce: 4n, modules: [SAFE7579], moreModules: false, guard: zeroAddress, module: RECOVERY_MODULE, recoveryModulesOn: [], moduleEnabled: false, guardians: [], guardianThreshold: 0n, recoveryNonce: 0n, request: null, requests: over.request ? [{ ...over.request, module: over.module ?? RECOVERY_MODULE }] : [], ...over })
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
    const says = (l: ReturnType<typeof log>, module: Address = RECOVERY_MODULE) => finalizedToPasskey([l], SAFE, FILE, 4n, module)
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
    // Never rounded: a person signs it.
    expect([90 * 60, 3_661, 60, 1].map(waitText)).toEqual(['90 minutes', '3661 seconds', '1 minute', '1 second'])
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
  type Waits = { executeAfter: bigint; newOwners?: Address[] } | 'fails'
  /** `listed`: what the first page of the list of modules says, when that is not all of them. `silent`: whether this one is on is not answered. */
  const client = (modules: Address[], waits: Partial<Record<Address, Waits>> = {}, listed: Address[] = modules, silent?: Address) => {
    const asked: [Address, string][] = []
    return {
      asked,
      getCode: async () => '0x01' as Hex,
      readContract: async (a: { address: Address; functionName: string; args?: readonly unknown[] }): Promise<unknown> => {
        if (!isAddressEqual(a.address, SAFE)) asked.push([a.address, a.functionName])
        switch (a.functionName) {
          case 'getOwners': return [SIGNER]
          case 'getThreshold': return 1n
          case 'getModulesPaginated': return [listed, listed === modules ? SENTINEL : listed.at(-1)]
          case 'getStorageAt': return pad('0x', { size: 32 })
          case 'isModuleEnabled':
            if (a.args![0] === silent) throw new Error('no answer')
            return modules.some((m) => isAddressEqual(m, a.args![0] as Address))
          case 'getGuardians': return isAddressEqual(a.address, LONG) ? [FILE] : []
          case 'threshold': return isAddressEqual(a.address, LONG) ? 1n : 0n
          case 'nonce': return 3n
          case 'getRecoveryRequest': {
            const q = waits[a.address]
            if (q === 'fails') throw new Error('no answer')
            return { guardiansApprovalCount: q ? 1n : 0n, newThreshold: q ? 1n : 0n, executeAfter: q?.executeAfter ?? 0n, newOwners: q?.newOwners ?? [] }
          }
        }
        throw new Error(a.functionName)
      },
    }
  }
  test('the 14-day module when that is the one on, the set-up one when none is, the named one when asked', async () => {
    const long = client([LONG, SAFE7579])
    expect(await readGuardian(long as never, SAFE)).toMatchObject({ module: LONG, recoveryModulesOn: [LONG], moduleEnabled: true, guardians: [FILE] })
    // The other one is only asked whether a recovery waits on it.
    expect(long.asked.filter((a) => a[0] !== LONG)).toEqual([[RECOVERY_MODULE, 'getRecoveryRequest']])
    expect(await readGuardian(long as never, SAFE, baseRegistry, RECOVERY_MODULE)).toMatchObject({ module: RECOVERY_MODULE, recoveryModulesOn: [], moduleEnabled: false, guardians: [] })
    expect(await readGuardian(client([SAFE7579]) as never, SAFE)).toMatchObject({ module: RECOVERY_MODULE, recoveryModulesOn: [], moduleEnabled: false })
    expect(await readGuardian(client([RECOVERY_MODULE, LONG]) as never, SAFE)).toMatchObject({ recoveryModulesOn: [RECOVERY_MODULE, LONG] })
  })

  test('a module is on when the Safe says so, however far down its list it is', async () => {
    const r = await readGuardian(client([OTHER, LONG], {}, [OTHER]) as never, SAFE)
    expect(r).toMatchObject({ moreModules: true, module: LONG, recoveryModulesOn: [LONG], moduleEnabled: true, guardians: [FILE] })
  })

  test('a recovery is seen on whatever module it waits, off too, and the one on the module that is on comes first, then the next to end', async () => {
    const both = await readGuardian(client([LONG], { [RECOVERY_MODULE]: { executeAfter: 5n, newOwners: [OTHER] }, [LONG]: { executeAfter: 9n, newOwners: [TEAM] } }) as never, SAFE)
    if (both.kind !== 'safe') throw new Error(both.kind)
    expect(both.requests.map((q) => [q.module, q.executeAfter, q.newOwners])).toEqual([[LONG, 9n, [TEAM]], [RECOVERY_MODULE, 5n, [OTHER]]])
    expect(both.request).toEqual({ approvals: 1n, newThreshold: 1n, executeAfter: 9n, newOwners: [TEAM] })
    const off = await readGuardian(client([LONG], { [RECOVERY_MODULE]: { executeAfter: 5n } }) as never, SAFE)
    expect(off).toMatchObject({ module: LONG, request: null, requests: [{ module: RECOVERY_MODULE, executeAfter: 5n }] })
    const on2 = await readGuardian(client([RECOVERY_MODULE, LONG], { [RECOVERY_MODULE]: { executeAfter: 9n }, [LONG]: { executeAfter: 5n } }) as never, SAFE)
    expect(on2.kind === 'safe' && on2.requests.map((q) => q.module)).toEqual([LONG, RECOVERY_MODULE])
    // Asked about one module, it answers for that one.
    expect(await readGuardian(client([LONG], { [RECOVERY_MODULE]: { executeAfter: 5n } }) as never, SAFE, baseRegistry, LONG)).toMatchObject({ request: null, requests: [] })
  })

  test('a module that does not answer: never "no recovery", and never a reason to hide one that was seen', async () => {
    const none = await readGuardian(client([LONG], { [RECOVERY_MODULE]: 'fails' }) as never, SAFE)
    expect(none).toEqual({ kind: 'unread', error: expect.stringContaining('was not read on every recovery module'), modulesNotRead: [RECOVERY_MODULE] })
    // The one the account has on does not answer, in its request or in whether it is on: not read, with the request that was seen.
    const seen = { module: RECOVERY_MODULE, executeAfter: 5n }
    for (const own of [client([LONG], { [LONG]: 'fails', [RECOVERY_MODULE]: { executeAfter: 5n } }), client([LONG], { [RECOVERY_MODULE]: { executeAfter: 5n } }, undefined, LONG)])
      expect(await readGuardian(own as never, SAFE)).toMatchObject({ kind: 'unread', error: 'no answer', requests: [seen], modulesNotRead: [LONG] })
    // Read, and another one was not: the request stands, and the answer names the module it says nothing of.
    const beside = await readGuardian(client([LONG], { [RECOVERY_MODULE]: 'fails', [LONG]: { executeAfter: 9n } }) as never, SAFE)
    expect(beside).toMatchObject({ kind: 'safe', requests: [{ module: LONG, executeAfter: 9n }], modulesNotRead: [RECOVERY_MODULE] })
    expect(await readGuardian(client([LONG], { [RECOVERY_MODULE]: 'fails' }) as never, SAFE, baseRegistry, LONG)).toMatchObject({ kind: 'safe', module: LONG })
    // Every one answered: the answer names none.
    expect(await readGuardian(client([LONG], { [LONG]: { executeAfter: 9n } }) as never, SAFE)).not.toHaveProperty('modulesNotRead')
  })

  test('what the module holds does not answer: not read, and the requests seen on it and on another stay, in their order', async () => {
    for (const fn of ['getGuardians', 'threshold', 'nonce']) {
      const c = client([LONG], { [LONG]: { executeAfter: 9n }, [RECOVERY_MODULE]: { executeAfter: 5n } })
      const read = c.readContract
      c.readContract = async (a) => (a.functionName === fn && a.address === LONG ? Promise.reject(new Error('no answer')) : read(a))
      const r = await readGuardian(c as never, SAFE)
      expect(r).toMatchObject({ kind: 'unread', modulesNotRead: [LONG] })
      expect(r.kind === 'unread' && r.requests?.map((q) => q.module)).toEqual([LONG, RECOVERY_MODULE])
    }
  })

  test('a status that was not read says the requests that were seen, and which modules it says nothing of', () => {
    const q = (module: Address, executeAfter: bigint) => ({ module, executeAfter, approvals: 1n, newThreshold: 1n, newOwners: [OTHER] })
    const at = { state: 'not-read', chainId: 8453, safe: SAFE.toLowerCase() }
    expect(guardianStatusJson(8453, SAFE, { kind: 'unread', error: 'x' })).toEqual(at as never)
    const one = guardianStatusJson(8453, SAFE, { kind: 'unread', error: 'x', requests: [q(RECOVERY_MODULE, 5n)], modulesNotRead: [LONG] })
    expect(one).toEqual({ ...at, request: expect.objectContaining({ module: RECOVERY_MODULE.toLowerCase(), executeAfter: '5' }), modulesNotRead: [LONG.toLowerCase()] } as never)
    expect((guardianStatusJson(8453, SAFE, { kind: 'unread', error: 'x', requests: [q(LONG, 9n), q(RECOVERY_MODULE, 5n)] }) as { requests?: unknown[] }).requests).toHaveLength(2)
    expect(guardianStatusJson(8453, SAFE, on(LONG, [FILE], { requests: [q(LONG, 9n)], modulesNotRead: [RECOVERY_MODULE] }))).toMatchObject({ state: 'deployed', request: { executeAfter: '9' }, modulesNotRead: [RECOVERY_MODULE.toLowerCase()] })
    expect(guardianStatusJson(8453, SAFE, on(LONG, [FILE]))).not.toHaveProperty('modulesNotRead')
  })

  test('it never throws: a module that is no address, or a network with none, is not read', async () => {
    expect(await readGuardian(client([]), SAFE, baseRegistry, '0x12' as Address)).toMatchObject({ kind: 'unread' })
    expect(await readGuardian(client([]), SAFE, { ...baseRegistry, recoveryModules: [] })).toMatchObject({ kind: 'unread' })
  })

  test('a read of one module rests on the Safe and on that one: another that does not answer, in any of its calls, changes nothing', async () => {
    for (const [mine, other] of [[LONG, RECOVERY_MODULE], [RECOVERY_MODULE, LONG]] as const) {
      const node = client([LONG, RECOVERY_MODULE], { [mine]: { executeAfter: 9n }, [other]: 'fails' }, undefined, other)
      expect(await readGuardian(node as never, SAFE, baseRegistry, mine)).toMatchObject({ module: mine, recoveryModulesOn: [mine], moduleEnabled: true, requests: [{ module: mine, executeAfter: 9n }] })
      expect(node.asked.filter((a) => a[0] === other)).toEqual([])
      expect((await readGuardian(client([mine], {}, undefined, mine) as never, SAFE, baseRegistry, mine)).kind).toBe('unread')
    }
  })

  test('the status says the module and its wait in seconds, the module of the request, and all of them when several wait', () => {
    expect(guardianStatusJson(8453, SAFE, on(LONG, [FILE]), 14 * DAY)).toMatchObject({ module: LONG.toLowerCase(), waitSeconds: 14 * DAY, request: null })
    const q = (module: Address, executeAfter: bigint) => ({ module, executeAfter, approvals: 1n, newThreshold: 1n, newOwners: [OTHER] })
    const said = (module: Address, executeAfter: string) => ({ module: module.toLowerCase(), executeAfter, approvals: '1', newThreshold: '1', newOwners: [OTHER.toLowerCase()] })
    const one = guardianStatusJson(8453, SAFE, on(LONG, [FILE], { requests: [q(RECOVERY_MODULE, 5n)] }))
    expect(one).toMatchObject({ request: said(RECOVERY_MODULE, '5') })
    expect(one).not.toHaveProperty('requests')
    expect(guardianStatusJson(8453, SAFE, on(LONG, [FILE], { requests: [q(LONG, 9n), q(RECOVERY_MODULE, 5n)] }))).toMatchObject({ request: said(LONG, '9'), requests: [said(LONG, '9'), said(RECOVERY_MODULE, '5')] })
  })
})

describe('every action on the module the account has', () => {
  test('a request, its finalize, the cancel and the removal go to the 14-day module; the 7-day one refuses them', () => {
    const p = { chainId: 8453, safe: SAFE, newOwners: [OTHER], nonce: 2n, module: LONG }
    expect(recoveryHash(p)).not.toBe(recoveryHash({ ...p, module: RECOVERY_MODULE }))
    expect(recoveryRequestCall({ ...p, guardian: FILE, guardians: [FILE], signature: '0x01' }).to).toBe(LONG)
    expect(finalizeRecoveryCall(SAFE, LONG).to).toBe(LONG)
    const cancel = cancelRecoveryTx(5n, LONG)
    expect([isCancelRecoveryOnly(cancel, LONG), isCancelRecoveryOnly(cancel, RECOVERY_MODULE)]).toEqual([true, false])
    const revoke = revokeGuardianTx(SENTINEL, FILE, 0n, 5n, LONG)
    expect([isRevokeGuardianOnly(revoke, SENTINEL, FILE, 0n, LONG), isRevokeGuardianOnly(revoke, SENTINEL, FILE, 0n, RECOVERY_MODULE)]).toEqual([true, false])
  })

  test('neither deployment can be a guardian or a new owner', () => {
    for (const bad of [RECOVERY_MODULE, LONG]) {
      expect(() => guardianChangeCalls(SAFE, { module: LONG, enable: true, add: [bad] })).toThrow('cannot be the guardian')
      expect(() => recoveryRequestCall({ chainId: 8453, safe: SAFE, newOwners: [bad], nonce: 0n, module: LONG, guardian: FILE, guardians: [FILE], signature: '0x01' })).toThrow('cannot be a new owner')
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

  test('only to a longer wait: an account on the 14-day module keeps it where new set-ups use the 7-day one', () => {
    expect([longerModule(RECOVERY_MODULE, later), longerModule(LONG, later), longerModule(LONG), longerModule(RECOVERY_MODULE), longerModule(OTHER, later)]).toEqual([LONG, null, null, null, null])
    const shorter = read({ module: RECOVERY_MODULE, recoveryModulesOn: [LONG] })
    expect(plan(on(LONG, [FILE]), [FILE], shorter, baseRegistry).kind).toBe('present')
    expect(plan(on(LONG, [FILE]), [TEAM], shorter, baseRegistry)).toMatchObject({ kind: 'setup', enables: false, change: { module: LONG, enable: false, add: [TEAM] } })
    // Said by an operator, it is refused by whoever checks.
    const back: GuardianChange = { module: RECOVERY_MODULE, enable: true, add: [FILE], from: { module: LONG, prev: SENTINEL, guardians: [FILE] } }
    expect(guardianChangeProblem(back, { want: [FILE] }, baseRegistry)).toBe('it leaves a module for one that does not wait longer')
  })

  test('refused: a recovery waits, two recovery modules on, or the new module already holds something for this Safe', () => {
    const request = { approvals: 1n, newThreshold: 1n, executeAfter: 9n, newOwners: [OTHER] }
    const why = (s: ReturnType<typeof plan>) => (s.kind === 'blocked' ? s.reason : s.kind)
    expect(why(plan(on(RECOVERY_MODULE, [FILE], { request }), [TEAM]))).toBe('RECOVERY_PENDING')
    // On the other module too, on or off.
    expect(why(plan(on(RECOVERY_MODULE, [FILE], { requests: [{ ...request, module: LONG }] }), [TEAM]))).toBe('RECOVERY_PENDING')
    expect(why(plan(read({ guardianThreshold: 1n }), [TEAM]))).toBe('MODULE_STATE')
    expect(why(plan(on(RECOVERY_MODULE, [FILE]), [TEAM], { ...empty, guardianThreshold: 1n }))).toBe('MODULE_STATE')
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
  const p = { guardian: TEAM, guardians: change.add, enables: true, module: LONG, waitSeconds: 14 * DAY, from: change.from }
  const held = (module: Address, isOn: boolean, guardians: Address[] = [], over: Partial<ModuleHolds> = {}): ModuleHolds => ({ module, on: isOn, guardians, threshold: guardians.length ? 1n : 0n, waits: false, ...over })
  /** On the 7-day module with the file, and nothing on the other. */
  const seven = [held(RECOVERY_MODULE, true, [FILE]), held(LONG, false)]
  const asked = { want: [TEAM], holds: seven }
  const why = (c: GuardianChange, holds?: ModuleHolds[], want = [FILE]) => guardianSetupMismatch(guardianChangeTx(SAFE, c, 4n, { registry: later }), SAFE, { guardian: FILE, guardians: c.add, enables: c.enable, module: c.module, waitSeconds: c.module === LONG ? 14 * DAY : 7 * DAY, from: c.from }, { want, ...(holds ? { holds } : {}) }, later)

  test('exactly the change it says, with nobody but who was asked for and who was there', () => {
    expect(guardianSetupMismatch(tx, SAFE, p, asked, later)).toBeNull()
    expect(guardianSetupMismatch(tx, SAFE, p, { want: [TEAM] }, later)).toBeNull()
    expect(guardianSetupMismatch(tx, SAFE, p, { want: [TEAM, OTHER], holds: seven }, later)).toBe('it leaves out a guardian that was asked for')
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

  test('the wait it says is the one its module has', () => {
    for (const waitSeconds of [7 * DAY, 14 * DAY + 1, `${14 * DAY}`, undefined]) expect(guardianSetupMismatch(tx, SAFE, { ...p, waitSeconds }, asked, later)).toBe('the wait is not the one its module has')
    expect([preparedWaitMismatch({ module: LONG, waitSeconds: 14 * DAY }), preparedWaitMismatch({ waitSeconds: 7 * DAY }), preparedWaitMismatch({})]).toEqual([null, null, null])
    expect(preparedWaitMismatch({ waitSeconds: 14 * DAY })).toBe('the wait is not the one its module has')
    expect(preparedWaitMismatch({ module: OTHER, waitSeconds: 7 * DAY })).toBe('the module is not a recovery module of this network')
  })

  test('nobody is added because the account is said to have them: only who was asked for, and who the same transaction revokes on the module it leaves', () => {
    const nobody = 'it adds a guardian nobody asked for'
    // No module left: whatever is said of the ones the account has, and whether its module is on already or not.
    for (const enable of [true, false]) for (const has of [undefined, [], [OTHER], [FILE, OTHER]]) expect(why({ module: LONG, enable, add: [FILE, OTHER] }, has && [held(RECOVERY_MODULE, false), held(LONG, !enable, has)])).toBe(nobody)
    expect(why({ module: LONG, enable: false, add: [TEAM] }, [held(RECOVERY_MODULE, false), held(LONG, true, [FILE])], [FILE, TEAM])).toBeNull()
    const from = (guardians: Address[]) => ({ module: RECOVERY_MODULE, prev: SENTINEL, guardians })
    const with7 = (guardians: Address[]) => [held(RECOVERY_MODULE, true, guardians), held(LONG, false)]
    const notThem = 'it does not take along exactly the guardians the account has'
    // A move: one that is not revoked there is nobody's, and one that is said to be there is refused by whoever read the Safe.
    expect(why({ module: LONG, enable: true, add: [FILE, OTHER], from: from([FILE]) }, with7([FILE, OTHER]))).toBe(nobody)
    expect(why({ module: LONG, enable: true, add: [FILE, OTHER], from: from([OTHER]) }, with7([]))).toBe(notThem)
    expect(why({ module: LONG, enable: true, add: [FILE, OTHER], from: from([OTHER]) }, with7([OTHER]))).toBeNull()
    // Nor does it leave one behind without saying so.
    expect(why({ module: LONG, enable: true, add: [TEAM], from: from([]) }, with7([FILE]), [TEAM])).toBe(notThem)
  })

  test('it rests on what the modules hold, off ones too: nothing comes back with a module that is turned on', () => {
    const turnsOn: GuardianChange = { module: LONG, enable: true, add: [FILE] }
    const off7 = held(RECOVERY_MODULE, false)
    expect(why(turnsOn, [off7, held(LONG, false)])).toBeNull()
    const state = 'the module holds guardians or a threshold nobody asked for'
    // Kept while it was off, they would count again; so would another threshold.
    expect(why(turnsOn, [off7, held(LONG, false, [OTHER])])).toBe(state)
    expect(why(turnsOn, [off7, held(LONG, false, [], { threshold: 1n })])).toBe(state)
    expect(why({ ...turnsOn, enable: false }, [off7, held(LONG, true, [OTHER], { threshold: 2n })])).toBe(state)
    expect(why(turnsOn, [off7, held(LONG, true)])).toBe('the module it turns on is on already')
    expect(why({ ...turnsOn, enable: false }, [off7, held(LONG, false)])).toBe('the module it adds to is not on')
    // The other one stays on beside it, unless the change leaves it.
    expect(why(turnsOn, seven)).toBe('the account has another recovery module on')
    expect(why({ ...change, add: [FILE] }, [held(RECOVERY_MODULE, false, [FILE]), held(LONG, false)])).toBe('the module it leaves is not on')
    expect(why({ ...change, add: [FILE] }, [held(RECOVERY_MODULE, true, [FILE], { threshold: 2n }), held(LONG, false)])).toBe('the module it leaves has another threshold')
    expect(why(turnsOn, [off7])).toBe('what the module holds was not read')
    expect(why({ ...change, add: [FILE] }, [held(LONG, false)])).toBe('what the module holds was not read')
  })

  test('nothing changes under a recovery that waits, on whichever module', () => {
    for (const on7 of [true, false]) expect(why({ module: LONG, enable: true, add: [FILE] }, [held(RECOVERY_MODULE, on7, [], { waits: true }), held(LONG, false)])).toBe('a recovery waits on the account')
    expect(why({ module: LONG, enable: true, add: [FILE] }, [held(RECOVERY_MODULE, false), held(LONG, false, [], { waits: true })])).toBe('a recovery waits on the account')
  })

  test('an older operator names no module, no wait and no list: the 7-day module and the one guardian', () => {
    const old = guardianChangeTx(SAFE, { module: RECOVERY_MODULE, enable: true, add: [FILE] }, 4n)
    const none = [held(RECOVERY_MODULE, false), held(LONG, false)]
    expect(guardianSetupMismatch(old, SAFE, { guardian: FILE, enables: true }, { want: [FILE], holds: none })).toBeNull()
    expect(guardianSetupMismatch(old, SAFE, { guardian: FILE }, { want: [FILE], holds: none })).toBeNull()
    expect([preparedModule(undefined), preparedModule(LONG.toLowerCase()), preparedModule(OTHER), preparedModule(null), preparedModule(toHex(1))]).toEqual([RECOVERY_MODULE, LONG, null, null, null])
  })
})

describe('two guardians, either alone', () => {
  test('two ways to recover, and losing one leaves the other', () => {
    expect(guardianMethods(on(LONG, [FILE, TEAM]))).toEqual({ signing: 1, recovery: 2, ok: true })
    expect(guardianMethods(on(LONG, [FILE, TEAM], { guardianThreshold: 2n }))).toMatchObject({ recovery: 1 })
  })
})
