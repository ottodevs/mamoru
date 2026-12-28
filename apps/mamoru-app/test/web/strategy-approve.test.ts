import { describe, expect, test } from 'bun:test'
import type { StrategyView } from '@mamoru/domain'
import { ApiRequestError, type ApiClient } from '../../src/web/api/client.ts'
import { inPrompt } from '../../src/web/lib/passkey-sign.ts'
import { approveStrategy, askToSign, type Asked } from '../../src/web/lib/strategy-approve.ts'
import { strategiesCopy as copy } from '../../src/web/lib/strategies.ts'
import { MIX_POLICY } from '../../src/web/lib/strategy-choice.ts'

// otto/mamoru#617, spec 019 ST-03: an approval ends in what the Worker answers, whatever the browser signed.
const PROOF = { credentialId: 'Y3JlZA', authenticatorData: 'YQ', clientDataJSON: 'Yg', signature: 'Yw' }
const soon = () => new Date(Date.now() + 300_000).toISOString()
const assertion = (expiresAt = soon()): Asked => ({ strategy: 'vault', expiresAt, challenge: { challenge: 'YQ', token: 't0', rpId: 'localhost', expiresAt, credentialIds: ['Y3JlZA'] } })
const input = { policyId: MIX_POLICY } as never
const transaction = (): Asked => ({ strategy: 'mix', expiresAt: soon(), tx: { safe: '0x5a7e', chainId: 8453, safeTxHash: '0x01', summary: [], expiresAt: soon(), prepareId: 'p0', strategyMove: input } })
const seen = (id: number, strategy: 'vault' | 'policy'): StrategyView => {
  const c = { id, strategy, policyId: strategy === 'policy' ? MIX_POLICY : null, approvedAt: soon() }
  return { choice: c, keptPools: false, choices: [c] }
}
const NONE: StrategyView = { choice: null, keptPools: false, choices: [] }

/** `answer`: what the send does. `after`: what the Worker says when it is read again (null: it could not be read). */
function world(asked: Asked, answer: () => Promise<unknown>, after: StrategyView | null, over: { before?: number; sign?: () => Promise<typeof PROOF>; signal?: AbortSignal } = {}) {
  const sent: unknown[] = []
  let reads = 0
  const send = (kind: string) => (_k: string, body: unknown) => {
    sent.push([kind, body])
    return answer()
  }
  const api = { strategyChoose: send('choose'), strategyMove: send('move') } as unknown as ApiClient
  const run = approveStrategy({
    api, accountKey: 'k', asked, before: over.before ?? 0, signal: over.signal ?? new AbortController().signal, sign: over.sign ?? (async () => PROOF),
    read: async () => {
      reads++
      return after
    },
  })
  return run.then((result) => ({ result, sent, reads }))
}
const refuse = (status: number, code?: string) => () => Promise.reject(new ApiRequestError(status, code ? { error: `said ${code}`, code } : null))
const lost = () => Promise.reject(new TypeError('Failed to fetch'))
const yes = async () => ({})

describe('an assertion', () => {
  test('is sent with the choice and its token, and is done once the Worker has it', async () => {
    const { result, sent, reads } = await world(assertion(), yes, seen(1, 'vault'))
    expect(result).toEqual({ ok: true, sent: true })
    expect(sent).toEqual([['choose', { strategy: 'vault', token: 't0', ...PROOF }]])
    expect(reads).toBe(1)
  })
  test('whose answer was lost is done if it was taken, and unsure if not', async () => {
    expect((await world(assertion(), lost, seen(4, 'vault'), { before: 3 })).result).toEqual({ ok: true, sent: true })
    for (const after of [NONE, null, seen(3, 'vault'), seen(4, 'policy')]) expect((await world(assertion(), lost, after, { before: 3 })).result).toEqual({ ok: false, sent: true, message: copy.unsure })
  })
  test('refused says why, after the strategy was read again', async () => {
    const { result, reads } = await world(assertion(), refuse(409, 'STRATEGY_CHALLENGE_EXPIRED'), NONE)
    expect(result).toEqual({ ok: false, sent: true, message: 'said STRATEGY_CHALLENGE_EXPIRED' })
    expect(reads).toBe(1)
    // Sent twice by the network: the first one was taken.
    expect((await world(assertion(), refuse(409, 'STRATEGY_CHALLENGE_USED'), seen(1, 'vault'))).result.ok).toBe(true)
  })
  test('an answer that is not the Worker\'s says nothing of what happened', async () => {
    for (const answer of [refuse(502), refuse(500, 'INTERNAL'), refuse(409), refuse(503, 'OPERATOR_ERROR')]) expect((await world(assertion(), answer, NONE)).result).toMatchObject({ message: copy.unsure })
    expect((await world(assertion(), refuse(503, 'STRATEGY_SECURITY_NOT_READ'), NONE)).result).toMatchObject({ message: 'said STRATEGY_SECURITY_NOT_READ' })
  })
  test('accepted but not there when read again is never called done', async () => {
    expect((await world(assertion(), yes, NONE)).result).toEqual({ ok: false, sent: true, message: copy.unsaved })
    expect((await world(assertion(), yes, null)).result).toEqual({ ok: false, sent: true, message: copy.unsaved })
  })
})

describe('the first 70 / 30', () => {
  test('sends the transaction it was prepared with, and the passkey that signed', async () => {
    const { result, sent } = await world(transaction(), yes, seen(1, 'policy'))
    expect(result).toEqual({ ok: true, sent: true })
    expect(sent).toEqual([['move', { prepareId: 'p0', ...PROOF, strategyMove: input }]])
  })
  test('whose answer was lost may not have left, even if the choice was kept', async () => {
    expect((await world(transaction(), lost, seen(1, 'policy'))).result).toEqual({ ok: false, sent: true, message: copy.unsure })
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
    expect(await none(assertion(new Date(Date.now() + 5_000).toISOString()), { sign })).toMatchObject({ message: copy.review.expired })
    expect(prompts).toBe(0)
  })
  test('when the prompt is closed: the passkey dialog says it', async () => {
    const closed = () => inPrompt(() => Promise.reject(new DOMException('closed', 'NotAllowedError')))
    expect(await none(assertion(), { sign: closed })).toMatchObject({ message: null, prompt: { kind: 'cancelled' } })
  })
  test('when the stage closes over the prompt, answered or not', async () => {
    for (const end of [async () => PROOF, () => Promise.reject(new DOMException('gone', 'AbortError'))]) {
      const c = new AbortController()
      const sign = () => {
        c.abort()
        return end()
      }
      expect(await none(assertion(), { sign, signal: c.signal })).toEqual({ ok: false, sent: false, message: null })
    }
  })
})

test('an operator that does not say what it built gives nothing to sign', async () => {
  const api = { strategyMovePrepare: async () => ({ safeTxHash: '0x01', summary: ['anything'], expiresAt: soon(), prepareId: 'p' }) } as unknown as ApiClient
  await expect(askToSign(api, 'k', 'mix', true)).rejects.toThrow(copy.review.failed)
})
