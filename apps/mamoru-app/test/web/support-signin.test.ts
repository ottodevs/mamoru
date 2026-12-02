import { describe, expect, test } from 'bun:test'
import { ApiRequestError } from '../../src/web/api/client.ts'
import { PasskeyError } from '../../src/web/lib/passkey.ts'
import { linkFromHash, supportCopy, supportProblem } from '../../src/web/lib/support-signin.ts'

// otto/mamoru#488: the support link page reads its token from the fragment and says what went wrong in plain words.

describe('support link page', () => {
  test('takes only a 43-character base64url token from the fragment', () => {
    const t = 'A'.repeat(42) + '_'
    expect(linkFromHash(`#${t}`)).toBe(t)
    expect(linkFromHash(t)).toBe(t)
    expect(linkFromHash('')).toBeNull()
    expect(linkFromHash(`#${t}x`)).toBeNull()
    expect(linkFromHash(`#${'A'.repeat(42)}=`)).toBeNull()
    expect(linkFromHash('#t=abc')).toBeNull()
  })

  test('maps each failure to its message', () => {
    expect(supportProblem(new ApiRequestError(404, { error: 'x', code: 'AUTH_LINK_INVALID' }))).toEqual({ kind: 'invalid', message: supportCopy.invalid })
    expect(supportProblem(new ApiRequestError(401, { error: 'x' })).kind).toBe('refused')
    expect(supportProblem(new ApiRequestError(429, { error: 'x' })).kind).toBe('limited')
    expect(supportProblem(new ApiRequestError(500, { error: 'x' })).kind).toBe('failed')
    expect(supportProblem(new DOMException('closed', 'NotAllowedError')).kind).toBe('cancelled')
    expect(supportProblem(new PasskeyError('no passkeys')).kind).toBe('unsupported')
  })
})
