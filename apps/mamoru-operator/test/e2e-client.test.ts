import { describe, expect, spyOn, test } from 'bun:test'
import { signedCall } from './e2e-client.ts'

const UNREAD = { error: 'the approvals on your Safe could not be read just now', code: 'GRANT_CHECK_UNAVAILABLE' }

/** A server that gives `answers` in order, the last one for good. */
function server(...answers: { status: number; body: unknown }[]) {
  let n = 0
  const waits: number[] = []
  const fetchFn = (async () => {
    const a = answers[Math.min(n++, answers.length - 1)]!
    return Response.json(a.body, { status: a.status })
  }) as unknown as typeof fetch
  const call = (method: 'GET' | 'POST', path: string) => signedCall<{ code?: string; ok?: boolean }>('http://op', 'secret', method, path, '{}', undefined, fetchFn, async (ms) => void waits.push(ms))
  return { call, waits, asked: () => n }
}

describe('the e2e client (otto/mamoru#399)', () => {
  test('a prepare the operator could not check is asked again, and only so many times', async () => {
    const quiet = spyOn(console, 'log').mockImplementation(() => {})
    try {
      const once = server({ status: 503, body: UNREAD }, { status: 200, body: { ok: true } })
      expect(await once.call('POST', '/v1/accounts/a/stop/prepare')).toEqual({ status: 200, json: { ok: true } })
      expect(once.waits).toEqual([5_000])
      const never = server({ status: 503, body: UNREAD })
      expect((await never.call('POST', '/v1/accounts/a/stop/prepare')).status).toBe(503)
      expect([never.asked(), never.waits.length]).toEqual([5, 4])
    } finally {
      quiet.mockRestore()
    }
  })

  test('nothing else is: a signed POST with that code, or a prepare refused for another reason', async () => {
    const signed = server({ status: 503, body: UNREAD })
    expect((await signed.call('POST', '/v1/accounts/a/stop')).status).toBe(503)
    const other = server({ status: 503, body: { code: 'REMOTE_UNAVAILABLE' } })
    expect((await other.call('POST', '/v1/accounts/a/stop/prepare')).status).toBe(503)
    expect([signed.asked(), other.asked()]).toEqual([1, 1])
  })
})
