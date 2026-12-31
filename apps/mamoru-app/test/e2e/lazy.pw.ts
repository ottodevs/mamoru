import { expect, test, type Page } from '@playwright/test'

// otto/mamoru#634: a screen that comes in a chunk of its own is put up once (lib/lazy.tsx). When its code landed while React was waiting
// for it in the middle of a render, the next render took the screen down and put it up again: the Security panel closed by itself.
// Fixture dev server: `MAMORU_FIXTURE_SERVER=1 MAMORU_BASE_URL=http://localhost:<p> bun run e2e lazy.pw`.
test.skip(process.env.MAMORU_FIXTURE_SERVER !== '1', 'needs the fixture dev server (see the comment at the top)')

/** The code of `chunk` is there the moment `file` asks for it: what a busy machine does now and then, every time. */
async function atOnce(page: Page, file: RegExp, chunk: string) {
  await page.route(file, async (route) => {
    const answer = await route.fetch()
    const code = await answer.text()
    const asked = [...code.matchAll(/import\("([^"]+)"\)/g)].find((m) => m[1]!.includes(chunk))
    expect(asked, `${chunk} is in a chunk of its own`).toBeDefined()
    await route.fulfill({ response: answer, body: `import * as __here from "${asked![1]}";\n${code.replace(asked![0], 'Promise.resolve(__here)')}` })
  })
}

test('the Security panel is put up once, so nothing closes it when the bar it hangs from draws again', async ({ page }) => {
  await atOnce(page, /\/src\/web\/components\/nav\.tsx/, '/components/account-security.tsx')
  // A dialog of the page is there closed from the start, and none has a reason to be taken off it.
  await page.addInitScript(() => {
    const off: string[] = []
    Object.assign(window, { __off: off })
    new MutationObserver((all) => {
      for (const { removedNodes } of all) for (const n of removedNodes) if (n instanceof HTMLDialogElement && !n.popover) off.push(n.className)
    }).observe(document, { childList: true, subtree: true })
  })
  await page.goto('/?strategies=vault&security=l0')
  await page.getByTestId('security-review').click()
  await expect(page.locator('dialog[open]').getByTestId('security-panel')).toBeVisible()
  expect(await page.evaluate(() => (window as unknown as { __off: string[] }).__off)).toEqual([])
})

test('what is written in a screen of its own chunk is there after the page draws again', async ({ page }) => {
  await page.goto('/')
  await expect(page.getByTestId('total')).toBeVisible()
  const written = await page.evaluate(async () => {
    const dep = async (file: string, name: string) => (await (await fetch(file)).text()).match(new RegExp(`"(/node_modules/\\.vite/deps/${name}\\.js[^"]*)"`))![1]!
    const LAZY = '/src/web/lib/lazy.tsx'
    const R = ((await import(await dep(LAZY, 'react'))) as { default: typeof import('react') }).default
    const { createRoot } = ((await import(await dep('/src/web/main.tsx', 'react-dom_client'))) as { default: typeof import('react-dom/client') }).default
    const { lazyPreload } = (await import(LAZY)) as typeof import('../../src/web/lib/lazy.tsx')
    const wait = (ms: number) => new Promise((done) => setTimeout(done, ms))
    const Form = lazyPreload<{ n: number }>(() => Promise.resolve(() => R.createElement('input')))
    let set!: (n: number) => void
    const App = () => {
      const [n, to] = R.useState(0)
      set = to
      return R.createElement(R.Suspense, { fallback: null }, n > 0 ? R.createElement(Form, { n }) : null)
    }
    const at = document.createElement('div')
    const root = createRoot(at)
    root.render(R.createElement(App))
    await wait(50)
    R.startTransition(() => set(1))
    await wait(300)
    at.querySelector('input')!.value = '12.5'
    set(2)
    await wait(100)
    const { value } = at.querySelector('input')!
    root.unmount()
    return value
  })
  expect(written).toBe('12.5')
})
