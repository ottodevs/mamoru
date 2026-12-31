import { describe, expect, test } from 'bun:test'
import { readLook, writeLook } from '../../src/web/lib/last-look.ts'

// otto/mamoru#634: how a tab looked on the last visit (lib/last-look.ts).
describe('the last look of a tab', () => {
  const store = (seed: Record<string, string> = {}) => {
    const m = new Map(Object.entries(seed))
    return { m, get: () => ({ getItem: (k: string) => m.get(k) ?? null, setItem: (k: string, v: string) => void m.set(k, v) }) }
  }
  test('is kept by account and by tab', () => {
    const { get } = store()
    writeLook('a', 'portfolio', { room: 198.88, width: 390, head: 'both' }, get)
    expect(readLook('a', 'portfolio', get)).toEqual({ room: 198.88, width: 390, head: 'both' })
    expect(readLook('a', 'history', get)).toBeNull()
    expect(readLook('b', 'portfolio', get)).toBeNull()
  })
  test('anything else in its place is no look at all', () => {
    for (const v of ['', 'null', '{', '[]', '{"room":-1,"width":390,"head":"both"}', '{"room":90000,"width":390,"head":"both"}', '{"room":null,"width":390,"head":"both"}', '{"room":10,"width":390,"head":"all"}'])
      expect(readLook('a', 'portfolio', store({ 'mamoru:last-look:a:portfolio': v }).get)).toBeNull()
  })
  test('blocked storage breaks nothing', () => {
    const blocked = () => {
      throw new Error('blocked')
    }
    expect(readLook('a', 'portfolio', blocked)).toBeNull()
    expect(() => writeLook('a', 'portfolio', { room: 0, width: 390, head: 'add' }, blocked)).not.toThrow()
  })
})
