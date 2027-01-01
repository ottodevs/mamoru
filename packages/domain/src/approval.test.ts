import { describe, expect, test } from 'bun:test'
import { isOpView, readApproval, type OpView } from './index.ts'

const ID = `${'0'.repeat(12)}${'5a'.repeat(16)}`
const OP: OpView = { opId: 'own-3-transfer', kind: 'transfer', state: 'confirmed', updatedAt: '2027-01-01T10:00:00.000Z', prepareId: ID }
const MOVE = { kind: 'bridge-out', state: 'deposited' }

describe('what came of an approval', () => {
  test('the three answers, as they are', () => {
    expect(readApproval({ state: 'never' }, ID)).toEqual({ state: 'never' })
    expect(readApproval({ state: 'in-hand' }, ID)).toEqual({ state: 'in-hand' })
    expect(readApproval({ state: 'sent', prepareId: ID, op: OP }, ID)).toEqual({ state: 'sent', prepareId: ID, op: OP })
    expect(readApproval({ state: 'sent', prepareId: ID, move: MOVE }, ID)).toEqual({ state: 'sent', prepareId: ID, move: MOVE } as never)
  })

  test('one that failed was sent', () => {
    expect(readApproval({ state: 'sent', prepareId: ID, op: { ...OP, state: 'failed' } }, ID)).toMatchObject({ state: 'sent', op: { state: 'failed' } })
    expect(readApproval({ state: 'sent', prepareId: ID, move: { ...MOVE, state: 'failed' } }, ID)).toMatchObject({ state: 'sent', move: { state: 'failed' } })
  })

  test('anything else says nothing', () => {
    const other = ID.replace('5a', '5b')
    for (const v of [
      null, undefined, '', 'never', 1, true, [], ['never'], {}, { state: 'NEVER' }, { state: ['never'] }, { ok: true },
      { state: 'never', op: OP }, { state: 'never', prepareId: ID }, { state: 'never', error: 'not found' }, { state: 'in-hand', code: 'X' },
      { state: 'sent' }, { state: 'sent', prepareId: ID }, { state: 'sent', op: OP }, { state: 'sent', prepareId: other, op: { ...OP, prepareId: other } },
      { state: 'sent', prepareId: ID, op: { ...OP, prepareId: other } }, { state: 'sent', prepareId: ID, op: { ...OP, prepareId: undefined } },
      { state: 'sent', prepareId: ID, op: { ...OP, kind: 'else' } }, { state: 'sent', prepareId: ID, op: { ...OP, state: 'done' } }, { state: 'sent', prepareId: ID, op: [] },
      { state: 'sent', prepareId: ID, op: OP, move: MOVE }, { state: 'sent', prepareId: ID, move: { ...MOVE, kind: 'x' } }, { state: 'sent', prepareId: ID, move: { kind: 'bridge-out' } }, { state: 'sent', prepareId: ID, move: null },
    ])
      expect([v, readApproval(v, ID)]).toEqual([v, null])
  })
})

test('an operation is known by the fields that every one has', () => {
  expect(isOpView(OP)).toBe(true)
  for (const v of [null, 'x', {}, { ok: true }, { ...OP, opId: '' }, { ...OP, opId: 3 }, { ...OP, kind: undefined }, { ...OP, state: 'sent' }, { ...OP, updatedAt: undefined }]) expect([v, isOpView(v)]).toEqual([v, false])
})
