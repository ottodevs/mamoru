import { describe, expect, test } from 'bun:test'
import type { FundingView, OpView, StrategyView } from '@mamoru/domain'
import { strategyFunding } from '../../src/web/fixtures/strategies.ts'
import type { LostSend } from '../../src/web/lib/lost-answer.ts'
import { strategiesCopy as copy } from '../../src/web/lib/strategies.ts'
import { MIX_POLICY } from '../../src/web/lib/strategy-choice.ts'
import { chosenSince, closedMove, notThrough, pendingApproval, sentNow, settle, stoppedFirst, type Pending, type Sent } from '../../src/web/lib/strategy-sent.ts'

// otto/mamoru#682, spec 019 ST-03: which strategy is being sent, for this page and for another tab.
const record = (state: LostSend['state'], at = 1_000): LostSend => ({ id: '5a7e', accountKey: 'k', kind: 'strategy', at, state })
const its = { strategy: 'vault', at: 900 } as const
const sending: Pending = { state: 'sending', ...its }
const at = (was: Sent | null, now: { here?: Pending | null; sends?: readonly LostSend[] }) => sentNow(was, { here: null, sends: [], ...now })

describe('the strategy that is being sent', () => {
  test('from this page, for as long as its answer takes', () => {
    const s = at(null, { here: sending })
    expect(s).toEqual({ strategy: 'vault', at: 900 })
    // The same object while it is the same one: nothing is drawn again for it.
    expect(at(s, { here: sending })).toBe(s)
    for (const here of [null, { state: 'refused', ...its, message: '' }, { state: 'done', ...its }, { state: 'unsure', ...its, before: 0, message: '', since: 1 }] satisfies (Pending | null)[])
      expect(at(s, { here })).toBeNull()
  })
  test('from another tab, by what the browser keeps of its transaction', () => {
    const s = at(null, { sends: [record('sent')] })
    expect(s).toMatchObject({ strategy: 'mix', at: 1_000 })
    expect(at(s, { sends: [record('sent')] })).toBe(s)
    expect(at(null, { sends: [{ ...record('sent'), kind: 'renew' }] })).toBeNull()
    expect(at(null, { sends: [record('asked')] })).toBeNull()
  })
  test('lost, or not sent: it is not shown any more, at once', () => {
    const s = at(null, { sends: [record('sent')] })
    for (const state of ['lost', 'never', 'unchecked'] as const) expect(at(s, { sends: [record(state)] })).toBeNull()
  })
  test('answered in the other tab: it stays until the page that shows it has read what came of it', () => {
    const s = at(null, { sends: [record('sent')] })
    const gone = at(s, {})
    expect(gone).toEqual({ strategy: 'mix', at: 1_000, away: true, over: true })
    expect(at(gone, {})).toBe(gone)
    // A prompt that is open for another one has sent nothing, and changes nothing here.
    expect(at(gone, { sends: [record('asked', 2_000)] })).toBe(gone)
    // Another one is.
    expect(at(gone, { sends: [record('sent', 3_000)] })).toEqual({ strategy: 'mix', at: 3_000, away: true })
  })
})

describe('how an approval ended, by what was read after it', () => {
  const T = Date.parse('2027-01-02T10:00:00.000Z')
  const id = (when: number) => when.toString(16).padStart(12, '0') + '5a7e'.repeat(8)
  const op = (state: OpView['state'], more: Partial<OpView> = {}): OpView => ({ opId: 'own-7-renew', prepareId: id(T), kind: 'renew', strategyMove: true, state, updatedAt: new Date(T + 5_000).toISOString(), ...more })
  const stop = (state: OpView['state'], when: number): OpView => ({ opId: 'own-8-exit', kind: 'exit', state, updatedAt: new Date(when).toISOString() })
  const chose = (row: number, strategy: 'vault' | 'policy'): StrategyView => {
    const c = { id: row, strategy, policyId: strategy === 'policy' ? MIX_POLICY : null, approvedAt: new Date(T).toISOString() }
    return { choice: c, keptPools: false, choices: [c] }
  }
  const NONE: StrategyView = { choice: null, keptPools: false, choices: [] }
  const ended = (p: Pending, read: { view?: StrategyView; viewAt?: number; f?: FundingView; ops?: OpView[] }, now = T + 1) => settle(p, { view: NONE, viewAt: T, f: strategyFunding('pools'), ops: [], ...read }, now)
  const done: Pending = { state: 'done', strategy: 'mix', at: 900, op: id(T) }
  const unsure: Pending & { state: 'unsure' } = { state: 'unsure', ...its, before: 3, message: copy.unsure, since: T }

  test('one that was taken stays done until the history says that its transaction did not go through', () => {
    for (const ops of [[], [op('submitted')], [op('confirmed')], [op('failed', { prepareId: id(T + 1) })]]) expect(ended(done, { ops })).toBe(done)
    expect(ended(done, { ops: [op('failed')] })).toEqual({ ...done, state: 'refused', message: copy.review.failed, line: 'own-7-renew' })
    // An assertion has none, and while it is being sent nothing is read of it.
    expect(ended({ state: 'done', ...its }, { ops: [op('failed', { prepareId: undefined })] })).toEqual({ state: 'done', ...its })
    expect(ended(sending, { view: chose(4, 'vault'), viewAt: T + 1 })).toBe(sending)
  })
  test('one that lost its turn to a Stop says so, and there is nothing to approve again', () => {
    const lost = op('failed', { code: 'SAFE_NONCE_MOVED' })
    expect(notThrough(lost, [lost, stop('confirmed', T + 4_000)])).toEqual({ message: copy.review.stopped })
    const is = (o: OpView, ...others: OpView[]) => stoppedFirst(o, [o, ...others])
    expect([is(lost, stop('submitted', T + 4_000)), is(op('failed', { code: 'SUPERSEDED' }), stop('confirmed', T + 4_000))]).toEqual([true, true])
    // No Stop, one that failed too, one from before it was prepared, an exit of the engine, or a transaction that failed by itself.
    expect([is(lost), is(lost, stop('failed', T + 4_000)), is(lost, stop('confirmed', T - 1_000)), is(lost, { ...stop('confirmed', T + 4_000), opId: 'eng-8-exit' }), is(op('failed', { code: 'OWNER_TX_REVERTS' }), stop('confirmed', T + 4_000))]).toEqual([false, false, false, false, false])
  })
  test('another strategy that was chosen after it was prepared leaves nothing to approve again, and its own choice does not', () => {
    const c = (strategy: 'vault' | 'policy', when: number) => ({ id: 1, strategy, policyId: strategy === 'policy' ? MIX_POLICY : null, approvedAt: new Date(when).toISOString() })
    const own = c('policy', T + 1_000)
    const failed = op('failed')
    expect([chosenSince(failed, []), chosenSince(failed, [own]), chosenSince(failed, [own, c('vault', T - 1)])]).toEqual([false, false, false])
    // Also one that was chosen while it was on its way: before it failed.
    expect([chosenSince(failed, [c('vault', T + 2_000), own]), chosenSince(failed, [c('vault', T + 60_000), own])]).toEqual([true, true])
    // An id from before that says no time: one chosen after it failed.
    const old = op('failed', { prepareId: '5a7e'.repeat(8) })
    expect([chosenSince(old, [c('vault', T + 2_000)]), chosenSince(old, [c('vault', T + 60_000)])]).toEqual([false, true])
  })
  test('one that nobody answered for is done when its choice is there, and did not arrive when it is not a minute later', () => {
    expect(ended(unsure, { view: chose(4, 'vault'), viewAt: T + 1 })).toEqual({ state: 'done', ...its })
    // Not by a reading from before it, nor before the minute.
    expect(ended(unsure, { view: chose(4, 'vault'), viewAt: T })).toBe(unsure)
    expect(ended(unsure, { viewAt: T }, T + 90_000)).toBe(unsure)
    expect(ended(unsure, { viewAt: T + 59_999 }, T + 59_999)).toBe(unsure)
    const gone = ended(unsure, { viewAt: T + 60_000 }, T + 60_000)
    expect(gone).toEqual({ state: 'refused', ...its, message: copy.unchanged, before: 3 })
    // It arrives after all.
    expect(ended(gone, { view: chose(3, 'vault') })).toBe(gone)
    expect(ended(gone, { view: chose(4, 'vault') })).toEqual({ state: 'done', ...its })
    // Refused, with nobody able to read the account after it: the reason is what is said.
    expect(ended({ ...unsure, why: 'because' }, { viewAt: T + 60_000 }, T + 60_000)).toMatchObject({ message: 'because' })
  })
  test('a transaction that is still on its way is not called off', () => {
    const p: Pending = { ...unsure, strategy: 'mix', op: id(T) }
    expect(ended(p, { viewAt: T + 90_000, ops: [op('submitted')] }, T + 90_000)).toBe(p)
    expect(ended(p, { viewAt: T + 90_000 }, T + 90_000)).toMatchObject({ state: 'refused', message: copy.unchanged })
    expect(ended(p, { viewAt: T + 1, view: chose(4, 'policy'), ops: [op('submitted', { choice: { id: 4, strategy: 'policy' } })] })).toMatchObject({ state: 'done', op: id(T) })
  })
})

test('an approval on its way is there for whoever opens the stage again', () => {
  let told = 0
  const stop = pendingApproval.subscribe(() => told++)
  pendingApproval.set('k', sending)
  expect([pendingApproval.get('k'), pendingApproval.get('other')]).toEqual([sending, null])
  pendingApproval.set('k', null)
  stop()
  pendingApproval.set('k', null)
  expect([pendingApproval.get('k'), told]).toEqual([null, 2])
})

test('the one that was closed is known at the next visit, by account; a browser that keeps nothing asks again', () => {
  const was = Object.getOwnPropertyDescriptor(globalThis, 'localStorage')
  const store = new Map<string, string>()
  const give = (value: unknown) => Object.defineProperty(globalThis, 'localStorage', { configurable: true, value })
  try {
    give({ getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => void store.set(k, v) })
    closedMove.set('k', 'own-7-renew')
    expect([closedMove.get('k'), closedMove.get('other')]).toEqual(['own-7-renew', null])
    const no = () => {
      throw new Error('blocked')
    }
    give({ getItem: no, setItem: no })
    closedMove.set('k', 'own-8-renew')
    expect(closedMove.get('k')).toBeNull()
  } finally {
    if (was) Object.defineProperty(globalThis, 'localStorage', was)
    else delete (globalThis as { localStorage?: unknown }).localStorage
  }
})

test('signed out or locked: nothing is said of it to who signs in next', () => {
  pendingApproval.set('k', { state: 'refused', ...its, message: 'why' })
  pendingApproval.forget()
  expect(pendingApproval.get('k')).toBeNull()
})
