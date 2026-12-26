import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { STONES, Strategies, StrategiesNotice, type StrategiesProps } from '../../src/web/components/strategies.tsx'
import type { SplitRow } from '../../src/web/components/monad-consent.tsx'
import { strategyChanges } from '../../src/web/lab/strategies-dev.tsx'
import { reviewLine, strategiesCopy, type StrategyId } from '../../src/web/lib/strategies.ts'
import { render } from './render.ts'

// otto/mamoru#617, spec 019 ST-11 to ST-13: what each scene says and offers. strategies.pw.ts walks them in a browser.
const props: StrategiesProps = { onClose: () => {}, onKeep: () => {}, changes: strategyChanges, cost: { state: 'ready', usdc: '1.84' }, onRetryCost: () => {}, onApprove: async () => ({ ok: true }) }
const at = (over: Partial<StrategiesProps>) => render(<Strategies open {...props} {...over} />)

describe('the scenes', () => {
  test('introduction: what it is, one way in, one way out', () => {
    expect(at({}).text).toBe('Introducing Mamoru Strategies Now you choose how your money works. Meet the first two Not now')
  })
  test('choice: nothing is picked beforehand, and it cannot go on until something is', () => {
    const { html, text } = at({ initial: { scene: 'choose' } })
    expect(html.match(/type="radio"/g)).toHaveLength(2)
    expect(html).not.toContain('checked')
    expect(html).toMatch(/<button type="submit"[^>]*disabled=""[^>]*>Pick one</)
    for (const words of ['100% vault', '70 / 30', 'More on the way', 'Keep my pools']) expect(text).toContain(words)
  })
  test('choice: with no pools there is nothing to keep', () => {
    expect(at({ initial: { scene: 'choose' }, onKeep: undefined }).text).not.toContain('Keep my pools')
  })
  test('choice made: the button says which one', () => {
    const { html, text } = at({ initial: { scene: 'choose', pick: 'mix' } })
    expect(html.match(/checked=""/g)).toHaveLength(1)
    expect(text).toContain('Continue with 70 / 30')
  })
  test('review: what changes, the cost and one approval', () => {
    const { text } = at({ initial: { scene: 'review', pick: 'mix' } })
    expect(text).toContain('From then on, its price moves the mix.')
    expect(text).toContain('Swaps and network fees: 1.84 USDC')
    expect(text).toMatch(/cbBTC Held in your Safe — 30%/)
    expect(text.match(/Approve with passkey/g)).toHaveLength(1)
  })
  test('review: without a cost the approval waits; one that failed can be asked for again', () => {
    for (const state of ['loading', 'unavailable'] as const) {
      const { html, text } = at({ initial: { scene: 'review', pick: 'vault' }, cost: { state } })
      expect(html).toMatch(/<button type="button"[^>]*disabled=""[^>]*>Approve with passkey</)
      expect(text.includes('Try again')).toBe(state === 'unavailable')
    }
  })
  test('closed, it draws nothing', () => {
    expect(render(<Strategies open={false} {...props} />).text).toBe('')
  })
})

describe('the words', () => {
  const pools = (n: number): SplitRow[] => [{ pool: 'USDC lending', chain: 'Base', fromBps: 5000, toBps: 10_000 }, ...Array.from({ length: n }, (_, i) => ({ pool: `P${i}`, chain: 'Base', fromBps: 1000, toBps: 0 }))]
  test('the review names only the pools the account leaves', () => {
    expect(reviewLine('vault', pools(0))).toBe('Mamoru moves everything to the vault.')
    expect(reviewLine('vault', pools(1))).toBe('Mamoru closes your pool and moves everything to the vault.')
    expect(reviewLine('vault', pools(2))).toBe('Mamoru closes your two pools and moves everything to the vault.')
    expect(reviewLine('mix', pools(4))).toBe('Mamoru closes your pools and puts 30% in bitcoin. From then on, its price moves the mix.')
    // A pool at 0 before and after was not there to close.
    expect(reviewLine('vault', [...pools(1), { pool: 'gone', chain: 'Base', fromBps: 0, toBps: 0 }])).toContain('your pool and')
  })
  test('ST-12: no strategy is temporary, dated, safe or without risk', () => {
    const all = (v: unknown): string => (typeof v === 'string' ? v : typeof v === 'function' ? all(v('vault')) + all(v('mix')) : v && typeof v === 'object' ? Object.values(v).map(all).join(' ') : '')
    const words = `${all(strategiesCopy)} ${(['vault', 'mix'] as StrategyId[]).map((s) => reviewLine(s, pools(2))).join(' ')}`
    expect(words).not.toMatch(/\b(safe|risk[- ]free|guarantee\w*|temporar\w*|provisional|for now|soon|20\d\d|january|q[1-4])\b/i)
    expect(words).not.toMatch(/—|agent|rebalanc|harvest|APY/i)
  })
})

describe('the notice', () => {
  test('in the signature band, and it asks for no signature', () => {
    const { html, text } = render(<StrategiesNotice onOpen={() => {}} />)
    expect(text).toBe('Introducing strategies Now you choose how your money works. Two to begin with. Nothing moves until you say so. Take a look')
    expect(html).not.toContain('<rect')
  })
})

describe('70 / 30 as a picture', () => {
  /** The area inside a potrace path (relative curves), by the shoelace formula over points along it. */
  const area = (d: string): number => {
    const n = d.replace(/[Mz]/g, ' ').trim().split(/[\sc]+/).filter((x) => /\d/.test(x) && x !== 'l').map(Number)
    let [x, y] = [n[0]!, n[1]!]
    const pts: [number, number][] = [[x, y]]
    for (let i = 2; i + 5 < n.length; i += 6) {
      const [a, b, c, e, f, g] = n.slice(i, i + 6) as [number, number, number, number, number, number]
      for (let k = 1; k <= 24; k++) {
        const t = k / 24
        const u = 1 - t
        pts.push([x + 3 * u * u * t * a + 3 * u * t * t * c + t ** 3 * f, y + 3 * u * u * t * b + 3 * u * t * t * e + t ** 3 * g])
      }
      x += f
      y += g
    }
    return Math.abs(pts.reduce((s, [px, py], i) => s + px * pts[(i + 1) % pts.length]![1] - pts[(i + 1) % pts.length]![0] * py, 0)) / 2
  }
  test('the small stone covers 30 % of the ink', () => {
    const css = readFileSync(new URL('../../src/web/strategies.css', import.meta.url), 'utf8')
    const drawn = (shape: keyof typeof STONES): number => {
      const [, w, h] = new RegExp(`\\.sg-stone\\.is-${shape} \\{[^}]*?width: ([\\d.]+)px;\\s*height: ([\\d.]+)px`).exec(css)!.map(Number) as [number, number, number]
      const [, , bw, bh] = STONES[shape].box.split(' ').map(Number) as [number, number, number, number]
      return (area(STONES[shape].path) / 100) * Math.min(w / bw, h / bh) ** 2
    }
    expect(drawn('small') / (drawn('small') + drawn('large'))).toBeCloseTo(0.3, 2)
  })
})
