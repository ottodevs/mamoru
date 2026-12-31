import { expect, test, type Page } from '@playwright/test'

// otto/mamoru#634: a sheet goes with the finger that pulls it, leaves after it closed, and the browser's Back closes it (lib/sheet.ts).
// Fixture dev server: `MAMORU_FIXTURE_SERVER=1 MAMORU_BASE_URL=http://localhost:<p> bun run e2e sheet.pw`.
test.skip(process.env.MAMORU_FIXTURE_SERVER !== '1', 'needs the fixture dev server (see the comment at the top)')
test.beforeEach(({}, info) => test.skip(info.project.name !== 'mobile', 'only where there is a finger'))

const LIST = '/history?strategies=offered'
const open = async (page: Page) => {
  await page.locator('.hist-row').nth(2).tap()
  await expect(page.locator('dialog.drawer[open]')).toBeVisible()
  await expect.poll(() => page.evaluate(() => document.querySelector('dialog.drawer[open]')!.getAnimations().length)).toBe(0)
}

/** One finger from the middle of `selector`, `dy` px down in steps of `ms`. Returns where the sheet was before it was let go. */
const pull = (page: Page, selector: string, dy: number, ms: number, dx = 0) =>
  page.evaluate(
    async ({ selector, dy, ms, dx }) => {
      const el = document.querySelector(selector)!
      const sheet = el.closest('dialog')!
      const r = el.getBoundingClientRect()
      const at = (k: number) => new Touch({ identifier: 1, target: el, clientX: r.x + r.width / 2 + dx * k, clientY: r.y + 10 + dy * k })
      const send = (type: string, k: number) => el.dispatchEvent(new TouchEvent(type, { bubbles: true, cancelable: true, touches: type === 'touchend' ? [] : [at(k)], changedTouches: [at(k)] }))
      send('touchstart', 0)
      for (let i = 1; i <= 8; i++) {
        await new Promise((done) => setTimeout(done, ms))
        send('touchmove', i / 8)
      }
      const y = new DOMMatrix(getComputedStyle(sheet).transform).f
      send('touchend', 1)
      return Math.round(y)
    },
    { selector, dy, ms, dx },
  )

test('pulled a little and slowly it comes back; far, it closes', async ({ page }) => {
  await page.goto(LIST)
  await open(page)
  // From where it was taken for a pull, not from where the finger landed.
  expect(await pull(page, '.drawer-in header', 80, 60)).toBe(70)
  await expect.poll(() => page.evaluate(() => getComputedStyle(document.querySelector('dialog.drawer[open]')!).transform)).toBe('none')
  await pull(page, '.drawer-in header', 320, 60)
  await expect(page.locator('dialog[open]')).toHaveCount(0)
  await expect(page.locator('.drawer-in')).toHaveCount(0)
})

test('on an iPhone it can be pulled by a button too, which has a switch over it', async ({ page }) => {
  await page.addInitScript(() => {
    Reflect.deleteProperty(Navigator.prototype, 'vibrate')
    Object.defineProperty(HTMLInputElement.prototype, 'switch', { value: false, configurable: true })
  })
  await page.goto(LIST)
  await open(page)
  await expect(page.locator('dialog[open] .xfer-close [data-haptick]')).toBeAttached()
  await pull(page, 'dialog[open] .xfer-close [data-haptick]', 320, 60)
  await expect(page.locator('dialog[open]')).toHaveCount(0)
})

test('up, sideways, or with something in it scrolled down, it stays', async ({ page }) => {
  await page.goto(LIST)
  await open(page)
  expect(await pull(page, '.drawer-in header', -200, 16)).toBe(0)
  expect(await pull(page, '.drawer-in header', 40, 16, 160)).toBe(0)
  await page.setViewportSize({ width: 390, height: 420 })
  const scrolled = await page.evaluate(() => {
    const d = document.querySelector('dialog.drawer[open]')!
    d.scrollTop = 40
    return d.scrollTop
  })
  expect(scrolled).toBeGreaterThan(0)
  expect(await pull(page, '.drawer-in header', 300, 16)).toBe(0)
  await expect(page.locator('dialog.drawer[open]')).toBeVisible()
})

test('closed, the page takes taps at once and the sheet is still leaving', async ({ page }) => {
  await page.goto(LIST)
  await open(page)
  await page.locator('.drawer-in').evaluate((e) => e.setAttribute('data-first', ''))
  await page.addStyleTag({ content: '.drawer[popover] { animation-duration: 4s !important }' })
  await page.locator('dialog[open] .xfer-close').tap()
  await expect(page.locator('dialog[open]')).toHaveCount(0)
  await expect(page.locator('.drawer-in')).toHaveCount(1)
  expect(await page.locator('dialog.drawer[popover]').evaluate((d: HTMLElement) => d.inert)).toBe(true)
  // It is a picture: what was in the sheet is unmounted (React keeps its marks on what it has mounted).
  await expect.poll(() => page.locator('.drawer-in').evaluate((e) => Object.keys(e).filter((k) => k.startsWith('__react')).length)).toBe(0)
  // Another row before it is gone: a sheet of its own, from where the picture was.
  await page.locator('.hist-row').nth(1).tap()
  await expect(page.locator('dialog.drawer[open] .drawer-in')).toHaveCount(1)
  await expect(page.locator('[data-first]')).toHaveCount(0)
  await expect(page.locator('dialog.drawer[popover]')).toHaveCount(0)
})

test('something that turns for ever inside it does not keep its picture on the screen', async ({ page }) => {
  await page.goto(LIST)
  await open(page)
  await page.addStyleTag({ content: '@keyframes turn { to { rotate: 1turn } } .drawer-in header { animation: turn 1s linear infinite }' })
  await page.locator('dialog[open] .xfer-close').dispatchEvent('click')
  await expect(page.locator('dialog.drawer[popover]')).toHaveCount(1)
  await expect(page.locator('dialog.drawer[popover]')).toHaveCount(0)
})

test('Back closes the sheet and the page stays; Back again leaves the page', async ({ page }) => {
  await page.goto('/positions?strategies=offered')
  await page.locator('.tab-bar a', { hasText: 'History' }).tap()
  await expect(page).toHaveURL(/history/)
  await open(page)
  await page.goBack()
  await expect(page.locator('dialog[open]')).toHaveCount(0)
  await expect(page).toHaveURL(/history/)
  await page.goBack()
  await expect(page).toHaveURL(/positions/)
})

test('the security panel is pulled down too, and never by its seal', async ({ page }) => {
  await page.goto('/?strategies=vault&security=l1&offer')
  await page.getByTestId('security-note').locator('button').first().tap()
  await expect(page.locator('dialog.ink-dialog[open]')).toBeVisible()
  await expect.poll(() => page.evaluate(() => document.querySelector('dialog.ink-dialog[open]')!.getAnimations().length)).toBe(0)
  await expect(page.locator('.ink-head')).toBeVisible()
  await page.evaluate(() => document.querySelector('.ink-head')!.insertAdjacentHTML('beforeend', '<i class="ink-seal" style="position:absolute;top:0;width:40px;height:40px"></i>'))
  expect(await pull(page, '.ink-head > i.ink-seal', 300, 16)).toBe(0)
  await pull(page, '.ink-head', 400, 30)
  await expect(page.locator('dialog[open]')).toHaveCount(0)
})

test('a finger on a dialog that is over a sheet does not pull the sheet', async ({ page }) => {
  await page.goto(LIST)
  await open(page)
  await page.evaluate(() => {
    document.querySelector('.drawer-in')!.insertAdjacentHTML('beforeend', '<dialog id="over"><p id="words">Approve with your passkey</p></dialog>')
    document.querySelector<HTMLDialogElement>('#over')!.showModal()
  })
  const y = await page.evaluate(async () => {
    const el = document.querySelector('#words')!
    const sheet = document.querySelector('dialog.drawer[open]')!
    const send = (type: string, dy: number) => {
      const t = new Touch({ identifier: 1, target: el, clientX: 100, clientY: 100 + dy })
      el.dispatchEvent(new TouchEvent(type, { bubbles: true, cancelable: true, touches: type === 'touchend' ? [] : [t], changedTouches: [t] }))
    }
    send('touchstart', 0)
    for (const dy of [20, 120, 300]) send('touchmove', dy)
    const at = getComputedStyle(sheet).transform
    send('touchend', 300)
    return at
  })
  expect(y).toBe('none')
  await expect(page.locator('dialog.drawer[open]')).toHaveCount(1)
})

test('with reduced motion it fades and does not travel', async ({ page }) => {
  await page.emulateMedia({ reducedMotion: 'reduce' })
  await page.goto(LIST)
  await open(page)
  const seen = await page.evaluate(async () => {
    const out: string[] = []
    document.querySelector<HTMLElement>('dialog[open] .xfer-close')!.click()
    for (let i = 0; i < 6; i++) {
      const d = document.querySelector('dialog.drawer[popover]')
      if (d) out.push(getComputedStyle(d).transform)
      await new Promise((r) => requestAnimationFrame(r))
    }
    return out
  })
  expect(seen.length).toBeGreaterThan(0)
  expect(seen.every((t) => t === 'none')).toBe(true)
  await expect(page.locator('.drawer-in')).toHaveCount(0)
})
