import { expect, test, type Page } from '@playwright/test'

// otto/mamoru#634: a screen that comes in a chunk of its own is put up once (lib/lazy.tsx). When its code landed while React was waiting
// for it in the middle of a render, the next render took the screen down and put it up again: the Security panel closed by itself.
// Fixture dev server: `MAMORU_FIXTURE_SERVER=1 MAMORU_BASE_URL=http://localhost:<p> bun run e2e lazy.pw`.
test.skip(process.env.MAMORU_FIXTURE_SERVER !== '1', 'needs the fixture dev server (see the comment at the top)')

/** The code of `chunk` is there the moment `file` asks for it: what a busy machine does now and then, every time. */
async function atOnce(page: Page, file: RegExp, chunk: string): Promise<() => boolean> {
  let done = false
  await page.route(file, async (route) => {
    const answer = await route.fetch()
    const code = await answer.text()
    const asked = [...code.matchAll(/import\("([^"]+)"\)/g)].find((m) => m[1]!.includes(chunk))
    expect(asked, `${chunk} is in a chunk of its own`).toBeDefined()
    await route.fulfill({ response: answer, body: `import * as __here from "${asked![1]}";\n${code.replace(asked![0], 'Promise.resolve(__here)')}` })
    done = true
  })
  return () => done
}

test('the Security panel is put up once, so nothing closes it when the bar it hangs from draws again', async ({ page }) => {
  const wasAtOnce = await atOnce(page, /\/src\/web\/components\/nav\.tsx/, '/components/account-security.tsx')
  // A dialog of the page is there closed from the start, and none has a reason to be taken off it.
  await page.addInitScript(() => {
    const off: string[] = []
    Object.assign(window, { __off: off })
    new MutationObserver((all) => {
      for (const { removedNodes } of all) for (const n of removedNodes) if (n instanceof HTMLElement && !n.popover && (n.matches('dialog') || n.querySelector('dialog'))) off.push(n.className)
    }).observe(document, { childList: true, subtree: true })
  })
  await page.goto('/?strategies=vault&security=l0')
  await page.getByTestId('security-review').click()
  const panel = page.locator('dialog[open]').getByTestId('security-panel')
  await expect(panel).toBeVisible()
  expect(wasAtOnce()).toBe(true)
  // A read of the account: the bar, which says how old the last one is, draws again.
  await page.evaluate(() => document.querySelector<HTMLElement>('[data-testid=live-sync]')!.click())
  await page.waitForTimeout(1000)
  await expect(panel).toBeVisible()
  expect(await page.evaluate(() => (window as unknown as { __off: string[] }).__off)).toEqual([])
})

test('what is written in a component whose code is there at once stays when it is drawn again', async ({ page }) => {
  await page.goto('/')
  await expect(page.getByTestId('total')).toBeVisible()
  const written = await page.evaluate(async () => {
    const dep = async (file: string, name: string) => (await (await fetch(file)).text()).match(new RegExp(`"(/node_modules/\\.vite/deps/${name}\\.js[^"]*)"`))![1]!
    const LAZY = '/src/web/lib/lazy.tsx'
    const R = ((await import(await dep(LAZY, 'react'))) as { default: typeof import('react') }).default
    const { createRoot } = ((await import(await dep('/src/web/main.tsx', 'react-dom_client'))) as { default: typeof import('react-dom/client') }).default
    const { lazyPreload } = (await import(LAZY)) as typeof import('../../src/web/lib/lazy.tsx')
    const until = async <T>(get: () => T | null | undefined): Promise<T> => {
      for (;;) {
        const it = get()
        if (it) return it
        await new Promise((done) => setTimeout(done, 10))
      }
    }
    const Form = lazyPreload<{ n: number }>(() => Promise.resolve(({ n }) => R.createElement('input', { 'data-n': n })))
    let set: ((n: number) => void) | undefined
    const App = () => {
      const [n, to] = R.useState(0)
      set = to
      return R.createElement(R.Suspense, { fallback: null }, n > 0 ? R.createElement(Form, { n }) : null)
    }
    const at = document.createElement('div')
    const root = createRoot(at)
    root.render(R.createElement(App))
    const draw = await until(() => set)
    R.startTransition(() => draw(1))
    ;(await until(() => at.querySelector<HTMLInputElement>('[data-n="1"]'))).value = '12.5'
    draw(2)
    const { value } = await until(() => at.querySelector<HTMLInputElement>('[data-n="2"]'))
    root.unmount()
    return value
  })
  expect(written).toBe('12.5')
})
