import { afterEach, describe, expect, test } from 'bun:test'
import { INTENT_TTL_MS, captureWithdrawIntent, parseIntent, takeWithdrawIntent } from '../../src/web/lib/withdraw-intent.ts'

// Spec 015 (otto/mamoru#560): the account MCP's withdraw link pre-fills the existing dialog, once, never signs.

class MemStore {
  m = new Map<string, string>()
  getItem = (k: string) => this.m.get(k) ?? null
  setItem = (k: string, v: string) => void this.m.set(k, v)
  removeItem = (k: string) => void this.m.delete(k)
}

const g = globalThis as { history?: unknown }

let replaced: string[] = []
g.history = { state: null, replaceState: (_s: unknown, _t: string, url: string) => replaced.push(url) }
afterEach(() => {
  replaced = []
})

describe('parseIntent', () => {
  test('a positive amount, at most 2 decimals, canonical', () => {
    expect(parseIntent('?withdraw=200')).toBe('200')
    expect(parseIntent('?withdraw=007.50')).toBe('7.50')
    expect(parseIntent('?withdraw=')).toBe('')
  })
  test('anything else is no intent', () => {
    for (const q of ['', '?withdraw=0', '?withdraw=-1', '?withdraw=1e3', '?withdraw=1.234', '?withdraw=abc', '?withdraw=1234567890']) expect(parseIntent(q)).toBeNull()
  })
})

describe('capture then take', () => {
  test('kept for the tab, removed from the URL, taken once', () => {
    const store = new MemStore()
    captureWithdrawIntent({ search: '?withdraw=200&x=1', pathname: '/', hash: '' }, store, 1000)
    expect(replaced).toEqual(['/?x=1'])
    expect(takeWithdrawIntent(store, 2000)).toBe('200')
    expect(takeWithdrawIntent(store, 2000)).toBeNull()
  })
  test('an invalid amount is dropped from the URL and not kept', () => {
    const store = new MemStore()
    captureWithdrawIntent({ search: '?withdraw=1e9', pathname: '/positions', hash: '#a' }, store, 1000)
    expect(replaced).toEqual(['/positions#a'])
    expect(takeWithdrawIntent(store, 1000)).toBeNull()
  })
  test('no param: nothing touched', () => {
    const store = new MemStore()
    captureWithdrawIntent({ search: '?signin=true', pathname: '/', hash: '' }, store, 1000)
    expect(replaced).toEqual([])
    expect(store.m.size).toBe(0)
  })
  test('an old intent never opens the dialog', () => {
    const store = new MemStore()
    captureWithdrawIntent({ search: '?withdraw=5', pathname: '/', hash: '' }, store, 0)
    expect(takeWithdrawIntent(store, INTENT_TTL_MS + 1)).toBeNull()
  })
  test('a tampered stored value is refused', () => {
    const store = new MemStore()
    store.setItem('mamoru:withdraw-intent', JSON.stringify({ amount: '<img>', at: 0 }))
    expect(takeWithdrawIntent(store, 1)).toBeNull()
  })
})

