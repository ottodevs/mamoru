// otto/mamoru#656: the ink with no graphics context: the stroke, the smoke, the sparks and the seal worked out on the processor from the
// same formulas (sumi-fields.ts, compiled from sumi-ink.ts) and laid on a 2D canvas.
// It runs in a worker (sumi-plain-worker.ts) or, without one, on the page a piece at a time (sumi-plain.ts).
//
// Each pixel close to the stroke is worked out; around it, where there is only halo and mist, one in every few. The light the
// ink gives in the dusk is added to the page, which a canvas that covers cannot do: it goes on a second one that adds.
import { loadFieldsJs } from './ink-parts.ts'
import { BAKED, LAYOUT, MODULE } from './sumi-fields.ts'
import { bodyOf, bornIn, FACE, flow, inkUniforms, isSmoky, makeGrids, PASSES, reach, sealBoxes, sealed, sealUniforms, smokeDusk, type Frame, type Grid, type Grids, type Place, type Scene, type Uniforms, type Vec4 } from './sumi-ink.ts'

type Canvas = OffscreenCanvas | HTMLCanvasElement
type Ctx = OffscreenCanvasRenderingContext2D | CanvasRenderingContext2D
type Fn = keyof typeof LAYOUT | 'pack'
type Field = Grid & { p: number }

// ---- the memory and the functions over it

/** The compiled formulas over one memory. A place in it is counted in numbers from its start. */
export type Compute = { m: Float32Array; d: Uint32Array; reserve(numbers: number): void; run(fn: Fn, ...args: number[]): void }
/** Which arguments of each function are places in memory. */
const PLACES: Partial<Record<Fn, readonly number[]>> = { strokeBake: [0, 1, 3], strokeDark: [0, 1, 3], strokeLit: [0, 1, 3], seal: [0, 1, 3, 4], pack: [0, 1, 3] }
/** The textures of each pass, in the order its shader names them, as its function takes them. */
const TEXTURES = Object.fromEntries(Object.entries(PASSES).map(([k, text]) => [k, [...text.matchAll(/uniform sampler2D ([^;]+);/g)].flatMap((m) => m[1]!.split(','))])) as Record<keyof typeof PASSES, string[]>
const UNIFORMS = 0
/** The seal's face, after the uniforms. */
const FACE_AT = 64
const START = FACE_AT + (FACE[0] + 8) * (FACE[1] + 2) * 2

export async function compute(): Promise<Compute> {
  try {
    const memory = new WebAssembly.Memory({ initial: 16 })
    const bytes = Uint8Array.from(atob(MODULE), (c) => c.charCodeAt(0))
    const { instance } = await WebAssembly.instantiate(bytes, { m: { m: memory } })
    const f = instance.exports as Record<string, (...a: number[]) => void>
    const c: Compute = {
      m: new Float32Array(memory.buffer),
      d: new Uint32Array(memory.buffer),
      reserve: (n) => {
        const more = Math.ceil((n * 4 - memory.buffer.byteLength) / 65536)
        if (more <= 0) return
        memory.grow(more)
        c.m = new Float32Array(memory.buffer)
        c.d = new Uint32Array(memory.buffer)
      },
      run: (fn, ...a) => f[fn]!(...a.map((x, i) => (isPlace(fn, i, a.length) ? x * 4 : x))),
    }
    return c
  } catch {
    // No WebAssembly, or not with four numbers at a time: the same functions as plain JS, slower.
    const f = (await loadFieldsJs()) as unknown as Record<string, (m: Float32Array, ...a: number[]) => void>
    const c: Compute = {
      m: new Float32Array(START),
      d: new Uint32Array(START),
      reserve: (n) => {
        if (n <= c.m.length) return
        const had = c.m
        c.m = new Float32Array(n)
        c.m.set(had)
        c.d = new Uint32Array(c.m.buffer)
      },
      run: (fn, ...a) => f[fn]!(c.m, ...a),
    }
    return c
  }
}
/** Of a grid's pass: o, w, h, u, y0, y1, textures, their sizes. */
const isPlace = (fn: Fn, i: number, n: number) => (PLACES[fn]?.includes(i) ?? (i === 0 || i === 3 || (i > 5 && i < 6 + (n - 6) / 3)))

// ---- pictures

/** A canvas to work on, with its pixels. */
class Plate {
  readonly c: Canvas
  readonly x: Ctx
  private readonly px: ImageData
  /** Its pixels, a whole number each. */
  readonly d: Uint32Array
  constructor(make: (w: number, h: number) => Canvas, readonly w: number, readonly h: number) {
    this.c = make(w, h)
    this.x = this.c.getContext('2d') as Ctx
    this.px = this.x.createImageData(w, h)
    this.d = new Uint32Array(this.px.data.buffer)
  }
  show(): void {
    this.x.putImageData(this.px, 0, 0)
  }
}

/** Pixels worked out one by one: where they are, what is kept of them, what comes out, and where that goes on the plate. */
type List = { n: number; at: number; baked: number; out: number; to: Int32Array | null; plate: Plate; light: Plate }
/** The stroke at one scale: `near` its body, `far` the halo and the mist around it. */
/** The seal as drawn: its body at the pixels' own scale and its shadow at the halo's, each with its box on the sheet, in CSS px. */
type Shown = { fine: Drawn; soft: Drawn }
type Drawn = { plate: Plate; x: number; y: number; w: number; h: number; step: number }
type Sheet = { key: string; near: List; mask: Plate; box: [number, number, number, number]; far: List; end: number }

/** CSS px between two pixels of the halo. */
const FAR = 3
/** The scales a moving picture is drawn at: the stroke's pixels, and how much wider the smoke's cells are (its motion keeps the finest). It goes down them until it keeps up; at rest the stroke is always whole. */
const LEVELS = [[1, 1], [0.75, 1], [0.75, 1.4], [0.6, 1.4]] as const
/** Milliseconds a frame may take before the next is drawn a level lower. */
const SLOW = 32
/** The longest step the smoke takes, in seconds, as on the graphics painter; and how many of them in a frame. */
const STEP = 1 / 24
const STEPS = 4
/** Milliseconds of a frame the seal may take, and the widest its pixels get for it, in CSS px. */
const SEAL_MS = 14
const SEAL_STEP = 2.2
/** What one piece of the work should last, in ms: between two of them others may have a turn. */
const PIECE_MS = 3

export class PlainInk {
  private readonly bx: Ctx
  private readonly lx: Ctx
  private fluid: { key: string; wider: number; f: Grids<Field>; dusty: boolean; plate: Plate; light: Plate; out: number; end: number } | null = null
  private whole: Sheet | null = null
  private moving: Sheet | null = null
  private level = 0
  /** Pixels worked out in one go, by what they last here. */
  private piece = 1024
  /** What a frame takes, a running average. It starts from what is well in time, so that one slow frame alone changes nothing. */
  private took = SLOW / 2
  /** This frame made its grids or its pixel lists anew: it takes longer once, and says nothing of the next. */
  private built = false
  private lit = false
  private dots: { ink: Plate; dim: Plate; bright: Plate } | null = null
  private seals: { fine: Plate; soft: Plate } | null = null
  private shown: { key: string; seal: Shown } | null = null
  /** Milliseconds a pixel of the seal takes here. */
  private sealMs = 0.0004
  /** What the stroke's plates hold. */
  private drawn = ''

  constructor(
    private readonly base: Canvas,
    private readonly light: Canvas,
    private readonly make: (w: number, h: number) => Canvas,
    private readonly c: Compute,
  ) {
    this.bx = base.getContext('2d') as Ctx
    this.lx = light.getContext('2d') as Ctx
    c.reserve(1 << 20)
  }

  /** The seal's cut face: how much ink each cell has, 0 to 1, the first row on top. */
  face(ink: Float32Array): void {
    const [w, h] = FACE
    for (let y = 0; y < h; y++) this.c.m.set(ink.subarray(y * w, (y + 1) * w), FACE_AT + (y + 1) * (w + 8) + 4)
    this.edge({ w, h, p: FACE_AT }, 1)
  }
  forget(): void {
    if (this.fluid) this.fluid.dusty = true
  }

  /** One frame, a piece between two yields: the caller decides whether others have a turn in between. */
  *frame({ s, sparks, dt, last }: Frame): Generator<void> {
    const t0 = performance.now()
    const [w, h] = [Math.round(s.W * s.R), Math.round(s.H * s.R)]
    if (!w || !h) return
    if (this.base.width !== w || this.base.height !== h) for (const c of [this.base, this.light]) [c.width, c.height] = [w, h]
    const smoky = isSmoky(s)
    this.built = false
    const f = yield* this.grids(s, LEVELS[this.level]![1])
    if (smoky) yield* this.smoke(s, f, dt)
    const sheet = yield* this.sheet(s, last ? 1 : LEVELS[this.level]![0])
    const lit = yield* this.stroke(s, sheet)
    const seal = sealed(s) ? yield* this.seal(s, this.after) : null
    yield
    this.compose(s, sheet, smoky, lit, sparks, seal)
    if (last) this.took = SLOW / 2
    if (last || this.built) return
    this.took = this.took * 0.75 + (performance.now() - t0) * 0.25
    if (this.took > SLOW && this.level < LEVELS.length - 1) {
      this.level++
      this.took = SLOW / 2
    }
  }

  /** Where memory is free: past the lists of both sheets, whichever is drawn now. */
  private get after(): number {
    return Math.max(this.whole?.end ?? 0, this.moving?.end ?? 0)
  }

  /** One piece: the next ones are longer or shorter, by how this one went. */
  private work(units: number, f: () => void): void {
    const t = performance.now()
    f()
    const ms = performance.now() - t
    if (ms > PIECE_MS * 1.5) this.piece = Math.max(256, this.piece >> 1)
    else if (ms < PIECE_MS / 2 && units >= this.piece) this.piece = Math.min(16384, this.piece * 2)
  }
  private put(fn: Exclude<Fn, 'pack'>, u: Uniforms<unknown>): void {
    const { m } = this.c
    LAYOUT[fn].split(' ').forEach((name, i) => {
      if (!name) return
      const [k, part] = name.split('_') as [string, string?]
      const v = u[k] as number | number[]
      m[UNIFORMS + i] = part ? (v as number[])['xyzw'.includes(part) ? 'xyzw'.indexOf(part) : Number(part)]! : (v as number)
    })
  }

  // ---- the smoke

  /** The smoke's grids, cells `wider` than the finest. What was in them stays when that changes. */
  private *grids(s: Place, wider: number): Generator<void, NonNullable<PlainInk['fluid']>> {
    const key = [s.W, s.H].join()
    const had = this.fluid?.key === key ? this.fluid : null
    if (had?.wider === wider) return had
    this.built = true
    let end = START
    const make = (w: number, h: number): Field => {
      // Four pixels at a time: a whole number of fours, and a cell more on every side that repeats the edge.
      const g = { w: Math.ceil(w / 4) * 4, h, p: end }
      end += (g.w + 8) * (h + 2) * 2
      return g
    }
    // The finest ones are measured first: the others go in the same place, and the stroke stays where it is, after them.
    const all = (by: number) => {
      end = START
      const f = makeGrids(s, make, by)
      const { w, h } = f.dye[0]
      return { f, out: end, end: end + w * h * 5 }
    }
    const room = had?.end ?? all(1).end
    if (!had) this.whole = this.moving = null
    this.c.reserve(room)
    const was = had && this.c.m.slice(START, had.out)
    this.c.m.fill(0, START, room)
    const { f, out } = all(wider)
    if (had && was) for (const k of ['vel', 'dye', 'pr'] as const) yield* this.refill(f[k][0], had.f[k][0], was)
    yield
    const { w, h } = f.dye[0]
    return (this.fluid = { key, wider, f, dusty: false, plate: new Plate(this.make, w, h), light: new Plate(this.make, w, h), out, end: room })
  }
  /** What `from` holds, in a grid of other cells. */
  private *refill(to: Field, from: Field, was: Float32Array): Generator<void> {
    const { m } = this.c
    const [ts, fs] = [to.w + 8, from.w + 8]
    for (let k = 0; k < 2; k++)
      for (let y = 0; y < to.h; y++) {
        if (y % 8 === 7) yield
        const v = Math.min(from.h - 1, Math.max(0, ((y + 0.5) * from.h) / to.h - 0.5))
        const b = v % 1
        const row = from.p - START + (k * (from.h + 2) + (v | 0) + 1) * fs + 4
        const out = to.p + (k * (to.h + 2) + y + 1) * ts + 4
        for (let x = 0; x < to.w; x++) {
          const u = Math.min(from.w - 1, Math.max(0, ((x + 0.5) * from.w) / to.w - 0.5))
          const a = u % 1
          const q = row + (u | 0)
          m[out + x] = (was[q]! * (1 - a) + was[q + 1]! * a) * (1 - b) + (was[q + fs]! * (1 - a) + was[q + fs + 1]! * a) * b
        }
      }
    this.edge(to, 2)
  }
  private *smoke(s: Scene, d: NonNullable<PlainInk['fluid']>, dt: number): Generator<void> {
    const S = [s.W, s.H]
    if (d.dusty) this.c.m.fill(0, START, d.out)
    d.dusty = false
    const steps = Math.min(STEPS, Math.ceil(dt / STEP - 0.01))
    for (let i = 0; i < steps; i++) yield* this.step({ ...s, t: s.t - ((steps - 1 - i) * dt * 1000) / steps }, d, Math.min(STEP, dt / steps))
    const { w, h } = d.f.dye[0]
    const light = s.dark > 0
    const rows = Math.max(1, Math.ceil(this.piece / w))
    for (let y = 0; y < h; y += rows) {
      const end = Math.min(h, y + rows)
      this.work((end - y) * w, () => {
        this.put('smoke', { S, D: smokeDusk(s) })
        this.c.run('smoke', d.out, w, h, UNIFORMS, y, end, d.f.dye[0].p, w, h)
        this.pack(d.out, y * w, (end - y) * w, light ? w * h : 0)
        // Its rows go up, a canvas's go down.
        for (let r = y; r < end; r++) {
          d.plate.d.set(this.c.d.subarray(d.out + r * w, d.out + (r + 1) * w), (h - 1 - r) * w)
          if (light) d.light.d.set(this.c.d.subarray(d.out + (h * 4 + r) * w, d.out + (h * 4 + r + 1) * w), (h - 1 - r) * w)
        }
      })
      yield
    }
    d.plate.show()
    if (light) d.light.show()
    yield
  }
  private *step(s: Scene, d: NonNullable<PlainInk['fluid']>, dt: number): Generator<void> {
    const S = [s.W, s.H]
    for (const [pass, to, u] of flow(s, d.f, dt)) {
      const fn = pass === 'adv' ? (to === d.f.vel[1] ? 'advVel' : 'advDye') : (pass as Exclude<Fn, 'pack'>)
      const tex = TEXTURES[pass].map((k) => u[k] as Field)
      let [from, end] = [0, to.h]
      if (pass === 'emit') {
        // It only adds, and to few rows: over what is there, instead of a copy of all of it.
        const q = tex[0]!
        ;[q.p, to.p] = [to.p, q.p]
        tex[0] = to
        const [a, b] = bornIn(s)
        from = Math.max(0, Math.floor((a / s.H) * to.h))
        end = Math.min(to.h, Math.ceil((b / s.H) * to.h))
      }
      for (let y = from; y < end; ) {
        const upto = Math.min(end, y + Math.max(1, Math.ceil(this.piece / to.w)))
        this.work((upto - y) * to.w, () => {
          // Again for each piece: other calls may have written theirs in between.
          this.put(fn, { ...u, S })
          this.c.run(fn, to.p, to.w, to.h, UNIFORMS, y, upto, ...tex.map((t) => t.p), ...tex.flatMap((t) => [t.w, t.h]))
        })
        y = upto
        yield
      }
      this.edge(to, pass === 'curl' || pass === 'div' || pass === 'pres' ? 1 : 2)
    }
  }
  /** `n` pixels from the `i`th of what a function left at `out`, as a canvas takes them, over themselves; what is light in them `apart` × 4 further on. */
  private pack(out: number, i: number, n: number, apart: number): void {
    // Read four numbers a pixel, written one: never past what is still to read, if it goes from the first to the last.
    this.c.run('pack', out + i, out + i * 4, n, apart && out + apart * 4 + i)
  }
  /** The cells past the edge repeat it, as a texture that is clamped does. */
  private edge(g: Field, numbers: number): void {
    const { m } = this.c
    const s = g.w + 8
    for (let k = 0; k < numbers; k++) {
      const p = g.p + k * s * (g.h + 2)
      for (let y = 1, q = p + s; y <= g.h; y++, q += s) {
        m[q + 3] = m[q + 4]!
        m[q + 4 + g.w] = m[q + 3 + g.w]!
      }
      m.copyWithin(p, p + s, p + 2 * s)
      m.copyWithin(p + (g.h + 1) * s, p + g.h * s, p + (g.h + 1) * s)
    }
  }

  // ---- the stroke

  private *sheet(s: Place, scale: number): Generator<void, Sheet> {
    const key = [s.R * scale, s.W, s.H, s.T, s.B, s.N].join()
    const had = [this.whole, this.moving].find((x) => x?.key === key)
    if (had) return had
    this.built = true
    // The whole one first in memory: a moving one of another scale is written after it.
    if (scale < 1 && !this.whole) yield* this.sheet(s, 1)
    const made = yield* this.bake(s, key, s.R * scale, scale < 1 ? this.whole!.end : this.fluid!.end)
    if (scale < 1) this.moving = made
    else [this.whole, this.moving] = [made, null]
    return made
  }
  private *bake(s: Place, key: string, r: number, start: number): Generator<void, Sheet> {
    const { B, T, N, W, H } = s
    let end = start
    const canvas = [Math.round(W * r), Math.round(H * r)] as const
    // The rows of each column that are near the stroke, and the smallest box that has them all.
    const ends = Array.from({ length: canvas[0] }, (_, x) => {
      const [a, b] = bodyOf(s, (x + 0.5) / r)
      return [Math.max(0, Math.ceil(a * r - 0.5)), Math.min(canvas[1], Math.floor(b * r - 0.5) + 1)] as const
    })
    const has = (e: readonly [number, number]) => e[1] > e[0]
    const x0 = Math.max(0, ends.findIndex(has))
    const x1 = Math.max(x0 + 1, ends.findLastIndex(has) + 1)
    const box = ends.slice(x0, x1).filter(has)
    const y0 = Math.min(...box.map((e) => e[0]), canvas[1] - 1)
    const [bw, bh] = [x1 - x0, Math.max(1, ...box.map((e) => e[1] - y0))]
    const list = (count: number, to: Int32Array | null, w: number, h: number): List => {
      const n = Math.ceil(count / 4) * 4
      const l: List = { n, at: end, baked: end + n * 2, out: end + n * (2 + BAKED), to, plate: new Plate(this.make, w, h), light: new Plate(this.make, w, h) }
      end = l.out + n * 5
      this.c.reserve(end)
      return l
    }
    const put = (l: List, i: number, x: number, y: number) => {
      const j = l.at + (i >> 2) * 8 + (i & 3)
      this.c.m[j] = x / W
      this.c.m[j + 4] = 1 - y / H
    }
    const count = box.reduce((n, e) => n + e[1] - e[0], 0)
    const near = list(count, new Int32Array(count + 4), bw, bh)
    yield
    const [fw, fh] = [Math.ceil(W / FAR / 4) * 4, Math.ceil(H / FAR)]
    const far = list(fw * fh, null, fw, fh)
    yield
    const mask = new Plate(this.make, bw, bh)
    let n = 0
    let last: [number, number] = [0, 0]
    for (let y = 0; y < bh; y++) {
      if (y % 8 === 7) yield
      for (let x = 0; x < bw; x++) {
        const e = ends[x + x0]!
        if (y + y0 < e[0] || y + y0 >= e[1]) continue
        put(near, n, ...(last = [(x + x0 + 0.5) / r, (y + y0 + 0.5) / r]))
        near.to![n++] = y * bw + x
        mask.d[y * bw + x] = 0xff000000
      }
    }
    // Fours: the last one again, to fill the last four.
    for (; n < near.n; n++) {
      put(near, n, ...last)
      near.to![n] = near.to![count - 1]!
    }
    yield
    mask.show()
    for (let y = 0; y < fh; y++) {
      if (y % 16 === 15) yield
      for (let x = 0; x < fw; x++) put(far, y * fw + x, (x + 0.5) * FAR, (y + 0.5) * FAR)
    }
    const sheet: Sheet = { key, near, mask, box: [x0 / canvas[0], y0 / canvas[1], bw / canvas[0], bh / canvas[1]], far, end }
    for (const l of [sheet.near, sheet.far])
      for (let i = 0; i < l.n; ) {
        const n = Math.min(this.piece, l.n - i)
        this.work(n, () => {
          this.put('strokeBake', { S: [W, H], B, T, N })
          this.c.run('strokeBake', l.baked + i * BAKED, l.at + i * 2, n, UNIFORMS)
        })
        i += n
        yield
      }
    return sheet
  }

  /** Works the stroke out on its plates. True when some of it adds light. */
  private *stroke(s: Scene, sheet: Sheet): Generator<void, boolean> {
    const fn: Fn = s.glow || s.power || s.dark ? 'strokeLit' : 'strokeDark'
    const ink = inkUniforms(s)
    // With no charge in it the clock only moves its veins, five px a second: a few times a second is enough.
    const u = { ...ink, time: s.power ? (ink.time as number) : Math.floor((ink.time as number) * 12) / 12, S: [s.W, s.H] }
    const lit = s.dark > 0
    const key = fn + sheet.key + JSON.stringify(u)
    if (this.drawn === key) return lit
    this.drawn = ''
    // As far from the stroke as its light reaches.
    const m = reach(s) / FAR
    const { near, far } = sheet
    const fw = far.plate.w
    const rows = [Math.max(0, Math.floor((s.B[3] - s.T) / FAR - m)), Math.min(far.plate.h, Math.ceil((s.B[1] + s.T) / FAR + m))] as const
    for (const [l, from, to] of [[near, 0, near.n], [far, rows[0] * fw, rows[1] * fw]] as const)
      for (let i = from; i < to; ) {
        const n = Math.min(this.piece, to - i)
        this.work(n, () => {
          this.put(fn, u)
          this.c.run(fn, l.out + i * 4, l.baked + i * BAKED, n, UNIFORMS)
          this.pack(l.out, i, n, lit ? l.n : 0)
          for (const [plate, p] of lit ? ([[l.plate, l.out], [l.light, l.out + l.n * 4]] as const) : ([[l.plate, l.out]] as const)) {
            const d = this.c.d.subarray(p + i, p + i + n)
            if (l.to) for (let k = 0; k < n; k++) plate.d[l.to[i + k]!] = d[k]!
            else plate.d.set(d, i)
          }
        })
        i += n
        yield
      }
    for (const { d } of lit ? [far.plate, far.light] : [far.plate]) {
      d.fill(0, 0, rows[0] * fw)
      d.fill(0, rows[1] * fw)
    }
    near.plate.show()
    far.plate.show()
    if (lit) {
      near.light.show()
      far.light.show()
    }
    this.drawn = key
    return lit
  }

  // ---- the seal

  /** The body pixel by pixel; around it only its shadow, which is soft. */
  private *seal(s: Scene, room: number): Generator<void, Shown> {
    const key = JSON.stringify([s.M, s.pose, s.W, s.H, s.R])
    if (this.shown?.key === key) return this.shown.seal
    const { body, all } = sealBoxes(s)
    const area = Math.max(0, Math.min(s.W, body[2]) - Math.max(0, body[0])) * Math.max(0, Math.min(s.H, body[3]) - Math.max(0, body[1]))
    const step = Math.min(SEAL_STEP, Math.max(1 / s.R, Math.sqrt((area * this.sealMs) / SEAL_MS)))
    let [count, ms] = [0, 0]
    // Whole pixels of the canvas, so that the two meet without a seam.
    const on = (b: Vec4, step: number) => {
      const [x, y] = [Math.max(0, Math.floor(b[0] * s.R)), Math.max(0, Math.floor(b[1] * s.R))]
      const [w, h] = [Math.min(Math.round(s.W * s.R), Math.ceil(b[2] * s.R)) - x, Math.min(Math.round(s.H * s.R), Math.ceil(b[3] * s.R)) - y].map((n) => Math.max(0, n)) as [number, number]
      return { x: x / s.R, y: y / s.R, w: w / s.R, h: h / s.R, step }
    }
    const [fine, soft] = [on(body, step), on(all, FAR)]
    const size = (b: { w: number; h: number; step: number }) => [Math.ceil(b.w / b.step / 4) * 4, Math.ceil(b.h / b.step)] as const
    const plate = (had: Plate | undefined, [w, h]: readonly [number, number]) => (had && had.w >= w && had.h >= h ? had : new Plate(this.make, Math.max(4, w, had?.w ?? 0), Math.max(1, h, had?.h ?? 0)))
    this.seals = { fine: plate(this.seals?.fine, size(fine)), soft: plate(this.seals?.soft, size(soft)) }
    // Its outline is as soft as its pixels are wide.
    const seal = sealUniforms(s)
    const u = { ...seal, edge: Math.max(seal.edge, step * 1.3), S: [s.W, s.H] }
    for (const [b, p] of [[fine, this.seals.fine], [soft, this.seals.soft]] as const) {
      const [w, h] = size(b)
      p.d.fill(0)
      const inside = (x: number, y: number) => b === soft && x > fine.x + FAR && x < fine.x + fine.w - FAR && y > fine.y + FAR && y < fine.y + fine.h - FAR
      for (let y = 0; y < h; ) {
        const rows = Math.min(h - y, Math.max(1, Math.floor(this.piece / 4 / Math.max(1, w))))
        this.c.reserve(room + rows * w * 6)
        this.work(rows * w * 4, () => {
          const { m } = this.c
          let n = 0
          const to: number[] = []
          for (let j = y; j < y + rows; j++)
            for (let i = 0; i < w; i += 4) {
              const [px, py] = [b.x + (i + 0.5) * b.step, b.y + (j + 0.5) * b.step]
              if (inside(px, py) && inside(px + 3 * b.step, py)) continue
              const q = room + rows * w * 4 + n * 2
              for (let k = 0; k < 4; k++) {
                m[q + k] = (px + k * b.step) / s.W
                m[q + 4 + k] = 1 - py / s.H
              }
              to.push(j * p.w + i)
              n += 4
            }
          if (!n) return
          const t = performance.now()
          this.put('seal', u)
          this.c.run('seal', room, room + rows * w * 4, n, UNIFORMS, FACE_AT, ...FACE)
          this.pack(room, 0, n, 0)
          count += n
          ms += performance.now() - t
          to.forEach((at, k) => p.d.set(this.c.d.subarray(room + k * 4, room + k * 4 + 4), at))
        })
        y += rows
        yield
      }
      p.show()
    }
    if (count > 2000) this.sealMs = this.sealMs * 0.6 + (ms / count) * 0.4
    this.shown = { key, seal: { fine: { plate: this.seals.fine, ...fine }, soft: { plate: this.seals.soft, ...soft } } }
    return this.shown.seal
  }
  private stamp(x: Ctx, s: Scene, { fine, soft }: Shown): void {
    const box = (b: Drawn) => [b.x * s.R, b.y * s.R, b.w * s.R, b.h * s.R] as const
    const lay = (b: Drawn) => x.drawImage(b.plate.c, b.x * s.R, b.y * s.R, b.plate.w * b.step * s.R, b.plate.h * b.step * s.R)
    for (const b of [soft, fine]) {
      x.save()
      x.beginPath()
      x.rect(...box(b))
      if (b === soft) x.rect(...box(fine))
      x.clip('evenodd')
      lay(b)
      x.restore()
    }
  }

  // ---- all of it on the canvas

  private compose(s: Scene, sheet: Sheet, smoky: boolean, lit: boolean, sparks: Float32Array, seal: Shown | null): void {
    const { width: w, height: h } = this.base
    const [bx, by, bw, bh] = sheet.box
    const smoke = this.fluid!
    const lay = (x: Ctx, near: Plate, far: Plate) => {
      x.globalCompositeOperation = 'source-over'
      x.globalAlpha = 1
      x.setTransform(1, 0, 0, 1, 0, 0)
      x.clearRect(0, 0, w, h)
      x.drawImage(far.c, 0, 0, far.w * FAR * s.R, far.h * FAR * s.R)
      const at = [bx * w, by * h, bw * w, bh * h] as const
      x.globalCompositeOperation = 'destination-out'
      x.drawImage(sheet.mask.c, ...at)
      x.globalCompositeOperation = 'lighter'
      x.drawImage(near.c, ...at)
      x.globalCompositeOperation = 'source-over'
    }
    lay(this.bx, sheet.near.plate, sheet.far.plate)
    if (smoky) this.bx.drawImage(smoke.plate.c, 0, 0, w, h)
    this.sparks(sparks, s.R)
    if (seal) this.stamp(this.bx, s, seal)
    if (lit) {
      lay(this.lx, sheet.near.light, sheet.far.light)
      if (smoky) {
        this.lx.globalCompositeOperation = 'destination-out'
        this.lx.drawImage(smoke.plate.c, 0, 0, w, h)
        this.lx.globalCompositeOperation = 'lighter'
        this.lx.drawImage(smoke.light.c, 0, 0, w, h)
      }
      this.lx.globalCompositeOperation = 'destination-out'
      if (seal) this.stamp(this.lx, s, seal)
    } else if (this.lit) this.lx.clearRect(0, 0, w, h)
    this.lit = lit
  }

  private sparks(a: Float32Array, r: number): void {
    if (!a.length) return
    const x = this.bx
    const size = 32
    // Three pictures of a spark: ink, and emerald with its light out and full.
    this.dots ??= (() => {
      const at = this.after
      this.c.reserve(at + size * size * 4)
      const of = (k: number[]) => {
        const p = new Plate(this.make, size, size)
        this.put('spark', { k, g: 0, S: [1, 1] })
        this.c.run('spark', at, size, size, UNIFORMS, 0, size)
        this.pack(at, 0, size * size, 0)
        p.d.set(this.c.d.subarray(at, at + size * size))
        p.show()
        return p
      }
      return { ink: of([0, 0, 0, 1]), dim: of([1, 0, 0, 1]), bright: of([1, 1, 1, 1]) }
    })()
    for (let i = 0; i < a.length; i += 8) {
      const [px, py, z, way, em, fresh, dark, al] = a.subarray(i, i + 8) as unknown as [number, number, number, number, number, number, number, number]
      const d = Math.max(z * r * 3, 2)
      x.setTransform(Math.cos(way), Math.sin(way), -Math.sin(way), Math.cos(way), px * r, py * r)
      const lay = (p: Plate, alpha: number) => {
        x.globalAlpha = alpha
        x.drawImage(p.c, -d / 2, -d / 2, d, d)
      }
      if (!em) lay(this.dots.ink, al)
      else {
        const b = fresh * (0.25 + 0.75 * dark)
        lay(this.dots.dim, al)
        lay(this.dots.bright, al * b)
      }
    }
    x.setTransform(1, 0, 0, 1, 0, 0)
    x.globalAlpha = 1
  }
}
