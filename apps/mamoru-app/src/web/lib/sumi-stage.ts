// otto/mamoru#616: the ink stroke of the Security panel, its smoke and the jade seal (mock-up agreed with the product lead). The
// timeline of it: what moves, when and how long, with no library, in a chunk that loads with the panel. It draws nothing itself:
// a painter does (otto/mamoru#656), on a graphics context (sumi-gl.ts) or, where the browser gives none, on the processor
// (sumi-plain.ts, its own chunk). Both draw the same formulas (sumi-ink.ts), and one can take over from the other halfway. Canvases
// lie over the panel's header: they are drawn on only while something moves, and at rest the last frame stays.
import { insist, inTurns, loadPlain } from './ink-parts.ts'
import { glPainter } from './sumi-gl.ts'
import type { Dot, Painter, Scene, Vec4 } from './sumi-ink.ts'

const KANJI = 'M592 265V832C592 848 586 854 566 854C539 854 401 845 401 845V860C461 868 491 880 511 896C530 911 536 933 541 965C671 953 688 910 688 840V305C711 301 720 293 723 278ZM214 518 204 525C251 582 300 667 308 742C408 825 501 612 214 518ZM50 438 58 467H926C941 467 951 462 954 451C915 416 851 366 851 366L794 438ZM164 188V217H873V188ZM449 36V200H548V75C574 71 583 61 584 47ZM158 128C163 191 126 249 91 272C63 287 45 314 57 344C71 378 116 381 145 359C188 328 218 247 173 128ZM826 188C817 230 794 303 775 346L786 353C831 323 890 272 924 235C944 234 955 232 963 224L869 134L815 188Z'
const RATIO = 128 / 104

const E = {
  lin: (t: number) => t,
  out: (t: number) => 1 - Math.pow(1 - t, 3.4),
  fall: (t: number) => t * t * t,
  soft: (t: number) => t * t * (3 - 2 * t),
}

type Tween = { a: number; d: number; fn: (v: number) => void; ease: (t: number) => number; done?: (() => void) | undefined }

/** What the panel does as the last step plays: the paper darkens, the stroke lights, the level changes name, the seal lands. */
export type SumiCues = { dusk?: () => void; ignite?: () => void; reveal?: () => void; stamp?: () => void }
/** Per step, done or not. The recovery screens also pour a part of one (0 to 1). */
export type Steps = readonly (boolean | number)[]

const clamp1 = (v: number) => Math.max(-1, Math.min(1, v))

/** The seal's face, red on nothing: border, kanji and words. */
function mask(w: number): HTMLCanvasElement {
  const c = document.createElement('canvas')
  c.width = w
  c.height = Math.round(w * RATIO)
  const x = c.getContext('2d', { willReadFrequently: true })!
  const k = w / 104
  x.scale(k, k)
  x.fillStyle = x.strokeStyle = '#a8352b'
  x.lineWidth = 4.4
  x.beginPath()
  x.roundRect(4, 4, 96, 120, 8)
  x.stroke()
  x.save()
  x.translate(52 - 35.5, 9.5)
  x.scale(0.071, 0.071)
  x.fill(new Path2D(KANJI))
  x.restore()
  x.font = '15px "Noto Serif", "Noto Serif JP", Georgia, serif'
  x.textAlign = 'center'
  x.lineWidth = 0.35
  for (const [s, y] of [['Mamoru', 96], ['certified', 111.5]] as const) {
    x.fillText(s, 52, y)
    x.strokeText(s, 52, y)
  }
  return c
}

/** The last print asked for on each canvas: an older one that is not done yet is dropped. */
const prints = new WeakMap<HTMLCanvasElement, object>()
/** The mark the seal leaves on the paper, uneven as a hand prints it: `seed` picks the print, `lean` where it pressed. A few milliseconds at a time: it is under the seal meanwhile. */
export function printSeal(out: HTMLCanvasElement, wcss: number, seed: number, lean: readonly [number, number] = [0.05, -0.04]): void {
  if (!wcss) return
  const me = {}
  prints.set(out, me)
  void inTurns(print(out, wcss, seed, lean), () => prints.get(out) !== me)
}
function* print(out: HTMLCanvasElement, wcss: number, seed: number, lean: readonly [number, number]): Generator<void> {
  const R = Math.min(Math.max(window.devicePixelRatio || 1, 2), 3)
  const w = Math.round(wcss * R)
  const src = mask(w)
  yield
  const h = src.height
  const a = src.getContext('2d')!.getImageData(0, 0, w, h).data
  yield
  const o = new ImageData(w, h)
  const d = o.data
  const hs = (x: number, y: number) => {
    const s = Math.sin(x * 127.1 + y * 311.7 + seed * 74.7) * 43758.5453
    return s - Math.floor(s)
  }
  const n = (x: number, y: number) => {
    const i = Math.floor(x)
    const j = Math.floor(y)
    let f = x - i
    let g = y - j
    f = f * f * (3 - 2 * f)
    g = g * g * (3 - 2 * g)
    return (hs(i, j) * (1 - f) + hs(i + 1, j) * f) * (1 - g) + (hs(i, j + 1) * (1 - f) + hs(i + 1, j + 1) * f) * g
  }
  const at = (x: number, y: number) => (x < 0 || y < 0 || x >= w || y >= h ? 0 : a[((y | 0) * w + (x | 0)) * 4 + 3]! / 255)
  const k = 104 / w
  for (let y = 0; y < h; y++) {
    if (y % 4 === 3) yield
    for (let x = 0; x < w; x++) {
      const u = x * k
      const v = y * k
      const j = ((n(u * 0.9, v * 0.9) - 0.5) * 1.3 * R) / 2
      const m = at(x + j, y - j * 0.7)
      if (m <= 0) continue
      const inn = (at(x + 3 * R, y) + at(x - 3 * R, y) + at(x, y + 3 * R) + at(x, y - 3 * R)) / 4
      const big = n(u * 0.045 + 3, v * 0.045) * 0.6 + n(u * 0.12, v * 0.12) * 0.4
      const fibre = n(u * 0.55, v * 1.5)
      const grain = n(u * 2.3, v * 2.3)
      const press = 0.8 + lean[0] * (u / 104 - 0.5) * 0.9 - lean[1] * (v / 128 - 0.5) * 0.9 + (big - 0.5) * 0.85
      let al = m * Math.min(1, Math.max(0.1, press + 0.16))
      const hole = Math.max(0, fibre * 0.55 + grain * 0.45 - (0.52 + press * 0.2)) * 5
      al *= 1 - Math.min(0.92, hole)
      const pool = (1 - inn) * 0.5 + (big - 0.4) * 0.5
      const i = (y * w + x) * 4
      d[i] = 178 - 38 * pool
      d[i + 1] = 58 - 24 * pool
      d[i + 2] = 46 - 18 * pool
      d[i + 3] = 255 * al
    }
  }
  out.width = w
  out.height = h
  out.getContext('2d')!.putImageData(o, 0, 0)
}

export class SumiStage implements Scene {
  /** Resolves once there is something to draw with. What the stage is told before that is kept, not shown. */
  readonly ready: Promise<void>
  private isReady!: () => void
  private painter: Painter | null = null
  /** What the browser did not give, a word each: `no-webgl2`, `no-float`, `lost`… The page carries them as `data-ink-why`. */
  private readonly why: string[] = []
  private readonly head: HTMLElement
  private readonly box: HTMLElement
  private readonly markBox: HTMLElement
  private readonly markCanvas: HTMLCanvasElement | null
  private readonly on: SumiCues
  fill: Vec4 = [0, 0, 0, 0]
  wet: Vec4 = [0, 0, 0, 0]
  join = [0, 0, 0]
  private goal: Steps = [0, 0, 0, 0]
  glow = 0
  power = 0
  sweep = 1.3
  wash = 0
  dark = 0
  emit: Vec4 = [0, 1, 0, 1]
  puff: Vec4 = [0, 0, 0, 0]
  readonly pose = { x: 0, y: 0, z: 3, rx: 0, ry: 0, rz: 0, sp: 0, a: 0 }
  private aim: { rx: number; ry: number; z: number } | null = null
  dots: Dot[] = []
  private tw: Tween[] = []
  t = 0
  private last = 0
  /** Seconds that went by and are not drawn yet: a painter may skip a frame while it is busy. */
  private owed = 0
  smokeUntil = -1
  private seed = 7
  private seen = true
  private raf = 0
  /** What the scene is now is not drawn yet: the painter could not take it. */
  private due = false
  private readonly end = new AbortController()
  W = 0
  H = 0
  R = 1
  T = 34
  B: Vec4 = [0, 0, 1, 1]
  N: [number, number] = [0, 1]
  M: Vec4 = [0, 0, 1, 1]
  private readonly ro = new ResizeObserver(() => {
    this.size()
    this.wake()
  })
  private readonly io = new IntersectionObserver((e) => {
    this.seen = e[e.length - 1]!.isIntersecting
    this.wake()
  })
  private readonly vis = () => this.wake()

  /** `head`: what the canvases are put in, for as long as the stage lives. `bar`: the box the stroke runs across; `mark`: where the seal lands, printed on `markCanvas`. */
  constructor(o: { head: HTMLElement; bar: HTMLElement; mark: HTMLElement; markCanvas: HTMLCanvasElement | null; on?: SumiCues }) {
    this.head = o.head
    this.box = o.bar
    this.markBox = o.mark
    this.markCanvas = o.markCanvas
    this.on = o.on ?? {}
    this.ready = new Promise((go) => (this.isReady = go))
    document.addEventListener('visibilitychange', this.vis)
    try {
      this.use(
        glPainter(
          this.why,
          () => {
            this.why.push('lost')
            void this.plain()
          },
          () => {
            this.say()
            this.wake()
          },
        ),
      )
    } catch {
      void this.plain()
    }
  }

  private get over(): boolean {
    return this.end.signal.aborted
  }

  /** The painter that needs no graphics context. Its code is asked for only here, and again while it does not come. */
  private async plain(alone = false): Promise<void> {
    const on = {
      gone: (last: boolean) => {
        this.why.push(last ? 'failed' : 'worker')
        if (last) this.stop()
        else void this.plain(true)
      },
      free: () => {
        if (this.due) this.wake()
      },
    }
    const p = await insist(
      async () => (await loadPlain()).plainPainter(on, alone, this.end.signal),
      () => this.over,
      () => {
        if (!this.why.includes('chunk')) this.why.push('chunk')
        this.say(false)
      },
    )
    if (!p) return
    const i = this.why.indexOf('chunk')
    if (i >= 0) this.why.splice(i, 1)
    if (this.over) p.destroy()
    else this.use(p)
  }
  /** Nothing draws any more. The timeline goes on to its end: the words and the seal's mark wait for it. */
  private stop(): void {
    if (this.painter) this.leave(this.painter)
    this.say(false)
  }
  /** `p` draws from here on, whatever is moving. */
  private use(p: Painter): void {
    const old = this.painter
    p.nodes.forEach((c, i) => {
      c.className = i ? 'ink-canvas ink-light' : 'ink-canvas'
      c.setAttribute('aria-hidden', 'true')
    })
    this.head.append(...p.nodes)
    this.painter = p
    this.W = 0
    this.size()
    p.face(mask)
    this.ro.observe(p.nodes[0]!)
    this.io.observe(p.nodes[0]!)
    if (old) this.leave(old)
    this.say()
    this.wake()
    void p.first.then(this.isReady)
  }
  private leave(p: Painter): void {
    this.ro.unobserve(p.nodes[0]!)
    this.io.unobserve(p.nodes[0]!)
    p.destroy()
    for (const c of p.nodes) c.remove()
  }
  /** What draws, and why it is not the first choice, on the page: a report can say it. Nothing is sent. */
  private say(draws = true): void {
    this.head.dataset.ink = (draws && this.painter?.kind) || 'none'
    if (this.why.length) this.head.dataset.inkWhy = [...new Set(this.why)].join(' ')
    else delete this.head.dataset.inkWhy
  }

  destroy(): void {
    cancelAnimationFrame(this.raf)
    this.raf = 0
    this.end.abort()
    this.ro.disconnect()
    this.io.disconnect()
    document.removeEventListener('visibilitychange', this.vis)
    if (this.painter) this.leave(this.painter)
    this.painter = null
  }

  private size(): void {
    const c = this.painter?.nodes[0]
    if (!c) return
    const W = c.clientWidth
    const H = c.clientHeight
    const parent = c.offsetParent as HTMLElement | null
    if (!W || !H || !parent) return
    // Offsets, not rects: the panel may be scaled for a moment when this runs.
    const at = (el: HTMLElement) => {
      let x = 0
      let y = 0
      let e: HTMLElement | null = el
      while (e && e !== parent) {
        x += e.offsetLeft
        y += e.offsetTop
        e = e.offsetParent as HTMLElement | null
      }
      return { x: x - c.offsetLeft, y: y - c.offsetTop, w: el.offsetWidth, h: el.offsetHeight }
    }
    const b = at(this.box)
    const m = at(this.markBox)
    const r = Math.min(Math.max(window.devicePixelRatio || 1, 1.5), 2)
    const T = parseFloat(getComputedStyle(this.box).getPropertyValue('--thick')) || 34
    this.B = [b.x, b.y + b.h - T / 2, b.x + Math.max(1, b.w), b.y + T / 2]
    this.T = T
    this.N = [-c.offsetLeft, -c.offsetLeft + parent.clientWidth]
    this.M = [m.x + m.w / 2, m.y + m.h / 2, m.w, m.h]
    if (this.W === W && this.H === H && this.R === r) return
    this.W = W
    this.H = H
    this.R = r
    this.painter!.size(this)
  }

  /** The seal's cut face; again once the serif is loaded. */
  face(): void {
    this.painter?.face(mask)
  }

  private stampInk(lean: readonly [number, number]): void {
    if (this.markCanvas) printSeal(this.markCanvas, this.M[2], ++this.seed, lean)
  }

  // ---- timeline -------------------------------------------------------------------------------------------------------

  private tween(wait: number, dur: number, fn: (v: number) => void, ease: (t: number) => number = E.out, done?: () => void): void {
    this.tw.push({ a: this.t + wait, d: dur, fn, ease, done })
  }
  private at(wait: number, fn: () => void): void {
    this.tween(wait, 0, () => {}, E.out, fn)
  }
  private cut(): void {
    this.tw = []
    this.aim = null
    this.power = 0
    this.sweep = 1.3
    this.dark = 0
    this.emit[2] = 0
    this.puff[3] = 0
    this.pose.a = 0
    this.pose.sp = 0
  }
  /** Two steps done side by side read as one stroke. */
  private joins(ms: number): void {
    for (let i = 0; i < 3; i++) {
      const to = this.goal[i] && this.goal[i + 1] ? 1 : 0
      const from = this.join[i]!
      if (from === to) continue
      if (ms) this.tween(ms, 320, (v) => void (this.join[i] = from + (to - from) * v))
      else this.join[i] = to
    }
  }

  /** The state as it stays, with no motion. `wash`: a recovery waits, so the ink is thinned with water. */
  settle(done: Steps, { glow = false, wash = false }: { glow?: boolean; wash?: boolean } = {}): void {
    this.cut()
    this.goal = done.slice()
    this.fill = done.map(Number) as Vec4
    this.wet = this.fill.map((f) => f * 0.12) as Vec4
    this.joins(0)
    this.glow = glow ? 1 : 0
    this.wash = wash ? 1 : 0
    this.dots = []
    this.painter?.forget()
    this.smokeUntil = -1
    this.wake()
  }

  /** A step taken back: its ink runs out. */
  undo(done: Steps): void {
    this.cut()
    this.goal = done.slice()
    const f = this.fill.slice()
    const g = this.glow
    this.tween(0, 260, (v) => {
      for (let i = 0; i < 4; i++) if (!done[i]) this.fill[i] = f[i]! * (1 - v)
      this.glow = g * (1 - v)
    })
    this.joins(1)
    this.wake()
  }

  /** Ink only, no charge: each segment runs to its level, a part of one for a part of a wait. `stagger`: one after another. */
  pour(goal: Steps, { ms = 560, stagger = 0 }: { ms?: number; stagger?: number } = {}): void {
    this.cut()
    this.goal = goal.slice()
    const from = this.fill.slice()
    goal.forEach((raw, i) => {
      const g = Number(raw)
      const f = from[i]!
      if (g === f) return
      const wait = i * stagger
      this.tween(wait, ms, (v) => {
        this.fill[i] = f + (g - f) * v
        if (g > f) this.wet[i] = 1
      })
      if (g > f) this.tween(wait + ms, 1300, (v) => void (this.wet[i] = 1 - 0.88 * v), E.soft)
    })
    this.joins(200 + 3 * stagger)
    this.wake()
  }

  private run(i: number, ms: number): void {
    this.tween(0, ms, (v) => {
      this.fill[i] = v
      this.wet[i] = 1
    })
    this.tween(ms, 1500, (v) => void (this.wet[i] = 1 - 0.88 * v), E.soft)
  }
  private smoke(wait: number, ms: number, from: number, to: number, rate: number, light: number): void {
    this.at(wait, () => {
      this.emit = [from, to, rate, light]
      this.smokeUntil = this.t + ms + 2600
    })
    this.tween(wait + ms * 0.45, ms * 0.55, (v) => void (this.emit[2] = rate * (1 - v)), E.lin)
  }

  /** One step done (`i`, now `n` of four): its segment fills and lets out smoke, more with each step. */
  charge(i: number, n: number, done: Steps): void {
    this.cut()
    this.goal = done.slice()
    done.forEach((d, k) => {
      if (d && k !== i) this.fill[k] = 1
    })
    this.wash = 0
    const k = n >= 3 ? 1.25 : n === 2 ? 0.72 : 0.5
    this.fill[i] = 0
    this.run(i, 460)
    this.joins(300)
    this.tween(260, 110, (v) => void (this.power = 0.66 * k * v))
    this.tween(420, 1050, (v) => void (this.power = 0.66 * k * (1 - v)), E.soft)
    this.smoke(200, 460 + 240 * k, i / 4 + 0.015, (i + 1) / 4 - 0.015, 0.95 * k, 0.75)
    this.at(280, () => this.spawn(Math.round(6 + 22 * k), i / 4, (i + 1) / 4, 0.55 + 0.35 * k))
    this.wake()
  }

  /** The last step: it draws breath, lights, lets the smoke go, and the seal comes down. */
  full(i: number): void {
    this.cut()
    this.goal = [1, 1, 1, 1]
    for (let k = 0; k < 4; k++) if (k !== i) this.fill[k] = 1
    this.wash = 0
    this.glow = 0
    this.fill[i] = 0
    this.run(i, 520)
    this.joins(420)
    this.at(120, () => this.on.dusk?.())
    this.tween(120, 760, (v) => void (this.dark = v), E.soft)
    this.at(230, () => this.inhale(64))
    this.sweep = -0.2
    this.at(880, () => {
      this.on.ignite?.()
      this.glow = 1
      this.wet = [0.9, 0.9, 0.9, 0.9]
    })
    this.tween(880, 520, (v) => void (this.sweep = -0.1 + 1.4 * v), E.soft)
    this.tween(880, 90, (v) => void (this.power = v))
    this.tween(1300, 1500, (v) => void (this.power = 1 - v), E.soft)
    this.tween(1500, 1300, (v) => void this.wet.fill(0.9 - 0.75 * v), E.soft)
    this.smoke(900, 1150, 0, 1, 1, 1)
    for (const [w, n, s] of [[930, 46, 1], [1080, 40, 1.15], [1300, 26, 0.8]] as const) this.at(w, () => this.spawn(n, 0, 1, s))
    this.at(1260, () => this.on.reveal?.())
    this.tween(1900, 800, (v) => void (this.dark = 1 - v), E.soft)
    this.at(2300, () => this.seal(true))
    this.wake()
  }

  private spawn(n: number, a: number, b: number, k: number): void {
    const [x0, y0, x1, y1] = this.B
    for (let i = 0; i < n; i++) {
      const s = a + (b - a) * Math.random()
      this.dots.push({ x: x0 + (x1 - x0) * s, y: y0 + (y1 - y0) * s - this.T * (0.1 + Math.random() * 0.35), vx: (Math.random() - 0.5) * 46 * k, vy: -(50 + Math.random() ** 2 * 230) * k, sx: 0, sy: 0, tx: 0, ty: 0, z: 0.7 + Math.random() ** 3 * 2.3, l: 0, d: 0.7 + Math.random() * 1.3, em: Math.random() < 0.58, f: Math.random() * 9, g: 0, into: false })
    }
  }
  private inhale(n: number): void {
    const [x0, y0, x1, y1] = this.B
    for (let i = 0; i < n; i++) {
      const s = Math.random()
      const r = 40 + Math.random() * 110
      const an = -Math.PI * (0.08 + 0.84 * Math.random())
      const tx = x0 + (x1 - x0) * s
      const ty = y0 + (y1 - y0) * s
      const sx = tx + Math.cos(an) * r
      const sy = ty + Math.sin(an) * r
      this.dots.push({ x: sx, y: sy, vx: 0, vy: 0, sx, sy, tx, ty, z: 0.8 + Math.random() * 1.5, l: -Math.random() * 0.22, d: 0.44, em: i % 3 > 0, f: 0, g: 0, into: true })
    }
    this.wake()
  }

  /** The seal comes down on its mark. `first`: from above, slow enough to be read; again, at once. */
  seal(first: boolean, lean: readonly [number, number] = [0, 0]): void {
    const p = this.pose
    const tw = -0.055
    const held = p.a > 0.5
    const z0 = held ? p.z : 2.7
    const drop = held ? 150 : first ? 460 : 320
    const s = held ? { x: p.x, y: p.y, rx: p.rx, ry: p.ry, a: p.a } : { x: 0.1, y: 0.55, rx: 0.3, ry: -0.22, a: p.a }
    this.aim = null
    if (!held) p.sp = 0
    this.tween(0, 140, (v) => void (p.a = Math.max(s.a, v)), E.lin)
    this.tween(
      0,
      drop,
      (v) => {
        const q = E.soft(v)
        p.z = z0 * (1 - E.fall(v))
        p.x = s.x * (1 - q)
        p.y = s.y * (1 - q)
        p.rx = s.rx * (1 - q)
        p.ry = s.ry * (1 - q)
        p.rz = tw * q + 0.1 * (1 - q)
      },
      E.lin,
    )
    this.at(drop, () => {
      this.stampInk(lean)
      this.on.stamp?.()
      this.puff = [this.M[0], this.H - this.M[1], this.M[2] * 0.62, 150]
      this.smokeUntil = Math.max(this.smokeUntil, this.t + 1500)
      this.tween(0, 130, (v) => {
        this.puff[3] = 150 * (1 - v)
        this.puff[2] = this.M[2] * (0.62 + 0.22 * v)
      })
    })
    // Held under pressure, a small roll of the hand.
    this.tween(
      drop,
      300,
      (v) => {
        const r = Math.sin(v * Math.PI)
        p.rx = -0.028 * r
        p.ry = 0.022 * r
        p.z = 0.004 * r
      },
      E.lin,
    )
    const up = drop + 310
    // It peels off, turns to show its cut face, and goes.
    this.tween(
      up,
      620,
      (v) => {
        p.z = 1.62 * v
        p.rx = -1.98 * E.soft(v)
        p.sp = Math.PI * E.soft(Math.min(1, v * 1.12))
        p.y = -0.42 * v
        p.x = -0.1 * v
        p.rz = tw + 0.1 * v
      },
      E.soft,
    )
    this.tween(
      up + 620,
      420,
      (v) => {
        p.z = 1.62 + 0.05 * v
        p.rx = -1.98 - 0.05 * v
        p.ry = 0.1 * v
      },
      E.lin,
    )
    this.tween(
      up + 1040,
      380,
      (v) => {
        p.y = -0.42 + 1.7 * v
        p.z = 1.67 + 0.9 * v
        p.rx = -2.03 + 0.5 * v
        p.a = 1 - E.soft(Math.max(0, v * 1.5 - 0.5))
      },
      E.fall,
    )
    this.at(up + 1430, () => {
      p.a = 0
      p.sp = 0
    })
    this.wake()
  }

  /** Held in the hand over its mark: it leans with the pointer (`lean`, -1 to 1 each way) and lands on `release`. */
  hold(): void {
    const p = this.pose
    this.tw = []
    this.puff[3] = 0
    if (p.a < 0.5) Object.assign(p, { x: 0.05, y: 0.35, z: 1.5, rx: 0.2, ry: -0.1, rz: 0, sp: 0 })
    this.aim = { rx: 0.1, ry: -0.06, z: 0.62 }
    this.tween(0, 130, (v) => void (p.a = Math.max(p.a, v)), E.lin)
    this.wake()
  }
  lean(x: number, y: number): void {
    if (!this.aim) return
    const [a, b] = [clamp1(x), clamp1(y)]
    this.aim = { ry: a * 0.62, rx: b * 0.62, z: 0.62 + 0.25 * Math.hypot(a, b) }
    this.wake()
  }
  release(): void {
    if (this.aim) this.seal(false, [this.aim.ry / 0.62, -this.aim.rx / 0.62])
  }

  // ---- frame ----------------------------------------------------------------------------------------------------------

  private get busy(): boolean {
    return this.tw.length > 0 || this.dots.length > 0 || this.t < this.smokeUntil || !!this.aim
  }
  private wake(): void {
    if (this.raf || this.over || !this.painter) return
    this.last = 0
    this.raf = requestAnimationFrame((n) => this.loop(n))
  }
  private loop(now: number): void {
    this.raf = 0
    if (this.over || !this.painter || !this.W || document.hidden || !this.seen) return
    // The timeline keeps the clock (the panel moves with it), the smoke its small steps, whatever the frame rate.
    const dt = this.last ? Math.min((now - this.last) / 1000, 0.25) : 1 / 60
    this.last = now
    this.step(dt)
    this.owed += dt
    const drawn = this.painter.draw(this, Math.min(this.owed, 0.25), !this.busy)
    if (drawn) this.owed = 0
    // Not drawn: another frame would not help. Whoever can draw it wakes the stage: this painter, once it is free, or the next one.
    this.due = !drawn
    if (this.busy && !this.raf) this.raf = requestAnimationFrame((n) => this.loop(n))
  }
  private step(dt: number): void {
    this.t += dt * 1000
    const run = this.tw
    this.tw = []
    const live: Tween[] = []
    for (const w of run) {
      if (this.t < w.a) {
        live.push(w)
        continue
      }
      const v = w.d ? Math.min(1, (this.t - w.a) / w.d) : 1
      w.fn(w.ease(v))
      if (v < 1) live.push(w)
      else w.done?.()
    }
    this.tw = live.concat(this.tw)
    if (this.aim) {
      const p = this.pose
      const k = 1 - Math.exp(-dt * 13)
      for (const a of ['rx', 'ry', 'z'] as const) p[a] += (this.aim[a] - p[a]) * k
      p.x -= p.x * k
      p.y -= p.y * k
      p.rz += (-0.055 - p.rz) * k
    }
    for (const d of this.dots) {
      d.l += dt
      if (d.l < 0) continue
      const ox = d.x
      const oy = d.y
      if (d.into) {
        const u = Math.min(1, d.l / d.d)
        const e = u * u * u
        d.x = d.sx + (d.tx - d.sx) * e + Math.sin(u * 3) * 7 * (1 - u)
        d.y = d.sy + (d.ty - d.sy) * e
      } else {
        d.vx += (Math.sin(d.y * 0.045 + d.f + this.t * 0.0016) * 95 - d.vx * 0.9) * dt
        d.vy += (-26 - d.vy * 1.15) * dt
        d.x += d.vx * dt
        d.y += d.vy * dt
      }
      d.g = Math.atan2(d.y - oy, d.x - ox)
    }
    this.dots = this.dots.filter((d) => d.l < d.d)
  }
}
