import { describe, expect, it } from 'bun:test'
import { errorsHealthy, tokenFromWranglerOutput, workerCounts } from './worker-errors.ts'

describe('errorsHealthy', () => {
  it('no requests is not healthy', () => {
    expect(errorsHealthy({ requests: 0, errors: 0 }, { requests: 1000, errors: 0 }).ok).toBe(false)
  })
  it('a few errors are noise whatever the baseline', () => {
    expect(errorsHealthy({ requests: 100, errors: 3 }, { requests: 1000, errors: 0 }).ok).toBe(true)
  })
  it('more than that must stay within twice the baseline ratio, and under 1% unless the baseline was higher', () => {
    expect(errorsHealthy({ requests: 1000, errors: 9 }, { requests: 10000, errors: 0 }).ok).toBe(true)
    expect(errorsHealthy({ requests: 1000, errors: 11 }, { requests: 10000, errors: 0 }).ok).toBe(false)
    expect(errorsHealthy({ requests: 1000, errors: 40 }, { requests: 10000, errors: 300 }).ok).toBe(true)
    expect(errorsHealthy({ requests: 1000, errors: 70 }, { requests: 10000, errors: 300 }).ok).toBe(false)
  })
})

describe('tokenFromWranglerOutput', () => {
  it('takes the last line when it looks like a token, never a banner', () => {
    expect(tokenFromWranglerOutput('\n ⛅️ wrangler 4.1\n──────\ncfoat_abcdefghijklmnopqrstuvwxyz0123\n')).toBe('cfoat_abcdefghijklmnopqrstuvwxyz0123')
    expect(tokenFromWranglerOutput('Not logged in.\n')).toBeUndefined()
  })
})

describe('workerCounts', () => {
  const answer = (body: unknown, status = 200) => (async () => new Response(JSON.stringify(body), { status })) as unknown as typeof fetch
  const q = { accountId: 'a', script: 's', since: new Date(0), until: new Date(1), token: 't' }
  it('sums the rows', async () => {
    const f = answer({ data: { viewer: { accounts: [{ workersInvocationsAdaptive: [{ sum: { requests: 10, errors: 1 } }, { sum: { requests: 5, errors: 0 } }] }] } }, errors: null })
    expect(await workerCounts({ ...q, fetch: f })).toEqual({ requests: 15, errors: 1 })
  })
  it('throws on an API error or an invisible account, never reads them as zero errors', async () => {
    await expect(workerCounts({ ...q, fetch: answer({ data: null, errors: [{ message: 'not authorized' }] }) })).rejects.toThrow('not authorized')
    await expect(workerCounts({ ...q, fetch: answer({ data: { viewer: { accounts: [] } }, errors: null }) })).rejects.toThrow('not visible')
    await expect(workerCounts({ ...q, fetch: answer({}, 500) })).rejects.toThrow('500')
    await expect(workerCounts({ ...q, fetch: answer({ data: { viewer: { accounts: [{}] } }, errors: null }) })).rejects.toThrow('no workersInvocationsAdaptive')
  })
})
