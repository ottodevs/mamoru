import { describe, expect, test } from 'bun:test'
import type { GuardianStatusJson } from '../guardian/index.ts'
import { accountSecurity, securityNotice } from './index.ts'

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
