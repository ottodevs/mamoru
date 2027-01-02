import { describe, expect, test } from 'bun:test'
import type { FundingView, OpView, StrategyView } from '@mamoru/domain'
import { strategyFunding } from '../../src/web/fixtures/strategies.ts'
import type { LostSend } from '../../src/web/lib/lost-answer.ts'
import { strategiesCopy as copy } from '../../src/web/lib/strategies.ts'
import { MIX_POLICY } from '../../src/web/lib/strategy-choice.ts'
import { chosenSince, notThrough, pendingApproval, sentNow, settle, stoppedFirst, type Pending, type Sent } from '../../src/web/lib/strategy-sent.ts'

// otto/mamoru#682, spec 019 ST-03: which strategy is being sent, for this page and for another tab.
const record = (state: LostSend['state'], at = 1_000): LostSend => ({ id: '5a7e', accountKey: 'k', kind: 'strategy', at, state })
const its = { strategy: 'vault', at: 900, before: 3 } as const
const sending: Pending = { state: 'sending', ...its }
const at = (was: Sent | null, now: { here?: Pending | null; sends?: readonly LostSend[] }) => sentNow(was, { here: null, sends: [], ...now })

describe('the strategy that is being sent', () => {
  test('from this page, for as long as its answer takes', () => {
    const s = at(null, { here: sending })
    expect(s).toEqual({ strategy: 'vault', at: 900 })
    // The same object while it is the same one: nothing is drawn again for it.
    expect(at(s, { here: sending })).toBe(s)
    for (const here of [null, { state: 'refused', ...its, message: '' }, { state: 'done', ...its }, { state: 'unsure', ...its, message: '', since: 1 }] satisfies (Pending | null)[])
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
    const c = { id: row, strategy, policyId: strategy === 'policy' ? MIX_POLICY : null, approvedAt: new Date(T + 1_000).toISOString() }
    return { choice: c, keptPools: false, choices: [c] }
  }
  const NONE: StrategyView = { choice: null, keptPools: false, choices: [] }
  /** `asked`: when the strategy was asked for. */
  const ended = (p: Pending, { asked = T + 1, view = NONE, ...read }: { view?: StrategyView; asked?: number; f?: FundingView; ops?: OpView[] }) => settle(p, { view: { ...view, askedAt: asked }, f: strategyFunding('pools'), ops: [], ...read }, Math.max(asked, T + 1))
  const done: Pending = { state: 'done', strategy: 'mix', at: 900, op: id(T) }
  const unsure: Pending & { state: 'unsure' } = { state: 'unsure', ...its, message: copy.unsure, since: T }
  const move: Pending & { state: 'unsure' } = { state: 'unsure', strategy: 'mix', at: 900, op: id(T), message: copy.unsaved, since: T }

  test('one that was taken stays done until the history says that its transaction did not go through', () => {
    for (const ops of [[], [op('submitted')], [op('confirmed')], [op('failed', { prepareId: id(T + 1) })]]) expect(ended(done, { ops })).toBe(done)
    expect(ended(done, { ops: [op('failed')] })).toEqual({ ...done, state: 'refused', message: copy.review.failed, line: 'own-7-renew' })
    // An assertion has none, and while it is being sent nothing is read of it.
    expect(ended({ state: 'done', ...its }, { ops: [op('failed', { prepareId: undefined })] })).toEqual({ state: 'done', ...its })
    expect(ended(sending, { view: chose(4, 'vault') })).toBe(sending)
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
  test('one that nobody answered for is done when its choice is there, and did not arrive when a strategy asked for a minute later does not have it', () => {
    expect(ended(unsure, { view: chose(4, 'vault') })).toEqual({ state: 'done', ...its })
    expect(ended(unsure, { view: chose(3, 'vault') })).toBe(unsure)
    expect(ended(unsure, { asked: T + 59_999 })).toBe(unsure)
    const gone = ended(unsure, { asked: T + 60_000 })!
    expect(gone).toEqual({ state: 'refused', ...its, message: copy.unchanged })
    // It arrives after all.
    expect(ended(gone, { view: chose(3, 'vault') })).toBe(gone)
    expect(ended(gone, { view: chose(4, 'vault') })).toEqual({ state: 'done', ...its })
  })
  test('"not received" is said only by a strategy asked for after the minute, however late it is now', () => {
    // Absent at 15 s, and every reading after that one failed.
    for (const asked of [T + 15_000, T + 59_999]) expect(settle(unsure, { view: { ...NONE, askedAt: asked }, f: strategyFunding('pools'), ops: [] }, T + 600_000)).toBe(unsure)
    expect(settle(unsure, { view: undefined, f: strategyFunding('pools'), ops: [] }, T + 600_000)).toBe(unsure)
  })
  test('a refusal whose strategy could not be read says why as soon as it is, and not by one asked for before it', () => {
    const p: Pending = { ...unsure, why: 'because' }
    expect(ended(p, { asked: T })).toBe(p)
    expect(ended(p, {})).toEqual({ state: 'refused', ...its, message: 'because' })
    expect(ended(p, { view: chose(4, 'vault') })).toEqual({ state: 'done', ...its })
  })
  test('a transaction that was taken is not called off before the history says that it ran, however long the strategy takes to have it', () => {
    const p = move
    for (const asked of [T + 90_000, T + 3_600_000]) for (const ops of [[op('submitted')], []]) expect(ended(p, { asked, ops })).toBe(p)
    expect(ended({ ...p, why: 'because' }, { asked: T + 90_000, ops: [op('submitted')] })).toMatchObject({ state: 'unsure' })
    expect(ended(p, { ops: [op('failed')] })).toEqual({ state: 'refused', strategy: 'mix', at: 900, op: id(T), message: copy.review.failed, line: 'own-7-renew' })
  })
  test('one that ran and whose choice does not come is over a minute after the page knew that it ran, by a strategy that was asked for after that', () => {
    const f = strategyFunding('mix')
    const ops = [op('confirmed')]
    // However old the last reading is: the minute begins when the history says it.
    const ran = ended(move, { asked: T + 3_600_000, ops, f })!
    expect(ran).toEqual({ ...move, ran: T + 3_600_000 })
    expect([T + 3_600_000, T + 3_659_999].map((asked) => ended(ran, { asked, ops, f }))).toEqual([ran, ran])
    // Nor one that was read before, however late it is by now.
    expect(settle(ran, { view: { ...NONE, askedAt: T + 3_659_999 }, f, ops }, T + 9_000_000)).toBe(ran)
    // The account is not read on its policy yet: 70 / 30 would be another transaction.
    expect(ended(ran, { asked: T + 3_660_000, ops })).toBe(ran)
    const over = ended(ran, { asked: T + 3_660_000, ops, f })!
    expect(over).toEqual({ state: 'refused', strategy: 'mix', at: 900, op: id(T), message: copy.unchanged })
    // A pause, or an approval that ended, leaves it on its policy, so there 70 / 30 is an assertion too.
    for (const off of [{ paused: true }, { expired: true }]) expect(ended(ran, { asked: T + 3_660_000, ops, f: { ...f, approval: { ...f.approval!, ...off } } })).toEqual(over)
    // One that does not run has nothing to approve: it is over all the same.
    for (const off of [{ active: false }, { active: false, approval: null }] as const) expect(ended(ran, { asked: T + 3_660_000, ops, f: { ...strategyFunding('pools'), ...off } })).toEqual(over)
    // Its own choice, stored after all, and another one that was made meanwhile.
    expect([ended(over, { view: chose(4, 'policy'), ops, f }), ended(over, { view: chose(4, 'vault'), ops, f })]).toEqual([done, null])
  })
  test('one that ran, with the account read without its operator when its minute ends: it is still checked, and the next reading of the operator says it', () => {
    const ran: Pending = { ...move, ran: T + 10_000 }
    const ops = [op('confirmed')]
    const older = { id: 2, strategy: 'policy' as const, policyId: MIX_POLICY, approvedAt: new Date(T - 3_600_000).toISOString() }
    const over = { state: 'refused', strategy: 'mix', at: 900, op: id(T), message: copy.unchanged }
    // As the Worker answers then: it runs, or not, is not known.
    const chain = { ...strategyFunding('mix'), active: false, approval: undefined, source: 'chain' } as FundingView
    for (const [view, then] of [
      // An older 70 / 30 is stored, and by then it is what the account does; or it is stopped.
      [{ choice: older, keptPools: false, choices: [older] }, [[strategyFunding('mix'), { ...done }], [{ ...strategyFunding('mix'), active: false }, over]]],
      // None is stored. On its old policy 70 / 30 would be a second transaction, so nothing is offered; on its own it is a choice alone.
      [NONE, [[strategyFunding('pools'), ran], [strategyFunding('mix'), over]]],
    ] as [StrategyView, [FundingView, Pending][]][]) {
      // At the minute, and however long its operator does not answer.
      for (const asked of [T + 70_000, T + 900_000, T + 9_000_000]) expect(ended(ran, { asked, view, ops, f: chain })).toBe(ran)
      for (const [f, says] of then) expect(ended(ended(ran, { asked: T + 70_000, view, ops, f: chain })!, { asked: T + 900_000, view, ops, f })).toEqual(says)
    }
  })
  test('another strategy that was chosen after it leaves nothing to say of it: of one that may still arrive, only after its minute', () => {
    const mix = chose(4, 'policy')
    expect(ended(unsure, { view: mix })).toBe(unsure)
    expect(ended(unsure, { view: mix, asked: T + 60_000 })).toBeNull()
    // It arrived, and that one came after it.
    expect(ended(unsure, { view: { ...chose(5, 'policy'), choices: [...chose(5, 'policy').choices, ...chose(4, 'vault').choices] } })).toBeNull()
    // A transaction adds no choice after another one.
    const p = move
    expect(ended(p, { view: chose(4, 'vault'), ops: [op('confirmed')] })).toBeNull()
    // So does a refusal that nobody has read yet, and not for the choice that the Worker kept of the same transaction.
    const no: Pending = { state: 'refused', ...its, message: '' }
    expect([ended(no, { view: mix }), ended(no, { view: chose(3, 'policy') })]).toEqual([null, no])
    const failed: Pending = { state: 'refused', strategy: 'mix', at: 900, op: id(T), message: copy.review.failed, line: 'own-7-renew' }
    expect([ended(failed, { view: mix, ops: [op('failed')] }), ended(failed, { view: chose(4, 'vault') })]).toEqual([failed, null])
    // Another 70 / 30, of another device, is on its way.
    expect(ended(failed, { view: mix, ops: [op('failed'), op('submitted', { prepareId: id(T + 9_000), choice: { id: 4, strategy: 'policy' } })] })).toBeNull()
  })
  test('what is known of one is not written over another one, nor after a sign-out', () => {
    pendingApproval.set('k', sending)
    pendingApproval.end('k', { ...sending }, null)
    expect(pendingApproval.get('k')).toBe(sending)
    pendingApproval.end('k', sending, unsure)
    expect(pendingApproval.get('k')).toBe(unsure)
    pendingApproval.forget()
    pendingApproval.end('k', unsure, done)
    expect(pendingApproval.get('k')).toBeNull()
  })
  test('what is only known of a transaction once its record is gone is said over none but its own, and not after a sign-out', () => {
    const no: Pending = { state: 'refused', strategy: 'mix', at: 950, op: id(T), message: 'why' }
    const after = (now: Pending | null) => {
      const later = pendingApproval.later('k')
      pendingApproval.set('k', now)
      later(no)
      return pendingApproval.get('k')
    }
    expect([after(null), after({ ...done, state: 'sending' })]).toEqual([no, no])
    for (const other of [sending, unsure, { ...done, op: id(T + 1) }] satisfies Pending[]) expect(after(other)).toBe(other)
    const later = pendingApproval.later('k')
    pendingApproval.forget()
    later(no)
    expect(pendingApproval.get('k')).toBeNull()
  })
  test('a transaction is done when the strategy has its choice and the account is on its way to it: the choice alone is not enough', () => {
    const p = move
    expect(ended(p, { view: chose(4, 'policy'), ops: [op('submitted', { choice: { id: 4, strategy: 'policy' } })] })).toEqual({ state: 'done', strategy: 'mix', at: 900, op: id(T) })
    expect(ended(p, { view: chose(4, 'policy'), asked: T + 90_000 })).toBe(p)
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
test('signed out or locked: nothing is said of it to who signs in next', () => {
  pendingApproval.set('k', { state: 'refused', ...its, message: 'why' })
  pendingApproval.forget()
  expect(pendingApproval.get('k')).toBeNull()
})
