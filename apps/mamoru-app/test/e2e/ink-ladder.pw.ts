import { chromium, expect, test, type Browser, type BrowserContext, type Locator, type Page } from '@playwright/test'

// otto/mamoru#656: the ink of the Security panel looks and moves the same whatever the browser draws it with. Each way of drawing
// it is forced in turn and its picture compared with the engine's, at the same moments of the same motion: at rest, thinned, with
// the charge in it, in the dusk, under the seal and with the mark printed. A bar of flat blocks fails every one of them.
// Runs by hand against the fixture dev server, like responsive.pw.ts (CI runs no browser). With a graphics card, faster:
// INK_GL_ARGS='--use-angle=gl-egl --ignore-gpu-blocklist'.
test.skip(process.env.MAMORU_FIXTURE_SERVER !== '1', 'needs the fixture dev server (see responsive.pw.ts)')
test.skip(({ isMobile }) => !!isMobile, 'it makes its own sizes')
test.describe.configure({ mode: 'serial', timeout: 400_000 })

// Playwright starts Chromium with this switch, which draws WebGL in software where there is no graphics card. No one's browser
// has it, and with it on the case this test is for never happens: the browsers under test start without it. Do not put it back.
const SOFTWARE_GL = '--enable-unsafe-swiftshader'
const SIZES = { desktop: { viewport: { width: 1280, height: 900 } }, phone: { viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true } } as const
type Size = keyof typeof SIZES

/** What a way of drawing takes from the page before it starts, whether it needs WebGL, and what the head then says. */
type Way = { gl: boolean; ink: string; why?: string; take?: () => void }
const WAYS: Record<string, Way> = {
  engine: { gl: true, ink: 'webgl2' },
  'WebGL 1': {
    gl: true,
    ink: 'webgl',
    why: 'no-webgl2',
    take: () => {
      const get = HTMLCanvasElement.prototype.getContext as (...a: unknown[]) => unknown
      HTMLCanvasElement.prototype.getContext = function (this: HTMLCanvasElement, kind: string, ...rest: unknown[]) {
        return kind === 'webgl2' ? null : get.call(this, kind, ...rest)
      } as typeof HTMLCanvasElement.prototype.getContext
    },
  },
  'no float targets': {
    gl: true,
    ink: 'webgl2',
    why: 'no-float',
    take: () => {
      const get = WebGL2RenderingContext.prototype.getExtension as (n: string) => unknown
      WebGL2RenderingContext.prototype.getExtension = function (this: WebGL2RenderingContext, n: string) {
        return /float/.test(n) ? null : get.call(this, n)
      } as typeof WebGL2RenderingContext.prototype.getExtension
    },
  },
  'no WebGL': { gl: false, ink: 'plain', why: 'no-webgl2 no-webgl' },
  'no WebGL, no worker': {
    gl: false,
    ink: 'plain',
    why: 'no-webgl2 no-webgl',
    take: () => {
      Reflect.deleteProperty(HTMLCanvasElement.prototype, 'transferControlToOffscreen')
    },
  },
}

let withGl: Browser
let without: Browser
test.beforeAll(async ({}, info) => {
  const executablePath = info.project.use.launchOptions?.executablePath
  withGl = await chromium.launch({ executablePath, args: (process.env.INK_GL_ARGS ?? SOFTWARE_GL).split(' ') })
  without = await chromium.launch({ executablePath, ignoreDefaultArgs: [SOFTWARE_GL], args: ['--disable-gpu'] })
})
test.afterAll(async () => {
  await withGl?.close()
  await without?.close()
})

/** A page where chance is the same every time, and which tells when the worker is done with a frame. */
async function start(way: Way, size: Size, baseURL: string, more: Parameters<Browser['newContext']>[0] = {}): Promise<{ page: Page; context: BrowserContext }> {
  const context = await (way.gl ? withGl : without).newContext({ ...SIZES[size], baseURL, ...more })
  const page = await context.newPage()
  await page.addInitScript(() => {
    let seed = 1
    Math.random = () => (seed = (seed * 16807) % 2147483647) / 2147483647
    const w = Object.assign(window, { inkSent: 0, inkDone: 0 })
    const Real = window.Worker
    window.Worker = class extends Real {
      constructor(url: string | URL, options?: WorkerOptions) {
        super(url, options)
        this.addEventListener('message', (e) => void (e.data === 'drawn' && w.inkDone++))
      }
      override postMessage(m: unknown, give?: unknown): void {
        if (typeof m === 'object' && m && 's' in m) w.inkSent++
        super.postMessage(m, give as Transferable[])
      }
    }
  })
  if (way.take) await page.addInitScript(way.take)
  await page.clock.install()
  return { page, context }
}
const head = (page: Page) => page.locator('.ink-head')
/** A click from inside: with the clock stopped there are no frames for Playwright to see that a button holds still. */
const press = (l: Locator) => l.evaluate((e: HTMLElement) => e.click(), undefined, { timeout: 15_000 })

async function open(page: Page, query: string, ink: string): Promise<void> {
  await page.goto(`/?strategies=vault&${query}`)
  const review = page.getByTestId('security-review')
  await expect(async () => {
    await page.clock.runFor(100)
    await expect(review).toBeVisible({ timeout: 50 })
  }).toPass({ timeout: 60_000 })
  await page.clock.pauseAt(new Date(Date.now() + 3_600_000))
  await press(review)
  await expect(head(page)).toHaveAttribute('data-ink', ink, { timeout: 60_000 })
}
/** `ms` of the page's time, 40 at a time, each frame drawn before the next. The page's own animations keep the same time. */
async function run(page: Page, ms: number): Promise<void> {
  for (let t = 0; t < ms; t += 40) {
    await page.clock.runFor(40)
    await page.evaluate(async () => {
      const w = window as unknown as { inkSent: number; inkDone: number; at?: Map<Animation, number> }
      const at = (w.at ??= new Map<Animation, number>())
      for (const a of document.getAnimations()) {
        a.pause()
        at.set(a, (at.get(a) ?? -40) + 40)
        a.currentTime = /breathe/.test((a as CSSAnimation).animationName ?? '') ? 0 : at.get(a)!
      }
      const c = new MessageChannel()
      const turn = () => new Promise((go) => ((c.port1.onmessage = go), c.port2.postMessage(0)))
      // Without a worker the page draws between other things: a few turns are enough for a frame.
      for (let i = 0; i < 400 && (w.inkSent > w.inkDone || (!w.inkSent && i < 60)); i++) await turn()
    })
  }
}
const shot = async (page: Page): Promise<string> => {
  const b = (await head(page).boundingBox())!
  return (await page.screenshot({ clip: { ...b, y: Math.max(0, b.y), height: 360 } })).toString('base64')
}
/** How far two pictures are, 0 to 255: on average, and where they differ most, in squares of 12 px. */
async function apart(page: Page, a: string, b: string): Promise<{ mean: number; most: number }> {
  return page.evaluate(
    async ([a, b]) => {
      const cells = async (s: string) => {
        const image = await createImageBitmap(await (await fetch(`data:image/png;base64,${s}`)).blob())
        const c = new OffscreenCanvas(Math.round(image.width / 12), Math.round(image.height / 12))
        const x = c.getContext('2d')!
        x.imageSmoothingQuality = 'high'
        x.drawImage(image, 0, 0, c.width, c.height)
        return x.getImageData(0, 0, c.width, c.height).data
      }
      const [p, q] = [await cells(a!), await cells(b!)]
      const d = Array.from({ length: p.length / 4 }, (_, i) => (Math.abs(p[i * 4]! - q[i * 4]!) + Math.abs(p[i * 4 + 1]! - q[i * 4 + 1]!) + Math.abs(p[i * 4 + 2]! - q[i * 4 + 2]!)) / 3)
      return { mean: d.reduce((x, y) => x + y, 0) / d.length, most: Math.max(...d) }
    },
    [a, b],
  )
}

/** The moments compared, and how far a picture may be there. Smoke is a fluid: the same kind of smoke, never the same smoke. */
const MOMENTS = { rest: [1, 14], thinned: [1, 14], charge: [3, 60], dusk: [6, 90], seal: [5, 80], printed: [1.5, 20] } as const
type Moment = keyof typeof MOMENTS
async function moments(name: string, size: Size, baseURL: string): Promise<Record<Moment, string>> {
  const way = WAYS[name]!
  const out = {} as Record<Moment, string>
  const one = async (query: string, play: (page: Page) => Promise<void>) => {
    const { page, context } = await start(way, size, baseURL)
    const wrong: string[] = []
    page.on('pageerror', (e) => wrong.push(e.message))
    await open(page, query, way.ink)
    expect((await head(page).getAttribute('data-ink-why')) ?? undefined).toBe(way.why)
    await play(page)
    expect(wrong).toEqual([])
    await context.close()
  }
  await one('security=waiting', async (page) => {
    await run(page, 400)
    out.thinned = await shot(page)
  })
  await one('security=l1&offer', async (page) => {
    await run(page, 3000)
    out.rest = await shot(page)
    await press(page.getByTestId('ink-step-passkey-backup').getByRole('button'))
    await run(page, 400)
    await press(page.locator('.ink-tick'))
    await run(page, 760)
    out.charge = await shot(page)
  })
  await one('security=l2&offer', async (page) => {
    await run(page, 2400)
    await press(page.locator('.ink-tick'))
    await run(page, 1720)
    out.dusk = await shot(page)
    await run(page, 1560)
    out.seal = await shot(page)
    await run(page, 2400)
    out.printed = await shot(page)
  })
  return out
}

for (const size of ['desktop', 'phone'] as const) {
  let engine: Record<Moment, string>
  test(`the engine draws, to compare with (${size})`, async ({ baseURL }) => {
    engine = await moments('engine', size, baseURL!)
  })
  for (const name of Object.keys(WAYS).slice(1))
    test(`${name}: the same picture as the engine (${size})`, async ({ baseURL }) => {
      const got = await moments(name, size, baseURL!)
      const page = await without.newPage()
      for (const [k, [mean, most]] of Object.entries(MOMENTS) as [Moment, readonly [number, number]][]) {
        const d = await apart(page, engine[k], got[k])
        if (process.env.INK_REPORT) console.log(size, name, k, d.mean.toFixed(2), d.most.toFixed(0))
        for (const [what, s] of [['engine', engine[k]], [name, got[k]]] as const) await test.info().attach(`${k}: ${what}`, { body: Buffer.from(s, 'base64'), contentType: 'image/png' })
        expect.soft(d.mean, `${k}, on average`).toBeLessThan(mean)
        expect.soft(d.most, `${k}, where they differ most`).toBeLessThan(most)
      }
      await page.close()
    })

  test(`a graphics context lost in the middle of a pour: the pour goes on and ends where it should (${size})`, async ({ baseURL }) => {
    const { page, context } = await start(WAYS.engine!, size, baseURL!)
    await open(page, 'security=l1&offer', 'webgl2')
    await run(page, 200)
    await page.locator('.ink-canvas').evaluate((c: HTMLCanvasElement) => c.getContext('webgl2')!.getExtension('WEBGL_lose_context')!.loseContext())
    await expect(head(page)).toHaveAttribute('data-ink', 'plain', { timeout: 30_000 })
    await expect(head(page)).toHaveAttribute('data-ink-why', 'lost')
    await expect(page.locator('.ink-canvas')).toHaveCount(2)
    await run(page, 2800)
    const d = await apart(page, engine.rest, await shot(page))
    expect(d.mean).toBeLessThan(MOMENTS.rest[0])
    expect(d.most).toBeLessThan(MOMENTS.rest[1])
    await context.close()
  })

  test(`with reduced motion the ink is there at once, and still (${size})`, async ({ baseURL }) => {
    for (const name of ['engine', 'no WebGL']) {
      const { page, context } = await start(WAYS[name]!, size, baseURL!, { reducedMotion: 'reduce' })
      await open(page, 'security=l1&offer', WAYS[name]!.ink)
      await run(page, 80)
      const first = await shot(page)
      expect((await apart(page, engine.rest, first)).most, name).toBeLessThan(MOMENTS.rest[1])
      await run(page, 1000)
      expect(await apart(page, first, await shot(page)), name).toEqual({ mean: 0, most: 0 })
      await context.close()
    }
  })
}

test('the ink does not load: the words and the steps are there, no blocks, and the stroke comes when it does', async ({ baseURL }) => {
  const { page, context } = await start(WAYS['no WebGL']!, 'desktop', baseURL!)
  let down = true
  let asked = 0
  await page.route(/sumi-stage/, (r) => (down ? (asked++, r.fulfill({ status: 200, contentType: 'text/html', body: '<!doctype html>' })) : r.continue()))
  await page.goto('/?strategies=vault&security=l1&offer')
  await expect(async () => {
    await page.clock.runFor(200)
    await expect(page.getByTestId('security-review')).toBeVisible({ timeout: 50 })
  }).toPass()
  await press(page.getByTestId('security-review'))
  await expect(async () => {
    await page.clock.runFor(500)
    await expect(head(page)).toHaveAttribute('data-ink-why', 'chunk', { timeout: 50 })
  }).toPass()
  expect(asked).toBeGreaterThan(1)
  await expect(page.getByTestId('security-level')).toHaveText('Basic')
  await expect(page.locator('.ink-canvas')).toHaveCount(0)
  await expect(page.locator('.ink-bar > *')).toHaveCount(0)
  // It works without its ink.
  await press(page.getByTestId('ink-step-passkey-backup').getByRole('button'))
  await expect(page.locator('.ink-tick')).toBeVisible()
  down = false
  await expect(async () => {
    await page.clock.runFor(1000)
    await expect(head(page)).toHaveAttribute('data-ink', 'plain', { timeout: 200 })
  }).toPass({ timeout: 60_000 })
  await context.close()
})
