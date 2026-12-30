import { describe, expect, test } from 'bun:test'
import { clearingFor, discIn, GRAINS, Grains, HALF, radiusOf, type Frame } from '../../src/web/lib/grains.ts'
import type { StrategyId } from '../../src/web/lib/strategies.ts'

// otto/mamoru#661, spec 019 ST-11: the drawing says 70 / 30 because the grains take 70 and 30 % of it.
const room = { x: 0, y: 0, w: 390, h: 300 }
const core = { w: 80, h: 46 }
const ring = { w: 62, h: 44 }
const area = (r: number, hole: number) => r * r - hole * hole

/** What a frame draws: the colour of each grain, and where. */
type Seen = { colour: string; r: number; x: number }
function drawn(over: Partial<Frame>, from = { vault: 5900, pools: 4100, bitcoin: 0, idle: 0 }): Seen[] {
  const seen: Seen[] = []
  let colour = ''
  let at: [number, number] = [0, 0]
  const c = {
    set fillStyle(v: string) {
      colour = v
    },
    beginPath() {},
    fill() {},
    moveTo: (x: number, y: number) => void (at = [x, y]),
    bezierCurveTo: (_a: number, _b: number, _c: number, _d: number, x: number, y: number) => {
      if (Math.hypot(x - at[0], y - at[1]) > 0) seen.push({ colour, x: (x + at[0]) / 2, r: Math.hypot((x + at[0]) / 2 - 195, (y + at[1]) / 2 - 150) })
      at = [x, y]
    },
  } as unknown as CanvasRenderingContext2D
  const g = new Grains()
  g.from(from)
  g.places = { words: null, one: discIn(room, core, over.pick === 'mix' ? ring : null, GRAINS), vault: discIn({ ...room, w: 195 }, core, ring, HALF), mix: discIn({ ...room, x: 195, w: 195 }, core, ring, HALF) }
  g.draw(c, { scene: 'choose', pick: null, hover: null, still: true, hold: 0, t: 0, dt: 0, stage: { w: 390, h: 300 }, scroll: 0, pointer: { x: 0, y: 0, on: false }, ...over })
  // Each grain is two curves, there and back.
  return seen.filter((_, i) => i % 2 === 0)
}
/** The grains of each colour, the most of them first. */
const byColour = (of: Seen[]): Seen[][] => [...new Set(of.map((g) => g.colour))].map((c) => of.filter((g) => g.colour === c)).sort((a, b) => b.length - a.length)
const count = (of: Seen[]) => byColour(of).map((g) => g.length)

describe('the shares are areas', () => {
  test.each([core, { w: 20, h: 10 }, { w: 180, h: 90 }])('whatever the figure in the middle takes (%o)', (figure) => {
    const d = discIn(room, figure, ring, GRAINS)
    // From the edge of the hole to the middle of two grains, 700 and the last.
    const share = area(radiusOf(d, 699.5), d.hole) / area(radiusOf(d, 999.5), d.hole)
    expect(share).toBeCloseTo(0.7, 10)
  })
  test('a disc and the figure of its ring stay in their room', () => {
    for (const [w, h] of [[288, 150], [390, 300], [560, 640], [250, 150]] as const) {
      const d = discIn({ x: 0, y: 0, w, h }, core, ring, GRAINS)
      expect(d.R * 0.76 + ring.w).toBeLessThanOrEqual(w / 2 + 0.001)
      expect(d.R * 0.72 + ring.h).toBeLessThanOrEqual(h / 2 + 0.001)
      expect(d.hole).toBeLessThan(d.R)
    }
  })
  test('the words of the introduction keep the grains out', () => {
    const e = clearingFor({ x: 60, y: 300, w: 270, h: 200 }, { w: 260, h: 70 }, { w: 390, h: 844 })
    expect((130 / e.rx) ** 2 + (100 / e.ry) ** 2).toBeLessThanOrEqual(1.0001)
  })
})

describe('a thousand grains, always', () => {
  test('one strategy: all of one colour, or 700 and 300 with bitcoin outside', () => {
    expect(count(drawn({ pick: 'vault' }))).toEqual([1000])
    const mix = drawn({ pick: 'mix' })
    expect(count(mix)).toEqual([700, 300])
    const [vault, bitcoin] = byColour(mix)
    expect(Math.max(...vault!.map((g) => g.r))).toBeLessThan(Math.min(...bitcoin!.map((g) => g.r)))
  })
  test('before a choice: half of them for each one', () => {
    const both = drawn({ pick: null })
    expect(count(both)).toEqual([850, 150])
    expect(both.filter((g) => g.x < 195)).toHaveLength(500)
  })
  test('the review starts from where the capital is today, and the hold ends on the strategy', () => {
    const at = (hold: number, still: boolean, pick: StrategyId = 'mix') => count(drawn({ scene: 'review', pick, hold, still }))
    expect(at(0, true)).toEqual([590, 410])
    expect(at(0, false)).toEqual([590, 410])
    expect(at(1, true)).toEqual([700, 300])
    expect(at(1, false, 'vault')).toEqual([1000])
  })
  test('an account with nothing read yet still draws', () => {
    expect(count(drawn({ scene: 'review', pick: 'mix' }, { vault: 0, pools: 0, bitcoin: 0, idle: 0 }))).toEqual([1000])
  })
})
