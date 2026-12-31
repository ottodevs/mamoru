import { expect, test } from '@playwright/test'

// otto/mamoru#634: menus and cards come out of their button and go back to it (lib/pop.ts, press.css).
// Fixture dev server: `MAMORU_FIXTURE_SERVER=1 MAMORU_BASE_URL=http://localhost:<p> bun run e2e pop.pw`.
test.skip(process.env.MAMORU_FIXTURE_SERVER !== '1', 'needs the fixture dev server (see the comment at the top)')

const CARDS = [
  ['vs-idle-toggle', 'breakdown', '.tr-pw .tr-card'],
  ['vs-bench', 'vs-bench-menu', '.tr-bmenu'],
  ['report-button', 'report-dialog', '.rep-card'],
  ['settings-button', 'settings-card', '.set-card'],
] as const
type Seen = { at: number[]; quiet: boolean; to: Keyframe }

for (const still of [false, true]) {
  test(`${still ? 'with reduced motion they only fade' : 'they come from their button and leave towards it'}`, async ({ page }) => {
    await page.emulateMedia({ reducedMotion: still ? 'reduce' : 'no-preference' })
    await page.goto('/?strategies=vault&security=l3&bench&report&settings')
    for (const [button, card, sel] of CARDS) {
      await expect(page.getByTestId(button)).toBeVisible({ timeout: 25_000 })
      // Both in the page, in one go: each is over before a busy machine asks twice.
      const seen = await page.evaluate(
        async ({ button, sel }) => {
          const next = (what: (e: HTMLElement) => boolean) =>
            new Promise<HTMLElement>((ok) => {
              const all = new MutationObserver(() => [...document.querySelectorAll<HTMLElement>(sel)].filter(what).forEach((e) => (all.disconnect(), ok(e))))
              all.observe(document.body, { childList: true, subtree: true })
            })
          const press = () => document.querySelector<HTMLElement>(`[data-testid="${button}"]`)!.click()
          const [came] = [next(() => true), press()]
          const card = await came
          const comes = card.getAnimations().map((a) => (a as CSSTransition).transitionProperty).sort()
          await Promise.all(card.getAnimations().map((a) => a.finished))
          const was = card.getBoundingClientRect()
          const [left] = [next((e) => e !== card), press()]
          const picture = await left
          const leaves = picture.getAnimations()[0]!
          leaves.pause()
          leaves.currentTime = 0
          const is = picture.getBoundingClientRect()
          const out: Seen = { at: [is.x - was.x, is.y - was.y, is.width - was.width].map(Math.round), quiet: picture.inert && picture.getAttribute('aria-hidden') === 'true' && !picture.matches('[id], [data-testid]') && !picture.querySelector('[id], [data-testid]'), to: (leaves.effect as KeyframeEffect).getKeyframes().at(-1)! }
          leaves.play()
          return { comes, ...out }
        },
        { button, sel },
      )
      expect(seen.comes, button).toEqual(still ? ['opacity'] : ['opacity', 'scale', 'translate'])
      expect(seen, button).toMatchObject({ at: [0, 0, 0], quiet: true, to: { opacity: '0' } })
      expect(seen.to.scale, button).toBe(still ? 'none' : '0.97')
      // The card itself went at once, and the picture after it.
      await expect(page.getByTestId(card)).toHaveCount(0)
      await expect(page.locator(sel)).toHaveCount(0)
    }
  })
}

test('closed while it still comes, it leaves from where it is', async ({ page }) => {
  await page.goto('/?strategies=vault&security=l3&settings')
  await expect(page.getByTestId('settings-button')).toBeVisible({ timeout: 25_000 })
  const seen = await page.evaluate(async () => {
    // React draws a press in a microtask: no frame and no timer comes between, however busy the machine.
    const drawn = () => new Promise<void>((r) => queueMicrotask(r))
    const button = document.querySelector<HTMLElement>('[data-testid="settings-button"]')!
    button.click()
    await drawn()
    const card = document.querySelector<HTMLElement>('.set-card')!
    for (const a of card.getAnimations()) (a.pause(), (a.currentTime = 30))
    const half = getComputedStyle(card).opacity
    button.click()
    await drawn()
    const from = (document.querySelector('.set-card')!.getAnimations()[0]!.effect as KeyframeEffect).getKeyframes()[0]!
    return { half: Number(half), from: Number(from.opacity) }
  })
  expect(seen.half).toBeGreaterThan(0)
  expect(seen.half).toBeLessThan(1)
  expect(seen.from).toBeCloseTo(seen.half, 2)
})

test('the report card grows from the middle of its button, where its arrow is', async ({ page }) => {
  await page.goto('/?strategies=vault&security=l3&report')
  await expect(page.getByTestId('report-button')).toBeVisible({ timeout: 25_000 })
  await page.getByTestId('report-button').click()
  const off = await page.getByTestId('report-dialog').evaluate(async (card: HTMLElement) => {
    await Promise.all(card.getAnimations().map((a) => a.finished))
    const is = card.getBoundingClientRect()
    card.style.transition = 'none'
    card.style.scale = '0.5'
    const small = card.getBoundingClientRect()
    const button = card.offsetParent!.getBoundingClientRect()
    // The point that stays: half of the way was taken from each side of it.
    return is.x + (small.x - is.x) * 2 - (button.x + button.width / 2)
  })
  expect(Math.abs(off)).toBeLessThan(1)
})
