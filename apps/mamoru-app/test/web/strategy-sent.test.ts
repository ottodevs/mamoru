import { describe, expect, test } from 'bun:test'
import type { LostSend } from '../../src/web/lib/lost-answer.ts'
import { pendingApproval, sentNow, type Pending, type Sent } from '../../src/web/lib/strategy-sent.ts'

// otto/mamoru#682, spec 019 ST-03: which strategy is being sent, for this page and for another tab.
const record = (state: LostSend['state'], at = 1_000): LostSend => ({ id: '5a7e', accountKey: 'k', kind: 'strategy', at, state })
const sending: Pending = { state: 'sending', strategy: 'vault', at: 900 }
const at = (was: Sent | null, now: { here?: Pending | null; sends?: readonly LostSend[]; readAt?: number }) => sentNow(was, { here: null, sends: [], readAt: 0, ...now })

describe('the strategy that is being sent', () => {
  test('from this page, for as long as its answer takes', () => {
    const s = at(null, { here: sending })
    expect(s).toEqual({ strategy: 'vault', at: 900 })
    // The same object while it is the same one: nothing is drawn again for it.
    expect(at(s, { here: sending })).toBe(s)
    for (const here of [null, { state: 'refused', message: '' }, { state: 'done', strategy: 'vault' }, { state: 'unsure', strategy: 'vault', before: 0, move: false, message: '', at: 1 }] satisfies (Pending | null)[])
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
  test('answered in the other tab: it stays until this one has read what came of it', () => {
    const s = at(null, { sends: [record('sent')], readAt: 50 })
    const gone = at(s, { readAt: 50 })
    expect(gone).toMatchObject({ strategy: 'mix' })
    expect(at(gone, { readAt: 50 })).toBe(gone)
    // A prompt that is open for another one has sent nothing, and changes nothing here.
    expect(at(gone, { sends: [record('asked', 2_000)], readAt: 50 })).toBe(gone)
    expect(at(gone, { readAt: 51 })).toBeNull()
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
