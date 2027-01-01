import { describe, expect, test } from 'bun:test'
import { parsePrincipalScan } from '../src/boot.ts'

// otto/mamoru#607: the principal scan reads the chain only when MAMORU_PRINCIPAL_SCAN=on.
describe('MAMORU_PRINCIPAL_SCAN', () => {
  test('unset or empty is off', () => {
    expect(parsePrincipalScan(undefined)).toBe('off')
    expect(parsePrincipalScan('')).toBe('off')
    expect(parsePrincipalScan('  ')).toBe('off')
  })
  test('off and on, trimmed', () => {
    expect(parsePrincipalScan('off')).toBe('off')
    expect(parsePrincipalScan(' on ')).toBe('on')
  })
  test('anything else is refused at boot', () => {
    for (const v of ['1', 'true', 'ON', 'yes', 'shadow']) expect(() => parsePrincipalScan(v)).toThrow(/MAMORU_PRINCIPAL_SCAN must be off or on/)
  })
})
