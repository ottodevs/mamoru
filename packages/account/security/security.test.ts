import { describe, expect, test } from 'bun:test'
import { getAddress } from 'viem'
import type { GuardianStatusJson } from '../guardian/index.ts'
import { accountSecurity, guardiansThatCount, levelWith, opensWithout, removalVerdict, securityNotice, signersOf, unknownGuardians, waitingUnread, type SecurityStatus } from './index.ts'

// otto/mamoru#493: the account's security level, from the guardian status read from chain and the kit flag only.
const SIGNER = '0x94a4f6affbd8975951142c3999aeab7ecee555c2'
const WALLET = '0x70997970c51812dc3a010c7d01b50e0d17dc79c8'
const FILE = '0x3c44cdddb6a900fa2b585dd299e03d12fa4293bc'

type Deployed = Extract<GuardianStatusJson, { state: 'deployed' }>
function status(over: Partial<Deployed> = {}): Deployed {
  const owners = over.owners ?? [SIGNER]
  const guardians = over.guardians ?? []
  const moduleEnabled = over.moduleEnabled ?? guardians.length > 0
  const second = owners.length >= 2
  const file = moduleEnabled && guardians.length > 0
  return {
    state: 'deployed',
    chainId: 8453,
    safe: '0x5262a1b0c0ffee00000000000000000000025ed0',
    owners,
    threshold: '1',
    nonce: '4',
    moduleEnabled,
    guardians,
    guardianThreshold: guardians.length ? '1' : '0',
    recoveryNonce: '0',
    request: null,
    methods: { signing: owners.length, recovery: file ? 1 : 0, ok: second || file },
    guardiansIndependent: true,
    ...over,
  }
}

const level = (s: GuardianStatusJson, kit?: boolean) => {
  const r = accountSecurity(s, kit)
  if (!r.known) throw new Error('unknown')
  return r
}

describe('account security level', () => {
  test('L0: one signer and no recovery file breaks the rule, kit or not', () => {
    for (const kit of [false, true, undefined]) {
      const r = level(status(), kit)
      expect([r.level, r.reason, r.invariant]).toEqual([0, 'single-method', false])
    }
  })

  test('L1: a second signer, or the recovery file, meets the rule', () => {
    const wallet = level(status({ owners: [WALLET, SIGNER] }))
    expect([wallet.level, wallet.reason, wallet.invariant]).toEqual([1, 'no-recovery-file', true])
    const file = level(status({ guardians: [FILE] }))
    expect([file.level, file.reason, file.invariant]).toEqual([1, 'no-second-signer', true])
  })

  test('L2: a second signer and the recovery file, kit not saved', () => {
    const r = level(status({ owners: [WALLET, SIGNER], guardians: [FILE] }), false)
    expect([r.level, r.reason]).toEqual([2, 'no-passkey-backup'])
  })

  test('L3: L2 and the recovery kit saved; a kit flag not seen never counts as saved', () => {
    const s = status({ owners: [WALLET, SIGNER], guardians: [FILE] })
    expect([level(s, true).level, level(s, true).reason]).toEqual([3, 'complete'])
    expect(level(s, undefined).level).toBe(2)
  })

  test('a recovery that waits is L0 whatever else the account has', () => {
    const r = level(status({ owners: [WALLET, SIGNER], guardians: [FILE], request: { newOwners: [WALLET], newThreshold: '1', approvals: '1', executeAfter: '1765000000' } }), true)
    expect([r.level, r.reason]).toEqual([0, 'recovery-waiting'])
    expect(r.recoveryWaiting).toEqual({ executeAfter: '1765000000' })
  })

  test('spec 018 RC-38: owners that are not this account\'s are L0 and say so, whatever they would count as, also while a recovery waits', () => {
    const full = { owners: [WALLET, SIGNER], guardians: [FILE] }
    const request = { newOwners: [WALLET], newThreshold: '1', approvals: '1', executeAfter: '1765000000' }
    for (const s of [status(full), status({ ...full, request })]) {
      const r = level({ ...s, heldByOthers: true }, true)
      expect([r.level, r.reason]).toEqual([0, 'held-by-others'])
    }
  })
  test('otto/mamoru#615: a module nobody knows is level 0 whatever else is set, and no step lifts it', () => {
    for (const over of [{}, { owners: [WALLET, SIGNER], guardians: [FILE] }]) {
      const r = level(status({ ...over, moduleProblem: { code: 'UNKNOWN_MODULE', modules: [] } }), true)
      expect([r.level, r.reason]).toEqual([0, 'unknown-module'])
      expect(levelWith(r, 'recovery-file')).toBe(0)
    }
  })

  test("otto/mamoru#615: the team's Safe in the signers list is named as the team's, the file beside it is not", () => {
    const TEAM = '0x15d34aaf54267db7d7c367839aaf71a00a2c6a65'
    const s = status({ guardians: [FILE, TEAM], team: { offered: false, address: TEAM, on: true } })
    expect(signersOf(s, SIGNER).filter((x) => x.kind === 'recovery-file')).toEqual([{ kind: 'recovery-file', address: FILE }, { kind: 'recovery-file', address: TEAM, team: true }])
  })

  test('otto/mamoru#615: a guardian nobody has shown Mamoru whose it is keeps the recovery step open, alone or beside a known one', () => {
    const FOUND = '0x9965507d1a55bcc2695c58ba16fb37d819b0a4dc'
    const TEAM = '0x15d34aaf54267db7d7c367839aaf71a00a2c6a65'
    const on = { guardiansIndependent: true }
    expect(level(status({ ...on, guardians: [FOUND], foundGuardians: [getAddress(FOUND)] }))).toMatchObject({ level: 0, reason: 'unknown-guardian', recoveryFile: false })
    expect(level(status({ ...on, owners: [SIGNER, WALLET], guardians: [FOUND], foundGuardians: [FOUND] }), true)).toMatchObject({ level: 1, reason: 'unknown-guardian' })
    // Beside the owner's file too: it can start a recovery as the file can. Every guardian known, one that is gone, or an operator that does not say: as before.
    expect(level(status({ ...on, owners: [SIGNER, WALLET], guardians: [FILE, FOUND], foundGuardians: [FOUND] }), true)).toMatchObject({ level: 1, reason: 'unknown-guardian' })
    expect(level(status({ ...on, guardians: [FILE], foundGuardians: [FOUND] })).recoveryFile).toBe(true)
    expect(level(status({ ...on, guardians: [FILE], foundGuardians: [] })).recoveryFile).toBe(true)
    // It is listed as what it is, and removing the owner's file must not lean on it.
    const s = status({ ...on, guardians: [FILE, FOUND, TEAM], foundGuardians: [FOUND], team: { offered: false, address: TEAM, on: true } })
    expect(signersOf(s, SIGNER).filter((x) => x.kind === 'recovery-file')).toEqual([{ kind: 'recovery-file', address: FILE }, { kind: 'recovery-file', address: FOUND, found: true }, { kind: 'recovery-file', address: TEAM, team: true }])
    const file = { kind: 'recovery-file' as const, address: FILE }
    expect(removalVerdict(status({ ...on, guardians: [FILE, FOUND], foundGuardians: [FOUND] }), SIGNER, file, false)).toMatchObject({ ok: false, code: 'SIGNER_LAST_METHOD' })
    // With the team's on it too, that one is the way back that stays.
    expect(removalVerdict(s, SIGNER, file, false)).toMatchObject({ ok: true, after: { recoveryFile: true } })
    // It can go: what stays is the owner's.
    expect(removalVerdict(status({ ...on, guardians: [FILE, FOUND], foundGuardians: [FOUND] }), SIGNER, { ...file, address: FOUND }, false)).toMatchObject({ ok: true, after: { recoveryFile: true } })
  })
  test('otto/mamoru#615: a guardian nobody knows can always go, one by one, and never counts as the way in that stays', () => {
    const on = { moduleEnabled: true, guardianThreshold: '1', guardiansIndependent: true }
    const [u, u2] = ['0x9965507d1a55bcc2695c58ba16fb37d819b0a4dc', `0x${'5b'.repeat(20)}`]
    const go = (g: string[], address: string, more: Partial<Extract<SecurityStatus, { state: 'deployed' }>> = {}) => removalVerdict(status({ ...on, guardians: g, foundGuardians: [u, u2], ...more }), SIGNER, { kind: 'recovery-file', address }, false)
    // Beside the owner's file each of the two can go, and the file is what is left as the way back.
    for (const x of [u, u2]) expect(go([FILE, u, u2], x)).toMatchObject({ ok: true, after: { recoveryFile: true, signing: 1 } })
    // Alone it gave no way in, so the account is no worse without it.
    expect(go([u], u)).toMatchObject({ ok: true, after: { recoveryFile: false, signing: 1 } })
    // The file cannot go and leave only somebody else's; nor the second signer.
    expect(go([FILE, u], FILE)).toMatchObject({ ok: false, code: 'SIGNER_LAST_METHOD' })
    const two = status({ ...on, owners: [SIGNER, WALLET], guardians: [u], foundGuardians: [u] })
    expect(removalVerdict(two, SIGNER, { kind: 'owner', address: WALLET }, false)).toMatchObject({ ok: false, code: 'SIGNER_LAST_METHOD' })
    expect(removalVerdict({ ...two, guardians: [FILE, u] } as SecurityStatus, SIGNER, { kind: 'owner', address: WALLET }, false)).toMatchObject({ ok: true })
    // With the module off it can start nothing, and one that is gone is not there.
    expect(unknownGuardians(status({ moduleEnabled: false, guardians: [u], foundGuardians: [u] }))).toEqual([])
    expect(unknownGuardians(status({ ...on, guardians: [FILE], foundGuardians: [u] }))).toEqual([])
    // The team's own Safe is known for what it is, whoever put it there.
    expect(unknownGuardians(status({ ...on, guardians: [u], foundGuardians: [u], team: { offered: false, address: u, on: true } }))).toEqual([])
  })
  test('otto/mamoru#615: a module that was not read, with no recovery seen, is an account not read: no level, and no removal', () => {
    const s = status({ owners: [SIGNER, WALLET], guardians: [FILE], guardiansIndependent: true, modulesNotRead: [WALLET] })
    expect(accountSecurity(s, true)).toEqual({ known: false, why: 'not-read' })
    expect(removalVerdict(s, SIGNER, { kind: 'owner', address: WALLET }, false)).toMatchObject({ ok: false, code: 'SIGNER_NOT_READ' })
    expect(level({ ...s, request: { newOwners: [WALLET], newThreshold: '1', approvals: '1', executeAfter: '1900000000', module: FILE } }, true).reason).toBe('recovery-waiting')
  })
  test('otto/mamoru#615: an account not read whole with a recovery seen on it is that recovery and nothing else', () => {
    const at = { state: 'not-read' as const, chainId: 8453, safe: '0x5262a1b0c0ffee00000000000000000000025ed0' }
    const request = { newOwners: [WALLET], newThreshold: '1', approvals: '1', executeAfter: '1900000000', module: FILE }
    expect(waitingUnread({ ...at, request })).toMatchObject({ known: true, level: 0, reason: 'recovery-waiting', signing: 0, secondSigner: false, items: [], recoveryWaiting: { executeAfter: '1900000000', module: FILE } })
    expect(accountSecurity({ ...at, request }, true)).toEqual({ known: false, why: 'not-read' })
    for (const s of [at, status({ request }), undefined]) expect(waitingUnread(s)).toBeNull()
    expect(level(status({ request })).recoveryWaiting).toEqual({ executeAfter: '1900000000', module: FILE })
  })

  test('a guardian that is also an owner, or a module turned off, is no recovery file', () => {
    expect(level(status({ owners: [WALLET, SIGNER], guardians: [WALLET] })).recoveryFile).toBe(false)
    expect(level(status({ guardians: [FILE], moduleEnabled: false, methods: { signing: 1, recovery: 0, ok: false } })).level).toBe(0)
  })

  test('a threshold of 2 over 2 owners is one signing method lost away from nothing', () => {
    const r = level(status({ owners: [WALLET, SIGNER], threshold: '2', methods: { signing: 2, recovery: 0, ok: false } }))
    expect([r.secondSigner, r.level]).toEqual([false, 0])
  })

  test('an owner Mamoru cannot sign with (a second passkey without a kept key) is no signing method', () => {
    const r = level(status({ owners: [WALLET, SIGNER], unusableOwners: [WALLET.toUpperCase().replace('0X', '0x')] } as never))
    expect([r.signing, r.secondSigner, r.level]).toEqual([1, false, 0])
  })

  test('the operator saying the rule fails wins over our own count', () => {
    expect(level(status({ owners: [WALLET, SIGNER], methods: { signing: 2, recovery: 0, ok: false } })).level).toBe(0)
  })

  test('unreadable figures read as the weaker case', () => {
    expect(level(status({ owners: [WALLET, SIGNER], threshold: 'x' })).level).toBe(0)
    expect(level(status({ guardians: [FILE], guardianThreshold: '-1' })).recoveryFile).toBe(false)
  })

  test('a Safe not on chain yet, or not read, is unknown, never a level', () => {
    expect(accountSecurity({ state: 'not-deployed', chainId: 8453, safe: '0x1' }, true)).toEqual({ known: false, why: 'not-deployed' })
    expect(accountSecurity({ state: 'not-read', chainId: 8453, safe: '0x1' }, true)).toEqual({ known: false, why: 'not-read' })
  })

  test('the checklist names what is set and what is missing', () => {
    expect(level(status({ owners: [WALLET, SIGNER] }), true).items).toEqual([
      { id: 'passkey', done: true },
      { id: 'second-signer', done: true },
      { id: 'recovery-file', done: false },
      { id: 'passkey-backup', done: true },
    ])
  })
})

describe('#616: the level with one step more', () => {
  const at = (s: Parameters<typeof accountSecurity>[0], backup: boolean, id: Parameters<typeof levelWith>[1]) => {
    const r = accountSecurity(s, backup)
    if (!r.known) throw new Error('unknown')
    return [r.level, levelWith(r, id)]
  }
  test('follows the rule whatever the order, and never goes down', () => {
    expect(at(status(), false, 'second-signer')).toEqual([0, 1])
    expect(at(status(), false, 'recovery-file')).toEqual([0, 1])
    expect(at(status(), false, 'passkey-backup')).toEqual([0, 0])
    expect(at(status({ owners: [WALLET, SIGNER] }), false, 'recovery-file')).toEqual([1, 2])
    expect(at(status({ owners: [WALLET, SIGNER] }), true, 'recovery-file')).toEqual([1, 3])
    expect(at(status({ owners: [WALLET, SIGNER], guardians: [FILE] }), false, 'passkey-backup')).toEqual([2, 3])
    expect(at(status({ owners: [WALLET, SIGNER], guardians: [FILE] }), true, 'passkey')).toEqual([3, 3])
  })
  test('an account held by others, or under a recovery, is at risk whatever is added', () => {
    expect(at({ ...status({ owners: [WALLET, SIGNER] }), heldByOthers: true } as never, false, 'recovery-file')).toEqual([0, 0])
  })
})

describe('security notice', () => {
  test('urgent at L0, soft at L1, none at L2, L3 or unknown', () => {
    expect(securityNotice(accountSecurity(status(), true))).toBe('urgent')
    expect(securityNotice(accountSecurity(status({ owners: [WALLET, SIGNER] }), true))).toBe('soft')
    expect(securityNotice(accountSecurity(status({ owners: [WALLET, SIGNER], guardians: [FILE] }), false))).toBeNull()
    expect(securityNotice(accountSecurity(status({ owners: [WALLET, SIGNER], guardians: [FILE] }), true))).toBeNull()
    expect(securityNotice(accountSecurity({ state: 'not-read', chainId: 8453, safe: '0x1' }, false))).toBeNull()
    expect(securityNotice(null)).toBeNull()
    expect(securityNotice(undefined)).toBeNull()
  })
})

test('round 2: an owner Mamoru cannot approve with is shown (unusable) and never counted', () => {
  const W = '0x5a7e000000000000000000000000000000000001'
  const S = '0x5a7e000000000000000000000000000000000002'
  const r = accountSecurity({ ...status(), owners: [W, S], unusableOwners: [W] } as never, false)
  if (!r.known) throw new Error('unknown')
  expect([r.signing, r.unusable, r.secondSigner]).toEqual([1, 1, false])
})

test('round 2: a guardian counts only when the operator checked it live as independent', () => {
  const base = status({ guardians: [FILE], moduleEnabled: true, guardianThreshold: '1', owners: [WALLET, SIGNER], methods: { signing: 2, recovery: 1, ok: true } })
  for (const g of [false, undefined]) {
    const r = accountSecurity({ ...base, guardiansIndependent: g } as never, true)
    if (!r.known) throw new Error('unknown')
    expect(r.recoveryFile).toBe(false)
  }
  const ok = accountSecurity({ ...base, guardiansIndependent: true } as never, true)
  expect(ok.known && ok.recoveryFile).toBe(true)
})

// otto/mamoru#594: a signer is removed only while the account rule still holds after it.
describe('signer removal verdict', () => {
  const PASSKEY2 = '0x90f79bf6eb2c4f870365e785982e1f101e93b906'
  const code = (v: ReturnType<typeof removalVerdict>) => (v.ok ? 'ok' : v.code)

  test('the primary passkey never removes itself', () => {
    expect(code(removalVerdict(status({ owners: [WALLET, SIGNER], guardians: [FILE] }), SIGNER, { kind: 'owner', address: SIGNER }, false))).toBe('SIGNER_REMOVE_SELF')
  })

  test('the passkey the account was created with stays for now, whichever passkey asks (otto/mamoru#613)', () => {
    const s = status({ owners: [PASSKEY2, WALLET, SIGNER], guardians: [FILE] })
    for (const others of [false, true]) expect(code(removalVerdict(s, PASSKEY2, { kind: 'owner', address: SIGNER }, others))).toBe('SIGNER_FIRST_PASSKEY')
    expect(code(removalVerdict(s, PASSKEY2, { kind: 'owner', address: getAddress(SIGNER) }, false))).toBe('SIGNER_FIRST_PASSKEY')
    // Gone already (a recovery replaced it): it is not on the account, which is the plainer reason.
    expect(code(removalVerdict(status({ owners: [PASSKEY2, WALLET] }), PASSKEY2, { kind: 'owner', address: SIGNER }, false))).toBe('SIGNER_ABSENT')
    expect(code(removalVerdict(s, PASSKEY2, { kind: 'owner', address: WALLET }, false))).toBe('ok')
  })

  test('refused when it would leave one way in: the only second signer without a file, the only file without a second signer', () => {
    expect(code(removalVerdict(status({ owners: [WALLET, SIGNER] }), SIGNER, { kind: 'owner', address: WALLET }, false))).toBe('SIGNER_LAST_METHOD')
    expect(code(removalVerdict(status({ guardians: [FILE] }), SIGNER, { kind: 'recovery-file', address: FILE }, false))).toBe('SIGNER_LAST_METHOD')
  })

  test('an unusable owner (a second passkey Mamoru cannot sign with) does not count as the second signer', () => {
    const s = { ...status({ owners: [PASSKEY2, WALLET, SIGNER] }), unusableOwners: [PASSKEY2] }
    expect(code(removalVerdict(s, SIGNER, { kind: 'owner', address: WALLET }, false))).toBe('SIGNER_LAST_METHOD')
    // The unusable one can go: the wallet still signs.
    expect(code(removalVerdict(s, SIGNER, { kind: 'owner', address: PASSKEY2 }, false))).toBe('ok')
  })

  test('allowed when the rule still holds: the wallet with a file on, the file with a wallet on', () => {
    const both = status({ owners: [WALLET, SIGNER], guardians: [FILE] })
    const w = removalVerdict(both, SIGNER, { kind: 'owner', address: WALLET }, false)
    expect(w.ok && [w.after.secondSigner, w.after.recoveryFile, w.after.invariant]).toEqual([false, true, true])
    const f = removalVerdict(both, SIGNER, { kind: 'recovery-file', address: FILE }, false)
    expect(f.ok && [f.after.secondSigner, f.after.recoveryFile, f.after.level]).toEqual([true, false, 1])
  })

  test('an account with Safes on other networks keeps two signers there: the file alone does not cover them', () => {
    const both = status({ owners: [WALLET, SIGNER], guardians: [FILE] })
    expect(code(removalVerdict(both, SIGNER, { kind: 'owner', address: WALLET }, true))).toBe('SIGNER_OTHER_NETWORKS')
    expect(code(removalVerdict(status({ owners: [PASSKEY2, WALLET, SIGNER] }), SIGNER, { kind: 'owner', address: WALLET }, true))).toBe('ok')
  })

  test('nothing is removed while a recovery waits, or a signer the account does not have', () => {
    const waiting = status({ owners: [WALLET, SIGNER], guardians: [FILE], request: { newOwners: [WALLET], newThreshold: '1', approvals: '1', executeAfter: '1' } })
    expect(code(removalVerdict(waiting, SIGNER, { kind: 'recovery-file', address: FILE }, false))).toBe('RECOVERY_PENDING')
    expect(code(removalVerdict(status({ owners: [WALLET, SIGNER] }), SIGNER, { kind: 'owner', address: PASSKEY2 }, false))).toBe('SIGNER_ABSENT')
  })

  test('the list: the primary passkey first, the others with their kind, then the recovery file', () => {
    const s = { ...status({ owners: [PASSKEY2, WALLET, SIGNER], guardians: [FILE] }), unusableOwners: [PASSKEY2] }
    expect(signersOf(s, SIGNER, { [WALLET]: 'wallet' })).toEqual([
      { kind: 'passkey', address: SIGNER, primary: true, usable: true },
      { kind: 'signer', address: PASSKEY2, primary: false, usable: false },
      { kind: 'wallet', address: WALLET, primary: false, usable: true },
      { kind: 'recovery-file', address: FILE },
    ])
  })
})

// otto/mamoru#615: `team.keys` 1: that Safe can recover the account, and nothing is allowed because it is there.
test('otto/mamoru#671: whether a Safe still opens without a signer: by what is left, and not known while it is not read', () => {
  const without = (o: Partial<Deployed>, who = WALLET) => opensWithout(status(o), who)
  expect(without({ owners: [SIGNER, WALLET] })).toBe(false)
  expect(without({ owners: [SIGNER, WALLET], guardians: [FILE] })).toBe(true)
  expect(without({ owners: [SIGNER, WALLET, FILE] })).toBe(true)
  // In capitals, as an address comes from elsewhere.
  expect(without({ owners: [SIGNER, WALLET] }, getAddress(WALLET))).toBe(false)
  // A recovery that waits stops a removal at home, and not here: the signer is gone there already.
  expect(without({ owners: [SIGNER, WALLET], guardians: [FILE], request: { newOwners: [WALLET], newThreshold: '1', approvals: '1', executeAfter: '9' } })).toBe(true)
  expect(without({ owners: [SIGNER, WALLET, FILE], modulesNotRead: [WALLET] })).toBe(null)
  expect(opensWithout({ state: 'not-deployed' } as SecurityStatus, WALLET)).toBe(null)
})

describe("the team's Safe that one key controls is no way back to count on", () => {
  const ONE = '0x5a7ec1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1'
  const team = (keys: 1 | 2 | undefined, address = ONE) => ({ team: { offered: false, address, on: true, ...(keys ? { keys } : {}) } })
  const code = (s: Deployed, target: Parameters<typeof removalVerdict>[2]) => {
    const v = removalVerdict(s, SIGNER, target, false)
    return v.ok ? 'ok' : v.code
  }
  const said = (s: Deployed) => [level(s).level, level(s).reason, level(s).recoveryFile, level(s).invariant]

  test('what counts: the others, with the threshold as it was; with none left, nobody recovers', () => {
    const one = (g: string) => g === ONE
    const both = { guardians: [FILE, ONE], guardianThreshold: 1n, owners: [SIGNER] }
    expect(guardiansThatCount(both, one)).toEqual({ ...both, guardians: [FILE] })
    expect(guardiansThatCount({ guardians: [ONE], guardianThreshold: 1n }, one)).toEqual({ guardians: [], guardianThreshold: 0n })
    expect(guardiansThatCount({ guardians: [ONE], guardianThreshold: '1' }, one)).toEqual({ guardians: [], guardianThreshold: '0' })
    expect(guardiansThatCount({ guardians: [FILE, ONE], guardianThreshold: '2' }, one)).toEqual({ guardians: [FILE], guardianThreshold: '2' })
    expect(guardiansThatCount(both, () => false)).toBe(both)
  })

  test('the score: alone it leaves the account with one method, and beside the file or a second signer it adds nothing', () => {
    expect(said(status({ guardians: [ONE], ...team(1) }))).toEqual([0, 'single-method', false, false])
    expect(said(status({ guardians: [FILE, ONE], ...team(1) }))).toEqual(said(status({ guardians: [FILE] })))
    expect(said(status({ owners: [WALLET, SIGNER], guardians: [ONE], ...team(1) }))).toEqual([1, 'no-recovery-file', false, true])
    // In any case, needed by both of them where the module asks for two, and the other one of the team as ever.
    expect(said(status({ guardians: [getAddress(ONE)], ...team(1) }))[2]).toBe(false)
    expect(said(status({ guardians: [FILE, ONE], guardianThreshold: '2', ...team(1) }))[2]).toBe(false)
    for (const s of [team(2), team(undefined), team(1, FILE), { team: { offered: true, address: ONE, on: false, keys: 1 as const } }]) expect(said(status({ guardians: [ONE], ...s }))).toEqual([1, 'no-second-signer', true, true])
  })

  test('one that the status names as uncounted is the same, whatever its keys: with one or several, and in any case', () => {
    const uncountedGuardians = [getAddress(ONE)]
    expect(said(status({ guardians: [ONE], ...team(2), uncountedGuardians }))).toEqual([0, 'single-method', false, false])
    expect(said(status({ guardians: [FILE, ONE], ...team(2), uncountedGuardians }))).toEqual(said(status({ guardians: [FILE] })))
    const [wallet, file, one] = [{ kind: 'owner', address: WALLET }, { kind: 'recovery-file', address: FILE }, { kind: 'recovery-file', address: ONE }] as const
    expect(code(status({ owners: [WALLET, SIGNER], guardians: [ONE], ...team(2), uncountedGuardians }), wallet)).toBe('SIGNER_LAST_METHOD')
    expect(code(status({ guardians: [FILE, ONE], ...team(2), uncountedGuardians }), file)).toBe('SIGNER_LAST_METHOD')
    expect(code(status({ guardians: [ONE], ...team(2), uncountedGuardians }), one)).toBe('ok')
    // Two of the team, of which a status names one: neither counts.
    const both = { guardians: [FILE, ONE, WALLET], ...team(1), uncountedGuardians: [WALLET] }
    expect(code(status(both), file)).toBe('SIGNER_LAST_METHOD')
    for (const address of [ONE, WALLET]) expect(code(status(both), { kind: 'recovery-file', address })).toBe('ok')
    // One that is not on the account any more changes nothing.
    expect(said(status({ guardians: [FILE], uncountedGuardians }))).toEqual(said(status({ guardians: [FILE] })))
  })

  test('removals: it never lets the last signer or the file go, and it can always go itself', () => {
    const [wallet, file, one] = [{ kind: 'owner', address: WALLET }, { kind: 'recovery-file', address: FILE }, { kind: 'recovery-file', address: getAddress(ONE) }] as const
    expect(code(status({ owners: [WALLET, SIGNER], guardians: [ONE], ...team(1) }), wallet)).toBe('SIGNER_LAST_METHOD')
    expect(code(status({ guardians: [FILE, ONE], ...team(1) }), file)).toBe('SIGNER_LAST_METHOD')
    for (const guardians of [[ONE], [FILE, ONE]]) expect(code(status({ guardians, ...team(1) }), one)).toBe('ok')
    // With the one that needs two, as with a file.
    expect(code(status({ owners: [WALLET, SIGNER], guardians: [ONE], ...team(2) }), wallet)).toBe('ok')
    expect(code(status({ guardians: [FILE, ONE], ...team(2) }), file)).toBe('ok')
    expect(code(status({ guardians: [ONE], ...team(2) }), one)).toBe('SIGNER_LAST_METHOD')
    // What stops every removal stops this one too.
    expect(code(status({ guardians: [ONE], ...team(1), request: { newOwners: [WALLET], newThreshold: '1', approvals: '1', executeAfter: '1' } as never }), one)).toBe('RECOVERY_PENDING')
    expect(code(status({ guardians: [FILE], ...team(1) }), one)).toBe('SIGNER_ABSENT')
    // A guardian nobody knows beside it: neither counts, and the file is still there.
    const three = status({ guardians: [FILE, ONE, WALLET], foundGuardians: [WALLET], ...team(1) })
    for (const g of [one, { kind: 'recovery-file', address: WALLET }] as const) expect(code(three, g)).toBe('ok')
    expect(code(three, file)).toBe('SIGNER_LAST_METHOD')
  })
})
