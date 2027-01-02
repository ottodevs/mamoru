import { describe, expect, test } from 'bun:test'
import type { FundingView, OpView, StrategyChoiceView } from '@mamoru/domain'
import { strategyFunding } from '../../src/web/fixtures/strategies.ts'
import { strategiesCopy as copy, type StrategyId } from '../../src/web/lib/strategies.ts'
import { MIX_POLICY } from '../../src/web/lib/strategy-choice.ts'
import { settle, type Pending } from '../../src/web/lib/strategy-sent.ts'

// otto/mamoru#682, spec 019 ST-13a: every way in which an approval of a strategy can end. The ends are written by hand, and each cell has one and only one.
const STATE = ['sending', 'unsure', 'unsure, refused', 'unsure, and it ran', 'refused, with a transaction', 'refused, with none', 'done'] as const
/** Its own, by the id of its approval. The last one: it did not run either, as its place in the Safe went to another one. */
const MOVE = ['none', 'not in the history', 'proposed', 'submitted', 'confirmed', 'failed', 'its turn lost'] as const
const STRATEGY = ['not read', 'nothing chosen', 'an earlier one', 'its own', 'another after it', 'its own, then another', 'an older one of the same', 'another before its approval', 'another before its approval, then its own'] as const
/** When the strategy was asked for: the answer was lost at `LOST`, which is when the page knew of one that ran too. */
const ASKED = ['before', 'after', 'a minute after'] as const
/** What the account does by its own read. Stopped, and started again: by its owner, after the transaction. The last one: a 70 / 30 approved on another device; after one that ran, once it was stopped and started again. `does not run`: and no Stop of its owner says why. */
const ACCOUNT = ['on 70 / 30', 'not yet', 'does not run', 'not read by its operator', 'stopped', 'started again', 'another on its way'] as const
type Cell = [(typeof STATE)[number], (typeof MOVE)[number], (typeof STRATEGY)[number], (typeof ASKED)[number], (typeof ACCOUNT)[number]]

/** What is said of it then. `same`: nothing new. `it ran`: the same, and its minute begins. `gone`: nothing to say. The others are refusals, by what they say. */
type End = 'same' | 'done' | 'gone' | 'it ran' | 'it failed' | 'a Stop was first' | 'why' | 'not received'
type Of<T> = '*' | T | readonly T[]
type Row = [Of<Cell[0]>, Of<Cell[1]>, Of<Cell[2]>, Of<Cell[3]>, Of<Cell[4]>]
const AFTER = ['another after it', 'its own, then another'] as const
/** Chosen on another device once this one was prepared, and read by the page before it was signed. */
const BETWEEN = ['another before its approval', 'another before its approval, then its own'] as const
const NOT_ITS = ['not read', 'nothing chosen', 'an earlier one', 'an older one of the same'] as const
const ITS = ['its own', 'another before its approval, then its own'] as const
const STOPPED = ['stopped', 'started again'] as const
/** 70 / 30 is not what the account does, and no Stop of its owner says why. */
const OFF = ['does not run', 'not read by its operator'] as const
const NOT_ON_IT = ['not yet', ...OFF] as const
const ON_ITS_WAY = ['proposed', 'submitted'] as const
const DID_NOT_RUN = ['failed', 'its turn lost'] as const
const SENT = ['unsure', 'unsure, refused'] as const
/** All but one that is being sent. */
const WITH_MOVE = ['unsure', 'unsure, refused', 'refused, with a transaction', 'done'] as const

const TABLE: [...Row, End][] = [
  // While it is being sent nothing is read of it.
  ['sending', '*', '*', '*', '*', 'same'],

  // No transaction: only the strategy says it, whatever the account does.
  ['done', 'none', '*', '*', '*', 'same'],
  ['unsure', 'none', ITS, '*', '*', 'done'],
  ['unsure', 'none', 'its own, then another', '*', '*', 'gone'],
  // It may still arrive, and would win over that one.
  ['unsure', 'none', 'another after it', ['before', 'after'], '*', 'same'],
  ['unsure', 'none', 'another after it', 'a minute after', '*', 'gone'],
  ['unsure', 'none', 'not read', '*', '*', 'same'],
  ['unsure', 'none', ['nothing chosen', 'an earlier one', 'an older one of the same', 'another before its approval'], ['before', 'after'], '*', 'same'],
  ['unsure', 'none', ['nothing chosen', 'an earlier one', 'an older one of the same', 'another before its approval'], 'a minute after', '*', 'not received'],
  // It was refused, and the strategy could not be read after that: any reading after it settles it.
  ['unsure, refused', 'none', ITS, '*', '*', 'done'],
  ['unsure, refused', 'none', 'its own, then another', '*', '*', 'gone'],
  ['unsure, refused', 'none', [...NOT_ITS, 'another after it', 'another before its approval'], 'before', '*', 'same'],
  ['unsure, refused', 'none', 'another after it', ['after', 'a minute after'], '*', 'gone'],
  ['unsure, refused', 'none', 'not read', ['after', 'a minute after'], '*', 'same'],
  ['unsure, refused', 'none', ['nothing chosen', 'an earlier one', 'an older one of the same', 'another before its approval'], ['after', 'a minute after'], '*', 'why'],
  // It arrived after all; or it is of no matter any more.
  ['refused, with none', 'none', ITS, '*', '*', 'done'],
  ['refused, with none', 'none', AFTER, '*', '*', 'gone'],
  ['refused, with none', 'none', [...NOT_ITS, 'another before its approval'], '*', '*', 'same'],

  // Its transaction did not go through. That is said, unless another strategy was chosen after it, or 70 / 30 is there by another one.
  [WITH_MOVE, DID_NOT_RUN, [...AFTER, ...BETWEEN], '*', '*', 'gone'],
  [WITH_MOVE, DID_NOT_RUN, ['its own', 'an older one of the same'], '*', ['on 70 / 30', 'another on its way'], 'gone'],
  [WITH_MOVE, DID_NOT_RUN, ['its own', 'an older one of the same'], '*', NOT_ON_IT, 'it failed'],
  [WITH_MOVE, DID_NOT_RUN, ['not read', 'nothing chosen', 'an earlier one'], '*', ['on 70 / 30', ...NOT_ON_IT, 'another on its way'], 'it failed'],
  [WITH_MOVE, 'failed', ['its own', ...NOT_ITS], '*', STOPPED, 'it failed'],
  [WITH_MOVE, 'its turn lost', ['its own', ...NOT_ITS], '*', STOPPED, 'a Stop was first'],

  // Nothing else calls off one that was done.
  ['done', ['not in the history', ...ON_ITS_WAY, 'confirmed'], '*', '*', '*', 'same'],

  // One that was sent is waited for, however long the strategy takes to have it. The history counts more than a refusal.
  ['unsure', 'not in the history', NOT_ITS, '*', '*', 'same'],
  [SENT, ON_ITS_WAY, NOT_ITS, '*', '*', 'same'],
  ['unsure', 'not in the history', [...AFTER, ...BETWEEN], '*', '*', 'gone'],
  [SENT, [...ON_ITS_WAY, 'confirmed'], [...AFTER, ...BETWEEN], '*', '*', 'gone'],
  [SENT, ON_ITS_WAY, 'its own', '*', ['on 70 / 30', ...NOT_ON_IT, 'another on its way'], 'done'],
  // A Stop went through after it: it ran before that one, or lost its turn to it, and only the history says which.
  [SENT, ON_ITS_WAY, 'its own', '*', STOPPED, 'same'],
  // The choice alone does not say that it left: the Worker keeps it also when nobody could say so.
  ['unsure', 'not in the history', 'its own', '*', ['on 70 / 30', 'another on its way'], 'done'],
  ['unsure', 'not in the history', 'its own', '*', [...NOT_ON_IT, 'stopped'], 'same'],
  [SENT, 'confirmed', 'its own', '*', ['on 70 / 30', ...NOT_ON_IT], 'done'],
  // That one is not its own, but it ran, and 70 / 30 is what the account does.
  [SENT, 'confirmed', 'an older one of the same', '*', 'on 70 / 30', 'done'],
  // It ran, and the strategy does not have its choice. The Worker may be storing it: that has a minute, from when the page knew that it ran.
  [SENT, 'confirmed', 'an older one of the same', '*', NOT_ON_IT, 'it ran'],
  [SENT, 'confirmed', ['not read', 'nothing chosen', 'an earlier one'], '*', ['on 70 / 30', ...NOT_ON_IT], 'it ran'],
  ['unsure, and it ran', 'confirmed', 'an older one of the same', '*', 'not yet', 'same'],
  ['unsure, and it ran', 'confirmed', 'an older one of the same', ['before', 'after'], OFF, 'same'],
  ['unsure, and it ran', 'confirmed', ['not read', 'nothing chosen', 'an earlier one'], ['before', 'after'], ['on 70 / 30', ...NOT_ON_IT], 'same'],
  ['unsure, and it ran', 'confirmed', 'not read', 'a minute after', ['on 70 / 30', ...NOT_ON_IT], 'same'],
  // By what was read before the account was: 70 / 30 would be a transaction again.
  ['unsure, and it ran', 'confirmed', ['nothing chosen', 'an earlier one'], 'a minute after', 'not yet', 'same'],
  // Nobody knows what the account does: it may run 70 / 30, or be read on its old policy next.
  ['unsure, and it ran', 'confirmed', ['nothing chosen', 'an earlier one', 'an older one of the same'], 'a minute after', 'not read by its operator', 'same'],
  // One that does not run has nothing to approve, so there is nothing to wait for.
  ['unsure, and it ran', 'confirmed', ['nothing chosen', 'an earlier one', 'an older one of the same'], 'a minute after', 'does not run', 'not received'],
  ['unsure, and it ran', 'confirmed', ['nothing chosen', 'an earlier one'], 'a minute after', 'on 70 / 30', 'not received'],
  // Said so, it stays until the owner has read it. Its choice may still be stored.
  ['refused, with a transaction', 'confirmed', ['not read', 'nothing chosen', 'an earlier one'], '*', ['on 70 / 30', ...NOT_ON_IT], 'same'],
  ['refused, with a transaction', 'confirmed', 'an older one of the same', '*', NOT_ON_IT, 'same'],
  [['unsure, and it ran', 'refused, with a transaction'], 'confirmed', 'its own', '*', ['on 70 / 30', ...NOT_ON_IT], 'done'],
  [['unsure, and it ran', 'refused, with a transaction'], 'confirmed', 'an older one of the same', '*', 'on 70 / 30', 'done'],
  // Another one was chosen since, or the account stopped: there is nothing to approve again.
  [['unsure, and it ran', 'refused, with a transaction'], 'confirmed', [...AFTER, ...BETWEEN], '*', '*', 'gone'],
  [['unsure, and it ran', 'refused, with a transaction'], 'confirmed', ['its own', ...NOT_ITS], '*', [...STOPPED, 'another on its way'], 'gone'],
  // It ran, and the account stopped after it, whatever came after that.
  [SENT, 'confirmed', ['its own', ...NOT_ITS], '*', [...STOPPED, 'another on its way'], 'gone'],

  // Never sent. The Worker may have kept its choice. One that was chosen before the approval is why it was refused: that is still said.
  ['unsure, refused', 'not in the history', AFTER, '*', '*', 'gone'],
  ['unsure, refused', 'not in the history', [...ITS, 'an older one of the same'], '*', ['on 70 / 30', 'another on its way'], 'gone'],
  ['unsure, refused', 'not in the history', [...ITS, 'an older one of the same'], 'before', [...NOT_ON_IT, ...STOPPED], 'same'],
  ['unsure, refused', 'not in the history', [...ITS, 'an older one of the same'], ['after', 'a minute after'], [...NOT_ON_IT, ...STOPPED], 'why'],
  ['unsure, refused', 'not in the history', 'not read', '*', '*', 'same'],
  ['unsure, refused', 'not in the history', ['nothing chosen', 'an earlier one', 'another before its approval'], 'before', '*', 'same'],
  ['unsure, refused', 'not in the history', ['nothing chosen', 'an earlier one', 'another before its approval'], ['after', 'a minute after'], '*', 'why'],
  ['refused, with a transaction', 'not in the history', AFTER, '*', '*', 'gone'],
  ['refused, with a transaction', 'not in the history', [...ITS, 'an older one of the same'], '*', ['on 70 / 30', 'another on its way'], 'gone'],
  ['refused, with a transaction', 'not in the history', [...ITS, 'an older one of the same'], '*', [...NOT_ON_IT, ...STOPPED], 'same'],
  ['refused, with a transaction', 'not in the history', ['not read', 'nothing chosen', 'an earlier one', 'another before its approval'], '*', '*', 'same'],
]
/** What cannot be, and why. */
const NEVER: [...Row, string][] = [
  ['refused, with none', ['not in the history', ...ON_ITS_WAY, 'confirmed', ...DID_NOT_RUN], '*', '*', '*', 'it has no transaction'],
  ['refused, with a transaction', 'none', '*', '*', '*', 'it has one'],
  ['refused, with a transaction', ON_ITS_WAY, '*', '*', '*', 'only one that was never sent, that failed, or that ran without its choice, is refused'],
  ['unsure, and it ran', ['none', 'not in the history', ...ON_ITS_WAY, ...DID_NOT_RUN], '*', '*', '*', 'the history has that it ran'],
  [['unsure', 'done'], 'not in the history', '*', '*', 'started again', 'it was sent: the history that has the Stop and the Start after it has it too'],
]
const some = <T>(of: Of<T>, v: T): boolean => of === '*' || (Array.isArray(of) ? (of as readonly T[]).includes(v) : of === v)
const covers = (r: readonly unknown[], c: Cell): boolean => c.every((v, i) => some(r[i] as Of<string>, v))

const T = Date.parse('2027-01-02T10:00:00.000Z')
const LOST = T + 20_000
const s = (n: number): string => new Date(T + n * 1_000).toISOString()
const id = (when: number): string => when.toString(16).padStart(12, '0') + '5a7e'.repeat(8)
const choice = (row: number, strategy: StrategyId, when: string): StrategyChoiceView => ({ id: row, strategy: strategy === 'vault' ? 'vault' : 'policy', policyId: strategy === 'vault' ? null : MIX_POLICY, approvedAt: when })

/** The page in this cell. `strategy`: the one that was approved; a transaction is always 70 / 30. */
function page([state, move, has, asked, account]: Cell, strategy: StrategyId): { p: Pending; read: Parameters<typeof settle>[1]; now: number } {
  const other: StrategyId = strategy === 'vault' ? 'mix' : 'vault'
  const earlier = choice(3, other, s(-60))
  const older = choice(2, strategy, s(-3_600))
  const own = choice(4, strategy, s(2))
  const choices = {
    'not read': [],
    'nothing chosen': [],
    'an earlier one': [earlier, older],
    'its own': [own, earlier],
    'another after it': [choice(4, other, s(9)), earlier],
    'its own, then another': [choice(5, other, s(9)), own, earlier],
    // The newest one: a 70 / 30 whose transaction never ran, or that a Stop ended.
    'an older one of the same': [older],
    'another before its approval': [choice(4, other, s(1))],
    'another before its approval, then its own': [choice(5, strategy, s(2)), choice(4, other, s(1))],
  }[has]
  const askedAt = LOST + { before: -1, after: 1, 'a minute after': 60_000 }[asked]
  const view = has === 'not read' ? undefined : { choice: choices[0] ?? null, keptPools: false, choices, askedAt }

  const again = account === 'started again' || (move === 'confirmed' && account === 'another on its way')
  const stopped = account === 'stopped' || again
  const failed = (DID_NOT_RUN as readonly string[]).includes(move)
  // A history that does not have one that was sent yet was read before the Stop too.
  const early = move === 'not in the history' && (state === 'unsure' || state === 'done')
  const op = (opId: string, kind: OpView['kind'], o: Partial<OpView>): OpView => ({ opId, kind, state: 'confirmed', updatedAt: s(12), ...o })
  const ops: OpView[] = [
    // One from before it is of no matter.
    op('own-5-exit', 'exit', { prepareId: id(T - 9_000_000), updatedAt: s(-8_900) }),
    op('own-6-activate', 'activate', { prepareId: id(T - 8_000_000), updatedAt: s(-7_900) }),
    ...(move === 'none' || move === 'not in the history' ? [] : [op('own-7-renew', 'renew', { prepareId: id(T), strategyMove: true, state: failed ? 'failed' : (move as OpView['state']), updatedAt: s(5), ...(failed ? { code: move === 'failed' ? 'OWNER_TX_REVERTS' : 'SAFE_NONCE_MOVED' } : {}) })]),
    ...(stopped && !early ? [op('own-8-exit', 'exit', { prepareId: id(T + 8_000) })] : []),
    ...(again ? [op('own-9-activate', 'activate', { prepareId: id(T + 14_000), updatedAt: s(16) })] : []),
    ...(account === 'another on its way' ? [op('own-10-renew', 'renew', { prepareId: id(T + 17_000), strategyMove: true, state: 'submitted', updatedAt: s(18) })] : []),
  ]
  const f: FundingView = { ...strategyFunding(account === 'on 70 / 30' ? 'mix' : 'pools'), ...(account === 'stopped' || account === 'does not run' ? { active: false } : account === 'not read by its operator' ? { source: 'chain' } : {}) }

  const newest = has === 'nothing chosen' ? 0 : (BETWEEN as readonly string[]).includes(has) ? 4 : 3
  const its = { strategy, at: 900, ...(move === 'none' ? { before: newest } : { op: id(T), newestWhenSigned: newest }) } as const
  const p: Pending = {
    sending: { state: 'sending', ...its } as const,
    unsure: { state: 'unsure', ...its, message: copy.unsaved, since: LOST } as const,
    'unsure, refused': { state: 'unsure', ...its, message: copy.unsure, since: LOST, why: 'because' } as const,
    'unsure, and it ran': { state: 'unsure', ...its, message: copy.unsaved, since: LOST - 5_000, ran: LOST } as const,
    'refused, with a transaction': { state: 'refused', ...its, message: 'refused' } as const,
    'refused, with none': { state: 'refused', ...its, message: 'refused' } as const,
    done: { state: 'done', ...its } as const,
  }[state]
  return { p, read: { view, f, ops }, now: askedAt }
}
const SAYS: Partial<Record<End, object>> = {
  done: { state: 'done' },
  'it failed': { state: 'refused', message: copy.review.failed, line: 'own-7-renew' },
  'a Stop was first': { state: 'refused', message: copy.review.stopped },
  why: { state: 'refused', message: 'because' },
  'not received': { state: 'refused', message: copy.unchanged },
}

describe('every way in which an approval can end', () => {
  const all = STATE.flatMap((a) => MOVE.flatMap((b) => STRATEGY.flatMap((c) => ASKED.flatMap((d) => ACCOUNT.map((e): Cell => [a, b, c, d, e])))))
  const cells = all.filter((c) => !NEVER.some((r) => covers(r, c)))
  test('is written down once, or cannot be', () => {
    expect(cells.filter((c) => TABLE.filter((r) => covers(r, c)).length !== 1)).toEqual([])
    expect([...TABLE.filter((r) => !cells.some((c) => covers(r, c))), ...NEVER.filter((r) => !all.some((c) => covers(r, c)))]).toEqual([])
  })
  const wrong: string[] = []
  const turns: string[] = []
  for (const c of cells) {
    const end = TABLE.find((r) => covers(r, c))?.[5]
    for (const strategy of c[1] === 'none' ? (['vault', 'mix'] as const) : (['mix'] as const)) {
      const { p, read, now } = page(c, strategy)
      const { strategy: which, at, op, before, newestWhenSigned } = p
      const got = settle(p, read, now)
      const due = end === 'same' ? p : end === 'gone' ? null : end === 'it ran' ? { ...p, ran: now } : { strategy: which, at, ...(op === undefined ? { before } : { op, newestWhenSigned }), ...SAYS[end!] }
      if (due === p || due === null ? got !== due : !Bun.deepEquals(got, due, true)) wrong.push(`${c.join(' · ')}: ${JSON.stringify(got)}, not ${end}`)
      // Read again, nothing new is the same one: it is drawn once, and nothing goes round.
      if (got && settle(got, read, now) !== got) turns.push(c.join(' · '))
    }
  }
  test('ends as the table says', () => expect(wrong).toEqual([]))
  test('and stays so for whoever reads the same again', () => expect(turns).toEqual([]))
  test('and one that was answered as not gone through has the line of the history once it is there, though it says the same', () => {
    const { p, read, now } = page(['refused, with a transaction', 'failed', 'an earlier one', 'after', 'not yet'], 'mix')
    expect(settle({ ...p, message: copy.review.failed } as Pending, read, now)).toMatchObject({ message: copy.review.failed, line: 'own-7-renew' })
  })
  test('and one that was refused is over by a choice that the page did not have when it was signed, or that came after its preparation where that is not known', () => {
    for (const state of ['unsure, refused', 'refused, with a transaction'] as const)
      for (const newestWhenSigned of [3, undefined]) {
        const { p, read, now } = page([state, 'not in the history', 'another before its approval', 'after', 'not yet'], 'mix')
        const { newestWhenSigned: _, ...rest } = p
        expect(settle({ ...rest, ...(newestWhenSigned === undefined ? {} : { newestWhenSigned }) } as Pending, read, now)).toBeNull()
      }
  })
  test('and one that ran a while ago is done by the history and its own choice, also where the account was not read since', () => {
    const { p, read, now } = page(['unsure', 'confirmed', 'its own', 'after', 'not yet'], 'mix')
    expect(settle(p, read, now + 600_000)).toMatchObject({ state: 'done' })
  })
  test('and a Stop that did not run, or not yet, ends nothing', () => {
    const { p, read, now } = page(['unsure', 'confirmed', 'an earlier one', 'after', 'stopped'], 'mix')
    for (const state of ['submitted', 'failed'] as const) expect(settle(p, { ...read, ops: read.ops.map((o) => (o.opId === 'own-8-exit' ? { ...o, state } : o)) }, now)).toEqual({ ...p, ran: now } as Pending)
    expect(settle(p, read, now)).toBeNull()
  })
})
