import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { describe, expect, test } from 'bun:test'
import { decodeFunctionData, getAddress, zeroAddress, type Hex } from 'viem'
import type { Address, MigrateV4Input } from '@mamoru/domain'
import { baseRegistry, ethereumRegistry, multiSendCallOnlyAbi, safeAbi } from '@mamoru/registry'
import { buildMigrateV4 } from '../one-auth/index.ts'
import { pinTestA1 } from '../one-auth/pin-fixture.ts'
import { GuardianError, guardianFollow, guardianFollowCalls, guardiansHeld, RECOVERY_MODULE, sameFollow, socialRecoveryModuleAbi, type GuardianFollow, type GuardiansHeld, type SafeKnown } from './index.ts'

// otto/mamoru#613 (spec 018 RC-13): the account's Safe on Ethereum starts with the guardians its home has, or not at all.

const LONG: Address = '0x9BacD92F4687Db306D7ded5d4513a51EA05df25b'
const SENTINEL: Address = '0x0000000000000000000000000000000000000001'
const at = (b: string) => getAddress(`0x5a7e${b.repeat(18)}`) as Address
const [SAFE, FILE, NEW, TEAM, OTHER] = ['01', '02', '03', '04', '05'].map(at) as [Address, Address, Address, Address, Address]

type Now = GuardiansHeld
const holds = (guardians: Address[], over: Partial<Now> = {}): Now => ({ module: RECOVERY_MODULE, moduleEnabled: true, recoveryModulesOn: [RECOVERY_MODULE], guardians, guardianThreshold: guardians.length ? 1n : 0n, requests: [], ...over })
const bare = holds([], { moduleEnabled: false, recoveryModulesOn: [] })
/** `now` null: that Safe is not made yet. */
const follow = (now: Now | null, home: Address[], created: Address | null = null) => guardianFollow(now ?? 'not-made', home.length ? holds(home) : bare, created, ethereumRegistry)
/** What it answers, or why it does not. */
const told = <T>(f: () => T): T | string => {
  try {
    return f()
  } catch (e) {
    return (e as Error).message
  }
}
const sorted = (...a: Address[]) => [...a].sort()

describe('what a Safe needs to hold the guardians of its home', () => {
  test('nothing when it has them, in any order; nothing when neither has any', () => {
    expect(follow(holds([FILE]), [FILE])).toBeNull()
    expect(follow(holds([TEAM, FILE]), [FILE, TEAM])).toBeNull()
    expect([follow(bare, []), follow(null, [])]).toEqual([null, null])
    // Not there yet: its set-up is the account's own, with the file the account was created with.
    expect(told(() => follow(null, [FILE], FILE))).toBeNull()
  })

  test('what is missing is added, and the module goes on with it', () => {
    expect(follow(bare, [FILE])).toEqual({ module: RECOVERY_MODULE, enable: true, drop: [], add: [FILE] })
    // In one order, whichever way its home lists them.
    for (const home of [[FILE, TEAM], [TEAM, FILE]]) expect(follow(null, home)).toEqual({ module: RECOVERY_MODULE, enable: true, drop: [], add: sorted(FILE, TEAM) })
    expect(follow(holds([FILE]), [FILE, TEAM])).toEqual({ module: RECOVERY_MODULE, enable: false, drop: [], add: [TEAM] })
    // On the module that is on there, whichever of them it is.
    expect(follow(holds([FILE], { module: LONG, recoveryModulesOn: [LONG] }), [FILE, TEAM])).toEqual({ module: LONG, enable: false, drop: [], add: [TEAM] })
  })

  test('the file the account was created with leaves when its home has another, or none', () => {
    expect(follow(null, [NEW], FILE)).toEqual({ module: RECOVERY_MODULE, enable: false, drop: [{ prev: SENTINEL, guardian: FILE, threshold: 1 }], add: [NEW] })
    expect(follow(holds([TEAM, FILE]), [TEAM], FILE)).toEqual({ module: RECOVERY_MODULE, enable: false, drop: [{ prev: TEAM, guardian: FILE, threshold: 1 }], add: [] })
    expect(follow(null, [], FILE)).toEqual({ module: RECOVERY_MODULE, enable: false, drop: [{ prev: SENTINEL, guardian: FILE, threshold: 0 }], add: [] })
  })

  test('a home that is not made has the file of the creation, or none: both start the same', () => {
    expect([guardianFollow('not-made', 'not-made', FILE, ethereumRegistry), guardianFollow('not-made', 'not-made', null, ethereumRegistry)]).toEqual([null, null])
    expect(guardianFollow(holds([FILE]), 'not-made', FILE, ethereumRegistry)).toBeNull()
  })

  // RC-14: that Safe was made with it, so it was taken off there. It may have signed a recovery that waits for it to be a guardian again.
  test('a Safe that is there without the file of the creation does not get it back, whether or not the home has it', () => {
    const why = "The file of the account's creation was taken off that Safe."
    for (const home of ['not-made', holds([FILE]), holds([TEAM, FILE])] as SafeKnown[])
      for (const now of [bare, holds([]), ...(home === 'not-made' ? [] : [holds([TEAM])])]) expect(() => guardianFollow(now, home, FILE, ethereumRegistry)).toThrow(why)
    // Another one goes on it, and so does the same one on a Safe that was made without it.
    expect([told(() => follow(bare, [NEW], FILE)?.add), told(() => follow(bare, [FILE], NEW)?.add)]).toEqual([[NEW], [FILE]])
  })

  test('one that nobody can say what it holds is no Safe without guardians, and none that is not made', () => {
    for (const other of ['not-made', bare, holds([FILE])] as SafeKnown[])
      for (const [now, home] of [['not-read', other], [other, 'not-read']] as const) {
        const e = (() => {
          try {
            return guardianFollow(now, home, FILE, ethereumRegistry)
          } catch (x) {
            return x
          }
        })()
        expect([now, home, e instanceof GuardianError && e.code]).toEqual([now, home, 'NOT_READ'])
      }
  })

  test('a guardian its home does not have stops it, and is not dropped', () => {
    expect(() => follow(holds([OTHER]), [FILE])).toThrow('its home does not have')
    expect(() => follow(holds([OTHER, FILE]), [FILE], NEW)).toThrow('its home does not have')
  })

  // The guardians are the right ones in every case: only what is around them says the Safe is not ready.
  test.each([
    ['a recovery waits on it', holds([FILE], { requests: [{ module: RECOVERY_MODULE, approvals: 1n, newThreshold: 1n, executeAfter: 9n, newOwners: [OTHER] }] }), 'A recovery waits'],
    ['the module is off and kept its list', holds([FILE], { moduleEnabled: false, recoveryModulesOn: [] }), 'not as Mamoru leaves it'],
    ['two modules are on', holds([FILE], { recoveryModulesOn: [RECOVERY_MODULE, LONG] }), 'not as Mamoru leaves it'],
    ['it asks for two of them', holds([FILE, TEAM], { guardianThreshold: 2n }), 'not as Mamoru leaves it'],
  ] as const)('null is only for a Safe that is as it should be: %s', (_, now, why) => {
    expect(() => follow(now, [...now.guardians])).toThrow(why)
    expect(() => follow(now, [...now.guardians, NEW])).toThrow(why)
    // Nor is a home that is not a measure of anything.
    expect(() => guardianFollow(holds([...now.guardians]), now, null, ethereumRegistry)).toThrow(why)
    expect(() => guardianFollow('not-made', now, null, ethereumRegistry)).toThrow("the account's Safe on Base")
  })
})

describe('the calls of it', () => {
  const run = (f: GuardianFollow, start: Address[]) => {
    // The module's list: a new one goes first, and one leaves by the one before it.
    let list = [...start]
    let threshold = start.length ? 1n : 0n
    for (const c of guardianFollowCalls(SAFE, f, ethereumRegistry)) {
      if (getAddress(c.to) === SAFE) {
        expect(decodeFunctionData({ abi: safeAbi, data: c.data }).functionName).toBe('enableModule')
        continue
      }
      expect(getAddress(c.to)).toBe(f.module)
      const { functionName, args } = decodeFunctionData({ abi: socialRecoveryModuleAbi, data: c.data }) as { functionName: string; args: readonly [Address, Address & bigint, bigint] }
      if (functionName === 'addGuardianWithThreshold') [list, threshold] = [[args[0], ...list], args[1]]
      else {
        const i = list.indexOf(args[1])
        expect([functionName, i ? list[i - 1] : SENTINEL]).toEqual(['revokeGuardianWithThreshold', args[0]])
        ;[list, threshold] = [list.filter((g) => g !== args[1]), args[2]]
      }
    }
    return { list: new Set(list), threshold }
  }

  test("they leave the home's guardians, each enough alone", () => {
    for (const [now, home, created] of [[null, [NEW], FILE], [null, [NEW, TEAM], FILE], [holds([FILE, TEAM]), [TEAM, NEW], FILE], [holds([TEAM, FILE]), [TEAM, NEW], FILE], [bare, [FILE, TEAM], null], [null, [], FILE]] as [Now | null, Address[], Address | null][]) {
      const start = now?.guardians ?? (created ? [created] : [])
      expect(run(follow(now, home, created)!, start)).toEqual({ list: new Set(home), threshold: home.length ? 1n : 0n })
    }
  })

  test('taking the file away while another guardian stays keeps the threshold at 1', () => {
    for (const list of [[TEAM, FILE], [FILE, TEAM]] as [Address, Address][]) expect(run(follow(holds(list), [TEAM], FILE)!, list)).toEqual({ list: new Set([TEAM]), threshold: 1n })
  })

  test('nothing that is not one of those changes is built', () => {
    const f = { module: RECOVERY_MODULE, enable: false, drop: [], add: [FILE] } as GuardianFollow
    const drop = { prev: SENTINEL, guardian: TEAM, threshold: 1 as const }
    const why = (bad: GuardianFollow) => {
      try {
        return `built: ${guardianFollowCalls(SAFE, bad, ethereumRegistry).length} calls`
      } catch (e) {
        return (e as Error).message
      }
    }
    const [other, follows] = ['The module is not a recovery module of this network.', 'Not a change that follows']
    const wrong: [string, GuardianFollow, string][] = [
      ['any module', { ...f, module: OTHER }, other],
      ['nothing', { ...f, add: [] }, follows],
      ['two that leave', { ...f, drop: [drop, { ...drop, guardian: OTHER }] }, follows],
      ['a module that goes on with one on it', { ...f, enable: true, drop: [drop] }, follows],
      ['a module of before goes on', { ...f, module: LONG, enable: true }, follows],
      ['it leaves and stays', { ...f, drop: [{ ...drop, guardian: FILE }] }, 'A guardian cannot leave and stay.'],
      ['none is enough with one there', { ...f, drop: [{ ...drop, threshold: 0 }] }, 'Not a threshold Mamoru sets.'],
      ['two are asked for', { ...f, add: [], drop: [{ ...drop, threshold: 2 as 1 }] }, 'Not a threshold Mamoru sets.'],
    ]
    for (const [name, bad, said] of wrong) expect([name, why(bad)]).toEqual([name, expect.stringContaining(said)])
    // Nor for a guardian that is a signer of that Safe.
    expect(guardianFollowCalls(SAFE, f, ethereumRegistry, [OTHER])).toHaveLength(1)
    expect(() => guardianFollowCalls(SAFE, f, ethereumRegistry, [OTHER, FILE])).toThrow('cannot be the guardian')
  })
})

describe("what whoever checks an operator's answer asks of it", () => {
  const f = follow(null, [NEW, TEAM], FILE)!
  test('the same change and no other: every part of it counts, and so does having none', () => {
    expect([sameFollow(f, { ...f, add: f.add.map((g) => g.toLowerCase() as Address) }), sameFollow(null, undefined), sameFollow(undefined, null)]).toEqual([true, true, true])
    const other: (GuardianFollow | null | undefined)[] = [null, undefined, { ...f, module: LONG }, { ...f, enable: true }, { ...f, drop: [] }, { ...f, drop: [{ ...f.drop[0]!, prev: TEAM }] }, { ...f, drop: [{ ...f.drop[0]!, guardian: OTHER }] }, { ...f, drop: [{ ...f.drop[0]!, threshold: 0 }] }, { ...f, add: [f.add[0]!] }, { ...f, add: [...f.add, OTHER] }, { ...f, add: [...f.add].reverse() }]
    for (const o of other) expect([o, sameFollow(o, f), sameFollow(f, o)]).toEqual([o, false, false])
  })

  test('from what each module holds: the one that is on, or the one a set-up would turn on', () => {
    const none = { on: false, guardians: [], threshold: 0n, waits: false }
    const mine = { ...none, module: RECOVERY_MODULE, on: true, guardians: [FILE], threshold: 1n }
    const long = { ...none, module: LONG }
    expect(guardiansHeld([long, mine] as never, ethereumRegistry)).toEqual({ module: RECOVERY_MODULE, moduleEnabled: true, recoveryModulesOn: [RECOVERY_MODULE], guardians: [FILE], guardianThreshold: 1n, requests: [] })
    // One that is on is told whichever it is, and a request on one that is off too.
    expect(guardiansHeld([{ ...long, on: true }, { ...mine, on: false, waits: true }] as never, ethereumRegistry)).toMatchObject({ module: LONG, moduleEnabled: true, guardians: [], requests: [{ module: RECOVERY_MODULE }] })
    expect(guardiansHeld([long, { ...mine, on: false }] as never, ethereumRegistry)).toMatchObject({ module: RECOVERY_MODULE, moduleEnabled: false, guardians: [FILE] })
    expect(() => guardiansHeld([long] as never, ethereumRegistry)).toThrow('not read')
  })
})

describe('in the transaction that sets the Safe on Ethereum up', () => {
  const ZERO = zeroAddress
  const input: MigrateV4Input = { chainId: 1, safe: SAFE, safeNonce: '0', step: 1, capUsdc: '1000000000', sessionKey: at('0e'), generation: '1', admit: [], oldPermissionIds: [], removeIds: [], noncesBefore: [], home: SAFE, homeDomain: 6 } as unknown as MigrateV4Input
  const built = (i: MigrateV4Input, registry = ethereumRegistry) => {
    const unpin = pinTestA1(registry)
    try {
      return buildMigrateV4(i, registry)
    } finally {
      unpin()
    }
  }
  test('they go after the owners, and change what the passkey signs', () => {
    const f = follow(null, [FILE])!
    const [without, withThem] = [built(input), built({ ...input, addOwners: [OTHER], guardians: f })]
    expect(withThem.safeTxHash).not.toBe(without.safeTxHash)
    const to = withThem.calls.map((c) => `${getAddress(c.to)} ${c.data}` as const)
    const [first, ...rest] = guardianFollowCalls(SAFE, f, ethereumRegistry).map((c) => `${getAddress(c.to)} ${c.data}` as const)
    const i = to.indexOf(first!)
    expect(to.slice(i, i + 1 + rest.length)).toEqual([first!, ...rest])
    expect(decodeFunctionData({ abi: safeAbi, data: withThem.calls[i - 1]!.data }).functionName).toBe('addOwnerWithThreshold')
    // All of it is in the one MultiSend that is signed.
    expect((decodeFunctionData({ abi: multiSendCallOnlyAbi, data: withThem.safeTx.data as Hex }).args[0] as string).toLowerCase()).toContain(FILE.slice(2).toLowerCase())
  })
  test('none of the signers it adds is one of them', () => {
    expect(() => built({ ...input, addOwners: [OTHER, FILE], guardians: follow(null, [FILE])! })).toThrow('cannot be the guardian')
  })
  test('on no other Safe: not the home, not a Safe with another address', () => {
    const f = follow(null, [FILE])!
    expect(() => built({ ...input, chainId: 8453, step: 0, home: ZERO, homeDomain: 0, remote: null, guardians: f } as MigrateV4Input, baseRegistry)).toThrow('only on the Ethereum sibling')
    expect(() => built({ ...input, home: OTHER, guardians: f })).toThrow('only on the Ethereum sibling')
  })
})

// one-auth runs the calls of a follow, and is itself behind backup-owner and live. With a cycle, what is imported first decides
// whether a constant is there yet: an operator or a test that starts from another file does not load.
test('no file of the account is imported by one it imports', () => {
  const root = new URL('../', import.meta.url).pathname
  const imports = (file: string) => [...readFileSync(file, 'utf8').matchAll(/^(?:import|export) (?!type )[^;]*? from '(\.[^']+)'/gm)].map((m) => join(dirname(file), m[1]!))
  const open: string[] = []
  const done = new Set<string>()
  const walk = (file: string) => {
    if (open.includes(file)) throw new Error(`a cycle: ${[...open.slice(open.indexOf(file)), file].map((f) => f.slice(root.length)).join(' > ')}`)
    if (done.has(file) || !file.startsWith(root)) return
    open.push(file)
    imports(file).forEach(walk)
    open.pop()
    done.add(file)
  }
  for (const f of new Bun.Glob('*/*.ts').scanSync(root)) if (!f.endsWith('.test.ts')) walk(join(root, f))
  expect([...done].map((f) => f.slice(root.length))).toContain('one-auth/index.ts')
})
