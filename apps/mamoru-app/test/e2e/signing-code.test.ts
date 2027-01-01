import { expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { inTime, shouldPreload, signingCodeFailed } from '../../src/web/lib/signing-code.ts'

// otto/mamoru#632: when the idle preload of the signing code runs.
const ok = { accountKey: 'k', needed: true, fetching: 0 }

test('signed in, a screen needs it, nothing in flight: it runs', () => expect(shouldPreload(ok)).toBe(true))
test('signed out (no account key, the visitor example, an /ops view): never', () => expect(shouldPreload({ ...ok, accountKey: undefined })).toBe(false))
test('an account with no screen that needs the code: no', () => expect(shouldPreload({ ...ok, needed: false })).toBe(false))
test('the first reads have not settled: not yet', () => expect(shouldPreload({ ...ok, fetching: 2 })).toBe(false))
test('data saver or 2g: no', () => {
  expect(shouldPreload({ ...ok, saveData: true })).toBe(false)
  expect(shouldPreload({ ...ok, effectiveType: '2g' })).toBe(false)
  expect(shouldPreload({ ...ok, effectiveType: 'slow-2g' })).toBe(false)
  expect(shouldPreload({ ...ok, effectiveType: '4g' })).toBe(true)
})

test('a tap that waits for its code is let go when the request hangs; one that lands, or fails, passes through', async () => {
  await expect(inTime(new Promise(() => {}), 5)).rejects.toThrow(signingCodeFailed)
  expect(await inTime(Promise.resolve('code'), 5)).toBe('code')
  await expect(inTime(Promise.reject(new Error('gone')), 5)).rejects.toThrow('gone')
})

test('a failed lazyPreload is asked again by the next render, not kept', () => {
  const src = readFileSync(new URL('../../src/web/lib/lazy.tsx', import.meta.url), 'utf8')
  expect(src).toMatch(/\(e: unknown\) => \{\s*pending = undefined\s*throw e/)
})

test('the signers list is keyed by account and Safe: a switch never carries a prepared removal across', () => {
  const src = readFileSync(new URL('../../src/web/components/signers.tsx', import.meta.url), 'utf8')
  expect(src).toContain('<SignersList key={`${accountKey}:${address.toLowerCase()}`}')
})

test('the Security panel is keyed the same way: nothing prepared, asked or open under one account shows under another', () => {
  const src = readFileSync(new URL('../../src/web/components/account-security.tsx', import.meta.url), 'utf8')
  expect(src).toContain("<SecurityPanelBody key={`${accountKey}:${address?.toLowerCase() ?? ''}`}")
})

test('one condition for the ribbon and the phone tag', () => {
  const root = readFileSync(new URL('../../src/web/routes/root.tsx', import.meta.url), 'utf8')
  const ui = readFileSync(new URL('../../src/web/components/ui.tsx', import.meta.url), 'utf8')
  expect(root).toContain("{import.meta.env.VITE_BETA === '1' ? (")
  expect(ui).toContain("if (import.meta.env.VITE_BETA !== '1') return link")
})
