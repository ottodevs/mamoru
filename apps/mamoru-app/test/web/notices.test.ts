import { describe, expect, test } from 'bun:test'
import type { OpView } from '@mamoru/domain'
import type { GuardianStatusJson } from '@mamoru/account/guardian'
import { accountSecurity } from '@mamoru/account/security'
import type { LostSend } from '../../src/web/lib/lost-answer.ts'
import { closedNotices, homeNotice, LASTS_MS, onItsWay, type HomeNotice } from '../../src/web/lib/notices.ts'

// otto/mamoru#682: never two notices at once. What needs the person is the one notice, in one order; what is only on its way is a line.

const SIGNER = '0x5a7e000000000000000000000000000000000001'
const OTHER = '0x5a7e000000000000000000000000000000000002'
const FILE = '0x5a7e000000000000000000000000000000000003'

/** In the order in which they are said, with what each one is. */
const ORDER = [
  ['a recovery that waits', 'recovery'],
  ['signers Mamoru does not know', 'security'],
  ['what did not go through', 'failed'],
  ['a signature', 'signature'],
  ['a guardian Mamoru does not know', 'security'],
  ['the security of the account', 'security'],
  ['the choice of a strategy', 'strategies'],
  ['the backup of the passkey', 'backup'],
] as const satisfies readonly (readonly [string, HomeNotice])[]
type What = (typeof ORDER)[number][0]

/** An account where these are true, and nothing else is. The reason says which of the three of the security it is. */
function at(...on: What[]): string | null {
  const has = (w: What) => on.includes(w)
  const owners = has('the security of the account') ? [SIGNER] : [OTHER, SIGNER]
  const sec = accountSecurity(
    {
      state: 'deployed',
      chainId: 8453,
      safe: '0x5a7e000000000000000000000000000000000009',
      owners,
      threshold: '1',
      nonce: '7',
      moduleEnabled: true,
      guardians: [FILE],
      guardianThreshold: '1',
      recoveryNonce: '0',
      request: null,
      methods: { signing: owners.length, recovery: 1, ok: true },
      guardiansIndependent: true,
      ...(has('signers Mamoru does not know') ? { heldByOthers: true } : {}),
      ...(has('a guardian Mamoru does not know') ? { foundGuardians: [FILE] } : {}),
    } as GuardianStatusJson,
    !has('the backup of the passkey'),
  )
  const notice = homeNotice({
    sec,
    recovery: has('a recovery that waits'),
    failed: has('what did not go through'),
    signature: has('a signature'),
    strategies: has('the choice of a strategy'),
    recoveryOffered: true,
  })
  return notice === 'security' && sec.known ? `security: ${sec.reason}` : notice
}
const SAID: Record<What, string | null> = Object.fromEntries(ORDER.map(([w]) => [w, at(w)])) as Record<What, string | null>

describe('the one notice', () => {
  test('each one is said where there is no other, and nothing where there is none', () => {
    expect(SAID).toEqual({
      'a recovery that waits': 'recovery',
      'signers Mamoru does not know': 'security: held-by-others',
      'what did not go through': 'failed',
      'a signature': 'signature',
      'a guardian Mamoru does not know': 'security: unknown-guardian',
      'the security of the account': 'security: no-second-signer',
      'the choice of a strategy': 'strategies',
      'the backup of the passkey': 'backup',
    })
    expect(at()).toBeNull()
  })
  for (const [i, [first]] of ORDER.entries())
    for (const [then] of ORDER.slice(i + 1))
      test(`${first}, then ${then}`, () => {
        expect(at(first, then)).toBe(SAID[first])
        // And with all that come after it.
        expect(at(...ORDER.slice(i).map(([w]) => w))).toBe(SAID[first])
      })
})

const K = 'acct_5a7e'
const check = (kind: LostSend['kind'], at = 0) => ({ kind, at })
const out = { opId: 'own-1-transfer', kind: 'transfer', state: 'submitted', updatedAt: '2027-01-02T00:00:00Z', amountUsdc: '50000000' } as OpView
const quiet = { history: false, out: null, asked: null, strategy: null, checks: [] }

describe('what is only on its way', () => {
  /** In the order in which they are said. */
  const LINES = [
    ['a withdrawal', { out }, '50.00 USDC on its way.'],
    ['a withdrawal that is being checked', { checks: [check('transfer')] }, 'Mamoru is checking your withdrawal.'],
    ['a Stop or a Start', { asked: 'Mamoru is stopping.' }, 'Mamoru is stopping.'],
    ['a Stop that is being checked', { checks: [check('exit')] }, 'Mamoru is checking that it stopped.'],
    ['a strategy', { strategy: 'mix' }, 'New strategy: 70 / 30.'],
    ['a strategy that is being checked', { checks: [check('strategy')] }, 'Mamoru is checking your new strategy.'],
    ['a renewal that is being checked', { checks: [check('renew')] }, 'Mamoru is checking your renewal.'],
  ] as const satisfies readonly (readonly [string, Partial<Parameters<typeof onItsWay>[0]>, string])[]
  const say = (...on: Partial<Parameters<typeof onItsWay>[0]>[]) => onItsWay({ ...quiet, ...Object.assign({}, ...on), checks: on.flatMap((o) => o.checks ?? []) }, 1_000)
  test('nothing: the page keeps its own line', () => expect(say()).toBeNull())
  for (const [i, [name, o, line]] of LINES.entries())
    test(`${name}: said alone, and before all that come after it`, () => {
      expect(say(o)).toBe(line)
      for (const [, then] of LINES.slice(i + 1)) expect(say(then, o)).toBe(line)
    })
  test('History has a row for each of them but a strategy, so there the line says only that one', () => {
    const on = LINES.map(([, o]) => o)
    expect(say({ history: true }, ...on)).toBe('New strategy: 70 / 30.')
    expect(say({ history: true, out, asked: 'Mamoru is stopping.', checks: [check('transfer'), check('exit'), check('activate'), check('renew')] })).toBeNull()
    for (const kind of ['strategy', 'sale', 'return'] as const) expect(say({ history: true, checks: [check(kind)] })).toStartWith('Mamoru is checking your ')
  })
  test('one that is checked for longer than a moment says that there is nothing to do but wait', () => {
    const line = (kind: LostSend['kind'], now: number) => onItsWay({ ...quiet, checks: [check(kind, 1_000)] }, now)
    expect(line('transfer', 1_000 + LASTS_MS - 1)).toBe('Mamoru is checking your withdrawal.')
    expect(line('transfer', 1_000 + LASTS_MS)).toBe('Checking your withdrawal. Just wait.')
    expect(line('strategy', 1_000 + 60 * 60_000)).toBe('Checking your new strategy. Just wait.')
    expect(line('exit', 1_000 + 60 * 60_000)).toBe('Checking that it stopped. Just wait.')
  })
})

describe('a notice that was closed', () => {
  const was = Object.getOwnPropertyDescriptor(globalThis, 'localStorage')
  const give = (value: unknown) => Object.defineProperty(globalThis, 'localStorage', { configurable: true, value })
  const back = () => (was ? Object.defineProperty(globalThis, 'localStorage', was) : delete (globalThis as { localStorage?: unknown }).localStorage)
  test('it is known at the next visit, by account, for the last ones; a browser that keeps nothing asks again', () => {
    const store = new Map<string, string>()
    try {
      give({ getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => void store.set(k, v) })
      closedNotices.add(K, 'own-7-renew')
      closedNotices.add(K, 'own-8-transfer')
      closedNotices.add(K, 'own-7-renew')
      expect([closedNotices.get(K), closedNotices.get('other')]).toEqual([['own-8-transfer', 'own-7-renew'], []])
      for (let i = 10; i < 60; i++) closedNotices.add(K, `own-${i}-exit`)
      expect([closedNotices.get(K).length, closedNotices.get(K).at(-1)]).toEqual([20, 'own-59-exit'])
      const no = () => {
        throw new Error('blocked')
      }
      give({ getItem: no, setItem: no })
      closedNotices.add(K, 'own-60-exit')
      expect(closedNotices.get(K)).toEqual([])
    } finally {
      back()
    }
  })
})
