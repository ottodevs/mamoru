import { describe, expect, test } from 'bun:test'
import { lockScroll, scrollLockHolds } from '../../src/web/lib/scroll-lock.ts'

// otto/mamoru#546: the page behind an open drawer or dialog is pinned where it was and put back on close.
function fakeWindow(y: number, x = 0, scrollbar = 0) {
  const body = { style: { position: '', top: '', left: '', right: '', width: '', overflow: '', paddingRight: '' } as Record<string, string> }
  const html = { style: { overflow: '' } as Record<string, string>, clientWidth: 390 - scrollbar }
  const moves: [number, number][] = []
  const win = {
    scrollX: x,
    scrollY: y,
    innerWidth: 390,
    scrollTo: (a: number, b: number) => void moves.push([a, b]),
    document: { body, documentElement: html },
  }
  return { win: win as unknown as Window, body, html, moves }
}

describe('lockScroll', () => {
  test('pins the body at minus the scroll and restores styles and position on release', () => {
    const { win, body, html, moves } = fakeWindow(640)
    body.style.position = 'relative'
    const release = lockScroll(win)
    expect(body.style).toMatchObject({ position: 'fixed', top: '-640px', left: '0px', right: '0', width: '100%', overflow: 'hidden' })
    expect(html.style.overflow).toBe('hidden')
    release()
    expect(body.style).toMatchObject({ position: 'relative', top: '', left: '', right: '', width: '', overflow: '' })
    expect(html.style.overflow).toBe('')
    expect(moves).toEqual([[0, 640]])
    expect(scrollLockHolds()).toBe(0)
  })

  test('nested holds release the page only with the last one, and a release twice counts once', () => {
    const { win, body, moves } = fakeWindow(120)
    const drawer = lockScroll(win)
    const dialog = lockScroll(win)
    expect(scrollLockHolds()).toBe(2)
    dialog()
    dialog()
    expect(body.style.position).toBe('fixed')
    expect(moves).toEqual([])
    drawer()
    expect(body.style.position).toBe('')
    expect(moves).toEqual([[0, 120]])
    expect(scrollLockHolds()).toBe(0)
  })

  test('keeps the room of a desktop scrollbar while the page is held, and gives it back', () => {
    const { win, body } = fakeWindow(10, 0, 15)
    const release = lockScroll(win)
    expect(body.style.paddingRight).toBe('15px')
    release()
    expect(body.style.paddingRight).toBe('')
  })
})
