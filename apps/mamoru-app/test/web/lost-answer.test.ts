import { beforeEach, describe, expect, test } from 'bun:test'
import type { OpView } from '@mamoru/domain'
import { ApiRequestError } from '../../src/web/api/client.ts'
import { answerLost, landed, lostCopy, lostSends, NotSent, sendOrFind } from '../../src/web/lib/lost-answer.ts'

// otto/mamoru#680: a signed action whose answer was lost. What came of it is found, never guessed.
const lost = () => new ApiRequestError(504, { error: 'x', code: 'SEND_UNKNOWN' })
const TO = `0x${'5a7e'.repeat(10)}` as const
const op = (opId: string, kind: OpView['kind'] = 'transfer', more: Partial<OpView> = {}): OpView => ({ opId, kind, state: 'submitted', updatedAt: '2027-01-01T10:00:00.000Z', ...more })

/** A clock that only moves when the search waits. */
const clock = (at = 1_000_000) => ({ now: () => at, wait: async (ms: number) => void (at += ms) })

beforeEach(() => lostSends.forget())

describe('sendOrFind', () => {
  test('an answer is the answer: nothing is looked for', async () => {
    let looked = 0
    expect(await sendOrFind({ send: async () => 'op', find: async () => (looked++, null), preparedAt: 0, gone: 'x' })).toBe('op')
    expect(looked).toBe(0)
  })

  test('a refusal is a refusal, as it came', async () => {
    const no = new ApiRequestError(409, { error: 'no', code: 'INSUFFICIENT_FUNDS' })
    await expect(sendOrFind({ send: () => Promise.reject(no), find: async () => 'op', preparedAt: 0, gone: 'x' })).rejects.toBe(no)
  })

  test('a lost answer: it is said once, looked for, and what is found is the answer', async () => {
    const c = clock()
    let sent = 0
    let said = 0
    const reads = [null, new Error('not read'), null, 'op']
    const found = await sendOrFind({
      send: () => (sent++, Promise.reject(lost())),
      find: async () => {
        const r = reads.shift()
        if (r instanceof Error) throw r
        return r as string | null
      },
      preparedAt: c.now(),
      onLost: () => said++,
      gone: 'x',
      ...c,
    })
    // The approval is never sent a second time.
    expect([found, sent, said, reads.length]).toEqual(['op', 1, 1, 0])
  })

  test('not there: said only once the approval can no longer be used, and only from a read begun after that', async () => {
    const c = clock()
    const t0 = c.now()
    const reads: number[] = []
    const e = await sendOrFind({ send: () => Promise.reject(lost()), find: async () => (reads.push(c.now() - t0), null), preparedAt: t0, gone: 'It was not sent.', ...c }).catch((x: unknown) => x)
    expect(e).toBeInstanceOf(NotSent)
    expect((e as Error).message).toBe('It was not sent.')
    expect(reads.at(-1)!).toBeGreaterThan(6 * 60_000)
    expect(reads.at(-2)!).toBeLessThanOrEqual(6 * 60_000)
  })

  test('an account that cannot be read says nothing, however long it takes', async () => {
    const c = clock()
    let n = 0
    const found = await sendOrFind({ send: () => Promise.reject(lost()), find: async () => { if (++n < 400) throw new Error('down'); return 'op' }, preparedAt: c.now(), gone: 'x', ...c })
    expect([found, n]).toEqual(['op', 400])
  })

  test('signing out ends the search: nothing more is read', async () => {
    const c = clock()
    let n = 0
    await expect(sendOrFind({ send: () => Promise.reject(lost()), find: async () => { if (++n === 3) lostSends.forget(); return null }, preparedAt: c.now(), gone: 'x', ...c })).rejects.toMatchObject({ code: 'SEND_UNKNOWN' })
    expect(n).toBe(3)
  })

  test('only an unknown send is a lost answer', () => {
    expect(answerLost(lost())).toBe(true)
    for (const e of [new TypeError('Failed to fetch'), new ApiRequestError(503, { error: 'x', code: 'OPERATOR_UNAVAILABLE' }), new ApiRequestError(504, { error: 'x', code: 'GUARDIAN_UNKNOWN' }), null]) expect(answerLost(e)).toBe(false)
  })
})

describe('landed', () => {
  const known = new Set(['own-1-activate', 'own-2-transfer'])
  const want = { kind: 'transfer' as const, known, since: Date.parse('2027-01-01T10:00:00.000Z') }

  test('the operation of this kind that was not there before', () => {
    expect(landed([op('own-1-activate', 'activate'), op('own-2-transfer')], want)).toBeNull()
    expect(landed([op('own-2-transfer'), op('own-3-transfer')], want)?.opId).toBe('own-3-transfer')
    expect(landed([op('own-3-exit', 'exit')], want)).toBeNull()
  })

  test("never one of Mamoru's own moves, nor a deposit", () => {
    expect(landed([op('eng-9-reduce', 'reduce'), op('dep-0x1-2', 'deposit')], { ...want, kind: 'reduce' })).toBeNull()
    expect(landed([op('own-4-reduce', 'reduce')], { ...want, kind: 'reduce' })?.opId).toBe('own-4-reduce')
  })

  test('a withdrawal to somebody else is not this one', () => {
    expect(landed([op('own-3-transfer', 'transfer', { to: `0x${'5a7f'.repeat(10)}` })], { ...want, to: TO })).toBeNull()
    expect(landed([op('own-3-transfer', 'transfer', { to: TO.toUpperCase().replace('0X', '0x') as typeof TO })], { ...want, to: TO })?.opId).toBe('own-3-transfer')
  })

  test('history never read before it was sent: only one from about then', () => {
    const old = op('own-2-transfer', 'transfer', { updatedAt: '2027-01-01T09:00:00.000Z' })
    expect(landed([old], { ...want, known: null })).toBeNull()
    expect(landed([old, op('own-3-transfer')], { ...want, known: null })?.opId).toBe('own-3-transfer')
  })
})

describe('what Home says of it', () => {
  test('one line per kind and account, and a sign-out leaves none', () => {
    const at = Date.parse('2027-01-01T10:00:00.000Z')
    lostSends.put('acct_a', { kind: 'transfer', at, amountUsdc: '50000000', gone: false })
    lostSends.put('acct_a', { kind: 'transfer', at, amountUsdc: '50000000', gone: true })
    lostSends.put('acct_b', { kind: 'renew', at, gone: false })
    expect(lostSends.get('acct_a')).toEqual([{ kind: 'transfer', at, amountUsdc: '50000000', gone: true }])
    lostSends.drop('acct_a', 'transfer')
    expect([lostSends.get('acct_a').length, lostSends.get('acct_b').length]).toEqual([0, 1])
    lostSends.forget()
    expect(lostSends.get('acct_b')).toEqual([])
  })
})

test('the words: what is checked or what did not happen, and never how it works', () => {
  const said = [...Object.values(lostCopy.checking), ...Object.values(lostCopy.gone).map((f) => f('50000000')), lostCopy.gone.transfer(), lostCopy.goneMove, lostCopy.busy]
  for (const s of said) expect(s).not.toMatch(/network|on-chain|chain|confirmation|operator|transaction|try again/i)
  expect(lostCopy.gone.transfer('50000000')).toBe('Your withdrawal was not sent. Your 50.00 USDC are still in your account.')
  expect(lostCopy.gone.transfer()).toBe('Your withdrawal was not sent. Your money is still in your account.')
  expect(lostCopy.meta({ at: new Date(2027, 0, 1, 14, 5).getTime(), amountUsdc: '50000000' })).toBe('50.00 USDC · 14:05')
  expect(lostCopy.meta({ at: new Date(2027, 0, 1, 14, 5).getTime() })).toBe('14:05')
})
