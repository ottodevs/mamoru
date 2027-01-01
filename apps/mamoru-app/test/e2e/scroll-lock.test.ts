import { describe, expect, test } from 'bun:test'
import { createMemoryHistory } from '@tanstack/react-router'
import { lockScroll, onScrollLocksReleased, releaseScrollLocks, scrollLockHolds } from '../../src/web/lib/scroll-lock.ts'
import { buildRouter } from '../../src/web/router.tsx'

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

// otto/mamoru#682: a page that breaks on what the browser kept opens again without it (WithoutKept, routes/root.tsx), which is inside the
// root route. A route with an error component of its own would catch the error first, and that copy would stay.
test('no route catches an error before the page that opens without what was kept', () => {
  const router = buildRouter(createMemoryHistory({ initialEntries: ['/'] }))
  expect(router.options.defaultErrorComponent).toBeUndefined()
  const routes = Object.values(router.routesById) as { id: string; options: { errorComponent?: unknown } }[]
  expect(routes.length).toBeGreaterThan(5)
  expect(routes.filter((r) => r.options.errorComponent).map((r) => r.id)).toEqual([])
})

// Review of PR 532: navigation (browser Back) ends the holds before the router records the page's scroll, tells each
// holder (its drawer closes), and a hold from before no longer moves the page it was not opened on.
describe('navigation releases the page', () => {
  test('releaseScrollLocks restores the page, notifies holders, and makes earlier releases inert', () => {
    const { win, body, moves } = fakeWindow(500)
    const drawer = lockScroll(win)
    const dialog = lockScroll(win)
    let told = 0
    const off = onScrollLocksReleased(() => told++)
    releaseScrollLocks()
    off()
    expect(told).toBe(1)
    expect(scrollLockHolds()).toBe(0)
    expect(body.style.position).toBe('')
    expect(moves).toEqual([[0, 500]])
    drawer()
    dialog()
    expect(moves).toEqual([[0, 500]])
    expect(scrollLockHolds()).toBe(0)
    // A new hold afterwards counts from zero again.
    const next = lockScroll(win)
    expect(scrollLockHolds()).toBe(1)
    next()
    expect(scrollLockHolds()).toBe(0)
  })

  // The router, in the browser, emits onBeforeNavigate then onBeforeLoad (where its scroll restoration records the page
  // it leaves) for every navigation; bun has no document, so the events are emitted here in that order.
  const change = (from: string, to: string) => {
    const at = (href: string) => {
      const u = new URL(href, 'https://app.test')
      return { href, pathname: u.pathname, search: Object.fromEntries(u.searchParams), searchStr: u.search, hash: '', state: {} }
    }
    return { fromLocation: at(from), toLocation: at(to), pathChanged: at(from).pathname !== at(to).pathname, hrefChanged: from !== to, hashChanged: false } as never
  }

  test('the router lets go of the page before it records the scroll of the route it leaves', async () => {
    const router = buildRouter(createMemoryHistory({ initialEntries: ['/positions'] }))
    const { win, body, moves } = fakeWindow(720)
    lockScroll(win)
    let atSnapshot: { holds: number; position: string } | null = null
    const unsub = router.subscribe('onBeforeLoad', () => {
      atSnapshot = { holds: scrollLockHolds(), position: body.style.position ?? '' }
    })
    let told = 0
    const off = onScrollLocksReleased(() => told++)
    const e = change('/history', '/positions')
    router.emit({ type: 'onBeforeNavigate', ...(e as object) } as never)
    router.emit({ type: 'onBeforeLoad', ...(e as object) } as never)
    unsub()
    off()
    expect(atSnapshot!).toEqual({ holds: 0, position: '' })
    expect(moves).toEqual([[0, 720]])
    expect(told).toBe(1)
  })

  test('before the first load has ended, a load of the same path keeps what is open, and one of another path closes it', () => {
    const router = buildRouter(createMemoryHistory({ initialEntries: ['/?signin=true'] }))
    // The router knows no page to come from until then, and says of every load that the path changed.
    const first = (to: string) => router.emit({ type: 'onBeforeNavigate', ...(change(to, to) as object), fromLocation: undefined, pathChanged: true } as never)
    first('/?signin=true')
    const { win } = fakeWindow(10)
    lockScroll(win)
    first('/')
    expect(scrollLockHolds()).toBe(1)
    first('/history')
    expect(scrollLockHolds()).toBe(0)
  })

  test('a search-only change keeps the drawer open', () => {
    const router = buildRouter(createMemoryHistory({ initialEntries: ['/'] }))
    const { win } = fakeWindow(10)
    const release = lockScroll(win)
    router.emit({ type: 'onBeforeNavigate', ...(change('/', '/?signin=true') as object) } as never)
    expect(scrollLockHolds()).toBe(1)
    release()
    expect(scrollLockHolds()).toBe(0)
  })
})
