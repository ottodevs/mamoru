import { describe, expect, test } from 'bun:test'
import { dashboardV23, dashboardV23TwoVaults, v23PlanOps, V23_POOLS, V23_SAVINGS_USD, V23_TWO_VAULT_POOLS } from '../../src/web/fixtures/money.ts'
import { activePlan } from '../../src/web/lib/plan.ts'
import { wholeMoney } from '../../src/web/lib/money.ts'
import { PositionSheet, positionFacts, venueLine } from '../../src/web/components/position-sheet.tsx'
import { IdleNote, positionDescription, rowApr, Working } from '../../src/web/routes/home.tsx'
import type { ApyView, PoolsResponse } from '@mamoru/domain'
import { render } from './render.ts'

// otto/mamoru#469: Working capital v2, prototype v23 (30 Nov), on the prototype's own account; #486: mockup v32.

const NOW = Date.parse('2026-11-29T13:50:00.000Z')
const v23 = () => {
  const f = dashboardV23(NOW)
  const { f: w, s } = wholeMoney(f)
  return { f, w, s }
}
const rowsOf = (html: string) => html.split('data-testid="position"').slice(1)

describe('Working capital v2 (v23)', () => {
  test('columns POSITION · AMOUNT · SHARE · APR 30D/24H switch · EARNED; no Current rate, Monthly rate, Your mix or position count', () => {
    const { w, s } = v23()
    const { text, html } = render(<Working f={w} s={s} pools={V23_POOLS} savingsUsd={V23_SAVINGS_USD} />)
    // otto/mamoru#517 (1): the head says 30D · 24H, no "APR".
    expect(text).toContain('Position Amount · 30D · 24H Share 30D · 24H Earned')
    expect(html).toContain('aria-pressed="true">30D</button>')
    expect(html).toContain('aria-pressed="false">24H</button>')
    for (const gone of ['Current rate', 'Monthly rate', 'Your mix', 'positions', 'target ']) expect(text).not.toContain(gone)
  })
  test('each row: bucket, plain description and the venue line, a chevron, opens its sheet; largest first; "USDC vault"', () => {
    const { w, s } = v23()
    const { html } = render(<Working f={w} s={s} pools={V23_POOLS} savingsUsd={V23_SAVINGS_USD} />)
    const rows = rowsOf(html).map((r) => r.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' '))
    expect(rows[0]).toContain('About USDC vault Stable USDC vault Morpho · Base')
    expect(rows[1]).toContain('Balanced WETH / USDC pool Uniswap v3 · 0.30% · Base')
    expect(rows[2]).toContain('Growth WMON / USDC pool Uniswap v3 · 0.30% · Monad')
    for (const r of rows) expect(r).toContain('›')
    expect(html.match(/data-testid="position-open"/g)?.length).toBe(3)
    expect(html).not.toContain('Gauntlet USDC Prime')
    expect(html).not.toContain('class="wc-link"')
    expect(positionDescription(w.positions[0]!)).toBe('USDC vault')
  })
  test('amount, token split USDC first, savings as a pill in the vault row, own APR and Earned', () => {
    const { w, s } = v23()
    const { html } = render(<Working f={w} s={s} pools={V23_POOLS} savingsUsd={V23_SAVINGS_USD} />)
    const [vault, weth, wmon] = rowsOf(html).map((r) => r.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' '))
    expect(vault).toContain('510.20')
    expect(vault).toContain('+6.38 USDC savings')
    expect(vault).toMatch(/APR · 30d 5\.6%.*Earned \+4\.12/)
    expect(weth).toContain('182.40 USDC · 0.0571 WETH')
    expect(weth).not.toContain('savings')
    expect(weth).toMatch(/APR · 30d 21\.4%.*Earned \+17\.90/)
    expect(wmon).toContain('96.10 USDC · 1,529 WMON')
    // Mobile: the APR under the amount.
    expect(vault).toContain('5.6% APR')
  })
  test('two Stable vaults (Morpho + Aave, policy v7): two distinct rows, the account savings once on the largest (beta 5 Dec)', () => {
    const { f: w, s } = wholeMoney(dashboardV23TwoVaults(NOW))
    const { html } = render(<Working f={w} s={s} pools={[...V23_POOLS, ...V23_TWO_VAULT_POOLS]} savingsUsd={V23_SAVINGS_USD} />)
    const rows = rowsOf(html).map((r) => r.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' '))
    expect(rows.length).toBe(4)
    const morpho = rows.find((r) => r.includes('Morpho · Base'))!
    const aave = rows.find((r) => r.includes('Aave · Base'))!
    expect(morpho).toContain('510.20')
    expect(morpho).toContain('+6.38 USDC savings')
    expect(aave).toContain('2.15')
    expect(aave).not.toContain('savings')
    expect(html.match(/data-testid="position-savings"/g)?.length).toBe(1)
    // The Working capital total counts each vault once: 510.20 + 2.15 + the pools, no savings added on top.
    expect(s.working).toBe(wholeMoney(dashboardV23(NOW)).s.working + 2_150_000n)
  })
  test('the status line and the money moving between networks are inside the panel, the moving one as a note', () => {
    const { f, w, s } = v23()
    const { html, text } = render(<Working f={w} s={s} pools={V23_POOLS} transfers={f.money!.inFlight} />)
    expect(html).toContain('data-testid="progress"')
    // otto/mamoru#655: one reason, the largest (the 30.00 on its way); the 2.40 idle stays under Positions. otto/mamoru#692: the note right under the
    // line names the 30.00, so the line does not.
    expect(text).toMatch(/Your money is working\. Next check at \d\d:\d\d\./)
    expect(render(<Working f={w} s={s} pools={V23_POOLS} />).text).toMatch(/Your money is working\. 30\.00 USDC waits to move to your other network\. Next check at \d\d:\d\d\./)
    // The 2.40 idle is what stays under Positions: named there with its own words, not on the line.
    expect(text).toContain('Idle 2.40 USDC waits for the next move.')
    expect(text.match(/Your money is working\..*?Next check at \d\d:\d\d\./)![0]).not.toContain('2.40')
    expect(html).toContain('class="progress-dot"')
    const note = html.slice(html.indexOf('data-testid="wc-note"'))
    expect(note).toContain('class="wc-note-k">Moving<')
    expect(note).toContain('30.00 USDC moving from Base to Monad')
    expect(html.indexOf('data-testid="wc-note"')).toBeLessThan(html.indexOf('data-testid="position"'))
  })
  test('a pool with no measure says n/a and why', () => {
    const { w, s } = v23()
    const { text } = render(<Working f={w} s={s} pools={V23_POOLS.slice(0, 2)} />)
    expect(text).toContain('Not measured yet on this network.')
  })
  test('otto/mamoru#510: Working capital is the Positions tab, always open: no HIDE / SHOW toggle', () => {
    const { w, s } = v23()
    const { html } = render(<Working f={w} s={s} />)
    expect(html).toContain('data-open="true"')
    expect(html).not.toContain('panel-toggle')
    expect(html).not.toContain('aria-expanded')
  })
  test('otto/mamoru#510: idle under the table in two lines, the fact then the gas-reserve explanation', () => {
    const { w, s } = v23()
    const { html } = render(<Working f={w} s={s} monad />)
    expect(html).toMatch(/<p class="wc-idle-l1">Idle <span class="fig">2\.40<\/span> USDC waits for the next move\.<\/p><p class="wc-idle-l2" data-testid="gas-reserve">Gas reserve, apart from your money: (?:[\d.]+ ETH on Base · )?2 MON on Monad\. Mamoru refills it\.<\/p>/)
    expect(render(<Working f={{ ...w, active: false }} s={s} />).html).not.toContain('wc-idle-l2')
  })
  test('the APR column: 30D is the owner\'s own (or the pool\'s in the first 30 days), 24H the pool\'s last day', () => {
    const earn = { pool: 'p', earnedUsd: 1, aprPct: 21.4 }
    expect(rowApr('30d', earn, 40, 24, true)).toBe(21.4)
    expect(rowApr('30d', { ...earn, aprPct: null }, 40, 24, true)).toBe(40)
    expect(rowApr('30d', undefined, 40, 24, true)).toBeNull()
    expect(rowApr('24h', earn, 40, 24, true)).toBe(24)
    expect(rowApr('24h', undefined, null, null, true)).toBeNull()
  })
  test('the plan (8.2) sits under the status line, before the notes and the rows', () => {
    const { f, w, s } = v23()
    const plan = activePlan(v23PlanOps('running', NOW), undefined, NOW)
    const { html } = render(<Working f={w} s={s} transfers={f.money!.inFlight} plan={plan} />)
    const at = html.indexOf('data-testid="action-plan"')
    expect(at).toBeGreaterThan(html.indexOf('data-testid="progress"'))
    expect(at).toBeLessThan(html.indexOf('data-testid="wc-note"'))
  })
})

describe('Idle note (otto/mamoru#486)', () => {
  test('under the rows: the idle sum and, on an account with Monad, the 2 MON gas reserve; no Idle capital section', () => {
    const { w, s } = v23()
    const { text, html } = render(<Working f={w} s={s} monad />)
    expect(text).toContain('Idle 2.40 USDC waits for the next move. Gas reserve, apart from your money: ')
    expect(html.indexOf('data-testid="idle-note"')).toBeGreaterThan(html.lastIndexOf('data-testid="position"'))
    expect(text).not.toContain('Idle capital')
    expect(render(<IdleNote s={s} />).text).toBe('Idle 2.40 USDC waits for the next move.')
    // otto/mamoru#549: the gas reserve stays in view with nothing idle; with no reserve at all, nothing.
    expect(render(<IdleNote s={{ ...s, idle: 0n, idleTokens: [] }} monad gasWei="0" />).text).toBe('Gas reserve, apart from your money: 0 ETH on Base · 2 MON on Monad. Mamoru refills it.')
    expect(render(<IdleNote s={{ ...s, idle: 0n, idleTokens: [] }} monad />).html).toBe('')
    expect(render(<IdleNote s={{ ...s, idle: 0n, idleTokens: [] }} gasWei="312000000000000" />).text).toBe('Gas reserve, apart from your money: 0.000312 ETH on Base. Mamoru refills it.')
    expect(render(<IdleNote s={{ ...s, idle: 0n, idleTokens: [] }} />).html).toBe('')
    // A running account whose reserve ran out still shows it, at 0.
    expect(render(<IdleNote s={{ ...s, idle: 0n, idleTokens: [] }} gasWei="0" />).text).toBe('Gas reserve, apart from your money: 0 ETH on Base. Mamoru refills it.')
  })
})

describe('the pool sheet (otto/mamoru#486)', () => {
  const NOW_ISO = new Date(NOW).toISOString()
  const apy: ApyView = { pool: 'plan', currentPct: 20, currentWindow: '24h', currentSource: 's', monthlyPct: 22, monthlySource: 's', asOf: NOW_ISO, byPool: [
    { pool: 'pool:WETH/USDC/3000', weight: 1000, currentPct: 24, monthlyPct: 21.4 },
    { pool: 'vault:gtUSDCp', weight: 0, currentPct: 5.1, monthlyPct: 5.6 },
  ] }
  const tvl = (name: string, value: string) => ({ pool: { name }, balances: { value: { value } } }) as unknown as PoolsResponse['pools'][number]
  const pools = { chainId: 8453, pools: [tvl('pool:WETH/USDC/3000', '38900000000000')], syncedAt: NOW_ISO } as PoolsResponse
  const base = { bucket: 'Balanced', chain: { chainId: 8453, name: 'Base', explorer: { host: 'basescan.org', name: 'Basescan' }, usdc: '0x', native: 'ETH' }, chainName: 'Base', known: true, address: '0x1', sharePct: 33.4, savingsUsd: 0 }
  test('a pool: venue and fee, chain, range and price now, pool APR 30d / 24h, TVL, earned', () => {
    const { w } = v23()
    const p = w.positions.find((x) => x.pool === 'pool:WETH/USDC/3000')!
    const facts = positionFacts({ ...base, p, desc: 'WETH / USDC pool', earn: { pool: p.pool, earnedUsd: 17.9, aprPct: 21.4 } }, apy, pools)
    expect(facts.map((f) => f[0])).toEqual(['Venue', 'Chain', 'Range', 'Price now', 'Pool APR · 30d', 'Pool APR · 24h', 'Pool TVL', 'Earned for you'])
    expect(Object.fromEntries(facts)).toMatchObject({ Venue: 'Uniswap v3 · fee 0.30%', Chain: 'Base', 'Price now': '2,520 · in range', 'Pool APR · 30d': '21.4%', 'Pool APR · 24h': '24.0%', 'Pool TVL': '38.9M', 'Earned for you': '+17.90 USDC' })
    expect(venueLine(p, 'Base')).toBe('Uniswap v3 · 0.30% · Base')
  })
  test('what is not read is left out, never 0: no ticks, no TVL row, a 1 h source, a pool on another chain', () => {
    const { w } = v23()
    const p = { ...w.positions.find((x) => x.pool === 'pool:WETH/USDC/3000')!, range: undefined, chainId: 143 }
    const facts = Object.fromEntries(positionFacts({ ...base, p, desc: 'x', earn: null }, { ...apy, currentWindow: '1h' }, pools))
    expect(Object.keys(facts)).toEqual(['Venue', 'Chain', 'Pool APR · 30d'])
  })
  test('a vault: its label as venue, APY 30d / 24h, share, earned and savings inside; no size (not read)', () => {
    const { w } = v23()
    const p = w.positions.find((x) => x.vault)!
    const facts = positionFacts({ ...base, bucket: 'Stable', p, desc: 'USDC vault', sharePct: 51.1, earn: { pool: p.pool, earnedUsd: 4.12, aprPct: 5.6 }, savingsUsd: 6.38 }, apy, pools)
    expect(facts).toEqual([
      ['Venue', 'Morpho · Gauntlet USDC Prime'],
      ['Chain', 'Base'],
      ['Vault APY · 30d', '5.6%'],
      ['Vault APY · 24h', '5.1%'],
      ['Your share of the account', '51%'],
      ['Earned for you', '+4.12 USDC'],
      ['Savings inside', '6.38 USDC'],
    ])
  })
  test('the sheet links the explorer only on a chain this app knows', () => {
    const { w } = v23()
    const p = w.positions.find((x) => x.pool === 'pool:WETH/USDC/3000')!
    const info = { ...base, p, desc: 'WETH / USDC pool', earn: null }
    expect(render(<PositionSheet info={info} onClose={() => {}} />).html).toContain('href="https://basescan.org/address/0x1"')
    expect(render(<PositionSheet info={{ ...info, known: false }} onClose={() => {}} />).html).not.toContain('href=')
  })
})
