import { expect, test, type Page } from '@playwright/test'

// otto/mamoru#634: a tap can be felt. On an iPhone an invisible switch lies over each button and takes the touch (lib/haptics.ts),
// so these check, in a browser made to look like one, that every button still does what it does. What is felt needs a phone.
// Fixture dev server: `MAMORU_FIXTURE_SERVER=1 MAMORU_BASE_URL=http://localhost:<p> bun run e2e haptics`.
test.skip(process.env.MAMORU_FIXTURE_SERVER !== '1', 'needs the fixture dev server (see the comment at the top)')
test.beforeEach(({}, info) => test.skip(info.project.name !== 'mobile', 'only where there is a finger'))

const iphone = (page: Page) =>
  page.addInitScript(() => {
    Reflect.deleteProperty(Navigator.prototype, 'vibrate')
    Object.defineProperty(HTMLInputElement.prototype, 'switch', { value: false, configurable: true })
  })
const switches = (page: Page) => page.locator('[data-haptick]')

test('on an iPhone every button has one switch over it, and a tap goes through to the button', async ({ page }) => {
  await iphone(page)
  await page.goto('/?strategies=vault&security=l1&offer')
  const notice = page.getByTestId('security-note')
  await expect(notice.locator('[data-haptick]')).toHaveCount(1)
  // None is announced, and none can be reached with the keyboard.
  expect(await switches(page).evaluateAll((all) => all.every((i) => i.getAttribute('aria-hidden') === 'true' && (i as HTMLInputElement).tabIndex === -1))).toBe(true)
  expect(await page.locator('button').evaluateAll((all) => all.filter((b) => b.querySelectorAll('[data-haptick]').length > 1).length)).toBe(0)
  // On its words, not on its button: the switch covers the whole notice.
  await notice.locator('.sign-sentence').tap({ force: true })
  await expect(page.getByTestId('security-panel')).toBeVisible()
  await page.locator('dialog[open]').getByRole('button', { name: 'Close' }).tap()
  await expect(page.locator('dialog[open]')).toHaveCount(0)
})

test('a row of History is one target, up to its edges, with the switch and without it', async ({ page }) => {
  const edge = async () => {
    const row = page.locator('.hist-row').nth(1)
    await expect(row).toBeVisible()
    const r = (await row.boundingBox())!
    // Over the amount, away from the words that name the button.
    await page.touchscreen.tap(r.x + r.width - 6, r.y + 6)
    await expect(page.locator('dialog[open]')).toBeVisible()
  }
  await page.goto('/history?strategies=offered')
  await edge()
  await iphone(page)
  await page.goto('/history?strategies=offered')
  await expect(page.locator('.hist-row').nth(1).locator('.row-hit [data-haptick]')).toHaveCount(1)
  await edge()
  // What else can be pressed in a row (a retry) is its own.
  await page.goto('/history?strategies=offered')
  await page.locator('.hist-whatc').first().evaluate((e) => e.insertAdjacentHTML('beforeend', '<button type="button" class="chipbtn" id="again" onclick="this.textContent = \'asked\'">Try again</button>'))
  await page.locator('#again').tap()
  await expect(page.locator('#again')).toContainText('asked')
  await expect(page.locator('dialog[open]')).toHaveCount(0)
})

test('a button whose words change keeps its switch', async ({ page }) => {
  await iphone(page)
  await page.goto('/?strategies=vault&security=l1&offer')
  const b = page.locator('.tr-acts button').first()
  await expect(b.locator('[data-haptick]')).toHaveCount(1)
  await b.evaluate((e) => (e.textContent = 'Other words'))
  await expect(b.locator('[data-haptick]')).toHaveCount(1)
})

test('no switch takes a tap that was meant for something else', async ({ page }) => {
  await iphone(page)
  for (const url of ['/?strategies=vault&security=l1&offer', '/positions?strategies=vault', '/history', '/dev/strategies?scene=review&pick=mix']) {
    await page.goto(url)
    await expect(switches(page).first()).toBeAttached()
    // What a finger finds all over the screen, with the switches and without them.
    const taken = await page.evaluate(() => {
      const owner = (x: number, y: number) => document.elementFromPoint(x, y)?.closest('button, a, [role="radio"], input:not([data-haptick])') ?? null
      const points: [number, number][] = []
      for (let y = 4; y < innerHeight; y += 8) for (let x = 4; x < innerWidth; x += 8) points.push([x, y])
      const over = points.map(([x, y]) => owner(x, y))
      const none = document.createElement('style')
      none.textContent = '[data-tick], [data-haptick] { display: none !important }'
      document.head.append(none)
      const under = points.map(([x, y]) => owner(x, y))
      none.remove()
      // The corners outside a round button are its own too with a switch: nothing else is there.
      return points.filter((_, i) => under[i] && over[i] !== under[i]).map(([x, y]) => `${x},${y}`)
    })
    expect(taken, url).toEqual([])
  }
})

test('a view that is only read has none, and they come back after it', async ({ page }) => {
  await iphone(page)
  await page.goto('/?strategies=vault&security=l1&offer')
  await expect(switches(page).first()).toBeAttached()
  await page.evaluate(() => (document.documentElement.dataset.readOnly = 'true'))
  await expect(switches(page)).toHaveCount(0)
  await page.evaluate(() => delete document.documentElement.dataset.readOnly)
  await expect(switches(page).first()).toBeAttached()
})

test('in a form a button answers once, the form knows nothing of the switch, and the one that sends has none', async ({ page }) => {
  await iphone(page)
  await page.goto('/?strategies=vault&security=l1&offer')
  await page.evaluate(() => {
    const heard: string[] = []
    Object.assign(globalThis, { heard })
    document.body.insertAdjacentHTML('beforeend', '<form id="f" style="position:fixed;inset:0;z-index:99;background:#fff"><button type="button" style="width:200px;height:80px">One</button></form>')
    const f = document.querySelector<HTMLFormElement>('#f')!
    for (const t of ['click', 'input', 'change', 'submit']) f.addEventListener(t, (e) => (heard.push(t), t === 'submit' && e.preventDefault()))
  })
  const heard = () => page.evaluate(() => (globalThis as unknown as { heard: string[] }).heard.splice(0))
  const b = page.locator('#f button')
  await expect(b.locator('[data-haptick]')).toHaveCount(1)
  await b.tap({ force: true })
  expect(await heard()).toEqual(['click'])
  expect(await page.locator('#f').evaluate((f: HTMLFormElement) => f.elements.length)).toBe(1)
  await b.evaluate((e: HTMLButtonElement) => (e.type = 'submit'))
  await expect(b.locator('[data-haptick]')).toHaveCount(0)
  await b.tap()
  expect(await heard()).toEqual(['click', 'submit'])
  // It joins a form by that form's id alone, and becomes the seal by its class alone.
  await page.evaluate(() => document.body.insertAdjacentHTML('beforeend', '<form id="g"></form><button id="h" form="later" type="submit" style="position:fixed;z-index:100;inset:200px 0 auto 0;height:60px">Two</button>'))
  await expect(page.locator('#h [data-haptick]')).toHaveCount(1)
  await page.evaluate(() => (document.querySelector('#g')!.id = 'later'))
  await expect(page.locator('#h [data-haptick]')).toHaveCount(0)
  await b.evaluate((e: HTMLButtonElement) => (e.type = 'button'))
  await expect(b.locator('[data-haptick]')).toHaveCount(1)
  await b.evaluate((e) => e.classList.add('ink-seal'))
  await expect(b.locator('[data-haptick]')).toHaveCount(0)
})

test('a button at work takes no tick, and still gets the finger', async ({ page }) => {
  await iphone(page)
  await page.goto('/?strategies=vault&security=l1&offer')
  const notice = page.getByTestId('security-review')
  await expect(notice.locator('[data-haptick]')).toHaveCount(1)
  await notice.evaluate((e) => e.setAttribute('aria-busy', 'true'))
  const hit = await notice.evaluate((e) => {
    const r = e.getBoundingClientRect()
    const at = document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2)
    return [e.contains(at), at?.matches('[data-haptick], [data-tick]')]
  })
  expect(hit).toEqual([true, false])
})

test('the hold to approve has none: the finger is its own', async ({ page }) => {
  await iphone(page)
  await page.goto('/dev/strategies?scene=review&pick=mix')
  await expect(page.locator('[data-hold]')).toBeVisible()
  await expect(page.locator('.sg-round [data-haptick]').first()).toBeAttached()
  await expect(page.locator('[data-hold] [data-haptick]')).toHaveCount(0)
})

test('on Android a tap asks for a vibration, once, and the page is left as it was', async ({ page }) => {
  await page.addInitScript(() => {
    const felt: unknown[] = []
    Object.assign(globalThis, { felt })
    Object.defineProperty(Navigator.prototype, 'vibrate', { value: (p: unknown) => (felt.push(p), true), configurable: true })
  })
  await page.goto('/?strategies=vault&security=l1&offer')
  await page.getByTestId('security-review').tap()
  await expect(page.getByTestId('security-panel')).toBeVisible()
  expect(await page.evaluate(() => (globalThis as unknown as { felt: unknown[] }).felt)).toEqual([15])
  await expect(switches(page)).toHaveCount(0)
})

test('on Android a full hold can be felt, and so can the approval that went through', async ({ page }) => {
  await page.addInitScript(() => {
    const felt: unknown[] = []
    Object.assign(globalThis, { felt })
    Object.defineProperty(Navigator.prototype, 'vibrate', { value: (p: unknown) => (felt.push(p), true), configurable: true })
  })
  await page.goto('/dev/strategies?scene=review&pick=mix')
  const hold = page.locator('[data-hold]')
  await expect(hold).toBeVisible()
  await page.waitForTimeout(900)
  const b = (await hold.boundingBox())!
  await page.mouse.move(b.x + b.width / 2, b.y + b.height / 2)
  await page.mouse.down()
  await expect(hold).toHaveAttribute('data-hold', 'full')
  const felt = () => page.evaluate(() => (globalThis as unknown as { felt: unknown[] }).felt)
  await expect.poll(felt).toEqual([35])
  await page.mouse.up()
  await expect(page.locator('.sg-stage')).toHaveAttribute('data-scene', 'done')
  await expect.poll(async () => (await felt()).length).toBe(2)
})
