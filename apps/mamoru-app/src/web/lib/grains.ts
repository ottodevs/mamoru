// otto/mamoru#661 (spec 019 ST-11): the picture of a strategy. A thousand grains are the whole capital, always the same
// thousand: only their order changes. They sit the way seeds do in a flower head, and every grain takes the same area, so 700
// and 300 are 70 % and 30 % of the drawing whatever room the figure in the middle needs. Interest is born beside that figure
// and pushes the rest out. No part of the mark is in it. The canvas, its size and its frames are components/strategy-grains.tsx.
import { MIX_OF, mixParts, type Mix, type StrategyId, type StrategyScene } from './strategies.ts'

export const GRAINS = 1000
/** Before a strategy is picked, half of them draw each one. */
export const HALF = GRAINS / 2
/** From one grain to the next: the golden angle. */
export const TURN = Math.PI * (3 - Math.sqrt(5))
const LENT: Record<StrategyId, number> = { vault: MIX_OF.vault.vault / 10_000, mix: MIX_OF.mix.vault / 10_000 }

export type Room = { x: number; y: number; w: number; h: number }
type Size = { w: number; h: number }
/** A disc of `n` grains around a hole. `step` squared, times pi, is the area of a grain. */
export type Disc = { x: number; y: number; w: number; R: number; hole: number; step: number; n: number }
/** The room of the words on the introduction, and the size of a grain there. */
type Clearing = { x: number; y: number; rx: number; ry: number; q: number }
export type Places = { words: Clearing | null; one: Disc | null; vault: Disc | null; mix: Disc | null }

const clamp = (v: number, a = 0, b = 1) => Math.min(b, Math.max(a, v))
const lerp = (a: number, b: number, k: number) => a + (b - a) * k
const smooth = (k: number) => k * k * (3 - 2 * k)
/** The same number for the same grain, every time. */
const seed = (i: number, k = 1) => (((Math.sin(i * 12.9898 * k + 78.233) * 43758.5453) % 1) + 1) % 1

/** The largest disc that fits a room with its figure in the middle and, when it has one, the figure beside its ring. */
export function discIn(room: Room, core: Size, ring: Size | null, n: number): Disc {
  const beside = ring ? Math.min((room.w / 2 - ring.w) / 0.76, (room.h / 2 - ring.h) / 0.72) : Infinity
  const R = Math.max(24, Math.min((Math.min(room.w, room.h) / 2) * 0.87, beside))
  const hole = Math.min(R * 0.62, Math.hypot(core.w, core.h) / 2 + R * 0.045)
  return { x: room.x + room.w / 2, y: room.y + room.h / 2, w: room.w, R, hole, n, step: Math.sqrt((R * R * 0.93 - hole * hole) / n) }
}
/** How far from the middle the grain that comes after `rank` others sits. */
export const radiusOf = (d: Disc, rank: number): number => Math.sqrt(d.hole * d.hole + d.step * d.step * (rank + 0.5))

/** An ellipse with the corners of the headline inside it. */
export function clearingFor(title: Room, headline: Size, stage: Size): Clearing {
  const ry = title.h / 2 + (Math.min(stage.w, stage.h) < 480 ? 26 : 40)
  const up = clamp(title.h / 2 / ry, 0, 0.9)
  return { x: title.x + title.w / 2, y: title.y + title.h / 2, rx: headline.w / 2 / Math.sqrt(1 - up * up), ry, q: clamp(Math.sqrt(stage.w * stage.h) / 185, 3.2, 7) }
}

type Rgb = readonly [number, number, number]
export type Inks = Record<keyof Mix, Rgb>

/** What a frame needs to know. `hold`: how far the approval has been held, 0 to 1. */
export type Frame = {
  scene: StrategyScene
  pick: StrategyId | null
  hover: StrategyId | null
  still: boolean
  hold: number
  t: number
  dt: number
  stage: Size
  scroll: number
  pointer: { x: number; y: number; on: boolean }
}
type Grain = { x: number; y: number; vx: number; vy: number; red: number; green: number; blue: number; z: number; lap: number; pull: number; a: number; r: number; late: number; big: number }

export class Grains {
  places: Places = { words: null, one: null, vault: null, mix: null }
  /** The next frame puts every grain in its place at once. */
  fresh = true
  inks: Inks = { vault: [47, 93, 80], bitcoin: [15, 15, 14], pools: [181, 162, 116], idle: [211, 202, 183] }
  private today: (keyof Mix)[] = []
  private born = 0
  private doneAt = -9
  private all: Grain[] = Array.from({ length: GRAINS }, (_, i) => ({ x: 0, y: 0, vx: 0, vy: 0, red: 203, green: 193, blue: 171, z: 1, lap: 0, pull: 38 + 60 * seed(i), a: seed(i, 2) * Math.PI * 2, r: Math.sqrt(seed(i, 3)), late: seed(i, 6), big: 0.7 + 0.6 * seed(i, 5) }))

  /** Where the capital is now, grain by grain: the review starts from it. */
  from(now: Mix): void {
    this.today = mixParts(now).flatMap(({ part, pct }) => Array<keyof Mix>((pct * GRAINS) / 100).fill(part))
  }
  /** The change is done: a wave crosses the disc once. */
  done(t: number): void {
    this.doneAt = t
  }
  /** The words had been scrolled when the scene changed: the grains stay where the eye has them. */
  lift(by: number): void {
    if (by) for (const g of this.all) g.y -= by
  }

  draw(c: CanvasRenderingContext2D, f: Frame): void {
    const { scene, pick, hover, still, t, dt, stage, pointer } = f
    const { inks, places } = this
    const both = scene === 'choose' && !pick
    const works = !still && (scene === 'choose' || scene === 'done')
    if (works) this.born += dt * (both ? 2.5 : 5)
    const hold = scene === 'review' ? smooth(f.hold) : 1
    const snap = this.fresh || still
    this.fresh = false
    const settle = snap ? 1 : Math.min(1, dt * 7)
    // Bitcoin's price, as a drawing: it wanders, and it means nothing.
    const wind = ((Math.sin(t * 0.63) + 0.6 * Math.sin(t * 1.49 + 1.3) + 0.35 * Math.sin(t * 2.59 + 0.4)) / 1.7) * 0.7
    const wave = (t - this.doneAt) * 1.15
    const batch = new Map<number, number[]>()

    for (let i = 0; i < GRAINS; i++) {
      const g = this.all[i]!
      let x: number, y: number, cos: number, sin: number, size: number
      let tone: Rgb
      let z = 1
      let jump = false
      if (scene === 'intro') {
        // A wide ring that runs off the stage, turning slowly around the words.
        const e = places.words
        if (!e) continue
        const k = Math.sqrt((i + 0.5) / GRAINS)
        const a = i * TURN + t * 0.035
        const wobble = 1 + 0.025 * Math.sin(a * 3 + t * 0.5)
        cos = Math.cos(a)
        sin = Math.sin(a)
        x = e.x + cos * (e.rx + k * Math.max(40, stage.w * 0.55 - e.rx * 0.8)) * wobble
        y = e.y + sin * (e.ry + k * Math.max(40, stage.h * 0.57 - e.ry * 0.6)) * wobble
        tone = i % 10 < 3 ? inks.bitcoin : i % 10 < 8 ? inks.vault : inks.pools
        z = g.big
        size = e.q
      } else {
        const of = both ? (i < HALF ? 'vault' : 'mix') : (pick ?? 'mix')
        const d = both ? places[of] : places.one
        if (!d) continue
        const j = both && i >= HALF ? i - HALF : i
        const lent = Math.round(d.n * LENT[of])
        size = d.step * 0.92
        let r: number, a: number
        let rank = j // its place, counting from the middle
        if (j < lent) {
          // Each one moves out as newer ones are born; the oldest is born again.
          const lap = Math.floor((j + this.born) / lent)
          const k = j - lap * lent
          rank = k + this.born
          jump = lap !== g.lap && scene !== 'review' && Math.abs(lap - g.lap) === 1 && rank < 3
          g.lap = lap
          r = radiusOf(d, rank)
          a = k * TURN
          z = clamp(rank / 5, 0.25, 1) * (works ? clamp((lent - rank) / 14, 0.2, 1) : 1)
          tone = inks.vault
        } else {
          // Bitcoin's ring opens and closes, and not evenly. It stays calm where its figure is written.
          a = j * TURN
          const out = (j - lent) / (d.n - lent)
          const calm = Math.exp(-((Math.atan2(Math.sin(a + 0.75), Math.cos(a + 0.75)) / 0.28) ** 2))
          const gust = still ? 0 : (1 - calm) * (Math.sin(a * 3 + t * 0.7) * 0.5 + Math.sin(a * 5 - t * 1.1 + 2) * 0.32 + wind) * (works ? 1 : 0.25)
          const gap = still && scene === 'review' ? 0 : 0.05 + 0.07 * (gust - 0.6 * calm) * (0.25 + out)
          r = radiusOf(d, j) + d.R * gap
          tone = inks.bitcoin
        }
        if (scene === 'done' && !still) r += d.R * 0.09 * Math.exp(-(((r / d.R - wave) / 0.16) ** 2))
        // The one that is not under the pointer steps back.
        if (both && hover && hover !== of) tone = inks.idle
        cos = Math.cos(a)
        sin = Math.sin(a)
        x = d.x + cos * r
        y = d.y + sin * r
        if (scene === 'review' && hold < 1) {
          // Now: the same grains, loose, in the colours of where they are today. Holding gathers them. With less motion they
          // are together from the start, today's vault in the middle, and only their colour changes.
          const now = inks[this.today[still ? Math.min(GRAINS - 1, Math.floor(rank)) : i] ?? 'idle']
          const k = smooth(clamp(hold * 1.5 - 0.5 * g.late))
          if (!still) {
            const wide = clamp((d.w / 2 - 10) / d.R, 0.9, 1.55)
            x = lerp(d.x + Math.cos(g.a + t * 0.05) * d.R * (0.06 + 0.98 * g.r) * wide, x, k)
            y = lerp(d.y + Math.sin(g.a + t * 0.05) * d.R * (0.06 + 1.02 * g.r), y, k)
          }
          tone = [lerp(now[0], tone[0], k), lerp(now[1], tone[1], k), lerp(now[2], tone[2], k)]
        }
      }

      if (snap || jump) {
        g.x = x
        g.y = y
        g.vx = g.vy = 0
      } else {
        let ax = (x - g.x) * g.pull - g.vx * 11
        let ay = (y - g.y) * g.pull - g.vy * 11
        if (pointer.on) {
          const dx = g.x - pointer.x
          const dy = g.y - pointer.y
          const near = Math.hypot(dx, dy) + 0.01
          if (near < 60) {
            const push = ((1 - near / 60) * 2600) / near
            ax += dx * push
            ay += dy * push
          }
        }
        g.vx += ax * dt
        g.vy += ay * dt
        g.x += g.vx * dt
        g.y += g.vy * dt
      }
      g.red += (tone[0] - g.red) * settle
      g.green += (tone[1] - g.green) * settle
      g.blue += (tone[2] - g.blue) * settle
      g.z += (z - g.z) * settle

      // One path per colour: once the colours settle, a thousand grains are two fills.
      const q = size * g.z
      const at = g.y - f.scroll
      if (q <= 0 || g.x < -12 || g.x > stage.w + 12 || at < -12 || at > stage.h + 12) continue
      const key = ((g.red >> 2) << 12) | ((g.green >> 2) << 6) | (g.blue >> 2)
      let path = batch.get(key)
      if (!path) batch.set(key, (path = []))
      path.push(g.x, g.y, cos * q * 0.94, sin * q * 0.94)
    }

    for (const [key, v] of batch) {
      const of = (n: number) => ((key >> n) & 63) * 4 + 2
      c.fillStyle = `rgb(${of(12)},${of(6)},${of(0)})`
      c.beginPath()
      // Two curves make a grain, and cost a tenth of an ellipse.
      for (let k = 0; k < v.length; k += 4) {
        const [x, y, ax, ay] = [v[k]!, v[k + 1]!, v[k + 2]!, v[k + 3]!]
        const [bx, by] = [-ay * 0.85, ax * 0.85]
        c.moveTo(x - ax, y - ay)
        c.bezierCurveTo(x - ax + bx, y - ay + by, x + ax + bx, y + ay + by, x + ax, y + ay)
        c.bezierCurveTo(x + ax - bx, y + ay - by, x - ax - bx, y - ay - by, x - ax, y - ay)
      }
      c.fill()
    }
  }
}
