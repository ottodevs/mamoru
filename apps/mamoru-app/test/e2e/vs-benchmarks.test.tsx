import { describe, expect, test } from 'bun:test'
import { fixtureBenchmarks, vsIdleFixture } from '../../src/web/fixtures/client.ts'
import { BenchPicker, BreakdownCard, benchView, chartRows, periodView, TopRow } from '../../src/web/components/top-row.tsx'
import { render } from './render.ts'

// otto/mamoru#519: the vs. idle pill's benchmark picker (one line, the token word opens the list), behind the /ops flag vs_benchmarks (the API sends `benchmarks` only then).

const v = vsIdleFixture()
const benchmarks = fixtureBenchmarks(v)

describe('vs. benchmarks in the top row (#519)', () => {
  test('without benchmarks (flag off) the top row is today\'s: the label, no picker', () => {
    const { html } = render(<TopRow v={v} total="1,039.16" mamoruAprPct={null} />)
    expect(html).toContain('<p class="tr-lbl sm">vs. idle USDC</p>')
    expect(html).not.toContain('data-testid="vs-bench"')
  })

  test('with benchmarks: one line "vs. idle USDC" where only the token is a button (Ot, 7 Dec); no native select', () => {
    const { html, text } = render(<TopRow v={{ ...v, benchmarks }} total="1,039.16" mamoruAprPct={null} />)
    expect(html).not.toContain('<select')
    const line = html.match(/<p class="tr-lbl sm tr-bench"[^>]*>([\s\S]*?)<\/p>/)![1]!
    expect(line).toMatch(/^<span class="pre">vs\. idle<\/span> <span class="tr-bw">/)
    // The button holds only the token word, closed by default, and says what it opens.
    const btn = line.match(/<button[^>]*data-testid="vs-bench"[^>]*>/)![0]
    expect(btn).toContain('aria-haspopup="menu"')
    expect(btn).toContain('aria-expanded="false"')
    expect(btn).toContain('aria-label="Compare with: vs. idle USDC"')
    expect(line).not.toContain('vs-bench-menu')
    // The one token painted is the chosen one.
    expect(line).toContain('<span class="on" aria-hidden="true">USDC</span>')
    expect(text).toContain('vs. idle')
  })

  test('no layout shift: every token the API sent sits in the token box, only the chosen one visible', () => {
    const { html } = render(<BenchPicker value="ETH" options={['USDC', 'ETH', 'BTC', 'mix']} onPick={() => {}} />)
    const tok = html.match(/<button[^>]*class="tok"[^>]*>([\s\S]*?)<\/button>/)![1]!
    expect([...tok.matchAll(/<span( class="on")? aria-hidden="true">([^<]+)<\/span>/g)].map((m) => `${m[2]}${m[1] ? '*' : ''}`)).toEqual(['USDC', 'ETH*', 'BTC', 'mix'])
  })

  test('a choice the API no longer sends falls back to the first token, never an empty box', () => {
    const { html } = render(<BenchPicker value="mix" options={['USDC', 'ETH', 'BTC']} onPick={() => {}} />)
    expect(html).toContain('<span class="on" aria-hidden="true">USDC</span>')
    expect(html).toContain('data-value="USDC"')
  })

  test('vs. mix without full provenance: not listed (a benchmark with no figure is not offered)', () => {
    const { html } = render(<TopRow v={{ ...v, benchmarks: benchmarks.filter((b) => b.asset !== 'mix'), mixUnavailable: 'provenance' }} total="1,039.16" mamoruAprPct={null} />)
    expect(html).toContain('data-testid="vs-bench"')
    expect(html).not.toContain('>mix<')
    expect(html).not.toContain('mix-na')
  })

  test('the fixture\'s mix: a re-range funded by its own exit leaves the basket as it was (no step on day 20)', () => {
    const mix = benchmarks.find((b) => b.asset === 'mix')!
    expect(mix.series.length).toBe(v.series.length)
    // Between day 19 and 20 the basket only gains the 150 deposit (as USDC): its change is 150 plus the ETH price move.
    const d19 = mix.series[19]!.holdUsd
    const d20 = mix.series[20]!.holdUsd
    expect(Math.abs(d20 - d19 - 150)).toBeLessThan(10)
  })

  test('each period: the USDC net plus the difference is the benchmark net, to the cent; ALL is its last point', () => {
    for (const b of benchmarks) {
      for (const period of ['1W', '1M', 'ALL'] as const) {
        const p = periodView(v, period)!
        const bv = benchView(v, b, p, period)!
        expect(bv.usdc + bv.diff).toBe(bv.net)
        expect(bv.usdc).toBe(p.net)
        if (period === 'ALL') expect(bv.net).toBe(Math.round(b.series.at(-1)!.netUsd * 100))
        if (period === '1W') expect(bv.net).toBe(Math.round(b.series.at(-1)!.netUsd * 100) - Math.round(b.series.at(-8)!.netUsd * 100))
      }
    }
  })

  test('the breakdown for ETH: vs. idle USDC + USDC vs. ETH = vs. idle ETH; the chart line is the ETH hold', () => {
    const eth = benchmarks.find((b) => b.asset === 'ETH')!
    const bv = benchView(v, eth, periodView(v, 'ALL')!, 'ALL')!
    const { text } = render(<BreakdownCard p={bv} deposited={1020} bench="ETH" />)
    expect(text).toContain('vs. idle USDC')
    expect(text).toContain('USDC vs. ETH')
    expect(text).toContain('vs. idle ETH')
    expect(text).not.toContain('Price movement')
    const rows = chartRows(v, 'ALL', eth)!
    expect(rows.at(-1)!.dep).toBe(eth.series.at(-1)!.holdUsd)
  })
})
