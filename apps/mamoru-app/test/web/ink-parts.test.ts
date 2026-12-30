import { afterEach, beforeEach, expect, mock, setDefaultTimeout, test } from 'bun:test'
import { insist, inTurns, kept, url } from '../../src/web/lib/ink-parts.ts'
import { bodyOf, makeGrids, type Frame, type Place, type Scene } from '../../src/web/lib/sumi-ink.ts'
import * as draw from '../../src/web/lib/sumi-plain-draw.ts'
import * as plain from '../../src/web/lib/sumi-plain.ts'
import { SumiStage } from '../../src/web/lib/sumi-stage.ts'

// otto/mamoru#656: how the ink's parts are loaded, swapped and let go when something fails. CI runs no browser: what they touch of
// one is stood in for here, and test/e2e/ink-ladder.pw.ts sees the same in a real one.

// A limit is here to catch a test that hangs: longer than `until` waits, so that it is the one to say what did not come.
setDefaultTimeout(30_000)

const { compute, PlainInk } = draw
const { plainPainter } = plain
// The files of the build, from the source.
mock.module(url('sumi-plain'), () => plain)
mock.module(url('sumi-plain-draw'), () => draw)

/** Turns of the event loop: enough for promises that are settled already, which all run in the first. For anything that is loaded, compiled or drawn, `until`. */
const turns = async (n = 20) => {
  for (let i = 0; i < n; i++) await new Promise((go) => setImmediate(go))
}
/** Until `is`, for as long as a busy machine takes: 200 turns are over in 4 ms, before the thread that compiles has had one. */
const until = async (is: () => boolean, what: string) => {
  const end = performance.now() + 20_000
  do await turns(1)
  while (!is() && performance.now() < end)
  if (!is()) throw new Error(`20 s and it did not come: ${what}`)
}
/** Timers that wait to be told, in the order they were set. */
let timers = new Map<number, { f: () => void; ms: number }>()
const fire = (ms: number) => {
  for (const [id, t] of timers) if (t.ms === ms) (timers.delete(id), t.f())
}

type Pen = Record<string, unknown>
let penFails = false
const pen = (): Pen => ({
  createImageData: (w: number, h: number) => {
    if (w < 1 || h < 1) throw new RangeError('IndexSizeError')
    return { width: w, height: h, data: new Uint8ClampedArray(w * h * 4) }
  },
  getImageData: (_x: number, _y: number, w: number, h: number) => ({ data: new Uint8ClampedArray(w * h * 4) }),
  putImageData: () => {},
  clearRect: () => {
    if (penFails) throw new Error('out of memory')
  },
  drawImage: () => {},
  setTransform: () => {},
  fillRect: () => {},
  fillText: () => {},
  strokeRect: () => {},
  beginPath: () => {},
  roundRect: () => {},
  rect: () => {},
  arc: () => {},
  fill: () => {},
  stroke: () => {},
  save: () => {},
  restore: () => {},
  translate: () => {},
  rotate: () => {},
  scale: () => {},
  moveTo: () => {},
  lineTo: () => {},
  closePath: () => {},
  measureText: () => ({ width: 10 }),
})
let gl: (kind: string) => unknown = () => null
class El {
  width = 1
  height = 1
  clientWidth = 640
  clientHeight = 460
  offsetWidth = 100
  offsetHeight = 100
  offsetLeft = 0
  offsetTop = 0
  className = ''
  dataset: Record<string, string> = {}
  offsetParent: El | null = null
  kids: El[] = []
  heard: Record<string, (e: unknown) => void> = {}
  append(...e: El[]) {
    for (const x of e) x.offsetParent = this
    this.kids.push(...e)
  }
  remove() {
    const p = this.offsetParent
    if (p) p.kids = p.kids.filter((k) => k !== this)
  }
  setAttribute() {}
  addEventListener(k: string, f: (e: unknown) => void) {
    this.heard[k] = f
  }
  removeEventListener(k: string) {
    delete this.heard[k]
  }
  getContext(kind: string) {
    return kind === '2d' ? pen() : gl(kind)
  }
  transferControlToOffscreen() {
    handed++
    return {}
  }
}
let handed = 0
/** Every worker made, and what it was sent. It does only what a test makes it do. */
let workers: FakeWorker[] = []
class FakeWorker {
  onmessage: ((e: { data: string }) => void) | null = null
  onerror: (() => void) | null = null
  dead = false
  sent: unknown[] = []
  constructor() {
    workers.push(this)
  }
  postMessage(m: unknown) {
    this.sent.push(m)
  }
  terminate() {
    this.dead = true
  }
}
let frames: ((t: number) => void)[] = []
/** The ends of every channel made, and those still open. A job in turns holds one for as long as it has work left. */
let ends = 0
let open = new Set<MessagePort>()
const idle = () => !open.size
class Channel extends MessageChannel {
  constructor() {
    super()
    for (const p of [this.port1, this.port2]) {
      const close = p.close.bind(p)
      p.close = () => (open.delete(p), close())
      open.add(p)
      ends++
    }
  }
}
const nothing = class {
  observe() {}
  unobserve() {}
  disconnect() {}
}
const stands: Record<string, unknown> = {
  document: { createElement: () => new El(), addEventListener: () => {}, removeEventListener: () => {}, hidden: false },
  window: { devicePixelRatio: 1 },
  HTMLCanvasElement: El,
  Worker: FakeWorker,
  MessageChannel: Channel,
  ResizeObserver: nothing,
  IntersectionObserver: nothing,
  getComputedStyle: () => ({ getPropertyValue: () => '34' }),
  requestAnimationFrame: (f: (t: number) => void) => frames.push(f),
  cancelAnimationFrame: () => void (frames = []),
  setTimeout: (f: () => void, ms = 0) => {
    const id = timers.size + Math.random()
    timers.set(id, { f, ms })
    return id
  },
  clearTimeout: (id: number) => void timers.delete(id),
}
const g = globalThis as Record<string, unknown>
const had = new Map(Object.keys(stands).map((k) => [k, Object.getOwnPropertyDescriptor(globalThis, k)]))
beforeEach(() => {
  for (const [k, v] of Object.entries(stands)) Object.defineProperty(g, k, { value: v, configurable: true, writable: true })
  ;[timers, workers, frames, handed, penFails, gl, ends, open] = [new Map(), [], [], 0, false, () => null, 0, new Set()]
})
afterEach(() => {
  for (const [k, d] of had) d ? Object.defineProperty(g, k, d) : delete g[k]
})
const place: Place = { W: 640, H: 460, R: 1.5, T: 34, B: [40, 380, 600, 330], N: [0, 640], M: [540, 300, 104, 128] }
const scene = (more: Partial<Scene> = {}): Scene => ({ ...place, t: 0, fill: [1, 1, 0, 0], wet: [0, 0, 0, 0], join: [1, 0, 0], glow: 0, power: 0, sweep: 1.3, wash: 0, dark: 0, emit: [0, 1, 0, 1], puff: [0, 0, 0, 0], smokeUntil: -1, dots: [], pose: { x: 0, y: 0, z: 3, rx: 0, ry: 0, rz: 0, sp: 0, a: 0 }, ...more })

test('a part that came the second time is kept: no later call loads another copy', async () => {
  const asked: (number | undefined)[] = []
  const get = kept(async (again?: number) => {
    asked.push(again)
    if (!again) throw new Error('offline')
    return { copy: asked.length }
  })
  const first = get()
  await turns()
  fire(400)
  const one = await first
  expect(await get()).toBe(one)
  expect(asked).toHaveLength(2)
})

test('a part that did not come is asked for anew, and after enough times no more', async () => {
  let asked = 0
  let failed = 0
  const got = insist(kept(async () => ((asked++), Promise.reject(new TypeError('text/html is not a module')))), () => false, () => failed++)
  let end: unknown = 'still asking'
  void got.then((x) => (end = x))
  // Many more rounds than it asks in. Nothing here is loaded: between two timers there are only promises.
  for (let i = 0; i < 60; i++) {
    await turns(3)
    for (const { ms } of [...timers.values()]) fire(ms)
  }
  expect(end).toBeNull()
  expect(failed).toBe(6)
  expect(asked).toBe(12)
  expect(timers.size).toBe(0)
})

test('a job that fails settles, and holds nothing open', async () => {
  let end: unknown = 'never'
  void inTurns(
    (function* () {
      yield
      throw new Error('out of memory')
    })(),
  ).then((x) => (end = x))
  await until(() => end !== 'never', 'the end of the job')
  expect(end).toBe(false)
  expect(ends).toBe(2)
  expect(idle()).toBe(true)
})

test('closed while the worker starts: it stops at once, with no timer and no canvas given', async () => {
  const end = new AbortController()
  const p = plainPainter({ gone: () => {}, free: () => {} }, false, end.signal)
  await started()
  expect(workers).toHaveLength(1)
  end.abort()
  expect(workers[0]!.dead).toBe(true)
  expect(timers.size).toBe(0)
  await expect(p).rejects.toThrow()
  expect(handed).toBe(0)
})

test('a worker that fails to start leaves no timer', async () => {
  const p = plainPainter({ gone: () => {}, free: () => {} }, false, new AbortController().signal)
  await started()
  workers[0]!.onerror!()
  expect(timers.size).toBe(0)
  expect((await p).kind).toBe('plain')
  expect(workers).toHaveLength(1)
})

test('a worker that stops answering, or fails more than once, is given up once', async () => {
  const gone: boolean[] = []
  const p = plainPainter({ gone: (alone) => gone.push(alone), free: () => {} }, false, new AbortController().signal)
  await started()
  const w = workers[0]!
  w.onmessage!({ data: 'here' })
  const painter = await p
  expect(painter.draw(scene(), 0.02, false)).toBe(true)
  expect(timers.size).toBe(1)
  w.onmessage!({ data: 'drawn' })
  expect(timers.size).toBe(0)
  expect(painter.draw(scene(), 0.02, false)).toBe(true)
  fire(5000)
  expect(gone).toEqual([false])
  expect(w.dead).toBe(true)
  w.onerror?.()
  expect(gone).toEqual([false])
  expect(painter.draw(scene(), 0.02, false)).toBe(false)
})

const stage = () => {
  const [head, bar, mark, print] = [new El(), new El(), new El(), new El()]
  head.append(bar, mark)
  bar.offsetWidth = 560
  const cues: string[] = []
  const st = new SumiStage({ head, bar, mark, markCanvas: print, on: { reveal: () => cues.push('reveal'), stamp: () => cues.push('stamp') } } as unknown as ConstructorParameters<typeof SumiStage>[0])
  return { st, head, cues }
}
const started = (n = 1) => until(() => workers.length === n, `worker ${n}, after the part that starts it`)
const draws = (head: El) => until(() => head.dataset.ink === 'plain', 'the painter on the processor')
/** Frames of the screen, 40 ms each, for as long as one is asked for; how many there were. Each is drawn to its end before the next: nothing asks for one after that. */
let clock = 0
const play = async (most: number): Promise<number> => {
  for (let n = 0; ; n++) {
    await until(idle, 'the end of what the page draws')
    const now = frames
    if (n === most || !now.length) return n
    frames = []
    for (const f of now) f((clock += 40))
  }
}

test('opened, closed and opened again while the worker starts: one worker lives, and nothing is said of the first', async () => {
  const a = stage()
  await started()
  a.st.destroy()
  const b = stage()
  await started(2)
  expect(workers.map((w) => w.dead)).toEqual([true, false])
  workers[1]!.onmessage!({ data: 'here' })
  await draws(b.head)
  expect(b.head.dataset).toEqual({ ink: 'plain', inkWhy: 'no-webgl2 no-webgl' })
  // Long enough for the first: it went the way the second did, and set off before it.
  expect(a.head.kids).toHaveLength(2)
  expect(a.head.dataset).toEqual({})
  b.st.destroy()
  expect(workers[1]!.dead).toBe(true)
})

test('a worker that takes a frame and says nothing: the stage waits without asking for frames', async () => {
  const { st, head } = stage()
  await started()
  workers[0]!.onmessage!({ data: 'here' })
  await draws(head)
  // The first frame is taken and never done; what comes after it finds the painter busy.
  await play(3)
  st.settle([1, 1, 0, 0])
  expect(await play(50)).toBeLessThan(3)
  // Once it answers, the state it had not taken is drawn.
  const had = workers[0]!.sent.length
  workers[0]!.onmessage!({ data: 'drawn' })
  await play(5)
  expect(workers[0]!.sent.length).toBe(had + 1)
  st.destroy()
})

test('drawing on the page fails: no more frames than the timeline has, its words and its mark still come, and the page can say why', async () => {
  const { st, head, cues } = stage()
  await started()
  workers[0]!.onerror!()
  await draws(head)
  await play(20)
  penFails = true
  st.settle([1, 1, 1, 0])
  st.full(3)
  expect(await play(2000)).toBeLessThan(400)
  expect(cues).toEqual(['reveal', 'stamp'])
  expect(head.dataset).toEqual({ ink: 'none', inkWhy: 'no-webgl2 no-webgl failed' })
  st.destroy()
})

test('a graphics context that is lost while the engine is made is not taken for one that draws', async () => {
  // It answers every call and does nothing, as a lost one does.
  const lost = new Proxy({}, { get: (_, k) => (k === 'isContextLost' ? () => true : /^[A-Z0-9_]+$/.test(String(k)) ? 1 : k === 'createProgram' || k === 'createShader' ? () => ({}) : () => null), has: () => true })
  gl = () => lost
  const { st, head } = stage()
  // An engine that is taken says so in the stage's constructor, and then no worker is ever asked for.
  await started()
  expect(head.dataset.ink ?? 'none').toBe('none')
  workers[0]!.onmessage!({ data: 'here' })
  await draws(head)
  expect(workers).toHaveLength(1)
  expect(head.dataset).toEqual({ ink: 'plain', inkWhy: 'lost' })
  st.destroy()
})

test('a canvas of a pixel or two and a bar of no width have grids and edges all the same', async () => {
  for (const [W, H] of [[1, 1], [2, 300], [300, 2]] as const) {
    const sizes: number[] = []
    makeGrids({ ...place, W, H }, (w, h) => (sizes.push(w, h), { w, h }), 1.4)
    expect(Math.min(...sizes)).toBeGreaterThan(0)
  }
  for (const x of [0, 40, 41]) expect(bodyOf({ ...place, B: [40, 380, 40, 330] }, x).every(Number.isFinite)).toBe(true)
  const make = () => new El() as unknown as OffscreenCanvas
  const ink = new PlainInk(make(), make(), make, await compute())
  const s = scene({ W: 2, H: 2, B: [0, 1, 0, 1], N: [0, 2], smokeUntil: 1e9 })
  for (const _ of ink.frame({ s, sparks: new Float32Array(0), dt: 0.02, last: false } as Frame));
})

// The panel's own bar is never this small: its list has four times what the sparks take.
test('the first sparks write over nothing, however small the bar', async () => {
  const make = () => new El() as unknown as OffscreenCanvas
  const ink = new PlainInk(make(), make(), make, await compute())
  const small = scene({ W: 60, H: 40, R: 1, T: 2, B: [20, 20, 24, 20], N: [0, 60] })
  const one = (sparks: Float32Array) => {
    for (const _ of ink.frame({ s: small, sparks, dt: 0.02, last: true }));
  }
  one(new Float32Array(0))
  const { c, whole } = ink as unknown as { c: { m: Float32Array }; whole: { near: { n: number }; far: { at: number; out: number } } }
  expect(whole.near.n).toBeLessThan(820)
  const before = c.m.slice(whole.far.at, whole.far.out)
  one(new Float32Array([30, 20, 2, 0, 1, 1, 0, 1]))
  expect(Buffer.compare(Buffer.from(c.m.slice(whole.far.at, whole.far.out).buffer), Buffer.from(before.buffer))).toBe(0)
})
