import { expect, test, type Page } from '@playwright/test'

// otto/mamoru#634: a finger to the side changes the tab, the mark goes with it, and a tab comes in from its side (lib/tab-moves.ts).
// Fixture dev server: `MAMORU_FIXTURE_SERVER=1 MAMORU_BASE_URL=http://localhost:<p> bun run e2e tab-swipe.pw`.
test.skip(process.env.MAMORU_FIXTURE_SERVER !== '1', 'needs the fixture dev server (see the comment at the top)')

const START = '/positions?strategies=vault'
const bar = (page: Page) => page.locator('.tab-bar')
/** Between which tabs the mark is: 0 the first, 1 the second, 0.5 half way. */
const mark = (page: Page) =>
  bar(page).evaluate((nav) => {
    const x = (e: Element) => e.getBoundingClientRect().x
    const [a, b] = nav.querySelectorAll('a')
    return Math.round(((x(nav.querySelector('.tab-mark')!) - x(a!)) / (x(b!) - x(a!))) * 100) / 100
  })
const ready = async (page: Page, path = START) => {
  await page.goto(path)
  await expect(page.locator('.tab-title h1')).toBeVisible()
  await expect(bar(page).locator('.tab-mark')).toHaveCount(1)
  await expect.poll(() => page.evaluate(() => document.querySelector('.tab-title')!.getAnimations().length)).toBe(0)
  // What is under the title comes in after it, by itself: until it is there and still, it does not go with the finger.
  await expect
    .poll(() =>
      page.evaluate(() => {
        const parts = [...document.querySelectorAll('.home > .tr, .home > .wc-panel, .tab-history > .history-panel, .sx-body')].filter((e) => e.checkVisibility())
        return parts.length > 0 && parts.every((e) => e.getAnimations().length === 0)
      }),
    )
    .toBe(true)
}

type Way = { dx: number; dy?: number; ms?: number; from?: string; x?: number; back?: number; cancel?: boolean; gone?: boolean; first?: [number, number] }
/** One finger, `dx` px to the side from the middle of `from` (or from `x`). Where the title and the mark were before it was lifted. */
const swipe = (page: Page, { dx, dy = 0, ms = 40, from = '.tab-title h1', x, back = 0, cancel = false, gone = false, first }: Way) =>
  page.evaluate(
    async ({ dx, dy, ms, from, x, back, cancel, gone, first }) => {
      const el = document.querySelector(from)!
      const r = el.getBoundingClientRect()
      const [x0, y0] = [x ?? 195, r.y + r.height / 2]
      const at = (k: number, extra = 0) => new Touch({ identifier: 1, target: el, clientX: x0 + dx * k + extra, clientY: y0 + dy * k })
      // A clock of its own: how fast the finger goes does not depend on how busy the machine is.
      let now = performance.now()
      const send = (type: string, t: Touch) => {
        const e = new TouchEvent(type, { bubbles: true, cancelable: true, touches: type === 'touchend' || type === 'touchcancel' ? [] : [t], changedTouches: [t] })
        Object.defineProperty(e, 'timeStamp', { value: now })
        return el.dispatchEvent(e)
      }
      const rest = () => {
        now += ms
        return new Promise((done) => setTimeout(done, 16))
      }
      send('touchstart', at(0))
      let kept = false
      if (first) {
        await rest()
        kept = !send('touchmove', new Touch({ identifier: 1, target: el, clientX: x0 + first[0], clientY: y0 + first[1] }))
      }
      for (let i = 1; i <= 8; i++) {
        await rest()
        kept = !send('touchmove', at(i / 8)) || kept
      }
      if (back) {
        now += 16
        send('touchmove', at(1, back))
      }
      const title = document.querySelector('.tab-title')!
      const seen = { x: Math.round(new DOMMatrix(getComputedStyle(title).transform).e), opacity: Number(getComputedStyle(title).opacity), kept }
      // The panel goes as its title does.
      const panel = document.querySelector('.home > .wc-panel')
      if (panel && getComputedStyle(panel).opacity !== getComputedStyle(title).opacity) throw new Error(`the panel is at ${getComputedStyle(panel).opacity}`)
      if (gone) el.remove()
      send(cancel ? 'touchcancel' : 'touchend', at(1, back))
      return seen
    },
    { dx, dy, ms, from, x, back, cancel, gone, first },
  )

test.describe('with a finger', () => {
  test.beforeEach(({}, info) => test.skip(info.project.name !== 'mobile', 'only where the tabs are at the bottom'))

  test('to the left the next tab, to the right the one before; the page and the mark go with the finger', async ({ page }) => {
    await ready(page)
    expect(await mark(page)).toBe(1)
    const seen = await swipe(page, { dx: -160 })
    expect(seen.x).toBeLessThan(-40)
    expect(seen.opacity).toBeLessThan(0.7)
    await expect(page).toHaveURL(/\/history/)
    await expect(page.locator('.tab-title h1')).toHaveText('History')
    await expect.poll(() => mark(page)).toBe(2)
    // Nothing of the drag is left on the page.
    await expect.poll(() => page.locator('main.page > *, .tab-title').evaluateAll((all) => all.filter((e) => (e as HTMLElement).style.transform || (e as HTMLElement).style.opacity).length)).toBe(0)
    await swipe(page, { dx: 160 })
    await expect(page).toHaveURL(/\/positions/)
    await expect.poll(() => mark(page)).toBe(1)
  })

  test('a short flick is enough; a short slow one comes back, and so does one that turns back', async ({ page }) => {
    await ready(page)
    await swipe(page, { dx: -100, ms: 16 })
    await expect(page).toHaveURL(/\/history/)
    await ready(page)
    // Slow and short; far, then back; far, then back past where it started, which is no swipe to the other side; taken by the system.
    for (const way of [{ dx: -70, ms: 60 }, { dx: -150, back: 40 }, { dx: -150, back: 165 }, { dx: -200, cancel: true }]) {
      expect((await swipe(page, way)).x).not.toBe(0)
      await expect.poll(() => page.locator('.tab-title').evaluate((e) => getComputedStyle(e).transform)).toBe('none')
      await expect.poll(() => mark(page)).toBe(1)
      await expect(page).toHaveURL(/\/positions/)
    }
  })

  test('past the last tab it hardly gives, and the mark stays', async ({ page }) => {
    await ready(page, '/stats?strategies=vault')
    const seen = await swipe(page, { dx: -180 })
    expect(seen.x).toBeLessThan(0)
    expect(seen.x).toBeGreaterThan(-30)
    await expect.poll(() => mark(page)).toBe(3)
    await expect(page).toHaveURL(/\/stats/)
  })

  test('down the page, from the edge of the screen, on a chart or on a sheet it is not a swipe', async ({ page }) => {
    await ready(page)
    expect(await swipe(page, { dx: -120, dy: 200 })).toMatchObject({ x: 0, kept: false })
    expect(await swipe(page, { dx: 180, x: 10 })).toMatchObject({ x: 0, kept: false })
    await ready(page, '/?strategies=vault')
    expect(await swipe(page, { dx: -160, from: '.tr-chart' })).toMatchObject({ x: 0 })
    await ready(page, '/history?strategies=offered')
    await page.locator('.hist-row').nth(2).tap()
    await expect(page.locator('dialog.drawer[open]')).toBeVisible()
    expect(await swipe(page, { dx: 160, from: '.drawer-in header' })).toMatchObject({ x: 0 })
    await expect(page).toHaveURL(/\/history/)
  })

  test('a first px to the side of a finger that goes down does not hold the page, nor one down hold a swipe', async ({ page }) => {
    await ready(page)
    expect(await swipe(page, { dx: 0, dy: 200, first: [2, 0] })).toMatchObject({ x: 0, kept: false })
    await swipe(page, { dx: -160, first: [0, 2] })
    await expect(page).toHaveURL(/\/history/)
  })

  test('what the finger was on goes off the page under it: the tab returns to its place', async ({ page }) => {
    await ready(page)
    await page.locator('.tab-title').evaluate((e) => e.insertAdjacentHTML('beforeend', '<i id="passing">.</i>'))
    expect((await swipe(page, { dx: -160, from: '#passing', gone: true })).x).toBeLessThan(0)
    await expect.poll(() => page.locator('.tab-title').evaluate((e) => getComputedStyle(e).transform)).toBe('none')
    await expect.poll(() => mark(page)).toBe(1)
    await expect(page).toHaveURL(/\/positions/)
  })

  test('a row that the finger started on is not opened, and on an iPhone a swipe starts on its switch too', async ({ page }) => {
    await ready(page, '/history?strategies=offered')
    await swipe(page, { dx: 160, from: '.hist-row .row-open' })
    await expect(page).toHaveURL(/\/positions/)
    await expect(page.locator('dialog[open]')).toHaveCount(0)
    // As lib/haptics.ts finds an iPhone: no vibration, and a native switch.
    await page.addInitScript(() => {
      Reflect.deleteProperty(Navigator.prototype, 'vibrate')
      Object.defineProperty(HTMLInputElement.prototype, 'switch', { value: false, configurable: true })
    })
    await ready(page, '/history?strategies=offered')
    await expect(page.locator('.hist-row [data-haptick]').first()).toBeAttached()
    await swipe(page, { dx: 160, from: '.hist-row [data-haptick]' })
    await expect(page).toHaveURL(/\/positions/)
    await expect(page.locator('dialog[open]')).toHaveCount(0)
  })

  test('with reduced motion the page stays in its place and the tab still changes', async ({ page }) => {
    await page.emulateMedia({ reducedMotion: 'reduce' })
    await ready(page)
    expect(await swipe(page, { dx: -160 })).toMatchObject({ x: 0, opacity: 1 })
    await expect(page).toHaveURL(/\/history/)
    expect(await page.evaluate(() => document.querySelector('.tab-title')!.getAnimations().length)).toBe(0)
  })
})

test('after the phone has shown the page coming back, it does not come in again', async ({ page }) => {
  await ready(page)
  await page.evaluate(() => {
    // What the browser says of a Back that it drew itself.
    Object.defineProperty(PopStateEvent.prototype, 'hasUAVisualTransition', { value: true, configurable: true })
    const animate = Element.prototype.animate
    Element.prototype.animate = function (...a) {
      if (this.matches('.tab-title')) (window as unknown as { came: number }).came = ((window as unknown as { came?: number }).came ?? 0) + 1
      return animate.apply(this, a)
    }
  })
  const came = () => page.evaluate(() => (window as unknown as { came?: number }).came ?? 0)
  await page.locator('[data-tab="history"]:visible').click()
  await expect(page.locator('.tab-title h1')).toHaveText('History')
  await expect.poll(came).toBeGreaterThan(0)
  const before = await came()
  await page.goBack()
  await expect(page.locator('.tab-title h1')).toHaveText('Positions')
  expect(await came()).toBe(before)
  // Only that one: the next tab comes in as ever.
  await page.locator('[data-tab="history"]:visible').click()
  await expect.poll(came).toBeGreaterThan(before)
})

test('a tab comes in from the side it is on, and the mark is under it', async ({ page }, info) => {
  await ready(page)
  const nav = page.locator(info.project.name === 'mobile' ? '.tab-bar' : '.main-tabs')
  const from = (tab: string) =>
    nav.locator(`[data-tab="${tab}"]`).evaluate(async (a: HTMLElement) => {
      const title = document.querySelector('.tab-title')!
      await Promise.all(title.getAnimations().map((m) => m.finished))
      a.click()
      for (let i = 0; i < 200 && !title.getAnimations().length; i++) await new Promise((r) => requestAnimationFrame(r))
      const [move] = title.getAnimations()
      return move ? String((move.effect as KeyframeEffect).getKeyframes()[0]!.translate) : 'none'
    })
  expect(await from('stats')).toMatch(/^14px/)
  await expect(page).toHaveURL(/\/stats/)
  expect(await from('portfolio')).toMatch(/^-14px/)
  await expect(page).toHaveURL(/\/(\?.*)?$/)
  const under = () =>
    nav.evaluate((n) => {
      const [m, a] = [n.querySelector('.tab-mark')!.getBoundingClientRect(), n.querySelector('[aria-current="page"]')!.getBoundingClientRect()]
      return Math.abs(m.x - a.x) < 1 && Math.abs(m.width - a.width) < 1
    })
  await expect.poll(under).toBe(true)
  // The one of each tab is not there as well.
  expect(await nav.locator('[aria-current="page"]').evaluate((a) => [getComputedStyle(a, '::after').display, getComputedStyle(a).borderBottomColor])).toContain(info.project.name === 'mobile' ? 'none' : 'rgba(0, 0, 0, 0)')
})
