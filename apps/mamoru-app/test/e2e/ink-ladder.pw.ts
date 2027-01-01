import { writeFile } from 'node:fs/promises'
import { chromium, expect, test, type Browser, type BrowserContext, type Locator, type Page } from '@playwright/test'

// otto/mamoru#656: the ink of the Security panel looks and moves the same whatever the browser draws it with. Each way of drawing
// it is forced in turn and its picture compared with the engine's, at the same moments of the same motion: at rest, thinned, with
// the charge in it, in the dusk, under the seal and with the mark printed. Four flat blocks in its place fail every one of them: the
// first test of each size checks that too.
// The pictures stay in Playwright's output folder, by name.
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

/** A page where chance is the same every time, and which tells when a frame is drawn: by the worker, or by the page itself, whose jobs hold a channel open until they end. */
async function start(way: Way, size: Size, baseURL: string, more: Parameters<Browser['newContext']>[0] = {}): Promise<{ page: Page; context: BrowserContext }> {
  const context = await (way.gl ? withGl : without).newContext({ ...SIZES[size], baseURL, ...more })
  const page = await context.newPage()
  await page.addInitScript(() => {
    let seed = 1
    Math.random = () => (seed = (seed * 16807) % 2147483647) / 2147483647
    const w = Object.assign(window, { inkSent: 0, inkDone: 0, inkJobs: new Set<MessagePort>() })
    window.MessageChannel = class extends MessageChannel {
      constructor() {
        super()
        const p = this.port1
        const close = p.close.bind(p)
        p.close = () => (w.inkJobs.delete(p), close())
        w.inkJobs.add(p)
      }
    }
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
type InkPage = { inkSent: number; inkDone: number; inkJobs: Set<MessagePort>; at?: Map<Animation, number> }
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
  // The channels the page keeps for itself, all open by now, are no jobs of the ink.
  await page.evaluate(() => (window as unknown as InkPage).inkJobs.clear())
  await press(review)
  await expect(head(page)).toHaveAttribute('data-ink', ink, { timeout: 60_000 })
}
/** `ms` of the page's time, 40 at a time, each frame drawn before the next. The page's own animations keep the same time. */
async function run(page: Page, ms: number): Promise<void> {
  for (let t = 0; t < ms; t += 40) {
    await page.clock.runFor(40)
    await page.evaluate(async () => {
      const w = window as unknown as InkPage
      const at = (w.at ??= new Map<Animation, number>())
      for (const a of document.getAnimations()) {
        a.pause()
        at.set(a, (at.get(a) ?? -40) + 40)
        a.currentTime = /breathe/.test((a as CSSAnimation).animationName ?? '') ? 0 : at.get(a)!
      }
      const c = new MessageChannel()
      w.inkJobs.delete(c.port1)
      const turn = () => new Promise((go) => ((c.port1.onmessage = go), c.port2.postMessage(0)))
      // The same turns whatever draws, for the page to answer a click; more while a frame is being drawn.
      for (let i = 0; i < 80 || (i < 2000 && (w.inkSent > w.inkDone || w.inkJobs.size)); i++) await turn()
      c.port1.close()
    })
    // And as long as a busy machine takes. The time is kept here: the page's own clock stands still.
    const left = () => page.evaluate(() => (({ inkSent, inkDone, inkJobs }) => ({ worker: inkSent - inkDone, page: inkJobs.size }))(window as unknown as InkPage))
    await expect.poll(left, { message: 'frames of the ink that are still being drawn', intervals: [20], timeout: 60_000 }).toEqual({ worker: 0, page: 0 })
  }
}
type Box = readonly [x: number, y: number, w: number, h: number]
/** The head as it is on the screen, and where in it the stroke and the seal are. */
type Shot = { png: string; wide: number; parts: Box[] }
async function shot(page: Page): Promise<Shot> {
  const b = (await head(page).boundingBox())!
  const clip = { ...b, y: Math.max(0, b.y), height: 360 }
  const parts = await page.evaluate(
    ([x, y]) => ['.ink-bar', '.ink-seal'].map((q) => document.querySelector(q)!.getBoundingClientRect()).map((r) => [r.x - x!, r.y - y!, r.width, r.height] as const),
    [clip.x, clip.y],
  )
  return { png: (await page.screenshot({ clip })).toString('base64'), wide: clip.width, parts }
}
/** The same moment as it was before otto/mamoru#656 for whoever had no engine: a flat block a step, and nothing else. */
async function blocks(page: Page): Promise<Shot> {
  const style = await page.addStyleTag({
    content: '.ink-canvas,.ink-light{visibility:hidden!important}.ink-bar{background:repeating-linear-gradient(90deg,#1c1d1b 0 calc(25% - 8px),#0000 calc(25% - 8px) 25%) center/100% 44px no-repeat!important}',
  })
  const s = await shot(page)
  await style.evaluate((e: HTMLElement) => e.remove())
  return s
}
/**
 * How far two pictures are, 0 to 255: on average and where they differ most, in squares of 12 px, and in how light they are as a
 * whole. With `smoke` the squares are those of the stroke and the seal: smoke is a fluid, as much of it and never in the same place.
 */
type Apart = { mean: number; most: number; tone: number }
async function apart(page: Page, a: Shot, b: Shot, smoke = false): Promise<Apart> {
  return page.evaluate(
    async ({ pngs, parts, wide }) => {
      const cells = async (s: string) => {
        const image = await createImageBitmap(await (await fetch(`data:image/png;base64,${s}`)).blob())
        const side = (12 * image.width) / wide
        const c = new OffscreenCanvas(Math.round(image.width / side), Math.round(image.height / side))
        const x = c.getContext('2d')!
        x.imageSmoothingQuality = 'high'
        x.drawImage(image, 0, 0, c.width, c.height)
        return x.getImageData(0, 0, c.width, c.height)
      }
      const [p, q] = [await cells(pngs[0]!), await cells(pngs[1]!)]
      const light = (m: ImageData) => m.data.reduce((n, v, i) => (i % 4 < 3 ? n + v : n), 0) / (m.data.length * 0.75)
      const within = (i: number) => {
        const [x, y] = [((i % p.width) + 0.5) * 12, (((i / p.width) | 0) + 0.5) * 12]
        return !parts || parts.some(([l, t, w, h]) => x > l && x < l + w && y > t && y < t + h)
      }
      const d = Array.from({ length: p.data.length / 4 }, (_, i) => [0, 1, 2].reduce((n, k) => n + Math.abs(p.data[i * 4 + k]! - q.data[i * 4 + k]!) / 3, 0)).filter((_, i) => within(i))
      return { mean: d.reduce((x, y) => x + y, 0) / d.length, most: Math.max(...d), tone: Math.abs(light(p) - light(q)) }
    },
    { pngs: [a.png, b.png], parts: smoke ? a.parts : null, wide: a.wide },
  )
}

/** The moments compared, how far a picture may be there (`Apart`, in its order), and whether there is smoke.
 * Measured on a loaded machine: without WebGL 0.3, 2 and 0.3 with no smoke and 3.5, 48 and 8 with it; flat blocks 13 to 75, 188 to 208 and 4 to 31. */
const MOMENTS = {
  rest: { max: [1, 14, 1], smoke: false },
  thinned: { max: [1, 14, 1], smoke: false },
  charge: { max: [8, 90, 12], smoke: true },
  dusk: { max: [8, 90, 12], smoke: true },
  seal: { max: [8, 90, 14], smoke: true },
  printed: { max: [1.5, 20, 1], smoke: false },
} as const
type Moment = keyof typeof MOMENTS
const over = (k: Moment, d: Apart) => (['mean', 'most', 'tone'] as const).filter((n, i) => d[n] >= MOMENTS[k].max[i]!).map((n) => `${n} ${d[n].toFixed(2)}`)
async function moments(name: string, size: Size, baseURL: string, flat?: Partial<Record<Moment, Shot>>): Promise<Record<Moment, Shot>> {
  const way = WAYS[name]!
  const out = {} as Record<Moment, Shot>
  const take = async (k: Moment, page: Page) => {
    out[k] = await shot(page)
    if (flat) flat[k] = await blocks(page)
  }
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
    await take('thinned', page)
  })
  await one('security=l1&offer', async (page) => {
    await run(page, 3000)
    await take('rest', page)
    await press(page.getByTestId('ink-step-passkey-backup').getByRole('button'))
    await run(page, 400)
    await press(page.locator('.ink-tick'))
    await run(page, 760)
    await take('charge', page)
  })
  await one('security=l2&offer', async (page) => {
    await run(page, 2400)
    await press(page.locator('.ink-tick'))
    await run(page, 1720)
    await take('dusk', page)
    await run(page, 1560)
    await take('seal', page)
    await run(page, 2400)
    await take('printed', page)
  })
  return out
}

const keep = (k: Moment, what: string, s: Shot) => writeFile(test.info().outputPath(`${k}, ${what}.png`), s.png, 'base64')

for (const size of ['desktop', 'phone'] as const) {
  let engine: Record<Moment, Shot>
  test(`the engine draws, and flat blocks are not taken for it (${size})`, async ({ baseURL }) => {
    const flat = {} as Record<Moment, Shot>
    engine = await moments('engine', size, baseURL!, flat)
    const page = await without.newPage()
    for (const k of Object.keys(MOMENTS) as Moment[]) {
      const wrong = over(k, await apart(page, engine[k], flat[k], MOMENTS[k].smoke))
      if (process.env.INK_REPORT) console.log(size, 'flat blocks', k, ...wrong)
      await keep(k, 'flat blocks', flat[k])
      expect.soft(wrong, k).not.toEqual([])
    }
    await page.close()
  })
  for (const name of Object.keys(WAYS).slice(1))
    test(`${name}: the same picture as the engine (${size})`, async ({ baseURL }) => {
      const got = await moments(name, size, baseURL!)
      const page = await without.newPage()
      for (const k of Object.keys(MOMENTS) as Moment[]) {
        const d = await apart(page, engine[k], got[k], MOMENTS[k].smoke)
        if (process.env.INK_REPORT) console.log(size, name, k, d.mean.toFixed(2), d.most.toFixed(0), d.tone.toFixed(2))
        await keep(k, 'engine', engine[k])
        await keep(k, name, got[k])
        expect.soft(over(k, d), k).toEqual([])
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
    expect(over('rest', await apart(page, engine.rest, await shot(page)))).toEqual([])
    await context.close()
  })

  test(`with reduced motion the ink is there at once, and still (${size})`, async ({ baseURL }) => {
    for (const name of ['engine', 'no WebGL']) {
      const { page, context } = await start(WAYS[name]!, size, baseURL!, { reducedMotion: 'reduce' })
      await open(page, 'security=l1&offer', WAYS[name]!.ink)
      // Nothing in between: it is not there yet, or it is there whole. Without WebGL it comes a few frames later.
      const seen: Shot[] = []
      for (let i = 0; i < 12; i++) {
        await run(page, 40)
        seen.push(await shot(page))
      }
      const far = await Promise.all(seen.map((s) => apart(page, engine.rest, s)))
      if (process.env.INK_REPORT) console.log(size, name, 'reduced motion', ...far.map((d) => d.mean.toFixed(1)))
      expect(over('rest', far.at(-1)!), name).toEqual([])
      expect(new Set(seen.map((s) => s.png)).size, name).toBeLessThanOrEqual(2)
      await run(page, 1000)
      expect(await apart(page, seen.at(-1)!, await shot(page)), name).toEqual({ mean: 0, most: 0, tone: 0 })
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
  // Nothing of it is left on the head but what the browser does not have.
  await expect(head(page)).toHaveAttribute('data-ink-why', 'no-webgl2 no-webgl')
  await context.close()
})

// A tab from before a deploy whose parts speak another format: they are not there, and the server answers with the app's page and a 200.
test('parts that are not there any more: asked for a few times and no more, with the words, the steps and the seal\'s mark in place', async ({ baseURL }) => {
  const { page, context } = await start(WAYS['no WebGL']!, 'desktop', baseURL!)
  let asked = 0
  await page.route(/sumi-plain-(worker|draw)/, (r) => (asked++, r.fulfill({ status: 200, contentType: 'text/html', body: '<!doctype html>' })))
  await page.goto('/?strategies=vault&security=l2&offer')
  await expect(async () => {
    await page.clock.runFor(200)
    await expect(page.getByTestId('security-review')).toBeVisible({ timeout: 50 })
  }).toPass()
  await press(page.getByTestId('security-review'))
  await expect(async () => {
    await page.clock.runFor(500)
    await expect(head(page)).toHaveAttribute('data-ink-why', 'no-webgl2 no-webgl chunk', { timeout: 50 })
  }).toPass()
  await expect(head(page)).toHaveAttribute('data-ink', 'none')
  // Two minutes, in steps the page has the time to answer in.
  let last = 0
  for (let i = 0; i < 24; i++) {
    await page.clock.runFor(5000)
    await page.evaluate(() => new Promise((go) => ((c) => ((c.port1.onmessage = go), c.port2.postMessage(0)))(new MessageChannel())))
    await expect.poll(() => asked).toBeGreaterThanOrEqual(last)
    if (i === 17) last = asked
  }
  expect(asked).toBe(last)
  await expect(page.locator('.ink-canvas')).toHaveCount(0)
  // The last step is done all the same, with its words and its mark.
  await press(page.locator('.ink-tick'))
  await page.clock.runFor(1000)
  await expect(page.getByTestId('security-level')).toHaveText('Fortified')
  const inked = () =>
    page.locator('.ink-seal canvas').evaluate((c: HTMLCanvasElement) => c.getContext('2d')!.getImageData(0, 0, c.width, c.height).data.some((v, i) => i % 4 === 3 && v > 100))
  await expect.poll(inked).toBe(true)
  await context.close()
})
