import { describe, expect, test } from 'bun:test'
import type { ApyView, FundingView } from '@mamoru/domain'
import { dashboardHeld } from '../../src/web/fixtures/money.ts'
import { holdings, split, wholeMoney } from '../../src/web/lib/money.ts'
import { poolTargets } from '../../src/web/lib/policies.ts'
import { DAY_S, workedRate } from '../../src/web/lib/rates.ts'
import { engineLine, engineStatus, HeldSale, IdleNote, Indicators, Working } from '../../src/web/routes/home.tsx'
import { fixtureStats } from '../../src/web/fixtures/stats.ts'
import { StatsBody } from '../../src/web/routes/stats.tsx'
import { render } from './render.ts'

// otto/mamoru#618 (spec 020 HB-20 to HB-23, H-15): the screens of an account on `70 / 30`.

const NOW = Date.parse('2026-12-27T10:00:00.000Z')
const APY: ApyView = { pool: 'x', asOf: '2026-12-27T09:00:00.000Z', currentPct: 0, currentWindow: '24h', currentSource: 's', monthlyPct: 0, monthlySource: 's', byPool: [{ pool: 'vault:gtUSDCp', weight: 1, currentPct: 5, monthlyPct: 5 }] }
const withWait = (w: NonNullable<NonNullable<FundingView['engine']>['waiting']>[number], f = dashboardHeld(NOW)): FundingView => ({ ...f, engine: { ...f.engine!, waiting: [w] } })

describe('the money of the account', () => {
  test('bitcoin held on purpose is neither idle nor working, and the total has it once', () => {
    for (const s of [split(dashboardHeld(NOW), null), wholeMoney(dashboardHeld(NOW)).s]) {
      expect([s.working, s.held, s.idle, s.total]).toEqual([7_000_000_000n, 3_000_000_000n, 12_400_000n, 10_012_400_000n])
      expect(s.idleTokens.map((t) => t.token)).toEqual(['USDC'])
      expect(s.heldTokens.map((t) => t.token)).toEqual(['cbBTC'])
      // Its value is the operator's: no price of the app is missing.
      expect(s.priced).toBe(true)
    }
    expect(holdings(dashboardHeld(NOW))!.map((h) => h.token)).toEqual(['USDC', 'cbBTC'])
  })
  test('the same token held and left idle on another chain are not added up', () => {
    const f = dashboardHeld(NOW)
    const other = { ...f.money!.chains[0]!, chainId: 143, positions: [], idle: [{ token: 'cbBTC', amount: '1000', decimals: 8, valueUsdc: '1000000' }] }
    const { f: w, s } = wholeMoney({ ...f, money: { ...f.money!, chains: [f.money!.chains[0]!, other] } })
    expect([s.held, s.idle]).toEqual([3_000_000_000n, 13_400_000n])
    expect(w.cbbtc).toBe('3001000')
  })
  test('the shares of the policy are the ones it starts with', () => {
    expect(poolTargets('conservador-live-v9').get('vault:gtUSDCp')).toBe(70)
  })
})

describe('Positions', () => {
  const { f, s } = wholeMoney(dashboardHeld(NOW))
  const page = (g = f, t = s) => render(<Working f={g} s={t} apy={APY} pools={[]} />)
  test('a row with the amount, the value and the share of the account, with no rate and nothing to open', () => {
    const { html, text } = page()
    const row = html.split('data-testid="position-held"')[1]!.split('</li>')[0]!.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ')
    expect(row).toContain('Held cbBTC In your account · Base')
    expect(row).toContain('3,000.00')
    expect(row).toContain('0.03 cbBTC')
    expect(row).toContain('Share 30.0%')
    expect(row).not.toMatch(/APR|n\/a|Earned/)
    // The vault first: the list goes by size, and its share is of the same total.
    expect(html.indexOf('data-testid="position"')).toBeLessThan(html.indexOf('data-testid="position-held"'))
    expect(text).toContain('Share 69.9%')
    expect(text).toContain('10,000.00 USDC')
    // What is idle is the rest.
    expect(text).toContain('12.40')
    expect(text).not.toContain('3,012.40')
  })
  test('worth more than the vault, it goes first; alone, there is something placed', () => {
    const more = structuredClone(dashboardHeld(NOW))
    for (const idle of [more.idle!, more.money!.chains[0]!.idle]) idle[1]!.valueUsdc = '8000000000'
    const w = wholeMoney(more)
    const { html } = page(w.f, w.s)
    expect(html.indexOf('data-testid="position-held"')).toBeLessThan(html.indexOf('data-testid="position"'))
    const alone = page({ ...f, positions: [] }, { ...s, working: 0n })
    expect(alone.html).toContain('data-testid="position-held"')
    expect(alone.text).not.toContain('Nothing in a position right now.')
  })
  test('the idle note leaves it out', () => {
    expect(render(<IdleNote s={s} />).text).toContain('12.40')
    expect(render(<IdleNote s={{ ...s, idle: 0n, idleUsdc: 0n, idleTokens: [] }} />).text.trim()).toBe('')
  })
})

describe('a withdrawal', () => {
  test('names the bitcoin it sells before the owner signs, and nothing when it sells none', () => {
    expect(render(<HeldSale held={[{ token: 'cbBTC', amount: '900000', minimumUsdc: '895500000' }]} />).text.trim()).toBe('Sells 0.009 cbBTC for at least 895.50 USDC.')
    expect(render(<HeldSale held={[]} />).text.trim()).toBe('')
    expect(render(<HeldSale held={undefined} />).text.trim()).toBe('')
  })
})

describe('the rate of the account', () => {
  test('counts it at 0 %: 7,000 at 5 % and 3,000 in cbBTC are 3.5 %, measured or not', () => {
    const f = dashboardHeld(NOW)
    expect(workedRate(f, null, APY, 'monthlyPct', DAY_S)).toEqual({ pct: 3.5, gap: null, covered: 2, of: 2 })
    expect(workedRate(f, [{ pool: 'vault:gtUSDCp', usdSeconds: 7 }, { pool: 'hold:cbBTC', usdSeconds: 3 }], APY, 'currentPct', DAY_S).pct).toBe(3.5)
    const { text } = render(<Indicators f={f} apy={APY} price={null} />)
    expect(text).toContain('3.5% Monthly rate')
    expect(text).not.toMatch(/excludes|cbBTC/i)
  })
  test('an account with nothing but its bitcoin is at 0 % before the rates arrive', () => {
    const f = { ...dashboardHeld(NOW), positions: [] }
    expect(workedRate(f, null, undefined, 'monthlyPct', DAY_S)).toMatchObject({ pct: 0, gap: null })
    expect(workedRate(f, [{ pool: 'hold:cbBTC', usdSeconds: 3 }], undefined, 'currentPct', DAY_S)).toMatchObject({ pct: 0, gap: null })
    expect(workedRate(dashboardHeld(NOW), null, undefined, 'monthlyPct', DAY_S)).toMatchObject({ pct: null, gap: 'loading' })
  })
})

describe('the status line', () => {
  test('an account with its bitcoin in place is all working', () => {
    const f = dashboardHeld(NOW)
    f.idle![0]!.valueUsdc = f.idle![0]!.amount = f.usdc = f.money!.chains[0]!.idle[0]!.valueUsdc = f.money!.chains[0]!.idle[0]!.amount = '400000'
    f.money!.totalUsdc = f.money!.chains[0]!.totalUsdc = '10000400000'
    expect(engineStatus(f)).toMatchObject({ tier: 'working', line: expect.stringContaining('Your money is working.') })
  })
  test('what is left to buy or to sell says so, with its reason, and is not called money that waits', () => {
    const base = { bucket: 'btc-usdc', pool: 'pool:USDC/cbBTC/500', amountUsdc: '900000000' }
    const buy = engineLine(withWait({ ...base, code: 'DECIDE_WAIT_DEPTH', hold: 'buy' }))!
    expect(buy).toStartWith("Your money is working. 900.00 USDC of cbBTC left to buy: the pool can't take more right now.")
    expect(buy).not.toContain('USDC waits')
    // No idle USDC left in the view (and none in its money map), only the bitcoin held.
    const f0 = dashboardHeld(NOW)
    const chain = f0.money!.chains[0]!
    const bare: FundingView = { ...f0, usdc: '0', idle: f0.idle!.slice(1), money: { ...f0.money!, totalUsdc: '10000000000', chains: [{ ...chain, idle: chain.idle.filter((t) => t.held), totalUsdc: '10000000000' }] } }
    expect(engineLine(withWait({ ...base, code: 'DECIDE_WAIT_GAS', hold: 'sell', amountUsdc: '4000000' }, bare))).toStartWith('Your money is working. 4.00 USDC of cbBTC left to sell: waiting until the swap is worth its gas.')
    // A reason the owner has no use for is left out.
    expect(engineLine(withWait({ ...base, code: 'DECIDE_HOLD_BOOK_WRONG', hold: 'buy' }))).toStartWith('Your money is working. 900.00 USDC of cbBTC left to buy. Next check at ')
  })
  test('a sale that needs the owner is said before idle money that waits on its own', () => {
    const sale = { bucket: 'btc-usdc', pool: 'pool:USDC/cbBTC/500', amountUsdc: '900000000', hold: 'sell' as const }
    const f = { ...dashboardHeld(NOW), exposure: { ...dashboardHeld(NOW).exposure!, capUsdc: '15000000000', overUsdc: '12400000' } }
    expect(engineLine(withWait({ ...sale, code: 'DECIDE_WAIT_RENEWAL' }, f))).toStartWith('900.00 USDC of cbBTC left to sell: it needs your approval.')
    expect(engineLine(withWait({ ...sale, code: 'DECIDE_WAIT_DEPTH' }, f))).not.toContain('to sell')
  })
})

describe('the public Stats page', () => {
  test('its note on what is not working names bitcoin only once the page itself shows it as a place', () => {
    const v = fixtureStats
    const html = (x: typeof v) => render(<StatsBody v={x} />).html
    expect(html(v)).not.toContain('bitcoin some accounts hold')
    expect(html({ ...v, distributions: { ...v.distributions, byPlace: [...(v.distributions.byPlace ?? []), { key: 'Held bitcoin', usd: 300, pct: 3 }] } })).toContain('bitcoin some accounts hold')
  })
})
