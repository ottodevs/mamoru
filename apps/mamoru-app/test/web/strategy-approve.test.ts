import { afterEach, describe, expect, test } from 'bun:test'
import type { StrategyView } from '@mamoru/domain'
import { QueryClient } from '@tanstack/react-query'
import { ApiRequestError, type ApiClient } from '../../src/web/api/client.ts'
import { queryKeys } from '../../src/web/api/queries.ts'
import { PAUSE_ENDS_LINE } from '@mamoru/account/strategy-move'
import { fixtureApprovalId } from '../../src/web/fixtures/strategies.ts'
import { inPrompt } from '../../src/web/lib/passkey-sign.ts'
import { lostCopy, lostSends } from '../../src/web/lib/lost-answer.ts'
import { approveStrategy, askToSign, type Asked } from '../../src/web/lib/strategy-approve.ts'
import { strategiesCopy as copy } from '../../src/web/lib/strategies.ts'
import { MIX_POLICY } from '../../src/web/lib/strategy-choice.ts'
import { pendingApproval, type Pending } from '../../src/web/lib/strategy-sent.ts'

// otto/mamoru#617, spec 019 ST-03: an approval ends in what the Worker answers, whatever the browser signed.
const PROOF = { credentialId: 'Y3JlZA', authenticatorData: 'YQ', clientDataJSON: 'Yg', signature: 'Yw' }
const soon = () => new Date(Date.now() + 300_000).toISOString()
const assertion = (askedAt = Date.now(), expiresAt = soon()): Asked => ({ strategy: 'vault', of: 'vault', askedAt, challenge: { challenge: 'YQ', token: 't0', rpId: 'localhost', expiresAt, credentialIds: ['Y3JlZA'] } })
const input = { policyId: MIX_POLICY } as never
const P0 = fixtureApprovalId(0)
const transaction = (): Asked => ({ strategy: 'mix', of: '0x01', askedAt: Date.now(), terms: ['It opens no position in any pool'], pauseEnds: false, tx: { safe: '0x5a7e', chainId: 8453, safeTxHash: '0x01', summary: [], expiresAt: soon(), prepareId: P0, strategyMove: input } })
const seen = (id: number, strategy: 'vault' | 'policy'): StrategyView => {
  const c = { id, strategy, policyId: strategy === 'policy' ? MIX_POLICY : null, approvedAt: soon() }
  return { choice: c, keptPools: false, choices: [c] }
}
const NONE: StrategyView = { choice: null, keptPools: false, choices: [] }

/** `answer`: what the send does. `after`: what the Worker says when it is read again (null: it could not be read). */
function world(asked: Asked, answer: () => Promise<unknown>, after: StrategyView | null, over: { before?: number; sign?: (closes: AbortSignal) => Promise<typeof PROOF>; signal?: AbortSignal; /** What Mamoru says of the approval, when it is asked. */ came?: () => Promise<unknown>; /** What the page reads of the strategy while the prompt is open. */ meanwhile?: StrategyView; onSend?: (newest: number) => void } = {}) {
  const qc = new QueryClient()
  const sent: unknown[] = []
  let reads = 0
  const send = (kind: string) => (_k: string, body: unknown) => {
    sent.push([kind, body])
    return answer()
  }
  const api = { strategyChoose: send('choose'), strategyMove: send('move'), ops: async () => ({ ops: [] }), approval: over.came ?? (async () => ({ state: 'never' })) } as unknown as ApiClient
  const run = approveStrategy({
    api, qc, accountKey: 'k', asked, before: over.before ?? 0, signal: over.signal ?? new AbortController().signal, ...(over.onSend ? { onSend: over.onSend } : {}),
    sign: async (closes) => {
      const proof = await (over.sign ?? (async () => PROOF))(closes)
      if (over.meanwhile) qc.setQueryData(queryKeys.strategy('k'), over.meanwhile)
      return proof
    },
    read: async () => {
      reads++
      return after
    },
  })
  return run.then((result) => ({ result, sent, reads }))
}
const refuse = (status: number, code?: string) => () => Promise.reject(new ApiRequestError(status, code ? { error: `said ${code}`, code } : null))
const lost = () => Promise.reject(new TypeError('Failed to fetch'))
const yes = async () => ({ state: 'submitted' })
const unsure = (message: string) => ({ ok: false as const, sent: true as const, unsure: true as const, message })

afterEach(() => {
  lostSends.forget()
  for (const l of lostSends.get('k')) lostSends.drop(l.id)
})

test('a transaction prepared before an earlier one ended with nobody able to say: nothing leaves, and another is prepared', async () => {
  const at = Date.now()
  const l = { id: '5a7e', accountKey: 'k', kind: 'strategy', at, state: 'unchecked', overAt: at }
  const was = Object.getOwnPropertyDescriptor(globalThis, 'localStorage')
  const store = new Map([['mamoru:lost:5a7e', JSON.stringify(l)]])
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => void store.set(k, v), removeItem: (k: string) => void store.delete(k), key: (i: number) => [...store.keys()][i] ?? null, get length() { return store.size } } })
  try {
    const { result, sent } = await world(transaction(), yes, NONE, { sign: () => Promise.reject(new Error('asked')) })
    expect([result, sent, store.size]).toEqual([{ ok: false, sent: false, message: 'Mamoru could not check your new strategy. Look at History before you approve it again.', spent: true }, [], 1])
  } finally {
    if (was) Object.defineProperty(globalThis, 'localStorage', was)
    else delete (globalThis as { localStorage?: unknown }).localStorage
  }
})

describe('an assertion', () => {
  test('is sent with the choice and its token, and is done once the Worker has it', async () => {
    const { result, sent, reads } = await world(assertion(), yes, seen(1, 'vault'))
    expect(result).toEqual({ ok: true, sent: true })
    expect(sent).toEqual([['choose', { strategy: 'vault', token: 't0', ...PROOF }]])
    expect(reads).toBe(1)
  })
  test('whose answer was lost is done if it was taken, and unsure if not', async () => {
    expect((await world(assertion(), lost, seen(4, 'vault'), { before: 3 })).result).toEqual({ ok: true, sent: true })
    for (const after of [NONE, null, seen(3, 'vault'), seen(4, 'policy')]) expect((await world(assertion(), lost, after, { before: 3 })).result).toEqual(unsure(copy.unsure))
  })
  test('that the browser cut, as nobody answered: nobody knows, and it is over', async () => {
    const { result, reads } = await world(assertion(), () => Promise.reject(new DOMException('signal timed out', 'TimeoutError')), NONE)
    expect([result, reads]).toEqual([unsure(copy.unsure), 1])
  })
  test('refused says why, after the strategy was read again', async () => {
    const { result, reads } = await world(assertion(), refuse(409, 'STRATEGY_CHALLENGE_EXPIRED'), NONE)
    expect(result).toEqual({ ok: false, sent: true, message: 'said STRATEGY_CHALLENGE_EXPIRED' })
    expect(reads).toBe(1)
    // It could not be read: nobody knows yet, so it is not asked for again, and why it was refused is kept.
    expect((await world(assertion(), refuse(409, 'STRATEGY_CHALLENGE_EXPIRED'), null)).result).toEqual({ ...unsure(copy.unsure), why: 'said STRATEGY_CHALLENGE_EXPIRED' } as never)
    // Sent twice by the network: the first one was taken.
    expect((await world(assertion(), refuse(409, 'STRATEGY_CHALLENGE_USED'), seen(1, 'vault'))).result.ok).toBe(true)
  })
  test('an answer that is not the Worker\'s says nothing of what happened', async () => {
    for (const answer of [refuse(502), refuse(500, 'INTERNAL'), refuse(409), refuse(503, 'OPERATOR_ERROR')]) expect((await world(assertion(), answer, NONE)).result).toEqual(unsure(copy.unsure))
    expect((await world(assertion(), refuse(503, 'STRATEGY_SECURITY_NOT_READ'), NONE)).result).toMatchObject({ message: 'said STRATEGY_SECURITY_NOT_READ' })
  })
  test('accepted but not there when read again is never called done', async () => {
    for (const after of [NONE, null]) expect((await world(assertion(), yes, after)).result).toEqual(unsure(copy.unsaved))
  })
})

describe('the first 70 / 30', () => {
  test('sends the transaction it was prepared with, and the passkey that signed', async () => {
    const { result, sent } = await world(transaction(), yes, seen(1, 'policy'))
    expect(result).toEqual({ ok: true, sent: true })
    expect(sent).toEqual([['move', { prepareId: P0, ...PROOF, strategyMove: input }]])
  })
  // otto/mamoru#680: it was said that Mamoru was checking it, and nothing looked.
  test('whose answer was lost is asked about, and nobody says before that what came of it', async () => {
    const { result, reads } = await world(transaction(), refuse(504, 'SEND_UNKNOWN'), seen(1, 'policy'), { came: async () => ({ state: 'in-hand' }) })
    expect(result).toEqual({ ok: false, sent: true, unsure: true, lost: true, message: lostCopy.checking('strategy') })
    expect(reads).toBe(0)
    expect(lostSends.get('k')).toMatchObject([{ id: P0, kind: 'strategy', state: 'lost' }])
    expect(lostSends.checking('k', 'strategy')).toBe(true)
  })
  test('that was answered, or refused, leaves nothing to look for', async () => {
    await world(transaction(), yes, seen(1, 'policy'))
    await world(transaction(), refuse(409, 'PAUSE_STATE_CHANGED'), NONE)
    expect(lostSends.get('k')).toEqual([])
  })
  // Once it was signed, only Mamoru's word that it was not sent makes a refusal of it.
  test('that was refused, and nobody knows yet whether it left: it is checked, and then the stage that is open says why', async () => {
    for (const [closed, meanwhile] of [[false], [true], [false, seen(4, 'vault')]] as const) {
      const left: number[] = []
      const stage = new AbortController()
      let known: (v: unknown) => void = () => undefined
      const { result } = await world(transaction(), refuse(409, 'PAUSE_STATE_CHANGED'), NONE, { before: 3, ...(meanwhile ? { meanwhile } : {}), onSend: (newest) => left.push(newest), signal: stage.signal, came: () => new Promise((r) => (known = r)) })
      expect(result).toMatchObject({ lost: true, message: lostCopy.checking('strategy') })
      if (closed) stage.abort()
      known({ state: 'never' })
      await new Promise((r) => setTimeout(r, 5))
      // Closed over it: Home says that it was not sent.
      expect([pendingApproval.get('k'), lostSends.get('k').map((l) => l.state)]).toEqual(closed ? [null, ['never']] : [{ state: 'refused', strategy: 'mix', at: expect.any(Number) as number, op: P0, newestWhenSigned: meanwhile ? 4 : 3, message: 'said PAUSE_STATE_CHANGED' }, []])
      // The stage notes the same.
      expect(left).toEqual([meanwhile ? 4 : 3])
      pendingApproval.set('k', null)
      for (const l of lostSends.get('k')) lostSends.drop(l.id)
    }
  })
  test('why it was refused is not said over another approval, nor to who signs in after a sign-out or a lock', async () => {
    const other: Pending = { state: 'sending', strategy: 'vault', at: 1, before: 0 }
    for (const [meanwhile, left] of [[() => pendingApproval.set('k', other), other], [() => pendingApproval.forget(), null]] as const) {
      let known: (v: unknown) => void = () => undefined
      await world(transaction(), refuse(409, 'PAUSE_STATE_CHANGED'), NONE, { came: () => new Promise((r) => (known = r)) })
      meanwhile()
      known({ state: 'never' })
      await new Promise((r) => setTimeout(r, 5))
      expect(pendingApproval.get('k')).toBe(left)
      pendingApproval.set('k', null)
    }
  })
  test('that did not run is never called done, even if the choice was kept', async () => {
    const failed = async () => ({ opId: 'own-7-renew', state: 'failed' })
    // The history has a line of its own for it.
    expect((await world(transaction(), failed, seen(1, 'policy'))).result).toEqual({ ok: false, sent: true, message: copy.review.failed, line: 'own-7-renew' })
    expect((await world(transaction(), refuse(409, 'PAUSE_STATE_CHANGED'), seen(1, 'policy'))).result).toEqual({ ok: false, sent: true, message: 'said PAUSE_STATE_CHANGED' })
  })
})

describe('nothing is sent', () => {
  const none = async (asked: Asked, over: Parameters<typeof world>[3]) => {
    const { result, sent, reads } = await world(asked, yes, NONE, over)
    expect([sent.length, reads, result.sent]).toEqual([0, 0, false])
    return result
  }
  test('when it is about to expire, before the passkey is asked for', async () => {
    let prompts = 0
    const sign = async () => {
      prompts++
      return PROOF
    }
    expect(await none(assertion(Date.now() - 4 * 60_000), { sign })).toMatchObject({ message: copy.review.expired })
    expect(prompts).toBe(0)
  })
  test('when the prompt is closed: the passkey dialog says it', async () => {
    const closed = () => inPrompt(() => Promise.reject(new DOMException('closed', 'NotAllowedError')))
    expect(await none(assertion(), { sign: closed })).toMatchObject({ message: null, prompt: { kind: 'cancelled' } })
  })
  test('when the same is approved in another tab: it says where', async () => {
    const was = Object.getOwnPropertyDescriptor(navigator, 'locks')
    Object.defineProperty(navigator, 'locks', { configurable: true, value: { request: async (_n: string, _o: unknown, run: (l: null) => unknown) => run(null) } })
    try {
      expect(await none(transaction(), { sign: () => new Promise(() => undefined) })).toEqual({ ok: false, sent: false, message: lostCopy.elsewhere })
    } finally {
      if (was) Object.defineProperty(navigator, 'locks', was)
      else delete (navigator as { locks?: unknown }).locks
    }
  })
  test('when the stage closes over the prompt, answered or not', async () => {
    for (const asked of [assertion, transaction]) for (const end of [async () => PROOF, () => Promise.reject(new DOMException('gone', 'AbortError'))]) {
      const c = new AbortController()
      const sign = () => {
        c.abort()
        return end()
      }
      expect(await none(asked(), { sign, signal: c.signal })).toEqual({ ok: false, sent: false, message: null })
    }
  })
})

describe('the transaction to sign', () => {
  const asks = (tx: object) => askToSign({ strategyMovePrepare: async () => ({ safeTxHash: '0x01', summary: ['It opens no position in any pool'], expiresAt: soon(), prepareId: 'p', strategyMove: input, ...tx }) } as unknown as ApiClient, 'k', 'mix', true)
  test('says what it does, and apart from the rest that it ends a pause', async () => {
    expect(await asks({})).toMatchObject({ strategy: 'mix', of: '0x01', terms: ['It opens no position in any pool'], pauseEnds: false })
    // Wherever the line is.
    const paused = await asks({ summary: ['It opens no position in any pool', PAUSE_ENDS_LINE], strategyMove: { policyId: MIX_POLICY, pauseEnds: true } })
    expect(paused).toMatchObject({ terms: ['It opens no position in any pool'], pauseEnds: true })
    expect(copy.review.pauseEnds).toBe(PAUSE_ENDS_LINE)
  })
  test('is not one when what it built, what it does or what it ends is not said', async () => {
    for (const tx of [{ strategyMove: undefined }, { summary: [] }, { summary: [' '] }, { summary: [`${PAUSE_ENDS_LINE} `] }, { summary: [` ${PAUSE_ENDS_LINE}`], strategyMove: { policyId: MIX_POLICY, pauseEnds: true } }, { summary: [PAUSE_ENDS_LINE], strategyMove: { policyId: MIX_POLICY, pauseEnds: true } }, { strategyMove: { policyId: MIX_POLICY, pauseEnds: true } }, { summary: [PAUSE_ENDS_LINE] }]) await expect(asks(tx)).rejects.toThrow(copy.review.failed)
  })
})
