import { describe, expect, test } from 'bun:test'
import type { OwnerResponse } from '@mamoru/domain'
import { memoryD1 } from './d1.ts'
import { harness, register, sessionCookie, PASSKEY_A, PASSKEY_B } from './helpers.ts'
import { FIRST_DAY, GAS_RESERVE_MON, REPORT_NOW, btcOn, ethOn, monOn, seedReportAccount } from './report-fixture.ts'
import { loadReport, windowVouched, type ReportData } from '../../src/api/report/data.ts'
import { money } from '../../src/api/report/copy.ts'
import { renderReport } from '../../src/api/report/layout.ts'
import { pngToPdfImage } from '../../src/api/report/png.ts'
import { textWidth, winAnsi, wrap } from '../../src/api/report/pdf.ts'
import { loadVsIdle } from '../../src/api/accounts/vs-idle.ts'
import { sleevesOfUser } from '../../src/api/accounts/store.ts'
import { periodView } from '../../src/web/lib/period.ts'

// otto/mamoru#476: the one-page account report: its figures are the Portfolio's, deposits and withdrawals are their own
// category, the equation adds up to the cent, out-of-range time is explained, and only the owner gets it.

type Opts = Parameters<typeof seedReportAccount>[2]
async function report(range: { from: string; to: string }, opts: Opts = {}) {
  const db = memoryD1()
  seedReportAccount(db, undefined, opts)
  const acct = (await sleevesOfUser(db, 'u1'))[0]!
  return { db, d: await loadReport(db, 'u1', acct, range, REPORT_NOW) }
}

/** start + deposits − withdrawals + yield + price + network + fee (the last two signed, ≤ 0) */
const equation = (d: ReportData) => d.startCents! + d.moves.depositCents - d.moves.withdrawalCents + d.rows!.yieldCents + d.rows!.priceCents + d.rows!.networkCents + d.rows!.feeCents

describe('report figures (data.ts)', () => {
  test('last 30 days: the rows are the top row 1M rows, and the equation adds up to the end balance to the cent', async () => {
    const { db, d } = await report({ from: '2026-10-31', to: '2026-11-29' })
    const vs = await loadVsIdle(db, 'u1', REPORT_NOW)
    const top = periodView(vs, '1M')!
    expect(d.status).toBe('complete')
    expect(d.rows).toEqual({ yieldCents: top.yield, priceCents: top.price, networkCents: top.network, feeCents: top.fee, resultCents: top.net })
    expect(d.endCents).toBe(Math.round(vs.valueUsd! * 100))
    expect(equation(d)).toBe(d.endCents!)
    expect(d.rows!.yieldCents).toBeGreaterThan(0)
  })

  test('deposits and withdrawals are their own category: listed with their transaction, never in the result', async () => {
    const { d } = await report({ from: '2026-10-31', to: '2026-11-29' })
    expect(d.moves.depositCents).toBe(12_000)
    expect(d.moves.withdrawalCents).toBe(10_000)
    expect(d.moves.list.map((m) => [m.kind, m.cents, m.at.slice(0, 10), m.chain])).toEqual([
      ['in', 12_000, '2026-11-12', 'Base'],
      ['out', 10_000, '2026-11-27', 'Base'],
    ])
    expect(d.moves.list[0]!.tx).toBe(`0x${'a3'.repeat(32)}`)
    // The result is the end less the start less the net moved in: a deposit is not a gain.
    expect(d.rows!.resultCents).toBe(d.endCents! - d.startCents! - (d.moves.depositCents - d.moves.withdrawalCents))
    // The daily balance carries the net deposited, stepping on the move days.
    const dep = (day: string) => d.daily.find((x) => x.day === day)!.depCents!
    expect(dep('2026-11-12') - dep('2026-11-11')).toBe(12_000)
    expect(dep('2026-11-27') - dep('2026-11-26')).toBe(-10_000)
  })

  test('since start: the start is 0, every deposit counts, and the rows are the top row ALL rows', async () => {
    const { db, d } = await report({ from: '2026-10-01', to: '2026-11-29' })
    const top = periodView(await loadVsIdle(db, 'u1', REPORT_NOW), 'ALL')!
    expect(d.startCents).toBe(0)
    expect(d.moves.depositCents).toBe(128_000)
    expect(d.moves.withdrawalCents).toBe(10_000)
    expect(d.rows!.resultCents).toBe(top.net)
    expect(equation(d)).toBe(d.endCents!)
  })

  test('a custom range inside the history: the equation still closes on that range', async () => {
    const { d } = await report({ from: '2026-11-10', to: '2026-11-20' })
    expect(d.moves.depositCents).toBe(12_000)
    expect(d.moves.withdrawalCents).toBe(0)
    expect(equation(d)).toBe(d.endCents!)
    expect(d.yieldByDay.map((x) => x.day)).toEqual(Array.from({ length: 11 }, (_, i) => `2026-11-${String(10 + i).padStart(2, '0')}`))
    expect(d.yieldByDay.reduce((n, x) => n + x.cents, 0)).toBe(d.rows!.yieldCents)
  })

  test('yield per position adds up to the yield, the not-collected change being its own row', async () => {
    const { d } = await report({ from: '2026-10-31', to: '2026-11-29' })
    expect(d.byPosition.map((p) => p.label)).toEqual(['WETH/USDC pool', 'WMON/USDC pool', 'Morpho USDC vault'])
    expect(d.byPosition.reduce((n, p) => n + p.cents, 0) + d.byPositionRest).toBe(d.rows!.yieldCents)
  })

  test('time in range: each pool out once, for how long, the fees it likely missed and that it came back', async () => {
    const { d } = await report({ from: '2026-10-31', to: '2026-11-29' })
    const weth = d.inRange.find((r) => r.label === 'WETH/USDC pool')!
    const wmon = d.inRange.find((r) => r.label === 'WMON/USDC pool')!
    expect(weth.outHours).toBe(26)
    expect(wmon.outHours).toBe(60)
    expect(weth.backInRange).toBe(1)
    expect(wmon.backInRange).toBe(1)
    expect(weth.pct).toBeGreaterThan(96)
    expect(weth.pct).toBeLessThan(97)
    expect(weth.missedCents).toBeGreaterThan(0)
    expect(d.inRange[0]!.label).toBe('WMON/USDC pool') // the least in range first
  })

  test('where the money is, the engine and the market', async () => {
    const { d } = await report({ from: '2026-10-31', to: '2026-11-29' })
    expect(d.placement.map((p) => [p.label, p.chain, p.kind])).toEqual([
      ['Morpho USDC vault', 'Base', 'vault'],
      ['WETH/USDC pool', 'Base', 'pool'],
      ['WMON/USDC pool', 'Monad', 'pool'],
      ['Idle USDC', 'Base', 'idle'],
    ])
    expect(d.placement.reduce((n, p) => n + p.cents, 0)).toBe(d.placementCents)
    expect(d.placement[0]!.savingsCents).toBeGreaterThan(0)
    expect(d.engine.collects).toBe(60)
    expect(d.engine.reRanges).toBe(3)
    expect(d.engine.gas.map((g) => g.token)).toEqual(['ETH', 'MON'])
    expect(d.savingsMovedCents).toBe(300)
    expect(d.account.chains).toEqual(['Base', 'Monad'])
    expect(d.account.preset).toBe('Conservative')
    const eth = d.market.find((m) => m.token === 'ETH')!
    expect(eth.points).toHaveLength(30)
    expect(eth.points[0]!.usd).toBeCloseTo(3120 - 6 * 1.2 + Math.sin(2) * 40, 1)
  })

  test('the token held on purpose, by the sample of the same read, is named held and not idle (otto/mamoru#618, spec 020 HB-23)', async () => {
    const range = { from: '2026-10-31', to: '2026-11-29' }
    const { db, d } = await report(range, { volatile: true })
    expect(d.placement.filter((p) => p.label.endsWith('cbBTC')).map((p) => [p.label, p.kind])).toEqual([['Idle cbBTC', 'idle']])
    const { read_at } = db.raw.query('SELECT read_at FROM account_snapshot_latest WHERE chain_id = 8453').get() as { read_at: string }
    const hold = (at: string) => db.raw.query("INSERT INTO account_worked_samples (chain_id, account_key, read_at, t_s, pool, value_usd, in_range) VALUES (8453, 'base-u1', ?, ?, 'hold:cbBTC', 1400000, 1)").run(at, Date.parse(at) / 1000)
    const again = async () => (await loadReport(db, 'u1', (await sleevesOfUser(db, 'u1'))[0]!, range, REPORT_NOW)).placement
    // A sample of another read says nothing of this one: the account may have sold it since.
    hold('2026-11-29T01:00:07.000Z')
    expect(await again()).toEqual(d.placement)
    hold(read_at)
    const now = await again()
    expect(now.filter((p) => p.label.endsWith('cbBTC')).map((p) => [p.label, p.kind])).toEqual([['Held cbBTC', 'held']])
    expect(now.reduce((n, p) => n + p.cents, 0)).toBe(d.placementCents)
    expect(now.find((p) => p.label === 'Idle USDC' && p.chain === 'Base')).toEqual(d.placement.find((p) => p.label === 'Idle USDC' && p.chain === 'Base'))
  })

  test('net deposited not vouched, the period vouched by the cover: computed from its own closes and recorded moves, and it says so', async () => {
    // The cover starts on day 2 (the first deposit, day 0, is before it): net deposited is partial, the last 30 days are vouched.
    const { d } = await report({ from: '2026-10-31', to: '2026-11-29' }, { coverFrom: { 8453: 2, 143: 3 } })
    const { d: full } = await report({ from: '2026-10-31', to: '2026-11-29' })
    expect(d.rows).toEqual(full.rows)
    expect(d.rowsBasis).toBe('recorded')
    expect(full.rowsBasis).toBe('complete')
    expect(d.status).toBe('partial')
    expect(d.notCounted).toContain('recorded')
    expect(d.notCounted).not.toContain('flows')
    expect(d.moves.depositCents).toBe(12_000)
    expect(equation(d)).toBe(d.endCents!)
    const text = await pageText(await renderReport(d))
    expect(text).toContain('the full record is not confirmed yet')
    expect(text).not.toContain('n/a')
  })

  test('no cover at all: no result, said in words; yield and costs are still given', async () => {
    const { d } = await report({ from: '2026-10-31', to: '2026-11-29' }, { complete: false })
    expect(d.rows).toBeNull()
    expect(d.unavailable).toEqual({ reason: 'unvouched' })
    expect(d.known).not.toBeNull()
    expect(d.endCents).not.toBeNull()
    expect(d.moves.depositCents).toBe(12_000)
    const text = await pageText(await renderReport(d))
    expect(text).toContain('not confirmed on record yet')
    expect(text).not.toContain('n/a')
  })
})

describe('review findings (#495 r1)', () => {
  test('money that came home from Monad is placed once: the Monad read kept after Leave Monad does not count it again', async () => {
    const db = memoryD1()
    seedReportAccount(db)
    const acct = (await sleevesOfUser(db, 'u1'))[0]!
    const blk = (chain: number) => (db.raw.query('SELECT block FROM account_snapshot_latest WHERE chain_id = ?').get(chain) as { block: number }).block
    const before = await loadReport(db, 'u1', acct, { from: '2026-10-31', to: '2026-11-29' }, REPORT_NOW)
    db.raw.query(`INSERT INTO yield_ledger_bridges (id, direction, account_key, env, amount_usdc, state, burn_block, burn_at, minted_block, minted_at, updated_at) VALUES ('b1', 'home', 'base-u1', 'prod', 160000000, 'minted', ?, '2026-11-29T08:00:00.000Z', ?, '2026-11-29T08:20:00.000Z', 'x')`).run(blk(143) + 1, blk(8453) - 1)
    const after = await loadReport(db, 'u1', acct, { from: '2026-10-31', to: '2026-11-29' }, REPORT_NOW)
    const monad = (d: ReportData) => d.placement.filter((p) => p.chain === 'Monad').reduce((n, p) => n + p.cents, 0)
    expect(monad(before) - monad(after)).toBeGreaterThanOrEqual(15_999)
    expect(before.placementCents - after.placementCents).toBeGreaterThanOrEqual(15_999)
    expect(after.notCounted).not.toContain('placement')
  })

  test('a range whose samples are gone (kept 31 days) says time in range is not measured, never "no position"', async () => {
    const db = memoryD1()
    seedReportAccount(db)
    db.raw.exec('DELETE FROM account_worked_samples')
    const acct = (await sleevesOfUser(db, 'u1'))[0]!
    const d = await loadReport(db, 'u1', acct, { from: '2026-10-31', to: '2026-11-29' }, REPORT_NOW)
    expect(d.inRangeState).toBe('not-measured')
    expect(d.inRange).toEqual([])
  })

  test('round 2: an account younger than the range is measured over its own days; one chain without samples keeps the other rows', async () => {
    const young = await report({ from: '2026-09-01', to: '2026-11-29' })
    expect(young.d.inRangeState).toBe('measured')
    expect(young.d.inRange.map((r) => r.chain).sort()).toEqual(['Base', 'Monad'])
    const db = memoryD1()
    seedReportAccount(db)
    db.raw.exec('DELETE FROM account_worked_samples WHERE chain_id = 143')
    const acct = (await sleevesOfUser(db, 'u1'))[0]!
    const d = await loadReport(db, 'u1', acct, { from: '2026-10-31', to: '2026-11-29' }, REPORT_NOW)
    expect(d.inRange.map((r) => r.chain)).toEqual(['Base'])
    expect(d.inRangeNotMeasured).toEqual(['Monad'])
    expect(d.inRangeState).toBe('measured')
  })

  test('round 3: a pool closed for some days and opened again is measured on the days it was held', async () => {
    const db = memoryD1()
    seedReportAccount(db)
    const a = Date.parse('2026-11-05T00:00:00Z') / 1000
    const z = Date.parse('2026-11-11T00:00:00Z') / 1000
    db.raw.query("DELETE FROM account_worked_samples WHERE chain_id = 8453 AND pool LIKE 'pool:%' AND t_s > ? AND t_s <= ?").run(a, z)
    db.raw.exec("UPDATE account_daily SET lp_close_usdc = 0 WHERE chain_id = 8453 AND day >= '2026-11-05' AND day <= '2026-11-10'")
    const acct = (await sleevesOfUser(db, 'u1'))[0]!
    const d = await loadReport(db, 'u1', acct, { from: '2026-10-31', to: '2026-11-29' }, REPORT_NOW)
    expect(d.inRangeNotMeasured).toEqual([])
    expect(d.inRange.map((r) => r.chain).sort()).toEqual(['Base', 'Monad'])
  })

  test('round 4: dark days inside a holding (closes say held, no samples) make that chain not measured; a one-day range is judged on its own span', async () => {
    const db = memoryD1()
    seedReportAccount(db)
    db.raw.query("DELETE FROM account_worked_samples WHERE chain_id = 8453 AND t_s > ? AND t_s <= ?").run(Date.parse('2026-11-10T00:00:00Z') / 1000, Date.parse('2026-11-13T00:00:00Z') / 1000)
    const acct = (await sleevesOfUser(db, 'u1'))[0]!
    const d = await loadReport(db, 'u1', acct, { from: '2026-10-31', to: '2026-11-29' }, REPORT_NOW)
    expect(d.inRangeNotMeasured).toEqual(['Base'])
    expect(d.inRange.map((r) => r.chain)).toEqual(['Monad'])
    const one = await loadReport(db, 'u1', acct, { from: '2026-11-28', to: '2026-11-28' }, REPORT_NOW)
    expect(one.inRangeNotMeasured).toEqual([])
    expect(one.inRangeState).toBe('measured')
  })

  test('round 2: a transfer on its way while one side has no read yet makes the split partial', async () => {
    const db = memoryD1()
    seedReportAccount(db)
    db.raw.exec('DELETE FROM account_snapshot_latest WHERE chain_id = 143')
    db.raw.exec(`INSERT INTO yield_ledger_bridges (id, direction, account_key, env, amount_usdc, state, burn_block, burn_at, minted_block, minted_at, updated_at) VALUES ('b2', 'out', 'base-u1', 'prod', 30000000, 'burned', 5, '2026-11-29T08:00:00.000Z', NULL, NULL, 'x')`)
    const acct = (await sleevesOfUser(db, 'u1'))[0]!
    const d = await loadReport(db, 'u1', acct, { from: '2026-10-31', to: '2026-11-29' }, REPORT_NOW)
    expect(d.notCounted).toContain('placement')
    expect(d.status).toBe('partial')
  })

  test('savings are a signed net change: a withdrawal from savings shows as negative', async () => {
    const db = memoryD1()
    seedReportAccount(db)
    db.raw.exec("UPDATE account_savings_daily SET basis_usdc = 0 WHERE day = '2026-11-29'")
    const acct = (await sleevesOfUser(db, 'u1'))[0]!
    const d = await loadReport(db, 'u1', acct, { from: '2026-10-31', to: '2026-11-29' }, REPORT_NOW)
    expect(d.savingsMovedCents).toBe(-60) // 0 at the end against 0.60 on 30 Oct
  })

  test('operations are counted by transaction, and a collect inside an owner withdrawal is not a range move', async () => {
    const db = memoryD1()
    seedReportAccount(db)
    const t = Date.parse('2026-11-27T11:00:00Z') / 1000
    for (const log of [3, 4]) db.raw.query(`INSERT INTO yield_ledger_income (event_id, chain_id, account_key, env, source, t_s, from_s, usd, updated_at) VALUES (?, 8453, 'base-u1', 'prod', 're-range', ?, NULL, 1000, 'x')`).run(`0x${'a4'.repeat(32)}:${log}`, t)
    for (const log of [7, 8]) db.raw.query(`INSERT INTO yield_ledger_income (event_id, chain_id, account_key, env, source, t_s, from_s, usd, updated_at) VALUES (?, 8453, 'base-u1', 'prod', 're-range', ?, NULL, 1000, 'x')`).run(`0x${'e5'.repeat(32)}:${log}`, t)
    const acct = (await sleevesOfUser(db, 'u1'))[0]!
    const d = await loadReport(db, 'u1', acct, { from: '2026-10-31', to: '2026-11-29' }, REPORT_NOW)
    expect(d.engine.reRanges).toBe(4) // the three of the fixture and one transaction with two collects
  })

  test('more positions than the card holds: summed in one row, the total always there', async () => {
    const { d } = await report({ from: '2026-10-31', to: '2026-11-29' })
    const many: ReportData = { ...d, byPosition: Array.from({ length: 8 }, (_, i) => ({ label: `Pool ${i}`, chain: 'Base', cents: 100 })), byPositionRest: d.rows!.yieldCents - 800 }
    const text = await pageText(await renderReport(many))
    expect(text).toContain('more positions and fees not collected yet')
    expect(text).toContain('(Total)')
  })
})

/** The page's text operators, inflated. */
async function pageText(bytes: Uint8Array): Promise<string> {
  const s = Array.from(bytes, (b) => String.fromCharCode(b)).join('')
  const i = s.indexOf('<< /Filter /FlateDecode /Length ')
  const len = Number(/\/Length (\d+)/.exec(s.slice(i))![1])
  const start = s.indexOf('stream\n', i) + 7
  const z = bytes.slice(start, start + len)
  return new TextDecoder().decode(await new Response(new Blob([z]).stream().pipeThrough(new DecompressionStream('deflate'))).arrayBuffer())
}

describe('the PDF (pdf.ts, layout.ts, png.ts)', () => {
  test('a valid one-page PDF: header, xref offsets that point at their objects, trailer', async () => {
    const { d } = await report({ from: '2026-10-31', to: '2026-11-29' })
    const bytes = await renderReport(d, { preset: 'last' })
    const text = Array.from(bytes, (b) => String.fromCharCode(b)).join('')
    expect(text.startsWith('%PDF-1.4\n')).toBe(true)
    expect(text.trimEnd().endsWith('%%EOF')).toBe(true)
    const startxref = Number(/startxref\n(\d+)\n%%EOF/.exec(text)![1])
    expect(text.slice(startxref, startxref + 4)).toBe('xref')
    const entries = text.slice(startxref).split('\n').slice(2).filter((l) => / n $/.test(l))
    entries.forEach((l, i) => expect(text.slice(Number(l.slice(0, 10)), Number(l.slice(0, 10)) + 12)).toStartWith(`${i + 1} 0 obj`))
    expect(text).toContain('/Count 1')
    expect(bytes.length).toBeLessThan(200_000)
  })

  test('the app PNGs become images with their alpha', async () => {
    const seal = await pngToPdfImage(new Uint8Array(await Bun.file(`${import.meta.dir}/../../public/seal-mamoru.png`).arrayBuffer()))
    expect(seal).not.toBeNull()
    expect([seal!.width, seal!.height]).toEqual([144, 144])
    expect(seal!.alpha).toBeDefined()
    expect(await pngToPdfImage(new Uint8Array([1, 2, 3]))).toBeNull()
  })

  test('text: WinAnsi bytes, the minus as an en dash, widths from the font metrics, wrapping', () => {
    expect(winAnsi('a·b')).toEqual([97, 183, 98])
    expect(winAnsi('−')).toEqual([150])
    expect(winAnsi('守')).toEqual([63])
    expect(textWidth('MMMM', 'Courier', 10)).toBe(24)
    for (const line of wrap('one two three four five six seven eight nine ten', 'Times-Roman', 10, 60)) expect(textWidth(line, 'Times-Roman', 10)).toBeLessThanOrEqual(60)
  })
})

describe('GET /api/accounts/:key/report', () => {
  // otto/mamoru#475: the /ops flag user_report, on for this account only unless `scope` says otherwise.
  let tick = 0
  const flag = (h: ReturnType<typeof harness>, enabled: 0 | 1, scope: string) => h.db.raw.query(`INSERT INTO ops_flag_changes (flag, enabled, author, reason, created_at, accounts) VALUES ('user_report', ?, 'ot', 'test', ?, ?)`).run(enabled, `2026-11-29T00:00:${String(tick++ % 60).padStart(2, '0')}Z`, scope)
  async function owner(env: Parameters<typeof harness>[1] = {}, opts: { flag?: boolean } = {}) {
    const h = harness(() => REPORT_NOW, env)
    const res = await register(h, PASSKEY_A)
    const o = (await res.json()) as OwnerResponse
    const userId = (h.db.raw.query('SELECT user_id FROM accounts WHERE account_key = ?').get(o.accountKey) as { user_id: string }).user_id
    seedReportAccount(h.db, { userId, baseKey: o.accountKey, monadKey: `${o.accountKey}-m` })
    if (opts.flag !== false) flag(h, 1, o.accountKey)
    return { h, cookie: sessionCookie(res), key: o.accountKey }
  }
  const url = (key: string, q = 'from=2026-10-31&to=2026-11-29&preset=last') => `/api/accounts/${key}/report?${q}`

  test('the owner gets a PDF to download', async () => {
    const { h, cookie, key } = await owner()
    const res = await h.request(url(key), { cookie })
    expect(res.status).toBe(200)
    expect(res.headers.get('content-type')).toBe('application/pdf')
    expect(res.headers.get('content-disposition')).toBe('attachment; filename="mamoru-report-2026-10-31-2026-11-29.pdf"')
    expect(res.headers.get('cache-control')).toBe('private, no-store')
    expect(new TextDecoder().decode((await res.arrayBuffer()).slice(0, 8))).toBe('%PDF-1.4')
  })

  test('signed out: 401; another owner, or a key that is not theirs: the same 404', async () => {
    const { h, cookie, key } = await owner()
    expect((await h.request(url(key))).status).toBe(401)
    const other = sessionCookie(await register(h, PASSKEY_B))
    expect((await h.request(url(key), { cookie: other })).status).toBe(404)
    expect((await h.request(url('acct_nope'), { cookie })).status).toBe(404)
  })

  test('behind the /ops flag user_report: off (or scoped to another account) the route is the same 404, and the session says so', async () => {
    const { h, cookie, key } = await owner({}, { flag: false })
    expect((await h.request(url(key), { cookie })).status).toBe(404)
    expect(((await (await h.request('/api/session', { cookie })).json()) as { userReport?: boolean }).userReport).toBeUndefined()
    flag(h, 1, 'acct_someone_else')
    expect((await h.request(url(key), { cookie })).status).toBe(404)
    flag(h, 1, '*')
    expect((await h.request(url(key), { cookie })).status).toBe(200)
    expect(((await (await h.request('/api/session', { cookie })).json()) as { userReport?: boolean }).userReport).toBe(true)
  })

  test('a range that is not one: 400 (bad day, reversed, after today, too long)', async () => {
    const { h, cookie, key } = await owner()
    for (const q of ['from=2026-13-01&to=2026-11-29', 'from=2026-11-31&to=2026-12-01', 'from=2026-11-20&to=2026-11-10', 'from=2026-11-20&to=2026-11-30', 'from=2025-01-01&to=2026-11-29', 'to=2026-11-29']) expect((await h.request(url(key, q), { cookie })).status).toBe(400)
  })

  test('400 days is the longest range (inclusive); a preset a day ahead of the Worker clock is cut to today', async () => {
    const { h, cookie, key } = await owner()
    expect((await h.request(url(key, 'from=2025-10-26&to=2026-11-29'), { cookie })).status).toBe(200)
    expect((await h.request(url(key, 'from=2025-10-25&to=2026-11-29'), { cookie })).status).toBe(400)
    const ahead = await h.request(url(key, 'from=2026-11-01&to=2026-11-30&preset=last'), { cookie })
    expect(ahead.status).toBe(200)
    expect(ahead.headers.get('content-disposition')).toContain('2026-11-01-2026-11-29')
    expect((await h.request(url(key, 'from=2026-11-01&to=2026-11-30&preset=custom'), { cookie })).status).toBe(400)
  })

  test('its own rate limit, per account: over it, 429 with Retry-After', async () => {
    const keys: string[] = []
    let left = 1
    const { h, cookie, key } = await owner({ env: { REPORT_LIMIT: { limit: async ({ key: k }) => (keys.push(k), { success: left-- > 0 }) } } })
    expect((await h.request(url(key), { cookie })).status).toBe(200)
    const res = await h.request(url(key), { cookie })
    expect(res.status).toBe(429)
    expect(res.headers.get('retry-after')).toBe('60')
    expect(keys).toEqual([`report:${key}`, `report:${key}`])
  })
})

// otto/mamoru#476 (Rowan on beta, 5 Dec): 30 days was right; since start was confused by cbBTC (Base) and MON (Monad), and
// last 7 days showed n/a. Every period, with a USDC/cbBTC position, idle cbBTC and WMON, and the 2 MON gas reserve.
describe('every period with cbBTC and MON (data.ts, layout.ts)', () => {
  const vol = (range: { from: string; to: string }, more: Opts = {}) => report(range, { volatile: true, ...more })
  const dayOf = (i: number) => new Date(Date.parse(`${FIRST_DAY}T00:00:00Z`) + i * 86_400_000).toISOString().slice(0, 10)
  const noNa = async (d: ReportData) => {
    const text = await pageText(await renderReport(d))
    expect(text).not.toContain('n/a')
    return text
  }

  test('last 7 days: the top row 1W rows, the equation closes, no n/a', async () => {
    const { db, d } = await vol({ from: '2026-11-23', to: '2026-11-29' })
    const top = periodView(await loadVsIdle(db, 'u1', REPORT_NOW), '1W')!
    expect(d.rows).toEqual({ yieldCents: top.yield, priceCents: top.price, networkCents: top.network, feeCents: top.fee, resultCents: top.net })
    expect(d.rowsBasis).toBe('complete')
    expect(equation(d)).toBe(d.endCents!)
    expect(d.yieldByDay).toHaveLength(7)
    expect(d.yieldByDay.reduce((n, x) => n + x.cents, 0)).toBe(d.rows!.yieldCents)
    await noNa(d)
  })

  test('last 7 days without a vouched net deposited: the same figures from the week\'s own moves, never n/a', async () => {
    const { d } = await vol({ from: '2026-11-23', to: '2026-11-29' }, { coverFrom: { 8453: 20, 143: 20 } })
    const { d: full } = await vol({ from: '2026-11-23', to: '2026-11-29' })
    expect(d.rows).toEqual(full.rows)
    expect(d.rowsBasis).toBe('recorded')
    expect(d.yieldByDay).toEqual(full.yieldByDay)
    await noNa(d)
  })

  test('last 30 days: the top row 1M rows; idle by token, the gas reserve left out, gas in USDC at each day\'s close', async () => {
    const { db, d } = await vol({ from: '2026-10-31', to: '2026-11-29' })
    const top = periodView(await loadVsIdle(db, 'u1', REPORT_NOW), '1M')!
    expect(d.rows!.resultCents).toBe(top.net)
    expect(equation(d)).toBe(d.endCents!)
    const labels = d.placement.map((p) => `${p.label} · ${p.chain}`)
    expect(labels).toContain('USDC/cbBTC pool · Base')
    expect(labels).toContain('Idle cbBTC · Base')
    expect(labels).toContain('Idle USDC · Base')
    expect(labels).toContain('Idle WMON · Monad')
    expect(labels.some((l) => /Idle MON|Idle ETH/.test(l))).toBe(false)
    // The Monad split is the Monad total: the 2 MON reserve is in no row.
    const monadTotal = (db.raw.query('SELECT total_usdc AS t FROM account_snapshot_latest WHERE chain_id = 143').get() as { t: number }).t
    expect(d.placement.filter((p) => p.chain === 'Monad').reduce((n, p) => n + p.cents, 0)).toBe(Math.round(monadTotal / 10_000))
    expect(GAS_RESERVE_MON).toBe(2)
    // 0.31 MON and 0.00003 ETH a day, each at its own day's close.
    const days = Array.from({ length: 30 }, (_, i) => i + 6)
    const mon = d.engine.gas.find((g) => g.token === 'MON')!
    const eth = d.engine.gas.find((g) => g.token === 'ETH')!
    expect(mon.amount).toBeCloseTo(9.3, 6)
    expect(mon.cents).toBe(Math.round(days.reduce((n, i) => n + 0.31 * monOn(i), 0) * 100))
    expect(eth.cents).toBe(Math.round(days.reduce((n, i) => n + 0.00003 * ethOn(i), 0) * 100))
    await noNa(d)
  })

  test('since start: start 0, the top row ALL rows, the tokens named as held (ETH, BTC, MON), the market from the price history', async () => {
    const { db, d } = await vol({ from: FIRST_DAY, to: '2026-11-29' })
    const top = periodView(await loadVsIdle(db, 'u1', REPORT_NOW), 'ALL')!
    expect(d.startCents).toBe(0)
    expect(d.rows).toEqual({ yieldCents: top.yield, priceCents: top.price, networkCents: top.network, feeCents: top.fee, resultCents: top.net })
    expect(equation(d)).toBe(d.endCents!)
    expect(d.assets).toEqual(['ETH', 'BTC', 'MON'])
    expect(d.byPosition.map((p) => p.label)).toContain('USDC/cbBTC pool')
    expect(d.market.map((m) => m.token)).toEqual(['ETH', 'BTC', 'MON'])
    const btc = d.market.find((m) => m.token === 'BTC')!
    expect(btc.points).toHaveLength(36)
    expect(btc.points.map((p) => p.usd)).toEqual(Array.from({ length: 36 }, (_, i) => btcOn(i)))
    const text = await noNa(d)
    expect(text).toContain('ETH, BTC and MON')
  })

  test('custom: the equation closes on the range, and only what was held in it is named', async () => {
    const { d } = await vol({ from: '2026-11-10', to: '2026-11-20' })
    expect(equation(d)).toBe(d.endCents!)
    expect(d.assets).toEqual(['ETH', 'BTC', 'MON'])
    expect(d.market.find((m) => m.token === 'MON')!.points.map((p) => p.day)).toEqual(Array.from({ length: 11 }, (_, i) => `2026-11-${String(10 + i).padStart(2, '0')}`))
    // Before the cbBTC position opened (day 10), BTC is not named.
    const early = await vol({ from: dayOf(4), to: dayOf(8) })
    expect(early.d.assets).toEqual(['ETH', 'MON'])
    await noNa(d)
  })

  test('since start when money came in before the cover: no result, the page says why in words; a later month is still vouched', async () => {
    const db = memoryD1()
    seedReportAccount(db, undefined, { volatile: true, coverFrom: { 8453: 2 } })
    const acct = (await sleevesOfUser(db, 'u1'))[0]!
    const d = await loadReport(db, 'u1', acct, { from: FIRST_DAY, to: '2026-11-29' }, REPORT_NOW)
    expect(d.rows).toBeNull()
    expect(d.unavailable).toEqual({ reason: 'before', since: dayOf(2) })
    expect(d.known).not.toBeNull()
    expect(await noNa(d)).toContain('not confirmed yet')
    const month = await loadReport(db, 'u1', acct, { from: '2026-10-31', to: '2026-11-29' }, REPORT_NOW)
    expect(month.rowsBasis).toBe('recorded')
  })

  test('review #546: a range that starts after a close but before the cover never counts an unrecorded deposit as result', async () => {
    // The cover starts on day 18 (the 120 deposit): a range from day 10 is not vouched, even though a close precedes it.
    const db = memoryD1()
    seedReportAccount(db, undefined, { volatile: true, coverFrom: { 8453: 18 } })
    db.raw.exec("DELETE FROM account_flows WHERE flow_id LIKE 'in:0xa3a3%'")
    const acct = (await sleevesOfUser(db, 'u1'))[0]!
    const d = await loadReport(db, 'u1', acct, { from: dayOf(10), to: '2026-11-29' }, REPORT_NOW)
    expect(d.rows).toBeNull()
    expect(d.unavailable?.reason).toBe('before')
    await noNa(d)
  })

  test('review #546: the cover is judged per chain: Monad funded before its cover makes since start not vouched', async () => {
    const { d } = await vol({ from: FIRST_DAY, to: '2026-11-29' }, { coverFrom: { 143: 10 } })
    expect(d.rows).toBeNull()
    expect(d.unavailable).toEqual({ reason: 'before', since: dayOf(10) })
    // A week after both covers started is vouched.
    const week = await vol({ from: '2026-11-23', to: '2026-11-29' }, { coverFrom: { 143: 10 } })
    expect(week.d.rowsBasis).toBe('recorded')
  })

  test('review #546: a split priced apart from idle (summing to more) never adds money: rows add up to each chain total exactly', async () => {
    const db = memoryD1()
    seedReportAccount(db, undefined, { volatile: true })
    db.raw.exec(`UPDATE account_snapshot_latest SET tokens_json = '{"USDC":"2400000","cbBTC":"1400000"}' WHERE chain_id = 8453`)
    const acct = (await sleevesOfUser(db, 'u1'))[0]!
    const d = await loadReport(db, 'u1', acct, { from: '2026-10-31', to: '2026-11-29' }, REPORT_NOW)
    for (const chain of [8453, 143]) {
      const t = (db.raw.query('SELECT total_usdc AS t FROM account_snapshot_latest WHERE chain_id = ?').get(chain) as { t: number }).t
      expect(d.placement.filter((p) => p.chain === (chain === 8453 ? 'Base' : 'Monad')).reduce((n, p) => n + p.cents, 0)).toBe(Math.round(t / 10_000))
    }
    const idle = d.placement.filter((p) => p.chain === 'Base' && p.kind === 'idle')
    expect(idle.reduce((n, p) => n + p.cents, 0)).toBe(240)
  })

  test('review #546 r3: each chain rounded on its own; split less the fee owed is Balance today only when it holds to the cent', async () => {
    for (const variant of ['plain', 'volatile', 'half-cents'] as const) {
      const db = memoryD1()
      seedReportAccount(db, undefined, { volatile: variant !== 'plain' })
      if (variant === 'half-cents') {
        // Both chains end on x.xx5: rounded per chain they add up a cent above the rounded Total value.
        db.raw.exec('UPDATE account_snapshot_latest SET idle_usdc = idle_usdc + ((total_usdc / 10000) * 10000 + 5000 - total_usdc), total_usdc = (total_usdc / 10000) * 10000 + 5000')
        db.raw.exec("UPDATE account_daily SET total_close_usdc = (SELECT s.total_usdc FROM account_snapshot_latest s WHERE s.chain_id = account_daily.chain_id) WHERE day = '2026-11-29'")
      }
      const acct = (await sleevesOfUser(db, 'u1'))[0]!
      const d = await loadReport(db, 'u1', acct, { from: '2026-10-31', to: '2026-11-29' }, REPORT_NOW)
      // Every chain's lines add up to its own total, to the cent; the split is their sum.
      for (const chain of [8453, 143]) {
        const t = (db.raw.query('SELECT total_usdc AS t FROM account_snapshot_latest WHERE chain_id = ?').get(chain) as { t: number }).t
        expect(d.placement.filter((p) => p.chain === (chain === 8453 ? 'Base' : 'Monad')).reduce((n, p) => n + p.cents, 0)).toBe(Math.round(t / 10_000))
      }
      expect(d.placement.reduce((n, p) => n + p.cents, 0)).toBe(d.placementCents)
      const text = await noNa(d)
      if (variant === 'half-cents') {
        expect(d.placementFeeCents).toBeNull()
        expect(text).not.toContain('balance today,')
      } else {
        expect(d.placementFeeCents).toBeGreaterThan(0)
        expect(d.placementCents - d.placementFeeCents!).toBe(d.endCents!)
        expect(text).toContain(`balance today, ${money(d.endCents!)}`)
        expect(text).toContain(`not charged yet \\(${money(d.placementFeeCents!)}\\)`)
      }
    }
  })

  test('review #546 r3: money on a chain that no part explains is not put on the other chain\'s lines', async () => {
    const db = memoryD1()
    seedReportAccount(db, undefined, { volatile: true })
    db.raw.exec("UPDATE account_snapshot_latest SET positions_json = '[]', idle_usdc = 0, tokens_json = '{}', lp_usdc = total_usdc - 300000 WHERE chain_id = 143")
    const acct = (await sleevesOfUser(db, 'u1'))[0]!
    const d = await loadReport(db, 'u1', acct, { from: '2026-10-31', to: '2026-11-29' }, REPORT_NOW)
    const baseTotal = (db.raw.query('SELECT total_usdc AS t FROM account_snapshot_latest WHERE chain_id = 8453').get() as { t: number }).t
    expect(d.placement.filter((p) => p.chain === 'Monad')).toEqual([])
    expect(d.placementCents).toBe(Math.round(baseTotal / 10_000))
    expect(d.notCounted).toContain('placement')
    expect(d.placementFeeCents).toBeNull()
  })

  test('review #546 r3: a chain in play with no close in the period is not vouched', async () => {
    // Base closes stop on 22 Nov (writer lag) while a move is recorded there on 25 Nov: no result, said in words.
    const db = memoryD1()
    seedReportAccount(db, undefined, { volatile: true })
    db.raw.exec("DELETE FROM account_daily WHERE chain_id = 8453 AND day > '2026-11-22'")
    db.raw.query("INSERT INTO account_flows (chain_id, account_key, flow_id, kind, t_s, usd, updated_at) VALUES (8453, 'base-u1', ?, 'in', ?, 5000000, 'x')").run(`in:0x${'a9'.repeat(32)}:0`, Date.parse('2026-11-25T10:00:00Z') / 1000)
    const sleeves = await sleevesOfUser(db, 'u1')
    expect(await windowVouched(db, sleeves, [{ kind: 'in', t_s: Date.parse('2026-11-25T10:00:00Z') / 1000, chain_id: 8453 }], '2026-11-22', '2026-11-23', '2026-11-29')).toEqual({ reason: 'unvouched' })
    const d = await loadReport(db, 'u1', sleeves[0]!, { from: '2026-11-23', to: '2026-11-29' }, REPORT_NOW)
    expect(d.rows).toBeNull()
    expect(d.unavailable).toEqual({ reason: 'unvouched' })
    await noNa(d)
  })

  test('review #546 r2: when the latest read is not the close, the page does not claim split less fee is the balance', async () => {
    const db = memoryD1()
    seedReportAccount(db, undefined, { volatile: true })
    db.raw.exec('UPDATE account_snapshot_latest SET total_usdc = total_usdc + 30000, idle_usdc = idle_usdc + 30000 WHERE chain_id = 8453')
    const acct = (await sleevesOfUser(db, 'u1'))[0]!
    const d = await loadReport(db, 'u1', acct, { from: '2026-10-31', to: '2026-11-29' }, REPORT_NOW)
    expect(d.placementFeeCents).toBeNull()
    expect(await noNa(d)).not.toContain('balance today,')
  })

  test('review #546 r2: money passing through an otherwise empty chain is checked against that chain\'s cover', async () => {
    // Base holds dust through the week, records no move in it, and its cover starts mid-week: an unrecorded deposit
    // could have landed there and been sent on. The week is not vouched (before: each chain with a close is in play).
    const db = memoryD1()
    seedReportAccount(db, undefined, { volatile: true, coverFrom: { 8453: 31 } })
    db.raw.exec("UPDATE account_daily SET total_close_usdc = 5000 WHERE chain_id = 8453 AND day >= '2026-11-20'")
    db.raw.exec("DELETE FROM account_flows WHERE flow_id LIKE 'out:%'")
    const acct = (await sleevesOfUser(db, 'u1'))[0]!
    const d = await loadReport(db, 'u1', acct, { from: '2026-11-23', to: '2026-11-29' }, REPORT_NOW)
    expect(d.rows).toBeNull()
    expect(d.unavailable).toEqual({ reason: 'before', since: dayOf(31) })
    await noNa(d)
  })

  test('review #546 r2: a dust base close still starts the period there; a mint is matched by block and amount', async () => {
    const db = memoryD1()
    seedReportAccount(db, undefined, { volatile: true, coverFrom: { 8453: 31 } })
    db.raw.exec("UPDATE account_daily SET total_close_usdc = 5000 WHERE chain_id = 8453 AND day >= '2026-11-20'")
    const sleeves = await sleevesOfUser(db, 'u1')
    // Base close on 22 Nov is dust: the period starts after it, before the cover (day 31 = 25 Nov).
    expect(await windowVouched(db, sleeves, [], '2026-11-22', '2026-11-23', '2026-11-29')).toEqual({ reason: 'before', since: dayOf(31) })
    // A mint into Monad with a transfer of another amount in the same block is not the owner's own.
    const db2 = memoryD1()
    seedReportAccount(db2, undefined, { volatile: true })
    const blk = (db2.raw.query("SELECT block_close AS b FROM account_daily WHERE chain_id = 143 AND day = '2026-11-25'").get() as { b: number }).b
    db2.raw.query(`UPDATE account_flow_cover SET mints_json = ? WHERE chain_id = 143`).run(JSON.stringify([{ block: blk, t: 1, usdc: '50000000' }]))
    db2.raw.query(`INSERT INTO yield_ledger_bridges (id, direction, account_key, env, amount_usdc, state, burn_block, burn_at, minted_block, minted_at, updated_at) VALUES ('bx', 'out', 'base-u1', 'prod', 20000000, 'minted', 1, '2026-11-25T08:00:00.000Z', ?, '2026-11-25T08:20:00.000Z', 'x')`).run(blk)
    const s2 = await sleevesOfUser(db2, 'u1')
    expect(await windowVouched(db2, s2, [], '2026-11-22', '2026-11-23', '2026-11-29')).toEqual({ reason: 'unvouched' })
    db2.raw.exec("UPDATE yield_ledger_bridges SET amount_usdc = 50000000 WHERE id = 'bx'")
    expect(await windowVouched(db2, s2, [], '2026-11-22', '2026-11-23', '2026-11-29')).toBeNull()
  })

  test('review #546 r2: with net deposited complete the period\'s own cover is still checked (fail closed)', async () => {
    const db = memoryD1()
    seedReportAccount(db, undefined, { volatile: true })
    const acct = (await sleevesOfUser(db, 'u1'))[0]!
    const ok = await loadReport(db, 'u1', acct, { from: '2026-11-23', to: '2026-11-29' }, REPORT_NOW)
    expect(ok.rowsBasis).toBe('complete')
    expect(await windowVouched(db, await sleevesOfUser(db, 'u1'), [], '2026-11-22', '2026-11-23', '2026-11-29')).toBeNull()
  })

  test('a move of the period the operator cannot vouch for: no result, said in words', async () => {
    const db = memoryD1()
    seedReportAccount(db, undefined, { volatile: true, coverFrom: { 8453: 2, 143: 3 } })
    db.raw.query("INSERT INTO account_flows (chain_id, account_key, flow_id, kind, t_s, usd, updated_at) VALUES (8453, 'base-u1', 'gap:own-1', 'gap', ?, 0, 'x')").run(Date.parse('2026-11-26T10:00:00Z') / 1000)
    const acct = (await sleevesOfUser(db, 'u1'))[0]!
    const d = await loadReport(db, 'u1', acct, { from: '2026-11-23', to: '2026-11-29' }, REPORT_NOW)
    expect(d.rows).toBeNull()
    expect(d.unavailable).toEqual({ reason: 'gap' })
    expect(await noNa(d)).toContain('not on record yet')
  })
})
