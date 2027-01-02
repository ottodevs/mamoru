import { describe, expect, test } from 'bun:test'
import type { MoneyInFlight, OpView } from '@mamoru/domain'
import type { GuardianStatusJson } from '@mamoru/account/guardian'
import { accountSecurity } from '@mamoru/account/security'
import { betweenLine } from '../../src/web/components/money-map.tsx'
import type { LostSend } from '../../src/web/lib/lost-answer.ts'
import { closedNotices, failuresInOrder, homeLine, homeNotice, LASTS_MS, lineCopy, onItsWay, OVER, type HomeNotice } from '../../src/web/lib/notices.ts'

// otto/mamoru#682, #692: never two notices at once. What needs the person is the one notice, in one order; what is only on its way, and how the account
// is, is the line under the title, one thing at a time too.

const SIGNER = '0x5a7e000000000000000000000000000000000001'
const OTHER = '0x5a7e000000000000000000000000000000000002'
const FILE = '0x5a7e000000000000000000000000000000000003'

/** In the order in which they are said, with what each one is. */
const ORDER = [
  ['a recovery that waits', 'recovery'],
  ['signers Mamoru does not know', 'security'],
  ['what did not go through', 'failed'],
  ['more than Mamoru starts with', 'over'],
  ['a signature', 'signature'],
  ['a guardian Mamoru does not know', 'security'],
  ['money on another network', 'elsewhere'],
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
    over: has('more than Mamoru starts with'),
    signature: has('a signature'),
    elsewhere: has('money on another network'),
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
      'more than Mamoru starts with': 'over',
      'a signature': 'signature',
      'a guardian Mamoru does not know': 'security: unknown-guardian',
      'money on another network': 'elsewhere',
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

describe('what came to nothing, one at a time', () => {
  const day = 24 * 60 * 60_000
  const lost = (name: string, at: number, overAt?: number, seenAt?: number) => ({ name, state: 'unchecked' as const, at, ...(overAt === undefined ? {} : { overAt }), ...(seenAt === undefined ? {} : { seenAt }) })
  const row = (name: string, at: number) => ({ name, op: { updatedAt: new Date(at).toISOString() } })
  const order = (o: Partial<Parameters<typeof failuresInOrder<ReturnType<typeof lost>, { name: string }, ReturnType<typeof row>>>[0]>) =>
    failuresInOrder({ lost: [], refused: null, rows: [], ...o }).map((f) => ('lost' in f ? f.lost.name : 'refused' in f ? f.refused.name : f.name))
  const all = { lost: [lost('later', 0, 2 * day), lost('sooner', 9, day), lost('of before', 5)], refused: { name: 'a strategy' }, rows: [row('a withdrawal', 3 * day), row('a Stop', 5 * day), row('a renewal', 4 * day)] }
  test('first what History does not have, the one that goes first before the others, and then what it has, the last one first', () => {
    expect(order(all)).toEqual(['of before', 'sooner', 'later', 'a strategy', 'a Stop', 'a renewal', 'a withdrawal'])
    expect(order({})).toEqual([])
  })
  test('so none of those waits behind a failure that came after it', () => {
    expect(order({ lost: [lost('a renewal that was not sent', 0)], rows: [row('a Stop', 6 * day)] })).toEqual(['a renewal that was not sent', 'a Stop'])
    expect(order({ refused: { name: 'a strategy' }, rows: [row('a Stop', 6 * day)] })).toEqual(['a strategy', 'a Stop'])
  })
  test('and the one that is on the screen stays there, whatever ends before it, until its day is over', () => {
    // Both were read, the first one first; one of six days ago that nobody read, which goes in some hours; and one of now.
    expect(order({ lost: [lost('of now', 0, 6 * day), lost('read later', 0, 2 * day, 6 * day), lost('of six days ago', 0, 1), lost('read', 0, 3 * day, 5.5 * day)] })).toEqual(['read', 'read later', 'of six days ago', 'of now'])
    for (const [a, b] of [[0, 0], [0, 5 * day], [5 * day, 0]] as const) {
      const first = failuresInOrder({ lost: [lost('a', 0, a), lost('b', 0, b)], refused: null, rows: [] })[0] as { lost: ReturnType<typeof lost> }
      const marked = [lost('a', 0, a), lost('b', 0, b)].map((l) => (l.name === first.lost.name ? { ...l, seenAt: 6.9 * day } : l))
      expect(order({ lost: marked })[0]).toBe(first.lost.name)
    }
  })
  test('and what was given is left as it was', () => expect([all.lost[0]!.name, all.rows[0]!.name]).toEqual(['later', 'a withdrawal']))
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
  test('one that is checked for longer than a moment says that it still is', () => {
    const line = (kind: LostSend['kind'], now: number) => onItsWay({ ...quiet, checks: [check(kind, 1_000)] }, now)
    expect(line('transfer', 1_000 + LASTS_MS - 1)).toBe('Mamoru is checking your withdrawal.')
    expect(line('transfer', 1_000 + LASTS_MS)).toBe('Still checking your withdrawal.')
    expect(line('strategy', 1_000 + 60 * 60_000)).toBe('Still checking your new strategy.')
    expect(line('exit', 1_000 + 60 * 60_000)).toBe('Still checking that it stopped.')
  })
})

describe('the line under the title', () => {
  const none = { down: false, old: undefined, way: null, ethereum: null, between: null, needs: null, stopped: false }
  /** In the order in which they are said. */
  const LINES = [
    ['Mamoru does not answer', { down: true }, 'Mamoru is not answering. Retrying.', 'going'],
    ['how old the figures are', { old: 'Last reading 40 min ago' }, 'Last reading 40 min ago', 'age'],
    ['what the owner approved', { way: 'Mamoru is starting.' }, 'Mamoru is starting.', 'going'],
    ['money from Ethereum', { ethereum: '150.00 USDC on its way from Ethereum.' }, '150.00 USDC on its way from Ethereum.', 'going'],
    ['money between two networks', { between: '30.00 USDC moving from Base to Monad.' }, '30.00 USDC moving from Base to Monad.', 'going'],
    ['what it takes to start', { needs: lineCopy.below('13.07') }, 'Add 13.07 USDC to start Mamoru.', 'state'],
    ['a stopped account', { stopped: true }, 'Mamoru is stopped.', 'state'],
  ] as const satisfies readonly (readonly [string, Partial<Parameters<typeof homeLine>[0]>, string, string])[]
  test('nothing to say: the page keeps its own line', () => expect(homeLine(none)).toBeNull())
  for (const [i, [name, o, text, kind]] of LINES.entries())
    test(`${name}: said alone, and before all that come after it`, () => {
      expect(homeLine({ ...none, ...o })).toEqual({ text, kind })
      for (const [, then] of LINES.slice(i + 1)) expect(homeLine({ ...none, ...then, ...o })).toEqual({ text, kind })
      expect(homeLine({ ...none, ...Object.assign({}, ...LINES.slice(i).map(([, x]) => x)) })).toEqual({ text, kind })
    })
})

describe('money between two networks, in one line', () => {
  const hop = (patch: Partial<MoneyInFlight> = {}): MoneyInFlight => ({ id: 'b1', kind: 'cctp', from: 8453, to: 143, recipient: '0x5a7e000000000000000000000000000000000001', amountUsdc: '30000000', stage: 'burned', feeUsdc: '0', finality: 'standard', ...patch })
  test('the sum of what goes the same way, and only of what is still on its way', () => {
    expect(betweenLine([], null)).toBeNull()
    expect(betweenLine([hop()], null)).toBe('30.00 USDC moving from Base to Monad.')
    expect(betweenLine([hop(), hop({ id: 'b2', amountUsdc: '12500000' })], null)).toBe('42.50 USDC moving from Base to Monad.')
    expect(betweenLine([hop(), hop({ id: 'b2', from: 143, to: 8453, amountUsdc: '5000000' })], null)).toBe('30.00 USDC moving from Base to Monad.')
    expect(betweenLine([hop({ stage: 'minted' }), hop({ id: 'b2', stage: 'failed' })], null)).toBeNull()
    expect(betweenLine([hop({ stage: 'minted' }), hop({ id: 'b2', from: 143, to: 8453, amountUsdc: '5000000' })], null)).toBe('5.00 USDC moving from Monad to Base.')
  })
  test('one that is late first, whoever says so, and none that arrived', () => {
    expect(betweenLine([hop(), hop({ id: 'b2', from: 143, to: 8453, stuckAt: 'x' })], null)).toBe('Your move to Base is taking longer.')
    expect(betweenLine([hop()], 143)).toBe('Your move to Monad is taking longer.')
    expect(betweenLine([hop({ stage: 'minted', stuckAt: 'x' })], null)).toBeNull()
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
      // What is not so any more is said again when it is.
      closedNotices.add(K, OVER)
      closedNotices.forget(K, OVER)
      closedNotices.forget('other', OVER)
      expect([closedNotices.get(K).length, closedNotices.get(K).at(-1), closedNotices.get('other')]).toEqual([19, 'own-59-exit', []])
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
