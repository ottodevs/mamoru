import { mkdir } from 'node:fs/promises'
import { join } from 'node:path'
import { expect, test, type Page } from '@playwright/test'

// otto/mamoru#617, #661 (spec 019): the strategies stage in a browser, from the notice to the close. Runs against the fixture dev
// server (nothing is signed or sent): `VITE_FIXTURES=1 vite --port <p>`, then
// `MAMORU_FIXTURE_SERVER=1 MAMORU_BASE_URL=http://localhost:<p> bun run e2e strategies`.
const SHOTS = process.env.MAMORU_SHOTS_DIR

test.skip(process.env.MAMORU_FIXTURE_SERVER !== '1', 'needs the fixture dev server (see the comment at the top)')

const stage = (page: Page) => page.locator('.sg-stage')
const open = async (page: Page, query = '') => {
  await page.goto(`/dev/strategies${query}`)
  if (!query) await page.getByTestId('strategies-open').click()
  await expect(stage(page)).toBeVisible()
}
/** The scene on screen: it scrolls by itself, under the buttons at its foot. */
const SCENE = '.sg-words:not([data-out]) > .sg-scene'
const card = (page: Page, s: 'vault' | 'mix') => page.locator(`[data-card="${s}"] label`)
const button = (page: Page) => page.getByTestId('strategies-approve')
/** Presses the approval with a mouse for `ms`, and lets go (`away`: off the button). */
const hold = async (page: Page, ms = 900, away = false) => {
  await button(page).scrollIntoViewIfNeeded()
  await page.waitForTimeout(700) // the words have landed
  const b = (await button(page).boundingBox())!
  await page.mouse.move(b.x + b.width / 2, b.y + b.height / 2)
  await page.mouse.down()
  await page.waitForTimeout(ms)
  if (away) await page.mouse.move(b.x + b.width / 2, b.y - 40)
  await page.mouse.up()
}

test('from the notice to the close, and back to where it was opened', async ({ page }) => {
  await open(page)
  await expect(page.getByRole('heading', { name: 'Introducing Mamoru Strategies' })).toBeFocused()
  await page.getByTestId('strategies-start').click()
  await expect(page.getByRole('heading', { name: 'Choose your strategy' })).toBeFocused()
  // Going on with nothing picked says what is missing, until it is there.
  await page.getByTestId('strategies-continue').click()
  await expect(page.getByTestId('strategies-continue')).toHaveText('Pick one first')
  await expect(page.locator(SCENE).getByRole('status')).toHaveText('Pick one first')
  await expect(stage(page)).toHaveAttribute('data-scene', 'choose')
  await card(page, 'mix').click()
  await expect(page.getByTestId('strategies-continue')).toHaveText('Continue')
  await page.getByTestId('strategies-continue').click()
  await expect(page.getByRole('heading', { name: 'Ready when you are' })).toBeFocused()
  await hold(page)
  await expect(button(page)).toHaveText('Waiting for passkey')
  await expect(page.getByRole('heading', { name: 'Done.' })).toBeFocused()
  await page.getByTestId('strategies-finish').click()
  await expect(stage(page)).toHaveCount(0)
  await expect(page.getByTestId('strategies-open')).toBeFocused()
  expect(await page.evaluate(() => document.body.style.position)).toBe('')
})

test('by keyboard: arrows pick, Enter goes on, Escape leaves', async ({ page, isMobile }) => {
  test.skip(isMobile, 'a keyboard')
  await open(page, '?scene=choose')
  await page.getByRole('radio', { name: /100% vault/ }).focus()
  await page.keyboard.press('Space')
  await expect(stage(page)).toHaveAttribute('data-pick', 'vault')
  await page.keyboard.press('ArrowDown')
  await expect(stage(page)).toHaveAttribute('data-pick', 'mix')
  await page.keyboard.press('Enter')
  await expect(stage(page)).toHaveAttribute('data-scene', 'review')
  // Enter on the title approves nothing.
  await page.keyboard.press('Enter')
  const bench = page.getByTestId('strategies-bench')
  await expect(bench).toHaveAttribute('data-approvals', '0')
  // On the button it is one press: a keyboard does not hold.
  await button(page).focus()
  await page.keyboard.press('Enter')
  await expect(button(page)).toHaveText('Waiting for passkey')
  await expect(bench).toHaveAttribute('data-approvals', '1')
  await page.keyboard.press('Escape')
  await expect(stage(page)).toHaveCount(0)
})

test('a refused approval stays on the review and can be tried again; a cost that failed is asked for again', async ({ page }) => {
  await open(page, '?scene=review&pick=vault&refuse')
  // By keyboard here: the button keeps its place while it asks, and after a refusal.
  await button(page).focus()
  await page.keyboard.press('Enter')
  await expect(button(page)).toHaveText('Waiting for passkey')
  await expect(button(page)).toBeFocused()
  await page.keyboard.press('Enter')
  await expect(page.getByTestId('strategies-bench')).toHaveAttribute('data-approvals', '1')
  await expect(page.getByRole('alert')).toHaveText('That did not go through. Nothing has moved. Try again.')
  await expect(button(page)).toBeEnabled()
  await expect(button(page)).toBeFocused()
  await open(page, '?scene=review&pick=vault&cost=unavailable')
  await expect(page.getByTestId('strategies-approve')).toBeDisabled()
  await page.getByRole('button', { name: 'Try again' }).click()
  await expect(page.locator('.sg-rows dd [role=status]')).toBeFocused()
  await expect(page.getByTestId('strategies-approve')).toBeEnabled()
})

test('the close goes back to the review only for the approval that it is about', async ({ page }) => {
  const say = (detail: object) => page.evaluate((d) => window.dispatchEvent(new CustomEvent('bench-check', { detail: d })), detail)
  await open(page, '?scene=review&pick=mix')
  await say({ state: 'taken', approval: 1 })
  await expect(stage(page)).toHaveAttribute('data-scene', 'done')
  for (const other of [{}, { approval: 2 }]) {
    await say({ state: 'refused', message: 'another one', ...other })
    await page.waitForTimeout(600)
    await expect(stage(page)).toHaveAttribute('data-scene', 'done')
  }
  await say({ state: 'refused', message: 'this one', approval: 1 })
  await expect(stage(page)).toHaveAttribute('data-scene', 'review')
  await expect(page.getByRole('alert')).toHaveText('this one')
})

/** A finger down and up at once, however slow the machine is, and the click that a browser makes of it. */
const tap = (page: Page) =>
  button(page).evaluate((b: HTMLElement) => {
    const r = b.getBoundingClientRect()
    for (const type of ['pointerdown', 'pointerup']) b.dispatchEvent(new PointerEvent(type, { bubbles: true, pointerId: 7, pointerType: 'touch', isPrimary: true, width: 20, height: 20, pressure: 0.5, clientX: r.x + 80, clientY: r.y + 26 }))
    b.dispatchEvent(new MouseEvent('click', { bubbles: true, detail: 1 }))
  })

test('the approval is held and let go: a tap, or letting go elsewhere, approves nothing', async ({ page }) => {
  await open(page, '?scene=review&pick=mix')
  const bench = page.getByTestId('strategies-bench')
  await tap(page)
  await expect(button(page)).toContainText('Keep holding')
  await hold(page, 900, true)
  await expect(button(page)).toContainText('Hold to approve')
  // Off the button and back on it, still pressed: it was let go.
  const b = (await button(page).boundingBox())!
  const [x, y] = [b.x + b.width / 2, b.y + b.height / 2]
  await page.mouse.move(x, y)
  await page.mouse.down()
  await expect(button(page)).toContainText('Let go to approve')
  await page.mouse.move(x, b.y - 8)
  await page.mouse.move(x, y)
  await page.mouse.up()
  await expect(button(page)).toContainText('Hold to approve')
  await expect(bench).toHaveAttribute('data-approvals', '0')
  await hold(page)
  await expect(bench).toHaveAttribute('data-approvals', '1')
  await expect(bench).toHaveAttribute('data-gesture', 'true')
})

test('a stage that scrolls under a hold approves nothing', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 440 })
  await open(page, '?scene=review&pick=mix')
  await button(page).scrollIntoViewIfNeeded()
  await page.waitForTimeout(900)
  const b = (await button(page).boundingBox())!
  await page.mouse.move(b.x + b.width / 2, b.y + b.height / 2)
  await page.mouse.down()
  await expect(button(page)).toContainText('Let go to approve')
  const moved = await page.locator(SCENE).evaluate((d) => {
    const from = d.scrollTop
    d.scrollBy(0, from > 8 ? -6 : 6)
    return Math.abs(d.scrollTop - from)
  })
  expect(moved).toBeGreaterThan(0)
  await expect(button(page)).toContainText('Hold to approve')
  await page.mouse.up()
  await expect(page.getByTestId('strategies-bench')).toHaveAttribute('data-approvals', '0')
})

test('with a finger: held, let go, and the browser still counts it as a gesture for the passkey', async ({ page, isMobile }) => {
  test.skip(!isMobile, 'a finger')
  await open(page, '?scene=review&pick=vault')
  await page.waitForTimeout(900)
  const bench = page.getByTestId('strategies-bench')
  const b = (await button(page).boundingBox())!
  const cdp = await page.context().newCDPSession(page)
  const at = (x: number, y: number) => [{ x: Math.round(x), y: Math.round(y) }]
  const touch = (type: 'touchStart' | 'touchMove' | 'touchEnd', touchPoints: { x: number; y: number }[] = []) => cdp.send('Input.dispatchTouchEvent', { type, touchPoints })
  // Sliding off is a change of mind, or the start of a scroll.
  await touch('touchStart', at(b.x + 80, b.y + 26))
  await page.waitForTimeout(900)
  await touch('touchMove', at(b.x + 80, b.y - 60))
  await touch('touchMove', at(b.x + 80, b.y + 26))
  await touch('touchEnd')
  await expect(bench).toHaveAttribute('data-approvals', '0')
  await touch('touchStart', at(b.x + 80, b.y + 26))
  await expect(button(page)).toContainText('Let go to approve')
  await touch('touchEnd')
  await expect(bench).toHaveAttribute('data-approvals', '1')
  await expect(bench).toHaveAttribute('data-gesture', 'true')
})

const arrive = (page: Page) => page.evaluate(() => void window.dispatchEvent(new Event('bench-ready')))

test('pressed while it is still being read, it answers at once, and its time counts from when that is there', async ({ page }) => {
  await open(page, '?scene=review&pick=mix&late')
  const bench = page.getByTestId('strategies-bench')
  await page.waitForTimeout(700)
  await expect(button(page)).toContainText('Checking…')
  const b = (await button(page).boundingBox())!
  const press = async () => {
    await page.mouse.move(b.x + b.width / 2, b.y + b.height / 2)
    await page.mouse.down()
    await expect(button(page)).toHaveAttribute('data-hold', 'early')
  }
  // Let go before it is there: nothing.
  await press()
  await page.mouse.up()
  await expect(button(page)).toHaveAttribute('data-hold', 'idle')
  await press()
  await page.waitForTimeout(900)
  await arrive(page)
  await expect(button(page)).toHaveAttribute('data-hold', 'holding')
  await expect(button(page)).toContainText('Let go to approve')
  await expect(bench).toHaveAttribute('data-approvals', '0')
  await page.mouse.up()
  await expect(bench).toHaveAttribute('data-approvals', '1')
  await expect(bench).toHaveAttribute('data-gesture', 'true')
})

test('what the review says changes under a hold: it lets go, and that cost is read before another one', async ({ page }) => {
  await open(page, '?scene=review&pick=mix')
  const bench = page.getByTestId('strategies-bench')
  await page.waitForTimeout(700)
  const b = (await button(page).boundingBox())!
  await page.mouse.move(b.x + b.width / 2, b.y + b.height / 2)
  await page.mouse.down()
  await expect(button(page)).toHaveAttribute('data-hold', 'full')
  await page.evaluate(() => void window.dispatchEvent(new Event('bench-cost')))
  await expect(page.getByText('≈ 2.10 USDC')).toBeVisible()
  await expect(button(page)).toHaveAttribute('data-hold', 'idle')
  await page.mouse.up()
  await expect(bench).toHaveAttribute('data-approvals', '0')
})

test('a page that was busy hears the finger late: only the time it was held counts', async ({ page }) => {
  await open(page, '?scene=review&pick=mix')
  await page.waitForTimeout(700)
  // An event is stamped when it is made: this finger leaves at once, and is heard after a second and a half.
  const press = (late: boolean) =>
    button(page).evaluate(async (b: HTMLElement, late) => {
      const r = b.getBoundingClientRect()
      const at = (type: string) =>
        new PointerEvent(type, { bubbles: true, pointerId: 7, pointerType: 'touch', isPrimary: true, width: 20, height: 20, pressure: 0.5, clientX: r.x + r.width / 2, clientY: r.y + r.height / 2 })
      const wait = () => new Promise((go) => setTimeout(go, 1500))
      b.dispatchEvent(at('pointerdown'))
      const early = at('pointerup')
      await wait()
      b.dispatchEvent(late ? early : at('pointerup'))
    }, late)
  const bench = page.getByTestId('strategies-bench')
  await press(true)
  await page.waitForTimeout(100)
  await expect(bench).toHaveAttribute('data-approvals', '0')
  await press(false)
  await expect(bench).toHaveAttribute('data-approvals', '1')
})

test('a press heard late, for what was not there yet: the time before it was heard does not count', async ({ page }) => {
  await open(page, '?scene=review&pick=mix&late')
  await page.waitForTimeout(700)
  const press = (held: number) =>
    button(page).evaluate(async (b: HTMLElement, held) => {
      const r = b.getBoundingClientRect()
      const at = (type: string) =>
        new PointerEvent(type, { bubbles: true, pointerId: 7, pointerType: 'touch', isPrimary: true, width: 20, height: 20, pressure: 0.5, clientX: r.x + r.width / 2, clientY: r.y + r.height / 2 })
      const wait = (ms: number) => new Promise((go) => setTimeout(go, ms))
      const down = at('pointerdown')
      await wait(1000)
      b.dispatchEvent(down)
      window.dispatchEvent(new Event('bench-ready'))
      while (b.dataset.hold !== 'holding') await wait(5)
      const from = at('x').timeStamp
      await wait(held)
      const up = at('pointerup')
      await wait(1000)
      b.dispatchEvent(up)
      return up.timeStamp - from
    }, held)
  const bench = page.getByTestId('strategies-bench')
  expect(await press(100)).toBeLessThan(600)
  await page.waitForTimeout(100)
  await expect(bench).toHaveAttribute('data-approvals', '0')
  // Also when it is there by the time the press is heard: it may have come while the page was busy.
  expect(await press(100)).toBeLessThan(600)
  await page.waitForTimeout(100)
  await expect(bench).toHaveAttribute('data-approvals', '0')
})

test('a review that was left lets go of its hold, also when it comes back at once', async ({ page }) => {
  await open(page, '?scene=review&pick=mix')
  const bench = page.getByTestId('strategies-bench')
  await page.waitForTimeout(700)
  const b = (await button(page).boundingBox())!
  await page.mouse.move(b.x + b.width / 2, b.y + b.height / 2)
  await page.mouse.down()
  await expect(button(page)).toHaveAttribute('data-hold', 'full')
  await page.getByTestId('strategies-back').evaluate((e: HTMLElement) => e.click())
  await page.getByTestId('strategies-continue').evaluate((e: HTMLElement) => e.click())
  await expect(stage(page)).toHaveAttribute('data-scene', 'review')
  await expect(button(page)).toHaveAttribute('data-hold', 'idle')
  await page.mouse.up()
  await page.waitForTimeout(100)
  await expect(bench).toHaveAttribute('data-approvals', '0')
})

test('what comes with a warning lets go of a press that was waiting for it', async ({ page }) => {
  await open(page, '?scene=review&pick=mix&late&warn')
  await page.waitForTimeout(700)
  const b = (await button(page).boundingBox())!
  await page.mouse.move(b.x + b.width / 2, b.y + 8)
  await page.mouse.down()
  await expect(button(page)).toHaveAttribute('data-hold', 'early')
  await arrive(page)
  await expect(page.getByTestId('strategies-warning')).toBeVisible()
  await expect(button(page)).toHaveAttribute('data-hold', 'idle')
  await page.waitForTimeout(900)
  await page.mouse.up()
  await expect(page.getByTestId('strategies-bench')).toHaveAttribute('data-approvals', '0')
})

test('a swipe to the right on the review goes back; a short one, one down the page, and one over the approval do not', async ({ page, isMobile }) => {
  test.skip(!isMobile, 'a finger')
  await open(page, '?scene=review&pick=mix')
  await page.waitForTimeout(900)
  const cdp = await page.context().newCDPSession(page)
  const send = (type: 'touchStart' | 'touchMove' | 'touchEnd', p?: [number, number]) => cdp.send('Input.dispatchTouchEvent', { type, touchPoints: p ? [{ x: p[0], y: p[1] }] : [] })
  const swipe = async (from: [number, number], by: [number, number], rest = 0) => {
    await send('touchStart', from)
    for (let i = 1; i <= 8; i++) {
      await send('touchMove', [from[0] + (by[0] * i) / 8, from[1] + (by[1] * i) / 8])
      await page.waitForTimeout(16)
    }
    await page.waitForTimeout(rest)
    await send('touchEnd')
  }
  const words = page.locator('[data-words="review"]')
  const b = (await button(page).boundingBox())!
  await swipe([90, 200], [70, 4], 200)
  await expect(words).toHaveCSS('transform', 'none')
  await swipe([90, 260], [20, -120])
  await swipe([60, b.y + b.height / 2], [240, 0])
  await expect(stage(page)).toHaveAttribute('data-scene', 'review')
  await expect(page.getByTestId('strategies-bench')).toHaveAttribute('data-approvals', '0')
  await swipe([60, 200], [220, 6])
  await expect(stage(page)).toHaveAttribute('data-scene', 'choose')
  await expect(page.getByRole('radio', { name: /70 \/ 30/ })).toBeChecked()
  await expect(page.getByRole('heading', { name: 'Choose your strategy' })).toBeFocused()
})

test('a hold at the very edge of the button counts', async ({ page, isMobile }) => {
  test.skip(isMobile, 'a mouse')
  await open(page, '?scene=review&pick=vault')
  await page.waitForTimeout(700)
  const b = (await button(page).boundingBox())!
  await page.mouse.move(b.x + 2, b.y + b.height / 2)
  await page.mouse.down()
  await page.waitForTimeout(400)
  await page.mouse.move(b.x + 2, b.y + b.height / 2 + 1)
  await page.waitForTimeout(500)
  await page.mouse.up()
  await expect(page.getByTestId('strategies-bench')).toHaveAttribute('data-approvals', '1')
})

test('before a choice both are drawn, and a tap on a drawing picks it', async ({ page }) => {
  await open(page, '?scene=choose')
  await expect(async () => {
    const [vault, mix] = [await inks(page, '[data-choose="vault"]'), await inks(page, '[data-choose="mix"]')]
    expect(vault.vault).toBeGreaterThan(1000)
    expect(vault.bitcoin).toBe(0)
    expect(Math.abs(mix.share - 0.7)).toBeLessThan(0.03)
  }).toPass()
  await page.locator('[data-choose="mix"]').click()
  await expect(stage(page)).toHaveAttribute('data-pick', 'mix')
  await expect(page.getByRole('radio', { name: /70 \/ 30/ })).toBeChecked()
  // From here the list changes it: the drawing is of the one picked.
  await expect(async () => expect(Math.abs((await inks(page)).share - 0.7)).toBeLessThan(0.03)).toPass()
  await card(page, 'vault').click()
  await expect(stage(page)).toHaveAttribute('data-pick', 'vault')
})

/** The pixels of each tone on the canvas, or on the part of it under `room`: the vault's green and bitcoin's ink. */
const inks = (page: Page, room = 'canvas.sg-grains') =>
  page.locator('canvas.sg-grains').evaluate((c: HTMLCanvasElement, room) => {
    const [all, r] = [c.getBoundingClientRect(), document.querySelector(room)!.getBoundingClientRect()]
    const k = c.width / all.width
    const { data } = c.getContext('2d')!.getImageData((r.left - all.left) * k, (r.top - all.top) * k, r.width * k, r.height * k)
    let [vault, bitcoin] = [0, 0]
    for (let i = 0; i < data.length; i += 4) {
      if (data[i + 3]! < 200) continue
      if (Math.hypot(data[i]! - 47, data[i + 1]! - 93, data[i + 2]! - 80) < 20) vault++
      else if (Math.hypot(data[i]! - 15, data[i + 1]! - 15, data[i + 2]! - 14) < 20) bitcoin++
    }
    return { vault, bitcoin, share: vault / (vault + bitcoin) }
  }, room)

test('the drawing itself is 70 / 30, and with less motion it is one still picture', async ({ page }) => {
  await page.emulateMedia({ reducedMotion: 'reduce' })
  await open(page, '?scene=choose&pick=mix')
  await expect(async () => {
    const seen = await inks(page)
    expect(seen.vault).toBeGreaterThan(5000)
    expect(seen.share).toBeGreaterThan(0.68)
    expect(seen.share).toBeLessThan(0.72)
  }).toPass()
  const picture = () => page.locator('canvas.sg-grains').evaluate((c: HTMLCanvasElement) => c.toDataURL())
  const before = await picture()
  await page.waitForTimeout(400)
  expect(await picture()).toBe(before)
  await card(page, 'vault').click()
  await expect(async () => expect((await inks(page)).bitcoin).toBe(0)).toPass()
})

test('the hold gathers the grains, and letting go elsewhere loosens them', async ({ page }) => {
  await open(page, '?scene=review&pick=mix')
  await page.waitForTimeout(700)
  // Today there is no bitcoin in the account, nor in the drawing.
  expect((await inks(page)).bitcoin).toBe(0)
  const b = (await button(page).boundingBox())!
  await page.mouse.move(b.x + b.width / 2, b.y + b.height / 2)
  await page.mouse.down()
  await expect(async () => expect(Math.abs((await inks(page)).share - 0.7)).toBeLessThan(0.03)).toPass()
  await page.mouse.move(b.x + b.width / 2, b.y - 40)
  await page.mouse.up()
  await expect(async () => expect((await inks(page)).bitcoin).toBe(0)).toPass()
  await expect(page.getByTestId('strategies-bench')).toHaveAttribute('data-approvals', '0')
})

test('a slow machine gets a coarser drawing, in one loop that ends with the stage', async ({ page }) => {
  await page.addInitScript(() => {
    const real = window.requestAnimationFrame.bind(window)
    const w = window as unknown as { asked: Set<number>; frames: number }
    Object.assign(w, { asked: new Set(), frames: 0 })
    Object.defineProperty(window, 'devicePixelRatio', { get: () => 2 })
    // Every frame arrives 40 ms after it is asked for: 25 a second.
    window.requestAnimationFrame = (f) => {
      const id = setTimeout(() => real((t) => (w.asked.delete(id) ? (w.frames++, f(t)) : undefined)), 40) as unknown as number
      w.asked.add(id)
      return id
    }
    window.cancelAnimationFrame = (id) => void w.asked.delete(id)
  })
  await open(page, '?scene=choose')
  const detail = () => page.locator('canvas.sg-grains').evaluate((c: HTMLCanvasElement) => c.width / c.clientWidth)
  expect(await detail()).toBe(2)
  await expect.poll(detail, { timeout: 40_000 }).toBeLessThan(2)
  const pending = () => page.evaluate(() => (window as unknown as { asked: Set<number> }).asked.size)
  await page.waitForTimeout(500)
  expect(await pending()).toBeLessThanOrEqual(1)
  await page.getByRole('button', { name: 'Close', exact: true }).click()
  await expect(stage(page)).toHaveCount(0)
  await page.waitForTimeout(300)
  const frames = () => page.evaluate(() => (window as unknown as { frames: number }).frames)
  const after = await frames()
  await page.waitForTimeout(500)
  expect(await frames()).toBe(after)
})

test('fast hands: back and forth leaves one scene on stage; closing while it asks for the passkey ends it', async ({ page }) => {
  await open(page, '?scene=choose')
  for (const s of ['vault', 'mix', 'vault', 'mix'] as const) await card(page, s).click()
  for (let i = 0; i < 3; i++) {
    await page.getByTestId('strategies-continue').click()
    await page.getByRole('button', { name: 'Back', exact: true }).click()
  }
  await expect(page.locator('.sg-words')).toHaveCount(1)
  await expect(stage(page)).toHaveAttribute('data-scene', 'choose')
  await page.getByTestId('strategies-continue').click()
  // Two taps before the first has rendered are one approval, and closing calls it off at once.
  await button(page).evaluate((b: HTMLElement) => (b.click(), b.click()))
  const bench = page.getByTestId('strategies-bench')
  await expect(bench).toHaveAttribute('data-approvals', '1')
  await page.getByRole('button', { name: 'Close', exact: true }).click()
  await expect(bench).toHaveAttribute('data-aborted', '1')
  await expect(stage(page)).toHaveCount(0)
  // Its late answer opens nothing, and the stage opens again as new.
  await page.waitForTimeout(1500)
  await expect(stage(page)).toHaveCount(0)
  await page.getByTestId('strategies-open').click()
  await expect(stage(page)).toHaveAttribute('data-scene', 'intro')
  await page.waitForTimeout(400)
  await expect(stage(page)).toBeVisible()
})

test('the words on their way out stay where they were', async ({ page }) => {
  await open(page)
  const top = () => page.locator('[data-words="intro"] h2').evaluate((h) => Math.round(h.getBoundingClientRect().top))
  await page.waitForTimeout(1200)
  const before = await top()
  const after = await page.getByTestId('strategies-start').evaluate(async (b: HTMLElement) => {
    b.click()
    await new Promise((r) => requestAnimationFrame(r))
    return Math.round(document.querySelector('[data-words="intro"][data-out] h2')!.getBoundingClientRect().top)
  })
  expect(after).toBe(before)
})

test('reduced motion: every scene, and nothing moves', async ({ page }) => {
  await page.emulateMedia({ reducedMotion: 'reduce' })
  await open(page)
  await page.getByTestId('strategies-start').click()
  await card(page, 'mix').click()
  expect(await page.evaluate(() => document.getAnimations().length)).toBe(0)
  await page.getByTestId('strategies-continue').click()
  await expect(page.locator('.sg-words')).toHaveCount(1)
  // Nothing to hold: one press approves.
  await button(page).click()
  await expect(button(page)).toHaveText('Waiting for passkey')
  await expect(page.getByRole('heading', { name: 'Done.' })).toBeFocused()
  expect(await page.evaluate(() => document.getAnimations().length)).toBe(0)
  await page.getByRole('button', { name: 'Close', exact: true }).click()
  await expect(stage(page)).toHaveCount(0)
})

/** Words out of their box or of the screen, one thing over another, and the way on out of reach. */
const wrong = (page: Page, action: string) =>
  page.evaluate(
    ([scene, action]) => {
      const s = document.querySelector<HTMLElement>(scene!)!
      const out: string[] = []
      s.scrollTop = 0
      if (s.scrollWidth > s.clientWidth + 1) out.push('scrolls sideways')
      const seen = (e: Element) => {
        const c = getComputedStyle(e)
        return c.visibility !== 'hidden' && Number(c.opacity) > 0.5 && e.getBoundingClientRect().width > 1
      }
      for (const e of s.querySelectorAll<HTMLElement>('h2, p, label, .sg-name, .sg-line, dt, dd, button')) {
        if (!seen(e)) continue
        const r = e.getBoundingClientRect()
        if (r.left < -1 || r.right > innerWidth + 1) out.push(`off the screen: ${e.textContent}`)
        if (e.clientWidth && e.scrollWidth > e.clientWidth + 1) out.push(`cut: ${e.textContent}`)
      }
      // The room of the drawing: large enough to be one, and with nothing over it.
      const art = s.querySelector('.sg-art')?.getBoundingClientRect()
      for (const e of s.querySelectorAll('[data-fig], [data-choose]')) {
        const r = e.getBoundingClientRect()
        if (Math.min(r.width, r.height) < 90) out.push(`no room for the drawing: ${r.width}x${r.height}`)
      }
      for (const e of art ? s.querySelectorAll('h2, .sg-title > *, .sg-body > *') : []) {
        const r = e.getBoundingClientRect()
        if (seen(e) && r.left < art!.right - 1 && art!.left < r.right - 1 && r.top < art!.bottom - 1 && art!.top < r.bottom - 1) out.push(`words over the drawing: ${e.textContent}`)
      }
      // The choice keeps its button in sight. The others may be a scroll away on a short screen or with large words, and the
      // approval is under everything it says.
      const button = document.querySelector(`[data-testid="${action}"]`)!
      if (action !== 'strategies-continue') button.scrollIntoView({ block: 'nearest' })
      const go = button.getBoundingClientRect()
      for (const e of s.querySelectorAll('.sg-note, .sg-terms')) if (e.getBoundingClientRect().bottom > go.top) out.push(`under the approval: ${e.textContent}`)
      if (go.top < 0 || go.bottom > innerHeight + 1 || go.left < 0 || go.right > innerWidth) out.push('the way on is out of reach')
      return out
    },
    [SCENE, action],
  )

const SIZES = [[320, 568], [360, 640], [390, 553], [390, 844], [430, 932], [568, 320], [844, 390], [701, 900], [768, 1024], [1024, 768], [1280, 648], [1440, 900]] as const
for (const [name, query, action] of [
  ['intro', '?scene=intro', 'strategies-start'],
  ['choose', '?scene=choose', 'strategies-continue'],
  ['choose-vault', '?scene=choose&pick=vault', 'strategies-continue'],
  ['choose-mix', '?scene=choose&pick=mix', 'strategies-continue'],
  ['choose, a vault with a long name', `?scene=choose&pick=mix&vault=${encodeURIComponent('Somewhere Finance · Steakhouse High Yield Instant USDC Reserve')}`, 'strategies-continue'],
  ['review-vault', '?scene=review&pick=vault', 'strategies-approve'],
  ['review-mix', '?scene=review&pick=mix', 'strategies-approve'],
  ['done', '?scene=done&pick=mix', 'strategies-finish'],
] as const) {
  test(`${name}: nothing is cut and the way on is in reach, on every screen and with the text twice as large`, async ({ page, isMobile }) => {
    test.skip(isMobile, 'it sets its own sizes')
    await open(page, query)
    await page.waitForTimeout(900) // the shares are in the drawing
    for (const text of ['', '200%']) {
      await page.evaluate((size) => void (document.documentElement.style.fontSize = size), text)
      for (const [width, height] of SIZES) {
        await page.setViewportSize({ width, height })
        await expect(async () => expect(await wrong(page, action), `${width}x${height} ${text}`).toEqual([])).toPass({ timeout: 6000 })
        if (SHOTS) {
          await mkdir(SHOTS, { recursive: true })
          await page.screenshot({ path: join(SHOTS, `${width}x${height}${text ? '-large' : ''}-${name}.png`) })
        }
      }
    }
  })
}
