import { describe, expect, test } from 'bun:test'
import { getAddress, zeroAddress } from 'viem'
import type { Address } from '@mamoru/domain'
import { address, baseRegistry } from '@mamoru/registry'
import { accountGuardians, accountSafe, noWayBackThere, type AccountSafeInput, type AccountSafeJson, type SafeChainId, type SafeRole } from './every-safe.ts'
import { RECOVERY_MODULE, type GuardianRead } from './index.ts'

// otto/mamoru#613 (spec 018 RC-10 to RC-15): what each Safe holds, and what that makes of the account.

const at = (b: string) => getAddress(`0x5a7e${b.repeat(18)}`) as Address
const [SAFE, FILE, TEAM, STRANGER] = [at('01'), at('f1'), at('7e'), at('99')]
const PASSKEY = address('SafeWebAuthnSharedSigner', baseRegistry)

type SafeState = Extract<GuardianRead, { kind: 'safe' }>
const holding = (guardians: Address[], over: Partial<SafeState> = {}): SafeState => ({ kind: 'safe', owners: [PASSKEY], threshold: 1n, nonce: 3n, guard: zeroAddress, modules: guardians.length ? [RECOVERY_MODULE] : [], module: RECOVERY_MODULE, moduleEnabled: guardians.length > 0, recoveryModulesOn: guardians.length ? [RECOVERY_MODULE] : [], guardians, guardianThreshold: guardians.length ? 1n : 0n, recoveryNonce: 0n, request: null, requests: [], ...over }) as SafeState
const ID: Record<SafeRole, SafeChainId> = { home: 8453, sibling: 1, remote: 143, 'v4-remote': 143 }
const one = (role: SafeRole, read: GuardianRead, over: Partial<AccountSafeInput> = {}): AccountSafeJson => accountSafe({ chainId: ID[role], safe: SAFE, role, known: true, read, waitSeconds: 604_800, names: { file: FILE, team: null }, passkeys: true, ...over })
const all = (safes: AccountSafeJson[], over: Partial<Parameters<typeof accountGuardians>[1]> = {}) => accountGuardians(safes, { file: FILE, team: null, teamOffered: false, teamKeys: null, teamCounts: false, createdWith: null, removing: null, waitSeconds: 604_800, ...over })

describe('a way back into another Safe', () => {
  test("which of the home's are the team's is asked each time: one that is known to be only later is no second key", () => {
    const known: Address[] = []
    const none = noWayBackThere([FILE, TEAM], (g) => known.includes(g))
    expect([none(FILE), none(TEAM), none(FILE, FILE), none(STRANGER, STRANGER)]).toEqual([true, true, false, true])
    known.push(TEAM)
    expect([none(FILE), none(TEAM), none(FILE, FILE), none(STRANGER, STRANGER)]).toEqual([false, false, false, true])
  })
})

describe('one Safe', () => {
  test('it holds the file only with the module on, the file there, threshold 1 and nobody else (RC-10, RC-12)', () => {
    expect(one('home', holding([FILE]))).toMatchObject({ state: 'deployed', holdsFile: true, module: RECOVERY_MODULE, waitSeconds: 604_800, guardians: [{ address: FILE, kind: 'file' }], blocked: null })
    expect(one('home', holding([]))).toMatchObject({ holdsFile: false, module: null, waitSeconds: null, blocked: null })
    const no: [string, SafeState, string][] = [
      ['threshold 2', holding([FILE], { guardianThreshold: 2n }), 'MODULE_STATE'],
      ['the module off', holding([FILE], { moduleEnabled: false, modules: [], recoveryModulesOn: [] }), 'MODULE_STATE'],
      ['a second guardian', holding([FILE, STRANGER]), 'OTHER_GUARDIANS'],
      ['another guardian', holding([STRANGER]), 'OTHER_GUARDIANS'],
      ['the file is an owner too', holding([FILE], { owners: [PASSKEY, FILE] }), 'GUARDIAN_IS_OWNER'],
    ]
    for (const [name, read, code] of no) expect([name, one('sibling', read).holdsFile, one('sibling', read).blocked?.code]).toEqual([name, false, code])
    expect(one('sibling', holding([FILE, STRANGER])).guardians.map((g) => g.kind)).toEqual(['file', 'other'])
  })

  test("the team's Safe beside the file is no stranger, and each one counts by itself", () => {
    const names = { file: FILE, team: TEAM }
    expect(one('home', holding([FILE, TEAM]), { names })).toMatchObject({ holdsFile: true, holdsTeam: true, blocked: null })
    expect(one('home', holding([FILE]), { names })).toMatchObject({ holdsFile: true, holdsTeam: false, blocked: null })
    // The same guardian on an environment that names no team is somebody Mamoru does not know.
    expect(one('home', holding([FILE, TEAM]))).toMatchObject({ holdsFile: false, blocked: { code: 'OTHER_GUARDIANS' } })
  })

  test('what stops a set-up is said while there is something to set up; what puts a recovery at risk, always', () => {
    expect(one('sibling', holding([], { threshold: 2n })).blocked?.code).toBe('THRESHOLD_NOT_ONE')
    expect(one('sibling', holding([FILE], { threshold: 2n })).blocked).toBeNull()
    expect(one('sibling', holding([]), { fileLeft: true }).blocked?.code).toBe('FILE_USED')
    expect(one('sibling', holding([FILE]), { fileLeft: true }).blocked).toBeNull()
    expect(one('sibling', holding([STRANGER]), { fileLeft: true }).blocked?.code).toBe('OTHER_GUARDIANS')
    const requests = [{ module: RECOVERY_MODULE, newOwners: [STRANGER], newThreshold: 1n, executeAfter: 1_800_000_000n, approvals: 1n }]
    const said = { module: RECOVERY_MODULE, newOwners: [STRANGER], newThreshold: '1', executeAfter: '1800000000' }
    expect(one('home', holding([FILE], { requests }))).toMatchObject({ holdsFile: true, blocked: { code: 'RECOVERY_PENDING' }, request: said })
    // Also with the module off, and where the rest of the Safe could not be read.
    expect(one('home', holding([], { requests })).request).toEqual(said)
    expect(one('home', { kind: 'unread', error: 'x', requests })).toMatchObject({ state: 'not-read', request: said })
  })

  test('not read and not deployed are their own states, never "holds nothing"', () => {
    expect(one('remote', { kind: 'unread', error: 'HTTP 429' })).toMatchObject({ state: 'not-read', holdsFile: false, blocked: { code: 'NOT_READ' } })
    expect(one('remote', { kind: 'none' })).toMatchObject({ state: 'not-deployed', blocked: { code: 'NOT_CREATED' } })
    expect(one('v4-remote', { kind: 'none' }, { signed: true })).toMatchObject({ state: 'not-deployed', signed: true, blocked: null })
  })

  test('it says that one of its recovery modules did not answer, and nothing where all of them did', () => {
    expect(one('sibling', holding([], { modulesNotRead: [STRANGER] })).partly).toBe(true)
    for (const r of [holding([FILE]), holding([FILE], { modulesNotRead: [] })]) expect(one('sibling', r)).not.toHaveProperty('partly')
  })

  test('whether a recovery can end there is every reason together, whichever is the one that is told', () => {
    const strange = { modules: [RECOVERY_MODULE, at('77')] }
    const requests = [{ module: RECOVERY_MODULE, newOwners: [STRANGER], newThreshold: 1n, executeAfter: 1n, approvals: 1n }]
    const unread = { kind: 'unread', error: 'x' } as const
    const cases: [string, GuardianRead, Partial<AccountSafeInput>, boolean | null, string | undefined][] = [
      ['all well', holding([FILE]), {}, true, undefined],
      ['no passkey can sign there', holding([FILE]), { passkeys: false }, false, 'NO_PASSKEY_SIGNER'],
      ['the same, and another guardian', holding([STRANGER]), { passkeys: false }, false, 'NO_PASSKEY_SIGNER'],
      ['the same, not created', { kind: 'none' }, { passkeys: false }, false, 'NO_PASSKEY_SIGNER'],
      ['the same, not read', unread, { passkeys: false }, false, 'NO_PASSKEY_SIGNER'],
      ['the factory not read', holding([FILE]), { passkeys: null }, null, 'NOT_READ'],
      ['the factory not read, and another guardian', holding([STRANGER]), { passkeys: null }, null, 'OTHER_GUARDIANS'],
      ['the factory not read, not created', { kind: 'none' }, { passkeys: null }, null, 'NOT_READ'],
      ['the Safe not read', unread, {}, null, 'NOT_READ'],
      ['a module nobody knows', holding([FILE], strange), {}, false, 'UNKNOWN_MODULE'],
      ['the same, behind another reason', holding([FILE], { ...strange, requests }), {}, false, 'RECOVERY_PENDING'],
      ['the same, the factory not read', holding([FILE], strange), { passkeys: null }, false, 'UNKNOWN_MODULE'],
      ['a recovery waits', holding([FILE], { requests }), {}, true, 'RECOVERY_PENDING'],
    ]
    for (const [name, read, over, ends, blocked] of cases) {
      const s = one('sibling', read, over)
      expect([name, s.ends, s.blocked?.code]).toEqual([name, ends, blocked])
      expect([name, all([one('home', holding([FILE])), s]).file]).toEqual([name, { address: FILE, on: s.holdsFile && ends !== false ? 2 : 1, state: s.holdsFile && ends ? 'set' : 'partial', removing: null }])
    }
  })
})

describe('the account', () => {
  const none = holding([])
  test('RCS-20, RCS-21: it counts when every Safe holds it, and says how many approvals are left', () => {
    expect(all([one('home', none), one('sibling', none), one('remote', none)])).toMatchObject({ of: 3, file: { address: null, on: 0, state: 'none' }, prompts: { file: 3 } })
    expect(all([one('home', holding([FILE])), one('sibling', none), one('remote', none)])).toMatchObject({ file: { address: FILE, on: 1, state: 'partial' }, prompts: { file: 2 } })
    expect(all([one('home', holding([FILE])), one('sibling', holding([FILE])), one('remote', holding([FILE]))])).toMatchObject({ file: { on: 3, state: 'set' }, prompts: { file: 0 } })
  })

  test('RCS-22: another guardian on one Safe keeps the account from counting and asks for no approval there', () => {
    const a = all([one('home', holding([FILE])), one('sibling', holding([STRANGER]))])
    expect(a).toMatchObject({ of: 2, file: { on: 1, state: 'partial' }, prompts: { file: 0 } })
    expect(a.safes[1]!.guardians).toEqual([{ address: STRANGER, kind: 'other' }])
  })

  test('a Safe that could not be read is never taken for done, nor for empty', () => {
    const unread = one('remote', { kind: 'unread', error: 'x' })
    expect(all([one('home', holding([FILE])), unread]).file.state).toBe('partial')
    expect(all([one('home', none), unread]).file.state).toBe('partial')
  })

  test('a Safe somebody else created is listed and does not count; one where a recovery cannot end does not let the account count', () => {
    const others = one('sibling', holding([]), { known: false })
    expect(all([one('home', holding([FILE])), others])).toMatchObject({ of: 1, file: { on: 1, state: 'set' }, prompts: { file: 0 }, safes: [{ role: 'home' }, { role: 'sibling', known: false }] })
    const monad = all([one('home', holding([FILE])), one('remote', holding([FILE]), { passkeys: false })])
    expect(monad).toMatchObject({ file: { on: 1, state: 'partial' } })
    expect(monad.uncovered).toContainEqual({ chainId: 143, network: 'Monad', reason: 'no-passkey-signer' })
  })

  test('RCS-24: a file taken off the home is not gone while another Safe holds it, or cannot be read', () => {
    const names = { file: FILE, team: null }
    expect(all([one('home', none), one('remote', holding([FILE]), { names })], { removing: FILE }).file).toEqual({ address: FILE, on: 1, state: 'partial', removing: FILE })
    expect(all([one('home', none), one('remote', none)]).file).toEqual({ address: null, on: 0, state: 'none', removing: null })
  })

  test('RCS-25: the networks it does not cover are named; Ethereum is covered only by a file the account was created with', () => {
    const home = [one('home', holding([FILE]))]
    expect(all(home).uncovered).toEqual([{ chainId: 1, network: 'Ethereum', reason: 'no-safe' }, { chainId: 143, network: 'Monad', reason: 'no-safe' }])
    expect(all(home, { createdWith: FILE }).uncovered.map((u) => u.chainId)).toEqual([143])
    expect(all(home, { createdWith: STRANGER }).uncovered.map((u) => u.chainId)).toEqual([1, 143])
    // Where somebody else has created it the account's own set-up can never run.
    expect(all([...home, one('sibling', holding([]), { known: false })], { createdWith: FILE }).uncovered.map((u) => u.chainId)).toEqual([1, 143])
  })

  test('the file and the team in the same approvals: one per Safe that lacks either', () => {
    const names = { file: FILE, team: TEAM }
    const a = all([one('home', holding([FILE]), { names }), one('sibling', holding([]), { names })], { team: TEAM, teamOffered: true, teamKeys: 2, teamCounts: true })
    expect(a.prompts).toEqual({ file: 1, team: 2, both: 2 })
    expect(a.team).toEqual({ offered: true, address: TEAM, on: 0, state: 'none', keys: 2, counts: false })
  })

  test("the team's Safe on every Safe is a way back only while it counts, and how many people it takes is said", () => {
    const names = { file: FILE, team: TEAM }
    const on = [one('home', holding([FILE, TEAM]), { names }), one('sibling', holding([FILE, TEAM]), { names })]
    const said = (teamKeys: 1 | 2, teamCounts: boolean) => all(on, { team: TEAM, teamKeys, teamCounts }).team
    expect(said(2, true)).toEqual({ offered: false, address: TEAM, on: 2, state: 'set', keys: 2, counts: true })
    expect(said(1, false)).toEqual({ offered: false, address: TEAM, on: 2, state: 'set', keys: 1, counts: false })
    // Created with two, and on without counting: one is enough as far as anybody knows.
    expect(said(2, false)).toMatchObject({ keys: 1, counts: false })
    // None on and none offered: nothing is named.
    expect(all([one('home', none)], { team: TEAM, teamKeys: 2, teamCounts: true }).team).toEqual({ offered: false, address: null, on: 0, state: 'none', keys: null, counts: false })
  })

  test('home first, whatever order the Safes were read in', () => {
    expect(all([one('v4-remote', none), one('remote', none), one('sibling', none), one('home', none)]).safes.map((s) => s.role)).toEqual(['home', 'sibling', 'remote', 'v4-remote'])
  })
})
