// otto/mamoru#476: the one A4 page of the account report, drawn from ReportData (data.ts) with the words of copy.ts.
// The grid is LAYOUT below (row heights, column shares, gaps): moving or resizing a block is a change there, and each
// block is one function that draws inside the box it is given. Palette and type follow the Portfolio (v32): paper,
// rice cards with a wash edge, serif titles and prose, mono figures; emerald for what the money earned, the blue of
// History for your own moves, amber for prices, the alert red for costs.
import { PdfDoc, wrap, textWidth, type PdfImage, type PdfPage, type Color } from './pdf.ts'
import { copy, dayLabel, money, signed } from './copy.ts'
import type { ReportData } from './data.ts'

export const C = { paper: '#f4f0e6', rice: '#f8f5ef', ink: '#0f0f0e', wash: '#d9d2c3', muted: '#5e5a52', stone: '#8a8578', emerald: '#2f5d50', alert: '#9b2c2c', blue: '#3d6b8a', amber: '#96641a', moveTint: '#eef0f2' } as const
const SERIF = 'Times-Roman' as const
const SERIF_B = 'Times-Bold' as const
const MONO = 'Courier' as const
const MONO_B = 'Courier-Bold' as const

/** The grid, in points (A4 is 595 x 842). */
export const LAYOUT = {
  margin: 34,
  gap: 8,
  header: 46,
  kpi: 70,
  rows: [
    { h: 172, cols: [0.56, 0.44], blocks: ['daily', 'how'] },
    { h: 108, cols: [0.56, 0.44], blocks: ['perDay', 'perPosition'] },
    { h: 98, cols: [1], blocks: ['money'] },
    { h: 138, cols: [0.33, 0.34, 0.33], blocks: ['engine', 'inRange', 'market'] },
  ],
  footer: 56,
} as const

type Box = { x: number; y: number; w: number; h: number }
type Ctx = { p: PdfPage; d: ReportData }
export type ReportImages = { logo?: PdfImage; seal?: PdfImage }
export type ReportPreset = 'last' | 'custom' | 'start'

function card(p: PdfPage, b: Box, title: string, ex: string, tint?: Color): number {
  p.rect(b.x, b.y, b.w, b.h, { fill: tint ?? C.rice, stroke: C.wash, width: 0.6, radius: 4 })
  p.text(b.x + 9, b.y + 15, title, { font: SERIF, size: 11 })
  return p.paragraph(b.x + 9, b.y + 25, ex, b.w - 18, { font: SERIF, size: 6.6, color: C.muted, leading: 8 }) + 2
}

/** Figures on an axis: "1,150" for big values, "0.5" for small ones. */
const tick = (v: number, step: number) => (step >= 100 ? Math.round(v / 100).toLocaleString('en-US') : (v / 100).toLocaleString('en-US', { maximumFractionDigits: step >= 10 ? 1 : 2 }))
function niceSteps(lo: number, hi: number, n = 4): number[] {
  const span = Math.max(hi - lo, 1)
  const raw = span / n
  const mag = 10 ** Math.floor(Math.log10(raw))
  const step = [1, 2, 2.5, 5, 10].map((m) => m * mag).find((s) => s >= raw) ?? raw
  const out: number[] = []
  for (let v = Math.ceil(lo / step) * step; v <= hi + 1e-9; v += step) out.push(Math.round(v))
  return out
}
const xLabels = (days: string[], max = 7) => {
  if (days.length <= max) return days.map((_, i) => i)
  const step = (days.length - 1) / (max - 1)
  return [...new Set(Array.from({ length: max }, (_, i) => Math.round(i * step)))]
}

function header({ p, d }: Ctx, b: Box, images: ReportImages, preset: ReportPreset) {
  let x = b.x
  if (images.logo) {
    p.image('ImLogo', x, b.y + 6, 24, 24 * (images.logo.height / images.logo.width))
    x += 30
  }
  x += p.text(x, b.y + 28, copy.wordmark, { font: SERIF, size: 26 }) + 8
  p.text(x, b.y + 27, copy.subtitle(d.range.days, preset), { font: SERIF, size: 11, color: C.muted })
  const r = b.x + b.w
  p.text(r, b.y + 10, copy.rangeLine(d.range.from, d.range.to, d.range.days), { font: MONO, size: 7, color: C.muted, align: 'right' })
  p.text(r, b.y + 20, copy.accountLine(d.account.key, d.account.chains, d.account.preset), { font: MONO, size: 7, color: C.muted, align: 'right' })
  if (d.status === 'partial') p.text(r, b.y + 30, copy.partialLine, { font: MONO_B, size: 7, color: C.alert, align: 'right' })
  p.line(b.x, b.y + b.h - 4, r, b.y + b.h - 4, { stroke: C.ink, width: 0.8 })
}

function lead({ p, d }: Ctx, b: Box): number {
  const text = d.rows
    ? `${copy.lead({ yieldC: d.rows.yieldCents, priceC: d.rows.priceCents, feeC: -d.rows.feeCents, networkC: -d.rows.networkCents, resultC: d.rows.resultCents, resultPct: d.resultPct, depC: d.moves.depositCents, wdC: d.moves.withdrawalCents })}${d.rowsBasis === 'recorded' ? ` ${copy.leadRecorded}` : ''}`
    : copy.leadNoRows(copy.why(d.unavailable))
  return p.paragraph(b.x, b.y + 11, text, b.w, { font: SERIF, size: 9.6, leading: 12.5 })
}

/** "120" for a whole amount, "120.50" otherwise (the moves card holds two figures). */
const whole = (c: number) => (c % 100 === 0 ? money(c).replace(/\.00$/, '') : money(c))

function kpis({ p, d }: Ctx, b: Box) {
  const today = d.range.to === d.range.generatedAt.slice(0, 10)
  const r = d.rows
  // A figure that is not known says so in words, and the line under it says why (never a bare n/a).
  const k = r ?? d.known
  const why = copy.why(d.unavailable)
  const Why = why.charAt(0).toUpperCase() + why.slice(1)
  const cards: { label: string; value: string; ex: string; tint?: Color }[] = [
    { label: copy.kpi.balance(today, d.range.to), value: d.endCents !== null ? money(d.endCents) : copy.kpi.noRead, ex: d.endCents !== null ? copy.kpi.balanceEx(d.startCents ?? 0) : copy.why({ reason: 'no-value' }).replace(/^n/, 'N') },
    { label: copy.kpi.result, value: r ? signed(r.resultCents) : copy.kpi.pending, ex: r ? copy.kpi.resultEx(d.resultPct) : Why },
    { label: copy.kpi.yield, value: k ? signed(k.yieldCents) : copy.kpi.pending, ex: k ? copy.kpi.yieldEx(d.savingsMovedCents) : Why },
    { label: copy.kpi.price, value: r ? signed(r.priceCents) : copy.kpi.pending, ex: r ? copy.kpi.priceEx(d.assets) : 'What is left of the result once yield and costs are counted: it needs the result.' },
    { label: copy.kpi.moves, value: `+${whole(d.moves.depositCents)} / –${whole(d.moves.withdrawalCents)}`, ex: copy.kpi.movesEx, tint: C.moveTint },
    { label: copy.kpi.cost, value: k ? money(-k.feeCents) : copy.kpi.pending, ex: k ? copy.kpi.costEx(-k.networkCents) : Why },
  ]
  const g = 6
  const w = (b.w - g * (cards.length - 1)) / cards.length
  cards.forEach((c, i) => {
    const x = b.x + i * (w + g)
    p.rect(x, b.y, w, b.h, { fill: c.tint ?? C.rice, stroke: c.tint ? '#b9c3cd' : C.wash, width: 0.6, radius: 4 })
    let y = b.y + 12
    for (const line of wrap(c.label.toUpperCase(), MONO, 6, w - 14)) {
      p.text(x + 7, y, line, { font: MONO, size: 6, color: C.muted, spacing: 0.3 })
      y += 7.5
    }
    // The figure shrinks until it fits the card (the moves card holds two).
    let size = 11.5
    while (size > 6 && textWidth(c.value, MONO_B, size) > w - 22) size -= 0.5
    p.text(x + 7, y + 9, c.value, { font: MONO_B, size })
    p.text(x + w - 7, y + 9, '$', { font: MONO, size: 7, color: C.muted, align: 'right' })
    p.paragraph(x + 7, y + 20, c.ex, w - 14, { font: SERIF, size: 6.3, color: C.muted, leading: 7.6 })
  })
}

function dailyBlock({ p, d }: Ctx, b: Box) {
  const top = card(p, b, copy.daily.title, copy.daily.ex)
  const pts = d.daily
  if (pts.length < 2) return
  const plot = { x: b.x + 34, y: top + 10, w: b.w - 46, h: b.y + b.h - top - 26 }
  const vals = pts.flatMap((q) => [q.cents, ...(q.depCents !== undefined ? [q.depCents] : [])])
  let lo = Math.min(...vals)
  let hi = Math.max(...vals)
  const pad = Math.max((hi - lo) * 0.12, 100)
  lo -= pad
  hi += pad
  const X = (i: number) => plot.x + (i / (pts.length - 1)) * plot.w
  const Y = (v: number) => plot.y + plot.h - ((v - lo) / (hi - lo)) * plot.h
  const steps = niceSteps(lo, hi)
  const step = steps.length > 1 ? steps[1]! - steps[0]! : 100
  for (const v of steps) {
    p.line(plot.x, Y(v), plot.x + plot.w, Y(v), { stroke: C.wash, width: 0.4 })
    p.text(plot.x - 4, Y(v) + 2, tick(v, step), { font: MONO, size: 5.5, color: C.stone, align: 'right' })
  }
  for (const i of xLabels(pts.map((q) => q.day))) p.text(X(i), plot.y + plot.h + 9, dayLabel(pts[i]!.day).split(' ')[0]!, { font: MONO, size: 5.5, color: C.stone, align: 'center' })
  // Each move, on the day it closed in: a dotted rule and its amount.
  const byDay = new Map<string, number>()
  for (const m of d.moves.list) {
    const day = m.at.slice(0, 10)
    byDay.set(day, (byDay.get(day) ?? 0) + (m.kind === 'in' ? m.cents : -m.cents))
  }
  // Labels of moves a few days apart would overlap: the next one goes a line lower.
  let lastRight = -Infinity
  let row = 0
  for (const [day, c] of byDay) {
    const i = pts.findIndex((q) => q.day === day)
    if (i < 0 || !c) continue
    p.line(X(i), plot.y, X(i), plot.y + plot.h, { stroke: C.blue, width: 0.6, dash: [1.2, 1.6] })
    const label = `${signed(c).replace('.00', '')} ${c > 0 ? copy.daily.deposit : copy.daily.withdrawal}`
    const w = textWidth(label, MONO_B, 5.5)
    const cx = Math.max(plot.x + w / 2, Math.min(X(i), plot.x + plot.w - w / 2))
    row = cx - w / 2 < lastRight + 3 ? row + 1 : 0
    if (!row) lastRight = cx + w / 2
    p.text(cx, plot.y - 2 + row * 7, label, { font: MONO_B, size: 5.5, color: C.blue, align: 'center' })
  }
  const dep = pts.map((q, i) => [X(i), q.depCents] as const).filter((q): q is readonly [number, number] => q[1] !== undefined)
  if (dep.length > 1) {
    // Steps: the net put in holds until the day a move closes.
    const stepped: [number, number][] = []
    dep.forEach(([x, v], i) => {
      if (i) stepped.push([x, Y(dep[i - 1]![1])])
      stepped.push([x, Y(v)])
    })
    p.polyline(stepped, { stroke: C.stone, width: 0.8, dash: [2.5, 2] })
    p.text(dep[0]![0] + 30, Y(dep[0]![1]) - 2.5, copy.daily.netIn, { font: SERIF, size: 5.8, color: C.muted })
  }
  p.polyline(pts.map((q, i) => [X(i), Y(q.cents)] as const), { stroke: C.emerald, width: 1.4 })
  const first = pts[0]!
  const last = pts[pts.length - 1]!
  p.circle(X(0), Y(first.cents), 1.8, { fill: C.emerald })
  p.circle(X(pts.length - 1), Y(last.cents), 1.8, { fill: C.emerald })
  p.text(X(0) + 3, Y(first.cents) - 4, money(first.cents), { font: MONO_B, size: 6 })
  p.text(X(pts.length - 1) - 2, Y(last.cents) - 4, money(last.cents), { font: MONO_B, size: 6, align: 'right' })
}

function howBlock({ p, d }: Ctx, b: Box) {
  const top = card(p, b, copy.how.title, copy.how.ex)
  const r = d.rows
  const dep = d.moves.depositCents
  const wd = d.moves.withdrawalCents
  // The equation, coloured as the bars.
  let x = b.x + 9
  let y = top + 8
  const part = (s: string, color: Color = C.ink, font: typeof MONO | typeof MONO_B = MONO) => {
    const w = textWidth(s, font, 7.2)
    if (x + w > b.x + b.w - 9) {
      x = b.x + 9
      y += 9
    }
    p.text(x, y, s, { font, size: 7.2, color })
    x += w
  }
  if (r && d.startCents !== null && d.endCents !== null) {
    part(money(d.startCents))
    if (dep) part(` + ${money(dep)}`, C.blue, MONO_B)
    if (wd) part(` – ${money(wd)}`, C.blue, MONO_B)
    part(` ${r.yieldCents < 0 ? '–' : '+'} ${money(r.yieldCents)}`, r.yieldCents < 0 ? C.alert : C.emerald, MONO_B)
    part(` ${r.priceCents < 0 ? '–' : '+'} ${money(r.priceCents)}`, C.amber, MONO_B)
    if (r.networkCents) part(` – ${money(r.networkCents)}`, C.alert, MONO_B)
    part(` – ${money(r.feeCents)}`, C.muted)
    part(` = `)
    part(`${money(d.endCents)} $`, C.ink, MONO_B)
  }
  y += 12
  type Bar = { label: string; sub: string; c: number; color: Color } | { group: string }
  const firstDay = (kind: 'in' | 'out') => d.moves.list.find((m) => m.kind === kind)?.at.slice(0, 10) ?? null
  const nOf = (kind: 'in' | 'out') => d.moves.list.filter((m) => m.kind === kind).length
  const bars: Bar[] = [
    { group: copy.how.yours },
    { label: copy.how.deposits, sub: copy.how.count(nOf('in'), 'deposit', nOf('in') === 1 ? dayLabel(firstDay('in')!) : null), c: dep, color: C.blue },
    { label: copy.how.withdrawals, sub: copy.how.count(nOf('out'), 'withdrawal', nOf('out') === 1 ? dayLabel(firstDay('out')!) : null), c: -wd, color: C.blue },
  ]
  if (r) {
    bars.push({ group: copy.how.money })
    bars.push({ label: copy.how.earned, sub: copy.how.earnedSub, c: r.yieldCents, color: r.yieldCents < 0 ? C.alert : C.emerald })
    bars.push({ label: copy.how.price, sub: copy.how.priceSub(d.assets), c: r.priceCents, color: C.amber })
    if (r.networkCents) bars.push({ label: copy.how.network, sub: copy.how.networkSub, c: r.networkCents, color: C.alert })
    bars.push({ label: copy.how.fee, sub: copy.how.feeSub, c: r.feeCents, color: C.stone })
    bars.push({ label: copy.how.result, sub: copy.how.resultSub, c: r.resultCents, color: C.ink })
  }
  const zero = b.x + b.w * 0.5
  const half = b.w * 0.5 - 52
  const max = Math.max(1, ...bars.map((q) => ('c' in q ? Math.abs(q.c) : 0)))
  const groups = bars.filter((q) => 'group' in q).length
  const rowH = Math.min(13.5, (b.y + b.h - 4 - y) / (bars.length - groups * 0.4))
  const zeroTop = y - 4
  for (const q of bars) {
    if ('group' in q) {
      p.text(b.x + 9, y + 1, q.group, { font: MONO, size: 4.8, color: C.stone, spacing: 0.4 })
      y += rowH * 0.6
      continue
    }
    const w = Math.max(1.2, (Math.abs(q.c) / max) * half)
    const left = q.c < 0
    p.rect(left ? zero - w : zero, y - 3.5, w, 6, { fill: q.color })
    const fig = `${q.c < 0 ? '–' : '+'}${money(q.c)}`
    if (left) {
      p.text(zero - w - 3, y + 1.6, fig, { font: MONO_B, size: 5.6, align: 'right' })
      p.text(zero + 4, y, q.label, { font: SERIF, size: 6.4 })
      p.text(zero + 4, y + 5.5, q.sub, { font: SERIF, size: 4.8, color: C.muted })
    } else {
      p.text(zero + w + 3, y + 1.6, fig, { font: MONO_B, size: 5.6 })
      p.text(zero - 4, y, q.label, { font: SERIF, size: 6.4, align: 'right' })
      p.text(zero - 4, y + 5.5, q.sub, { font: SERIF, size: 4.8, color: C.muted, align: 'right' })
    }
    y += rowH
  }
  p.line(zero, zeroTop, zero, y - rowH + 6, { stroke: C.ink, width: 0.6 })
  // Without the result, the space of its bars says why, in words.
  if (!r) p.paragraph(b.x + 9, y + 6, copy.leadNoRows(copy.why(d.unavailable)).split(' The balance')[0]!, b.w - 18, { font: SERIF, size: 6.8, color: C.muted, leading: 8.4 })
}

function perDayBlock({ p, d }: Ctx, b: Box) {
  const top = card(p, b, copy.perDay.title, copy.perDay.ex)
  const pts = d.yieldByDay
  if (!pts.length) return
  const plot = { x: b.x + 30, y: top + 6, w: b.w - 42, h: b.y + b.h - top - 20 }
  const hi = Math.max(1, ...pts.map((q) => q.cents))
  const lo = Math.min(0, ...pts.map((q) => q.cents))
  const Y = (v: number) => plot.y + plot.h - ((v - lo) / (hi - lo)) * plot.h
  const steps = niceSteps(lo, hi, 3)
  const step = steps.length > 1 ? steps[1]! - steps[0]! : 1
  for (const v of steps) {
    p.line(plot.x, Y(v), plot.x + plot.w, Y(v), { stroke: C.wash, width: 0.4 })
    p.text(plot.x - 4, Y(v) + 2, tick(v, step), { font: MONO, size: 5.5, color: C.stone, align: 'right' })
  }
  const slot = plot.w / pts.length
  const bw = Math.max(1, slot * 0.7)
  pts.forEach((q, i) => {
    const x = plot.x + i * slot + (slot - bw) / 2
    const y0 = Y(0)
    const y1 = Y(q.cents)
    p.rect(x, Math.min(y0, y1), bw, Math.max(0.4, Math.abs(y1 - y0)), { fill: q.cents < 0 ? C.alert : C.emerald })
  })
  for (const i of xLabels(pts.map((q) => q.day))) p.text(plot.x + i * slot + slot / 2, plot.y + plot.h + 9, dayLabel(pts[i]!.day).split(' ')[0]!, { font: MONO, size: 5.5, color: C.stone, align: 'center' })
}

function tableRows(p: PdfPage, b: Box, y: number, rows: { label: string; sub?: string; value: string; bold?: boolean }[]) {
  const lineH = rows.some((r) => r.sub) ? 19 : 12
  rows.forEach((r, i) => {
    if (y + lineH > b.y + b.h - 2) return
    const lw = p.text(b.x + 9, y + 7, r.label, { font: r.bold ? SERIF_B : SERIF, size: 7.6 })
    if (r.sub) p.text(b.x + 9, y + 15, r.sub, { font: SERIF, size: 6.2, color: C.muted })
    const vf = r.bold ? MONO_B : MONO
    let size = 7.4
    while (size > 5 && textWidth(r.value, vf, size) > b.w - 18 - lw - 6) size -= 0.4
    p.text(b.x + b.w - 9, y + 7, r.value, { font: vf, size, align: 'right' })
    if (i < rows.length - 1) p.line(b.x + 9, y + lineH - 1, b.x + b.w - 9, y + lineH - 1, { stroke: C.wash, width: 0.4 })
    y += lineH
  })
}

function perPositionBlock({ p, d }: Ctx, b: Box) {
  const top = card(p, b, copy.perPosition.title, copy.perPosition.ex)
  const k = d.rows ?? d.known
  if (!k) return
  const sm = (c: number) => (c < 0 ? signed(c) : money(c))
  const rows = d.byPosition.map((q) => ({ label: `${q.label} · ${q.chain}`, value: `${sm(q.cents)} $` }))
  if (Math.abs(d.byPositionRest) >= 1) rows.push({ label: `${copy.perPosition.rest} · ${copy.perPosition.restSub}`, value: `${signed(d.byPositionRest)} $` })
  if (!rows.length) return void p.text(b.x + 9, top + 8, copy.perPosition.none, { font: SERIF, size: 7.4, color: C.muted })
  // As many rows as the card holds with the total under them; the rest are summed in one row, never dropped.
  const fit = Math.max(1, Math.floor((b.y + b.h - 2 - top) / 12) - 1)
  const restRow = Math.abs(d.byPositionRest) >= 1
  const hidden = d.byPosition.slice(fit - 1)
  const shown = rows.length > fit ? [...rows.slice(0, fit - 1), { label: copy.perPosition.other(hidden.length, restRow), value: `${sm(hidden.reduce((n, q) => n + q.cents, 0) + (restRow ? d.byPositionRest : 0))} $` }] : rows
  tableRows(p, b, top, [...shown, { label: copy.perPosition.total, value: `${sm(k.yieldCents)} $`, bold: true }])
}

const PLACE_COLORS = [C.emerald, C.amber, C.blue, '#6f6a5e', '#4f7a6c']
function moneyBlock({ p, d }: Ctx, b: Box) {
  const top = card(p, b, copy.money.title, copy.money.ex(d.placementCents, d.placementFeeCents))
  // Idle money is one row however many tokens and networks hold it ("Idle USDC, cbBTC, WMON · Base + Monad"); the card
  // holds five rows, so beyond that the smallest places are summed in one row, never dropped.
  const idle = d.placement.filter((q) => q.kind === 'idle')
  const placed = d.placement.filter((q) => q.kind !== 'idle')
  const toks = [...new Set(idle.map((q) => q.label.replace(/^Idle ?/, '')).filter(Boolean))].sort((a, b) => (a === 'USDC' ? -1 : b === 'USDC' ? 1 : 0))
  const chains = [...new Set(idle.map((q) => q.chain))].sort((a, b) => (a === 'Base' ? -1 : b === 'Base' ? 1 : 0))
  const idleRow = idle.length ? [{ label: toks.length ? `Idle ${toks.join(', ')}` : 'Idle', chain: chains.join(' + '), cents: idle.reduce((n, q) => n + q.cents, 0), pct: Math.round(idle.reduce((n, q) => n + q.pct, 0) * 10) / 10, kind: 'idle' as const }] : []
  const MAX = 5
  const room = MAX - idleRow.length
  const rest = placed.slice(room - 1)
  const places = [...(placed.length > room ? [...placed.slice(0, room - 1), { label: copy.money.more(rest.length), chain: [...new Set(rest.map((q) => q.chain))].join(' + '), cents: rest.reduce((n, q) => n + q.cents, 0), pct: Math.round(rest.reduce((n, q) => n + q.pct, 0) * 10) / 10, kind: 'pool' as const }] : placed), ...idleRow]
  if (!places.length) return void p.text(b.x + 9, top + 8, copy.money.none, { font: SERIF, size: 7.4, color: C.muted })
  const colorOf = (i: number) => (places[i]!.kind === 'idle' ? C.wash : PLACE_COLORS[i % PLACE_COLORS.length]!)
  let x = b.x + 9
  const W = b.w - 18
  const barY = top + 2
  places.forEach((q, i) => {
    const w = Math.max(2, (q.cents / Math.max(1, d.placementCents)) * W - 2)
    p.rect(x, barY, w, 12, { fill: colorOf(i), radius: 2 })
    if (w > 34 && q.kind !== 'idle') p.text(x + 5, barY + 8.4, `${q.pct.toLocaleString('en-US', { maximumFractionDigits: 1 })} %`, { font: MONO_B, size: 6.4, color: C.rice })
    x += w + 2
  })
  let y = barY + 18
  const lineH = Math.min(11, (b.y + b.h - 4 - y) / places.length)
  places.forEach((q, i) => {
    p.rect(b.x + 9, y + 1.5, 5, 5, { fill: colorOf(i), radius: 1 })
    const lw = p.text(b.x + 19, y + 6.5, `${q.label} · ${q.chain}`, { font: SERIF, size: 7.4 })
    if ('savingsCents' in q && q.savingsCents) {
      const s = copy.money.savings(q.savingsCents)
      const sw = textWidth(s, MONO, 5.8) + 8
      p.rect(b.x + 25 + lw, y - 0.5, sw, 8.6, { stroke: C.emerald, fill: '#e3ebe6', width: 0.5, radius: 4 })
      p.text(b.x + 29 + lw, y + 5.6, s, { font: MONO, size: 5.8, color: C.emerald })
    }
    p.text(b.x + b.w - 70, y + 6.5, `${money(q.cents)} $`, { font: MONO, size: 7.2, align: 'right' })
    p.text(b.x + b.w - 9, y + 6.5, `${q.pct.toLocaleString('en-US', { minimumFractionDigits: 1, maximumFractionDigits: 1 })} %`, { font: MONO, size: 7.2, align: 'right' })
    if (i < places.length - 1) p.line(b.x + 9, y + lineH - 1.5, b.x + b.w - 9, y + lineH - 1.5, { stroke: C.wash, width: 0.4 })
    y += lineH
  })
}

function engineBlock({ p, d }: Ctx, b: Box) {
  const top = card(p, b, copy.engine.title, copy.engine.ex)
  const e = d.engine
  // One row per gas token: its amount and, at each day's close, what it was worth in USDC.
  const gas = e.gas.length ? e.gas.map((g) => ({ label: copy.engine.gasOf(g.token), value: `${g.amount.toLocaleString('en-US', { maximumSignificantDigits: 2 })}${g.cents !== null ? ` · ${money(g.cents)} $` : ''}` })) : [{ label: copy.engine.gas, value: copy.engine.none }]
  tableRows(p, b, top, [
    { label: copy.engine.collects, value: String(e.collects) },
    { label: copy.engine.reRanges, value: String(e.reRanges) },
    { label: copy.engine.savings, value: d.savingsMovedCents !== null ? `${signed(d.savingsMovedCents)} $` : copy.engine.notRecorded },
    { label: copy.engine.bridges, value: e.bridges ? `${e.bridges} · ${money(e.bridgedCents)} $` : '0' },
    ...gas,
  ])
}

function inRangeBlock({ p, d }: Ctx, b: Box) {
  const top = card(p, b, copy.inRange.title, copy.inRange.ex)
  const rows = d.inRange
  if (!rows.length) return void p.paragraph(b.x + 9, top + 8, d.inRangeState === 'not-measured' ? copy.inRange.notMeasured : copy.inRange.none, b.w - 18, { font: SERIF, size: 7.4, color: C.muted, leading: 9 })
  // One row less when the note on a chain not measured takes its place.
  const shown = rows.slice(0, d.inRangeNotMeasured.length ? 3 : 4)
  tableRows(p, { ...b, h: top - b.y + shown.length * 12 + 4 }, top, shown.map((r) => ({ label: `${r.label} · ${r.chain}`, value: `${r.pct.toLocaleString('en-US', { maximumFractionDigits: 1 })} %` })))
  const out = rows.filter((r) => r.outHours >= 0.5)
  const missed = out.some((r) => r.missedCents === null) ? null : out.reduce((n, r) => n + (r.missedCents ?? 0), 0)
  let y = top + shown.length * 12 + 9
  if (d.inRangeNotMeasured.length) y = p.paragraph(b.x + 9, y, copy.inRange.notMeasuredOn(d.inRangeNotMeasured), b.w - 18, { font: SERIF, size: 6.4, color: C.muted, leading: 7.8 }) + 2
  if (!out.length) return void p.paragraph(b.x + 9, y, copy.inRange.allIn, b.w - 18, { font: SERIF, size: 6.6, leading: 8 })
  // The lead in bold mono, the rest of the sentence after it (mockup of 4 Dec).
  const lw = p.text(b.x + 9, y, copy.inRange.outLead, { font: MONO_B, size: 6 }) + 3
  const words = copy.inRange.out(out, missed, out.reduce((n, r) => n + r.backInRange, 0)).split(' ')
  let first = ''
  while (words.length && textWidth(first ? `${first} ${words[0]}` : words[0]!, SERIF, 6.6) <= b.w - 18 - lw) first = first ? `${first} ${words.shift()}` : words.shift()!
  p.text(b.x + 9 + lw, y, first, { font: SERIF, size: 6.6 })
  if (words.length) p.paragraph(b.x + 9, y + 8, words.join(' '), b.w - 18, { font: SERIF, size: 6.6, leading: 8 })
}

function marketBlock({ p, d }: Ctx, b: Box) {
  const top = card(p, b, copy.market.title, copy.market.ex(d.assets))
  const series = d.market.slice(0, 3)
  if (!series.length) return void p.paragraph(b.x + 9, top + 8, copy.market.none, b.w - 18, { font: SERIF, size: 7.4, color: C.muted })
  const h = (b.y + b.h - top - 14) / series.length
  series.forEach((s, k) => {
    const y0 = top + k * h
    const first = s.points[0]!
    const last = s.points[s.points.length - 1]!
    const fmt = (v: number) => v.toLocaleString('en-US', { maximumFractionDigits: v >= 100 ? 0 : v >= 1 ? 2 : 4 })
    p.text(b.x + 9, y0 + 6, `${s.token} ${copy.market.from(fmt(first.usd), fmt(last.usd))} $`, { font: MONO, size: 5.6, color: C.muted, spacing: 0.3 })
    const lo = Math.min(...s.points.map((q) => q.usd))
    const hi = Math.max(...s.points.map((q) => q.usd))
    const plot = { x: b.x + 9, y: y0 + 10, w: b.w - 18, h: h - 16 }
    p.polyline(s.points.map((q, i) => [plot.x + (i / (s.points.length - 1)) * plot.w, plot.y + plot.h - ((q.usd - lo) / Math.max(hi - lo, 1e-9)) * plot.h] as const), { stroke: C.muted, width: 0.9 })
  })
  const all = series[0]!.points
  p.text(b.x + 9, b.y + b.h - 6, dayLabel(all[0]!.day), { font: MONO, size: 5.4, color: C.stone })
  p.text(b.x + b.w - 9, b.y + b.h - 6, dayLabel(all[all.length - 1]!.day), { font: MONO, size: 5.4, color: C.stone, align: 'right' })
}

function footer({ p, d }: Ctx, b: Box, images: ReportImages) {
  p.line(b.x, b.y, b.x + b.w, b.y, { stroke: C.ink, width: 0.8 })
  const sealW = 46
  const colW = (b.w - sealW - 16) / 2
  const para = (x: number, title: string, body: string) => {
    let y = b.y + 10
    const tw = p.text(x, y, title, { font: SERIF_B, size: 6 }) + 2
    // The first line runs after the bold title; the rest use the whole column.
    const words = body.split(' ')
    let first = ''
    while (words.length && textWidth(first ? `${first} ${words[0]}` : words[0]!, SERIF, 6) <= colW - tw) first = first ? `${first} ${words.shift()}` : words.shift()!
    p.text(x + tw, y, first, { font: SERIF, size: 6, color: C.muted })
    y += 7.2
    if (words.length) y = p.paragraph(x, y, words.join(' '), colW, { font: SERIF, size: 6, color: C.muted, leading: 7.2 })
    return y
  }
  para(b.x, copy.foot.howTitle, copy.foot.how)
  let y = para(b.x + colW + 8, copy.foot.srcTitle, copy.foot.src(d.range.generatedAt.slice(0, 10)))
  if (d.notCounted.length) p.paragraph(b.x + colW + 8, y + 1, copy.foot.partial(d.notCounted.map((n) => copy.foot.notCounted[n] ?? n)), colW, { font: SERIF_B, size: 6, color: C.alert, leading: 7.2 })
  const sx = b.x + b.w - sealW + 8
  if (images.seal) p.image('ImSeal', sx + 2, b.y + 6, 34, 34)
  else p.rect(sx + 2, b.y + 6, 34, 34, { stroke: C.alert, width: 1.2, radius: 2 })
  p.text(sx + 19, b.y + 50, copy.wordmark, { font: SERIF, size: 10, align: 'center' })
}

const BLOCKS: Record<string, (ctx: Ctx, b: Box) => void> = { daily: dailyBlock, how: howBlock, perDay: perDayBlock, perPosition: perPositionBlock, money: moneyBlock, engine: engineBlock, inRange: inRangeBlock, market: marketBlock }

/** The report as PDF bytes. `preset` only names the period in the title ("last 30 days"). */
export async function renderReport(d: ReportData, opts: { images?: ReportImages; preset?: ReportPreset } = {}): Promise<Uint8Array> {
  const images = opts.images ?? {}
  const doc = new PdfDoc({ title: `Mamoru report ${d.range.from} to ${d.range.to}`, created: new Date(d.range.generatedAt) })
  if (images.logo) doc.addImage('ImLogo', images.logo)
  if (images.seal) doc.addImage('ImSeal', images.seal)
  const p = doc.addPage()
  p.rect(0, 0, p.width, p.height, { fill: C.paper })
  const ctx = { p, d }
  const { margin: m, gap } = LAYOUT
  const W = p.width - 2 * m
  let y = m
  header(ctx, { x: m, y, w: W, h: LAYOUT.header }, images, opts.preset ?? 'custom')
  y += LAYOUT.header
  y = lead(ctx, { x: m, y, w: W, h: 0 }) + 2
  kpis(ctx, { x: m, y, w: W, h: LAYOUT.kpi })
  y += LAYOUT.kpi + gap
  for (const row of LAYOUT.rows) {
    let x = m
    const free = W - gap * (row.cols.length - 1)
    row.blocks.forEach((name, i) => {
      const w = free * row.cols[i]!
      BLOCKS[name]!(ctx, { x, y, w, h: row.h })
      x += w + gap
    })
    y += row.h + gap
  }
  footer(ctx, { x: m, y: Math.max(y, p.height - m - LAYOUT.footer), w: W, h: LAYOUT.footer }, images)
  return doc.save()
}
