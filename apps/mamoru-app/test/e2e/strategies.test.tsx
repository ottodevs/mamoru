import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { StrategiesNotice, StrategyRow } from '../../src/web/components/strategies-notice.tsx'
import { STONES, Strategies, type StrategiesProps } from '../../src/web/components/strategies.tsx'
import { strategyNow, strategyVault } from '../../src/web/lab/strategies-dev.tsx'
import { MIX_OF, mixLine, mixParts, reviewNote, STRATEGIES, strategiesCopy, type Mix } from '../../src/web/lib/strategies.ts'
import { render } from './render.ts'

// otto/mamoru#617, spec 019 ST-11 to ST-13: what each scene says and offers. strategies.pw.ts walks them in a browser.
const props: StrategiesProps = { onClose: () => {}, onKeep: () => {}, now: strategyNow, vault: strategyVault, cost: { state: 'ready', usdc: '1.84' }, check: { state: 'ready' }, onRetry: () => {}, onApprove: async () => ({ ok: true }) }
const at = (over: Partial<StrategiesProps>) => render(<Strategies open {...props} {...over} />)

describe('the scenes', () => {
  test('introduction: what it is, one way in, one way out', () => {
    expect(at({}).text).toBe('Introducing Mamoru Strategies Pick one and relax. Meet the first two Not now')
  })
  test('choice: nothing is picked beforehand, and it cannot go on until something is', () => {
    const { html, text } = at({ initial: { scene: 'choose' } })
    expect(html.match(/type="radio"/g)).toHaveLength(2)
    expect(html).not.toContain('checked')
    expect(html).toMatch(/<button type="submit"[^>]*disabled=""[^>]*>Continue</)
    for (const words of ['100% vault', '70 / 30', 'More on the way', 'Keep my pools']) expect(text).toContain(words)
  })
  test('choice: with no pools there is nothing to keep', () => {
    expect(at({ initial: { scene: 'choose' }, onKeep: undefined }).text).not.toContain('Keep my pools')
  })
  test('choice made: the facts of the one picked, and only of that one, are read with it', () => {
    const { html } = at({ initial: { scene: 'choose', pick: 'mix' } })
    expect(html.match(/checked=""/g)).toHaveLength(1)
    const [vault, mix] = [...html.matchAll(/<div class="sg-sheet"(?: id="([^"]+)")? aria-hidden="(\w+)">/g)]
    expect([vault![1], vault![2], mix![2]]).toEqual([undefined, 'true', 'false'])
    expect(html).toContain(`aria-describedby="${mix![1]}"`)
  })
  test('choice: the vault and its rate are the ones given, and a rate not read is left out', () => {
    const read = at({ initial: { scene: 'choose', pick: 'vault' }, vault: { label: 'Somewhere · Another Vault', ratePct: 3.25 } }).text
    for (const words of ['Somewhere · Another Vault Base', 'Rate, 30 days 3.3%', 'Lock-up None', '70% · Another Vault · 3.3%', '30% · cbBTC, held']) expect(read).toContain(words)
    const unread = at({ initial: { scene: 'choose', pick: 'vault' }, vault: { label: 'Somewhere · Another Vault', ratePct: null } }).text
    expect(unread).not.toContain('Rate')
    expect(unread).toContain('70% · Another Vault 30% · cbBTC, held')
  })
  test('review: the mix now and after, the cost, what can go wrong and one approval', () => {
    const { text } = at({ initial: { scene: 'review', pick: 'mix' } })
    expect(text).toContain('Now 50% vault, 50% pools After 70% vault, 30% bitcoin Swaps and fees ≈ 1.84 USDC Change later In Positions Your pools close for good. Bitcoin can rise or fall, and its price moves the mix.')
    expect(text.match(/Hold to approve with your passkey/g)).toHaveLength(1)
  })
  test('review: without a cost the approval waits; one that failed can be asked for again', () => {
    for (const state of ['loading', 'unavailable'] as const) {
      const { html, text } = at({ initial: { scene: 'review', pick: 'vault' }, cost: { state } })
      expect(html).toMatch(/<button type="button"[^>]*aria-disabled="true"[^>]*data-testid="strategies-approve"/)
      expect(text.includes('Try again')).toBe(state === 'unavailable')
    }
  })
  test('review: the approval waits until the Worker says that the account may choose', () => {
    const { html, text } = at({ initial: { scene: 'review', pick: 'vault' }, check: { state: 'loading' } })
    expect(html).toMatch(/<button type="button"[^>]*aria-disabled="true"[^>]*data-testid="strategies-approve"/)
    expect(text).not.toContain('What you approve')
    const no = at({ initial: { scene: 'review', pick: 'vault' }, check: { state: 'refused', message: 'USDC is on its way between your networks.' } })
    expect(no.html).not.toContain('strategies-approve')
    expect(no.html).toMatch(/<p class="sg-error" role="alert" tabindex="-1">USDC is on its way between your networks\.<\/p><button type="button" class="sign-btn"[^>]*>Try again</)
  })
  test('review: a transaction says what it does, and what it ends before anything else', () => {
    const check = { state: 'ready', terms: ['It opens no position in any pool', 'It closes your 1 open position'] } as const
    const { text } = at({ initial: { scene: 'review', pick: 'mix' }, check })
    expect(text).toContain('What you approve It opens no position in any pool. It closes your 1 open position. Hold to approve')
    const paused = at({ initial: { scene: 'review', pick: 'mix' }, check: { ...check, warning: 'A guardian key has paused Mamoru' } }).text
    expect(paused).toContain('A guardian key has paused Mamoru. What you approve')
  })
  test('review: after an approval nobody could answer for, it is read again before another', () => {
    const { html, text } = at({ initial: { scene: 'review', pick: 'vault' }, check: { state: 'refused', message: strategiesCopy.unsure, unsure: true } })
    expect(html).not.toContain('strategies-approve')
    expect(text).toContain('Mamoru did not answer. Your choice may have gone through. Check again')
  })
  test('choice: the strategy in force is no change to go on with', () => {
    const { html } = at({ initial: { scene: 'choose', pick: 'vault' }, current: 'vault' })
    expect(html).toMatch(/<button type="submit"[^>]*disabled=""[^>]*>Your strategy now</)
    expect(at({ initial: { scene: 'choose', pick: 'mix' }, next: 'mix' }).html).toMatch(/<button type="submit"[^>]*disabled=""[^>]*>Waiting to confirm</)
    expect(at({ initial: { scene: 'choose', pick: 'mix' }, current: 'vault' }).html).toMatch(/<button type="submit" class="sign-btn" data-testid="strategies-continue">Continue</)
  })
  test('it goes back to where it was opened', () => {
    expect(at({ initial: { scene: 'done', pick: 'mix' } }).text).toContain('Back to Portfolio')
    expect(at({ initial: { scene: 'done', pick: 'mix' }, from: 'positions' }).text).toContain('Back to Positions')
  })
  test('closed, it draws nothing', () => {
    expect(render(<Strategies open={false} {...props} />).text).toBe('')
  })
})

describe('the words', () => {
  const none: Mix = { vault: 0, pools: 0, bitcoin: 0, idle: 0 }
  test('the review says that pools close for good only to an account that has them', () => {
    expect(reviewNote('vault', strategyNow)).toBe('Your pools close for good. The vault lends your USDC. If borrowers do not repay, you can lose part of it.')
    expect(reviewNote('vault', MIX_OF.mix)).toBe('The vault lends your USDC. If borrowers do not repay, you can lose part of it.')
  })
  test('a mix in whole percents always adds up to 100', () => {
    expect(mixLine({ vault: 3333, pools: 3333, bitcoin: 3334, idle: 0 })).toBe('33% vault, 33% pools, 34% bitcoin')
    expect(mixLine({ vault: 4960, pools: 2480, bitcoin: 0, idle: 2560 })).toBe('50% vault, 25% pools, 25% idle')
    // Shares that do not add up to the whole are read as parts of what is there.
    expect(mixLine({ vault: 5000, pools: 0, bitcoin: 0, idle: 0 })).toBe('100% vault')
    expect(mixParts(none)).toEqual([])
    for (let i = 0; i < 200; i++) {
      const mix: Mix = { vault: (i * 379) % 997, pools: (i * 211) % 613, bitcoin: (i * 97) % 401, idle: 1 + ((i * 53) % 101) }
      expect(mixParts(mix).reduce((sum, p) => sum + p.pct, 0)).toBe(100)
    }
  })
  test('ST-12: no strategy is temporary, dated, safe or without risk', () => {
    const all = (v: unknown): string => (typeof v === 'string' ? v : v && typeof v === 'object' ? Object.values(v).map(all).join(' ') : '')
    // "Safe" the account, in the line that is signed word for word.
    const words = `${all(strategiesCopy).replace(strategiesCopy.review.pauseEnds, '')} ${strategiesCopy.sheet.lent(strategyVault)} ${STRATEGIES.map((s) => reviewNote(s, strategyNow)).join(' ')}`
    expect(words).not.toMatch(/\b(safe|risk[- ]free|guarantee\w*|temporar\w*|provisional|for now|soon|20\d\d|january|q[1-4])\b/i)
    expect(words).not.toMatch(/—|agent|rebalanc|harvest|APY|\bwe\b/i)
  })
})

describe('the notice', () => {
  test('in the signature band, and it asks for no signature', () => {
    const { html, text } = render(<StrategiesNotice onOpen={() => {}} />)
    expect(text).toBe('Mamoru Strategies Now you choose how your capital works. Take a look')
    expect(html).not.toContain('<rect')
  })
})

describe('the strategy on Positions (ST-14)', () => {
  test('its name, what is going on and the way to change it', () => {
    expect(render(<StrategyRow strategy={null} state="set" onChange={() => {}} />).text).toBe('Strategy Your pools Change')
    expect(render(<StrategyRow strategy="vault" state="moving" onChange={() => {}} />).text).toBe('Strategy 100% vault Mamoru is making the change Change')
    expect(render(<StrategyRow strategy={null} next="mix" state="signing" onChange={() => {}} />).text).toBe('Strategy 70 / 30 Waiting for your approval to confirm Change')
  })
  test('a choice that is not in force is not called pools', () => {
    expect(render(<StrategyRow strategy={null} state="set" lapsed onChange={() => {}} />).text).toBe('Strategy Not set Change')
  })
  test('who only looks at the account has nothing to press', () => {
    expect(render(<StrategyRow strategy="vault" state="set" />).html).not.toContain('<button')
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
