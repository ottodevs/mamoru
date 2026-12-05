import { describe, expect, test } from 'bun:test'
import { cleanText, consentRequestHash, isAgentRead, parseScopes, parseWithdrawAmount } from './index.ts'

const client = { clientId: 'https://claude.ai/oauth/mcp.json', name: 'Claude', clientIdHost: 'claude.ai', redirectUri: 'https://claude.ai/cb' }

describe('parseScopes', () => {
  test('known scopes, sorted and unique', () => expect(parseScopes(['activity:read', 'account:read', 'account:read'])).toEqual(['account:read', 'activity:read']))
  test('an unknown scope refuses the whole set', () => expect(parseScopes(['account:read', 'account:write'])).toBeNull())
  test('empty is refused', () => expect(parseScopes([])).toBeNull())
})

describe('isAgentRead', () => {
  test('allowlisted reads only', () => {
    expect(isAgentRead('dashboard')).toBe(true)
    expect(isAgentRead('report')).toBe(false)
    expect(isAgentRead('constructor')).toBe(false)
    expect(isAgentRead('__proto__')).toBe(false)
  })
})

describe('consentRequestHash', () => {
  test('stable and order-insensitive in scopes', async () => {
    const a = await consentRequestHash('id1', client, ['account:read', 'activity:read'], 'prod')
    const b = await consentRequestHash('id1', client, ['activity:read', 'account:read'], 'prod')
    expect(a).toBe(b)
    expect(a).toMatch(/^[0-9a-f]{64}$/)
  })
  test('changes with env, redirect, id or scopes', async () => {
    const base = await consentRequestHash('id1', client, ['account:read'], 'prod')
    expect(await consentRequestHash('id1', client, ['account:read'], 'beta')).not.toBe(base)
    expect(await consentRequestHash('id2', client, ['account:read'], 'prod')).not.toBe(base)
    expect(await consentRequestHash('id1', { ...client, redirectUri: 'https://evil.example/cb' }, ['account:read'], 'prod')).not.toBe(base)
    expect(await consentRequestHash('id1', client, ['account:read', 'activity:read'], 'prod')).not.toBe(base)
  })
})

describe('cleanText (S10)', () => {
  test('strips bidi, controls and zero-width, caps length', () => {
    expect(cleanText('US‮DC\u0007​')).toBe('USDC')
    expect(cleanText('a'.repeat(100), 10)).toBe('a'.repeat(10))
    expect(cleanText('  two   words\n')).toBe('two words')
    expect(cleanText(42)).toBe('')
  })
})

describe('parseWithdrawAmount (S9)', () => {
  test('valid amounts', () => {
    expect(parseWithdrawAmount('200')).toBe('200')
    expect(parseWithdrawAmount(12.5)).toBe('12.5')
    expect(parseWithdrawAmount('007.10')).toBe('7.10')
  })
  test('invalid amounts', () => {
    for (const v of ['0', '-1', '1e3', '1.234', 'abc', '', '0.00', null, undefined, '1234567890']) expect(parseWithdrawAmount(v)).toBeNull()
  })
})
