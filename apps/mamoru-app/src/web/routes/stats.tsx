// app.mamoru.lol/stats (spec 013 amendment A1; v4 layout approved by Ot and Rowan on 30 Nov, otto/mamoru#474): every
// Mamoru account added up, public, no session. Total value and where it sits, what it earns, whether the return holds,
// then the accounts. A block whose figures the API did not send (incomplete, stale or backed by fewer than 3 accounts)
// is not drawn.
import type { StatsFigure, StatsSlice, StatsView, StatsWindow } from '@mamoru/domain'
import { Link } from '@tanstack/react-router'
import { useEffect, useRef, useState, type ReactNode } from 'react'
import { useSession, useStats } from '../api/queries.ts'
import { AreaChart, CATS, dayLabel, DayChart } from '../components/charts.tsx'
import { TopNav } from '../components/nav.tsx'
import { SiteFooter } from '../components/site-footer.tsx'
import { TabHead, TabSkeleton } from '../components/tabs.tsx'
import { InfoTip } from '../components/info-tip.tsx'
import { OtherTip } from '../components/other-tip.tsx'
import { windowCopy, windowState } from '../lib/apr-window.ts'
import '../stats.css'

const usd = (v: number) => (Math.abs(v) >= 100 ? `$${Math.round(v).toLocaleString('en-US')}` : `$${v.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`)
/** Earned figures keep their cents (mockup v4: $680.12). */
const usdCents = (v: number) => `$${v.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`
const axisUsd = (v: number) => (v >= 1000 ? `$${(v / 1000).toFixed(v % 1000 ? 1 : 0)}K` : v >= 1 || v === 0 ? `$${Math.round(v)}` : `$${v.toFixed(2)}`)
const pct = (v: number, d = 1) => `${v.toFixed(d)}%`

const reducedMotion = () => typeof matchMedia === 'function' && matchMedia('(prefers-reduced-motion: reduce)').matches

/** A figure that eases from what it showed to the new value (0.6 s), so a fresh read shows as a change, not a jump. */
function Num({ value, fmt }: { value: number; fmt: (v: number) => string }) {
  const [shown, setShown] = useState(value)
  const from = useRef(value)
  useEffect(() => {
    const start = from.current
    if (start === value || reducedMotion()) {
      from.current = value
      setShown(value)
      return
    }
    let raf = 0
    const t0 = performance.now()
    const step = (t: number) => {
      const k = Math.min(1, (t - t0) / 600)
      const v = start + (value - start) * (1 - (1 - k) ** 3)
      from.current = v
      setShown(k < 1 ? v : value)
      if (k < 1) raf = requestAnimationFrame(step)
    }
    raf = requestAnimationFrame(step)
    return () => cancelAnimationFrame(raf)
  }, [value])
  return <>{fmt(shown)}</>
}

export const statsCopy = {
  value: 'Total value',
  depositsTip: 'Value held in every Mamoru account, on every chain: positions, vaults, uncollected fees and money not placed yet.',
  working: 'Money working',
  workingTip: 'Share of all deposits placed in liquidity pools and lending vaults right now. The rest is idle: new deposits in progress, or waiting for pool depth or limits.',
  // otto/mamoru#618: once some account holds bitcoin on purpose.
  workingTipHeld: 'Share of all deposits placed in liquidity pools and lending vaults right now. The rest is bitcoin some accounts hold, or idle: new deposits in progress, or waiting for pool depth or limits.',
  earned24h: 'Earned in the last 24h',
  earned24hTip: 'Fees and vault yield earned in the last 24 hours, every token valued in US dollars.',
  totalEarned: 'Total earned',
  totalEarnedTip: 'All fees and vault yield earned since launch, every token valued in US dollars.',
  apr30d: 'APR · 30-day avg',
  apr30dTip: 'What the money working earned over the last 30 days, as a yearly rate, weighted by capital, before compounding.',
  depositsChartTip: "Value held in every account at each day's close, UTC.",
  perDay: 'Earned per day',
  perDayTip: 'Fees and vault yield earned each UTC day, in US dollars.',
  byAsset: 'By asset',
  byChain: 'By chain',
  apr: 'APR over time · total',
  aprTip: 'Each dot is one day: what a dollar working earned that day, as a yearly rate. The line is the 7-day average, which shows whether a rate holds.',
  accounts: 'Total accounts',
  accountsTip: 'Accounts created in Mamoru.',
  average: 'Average account',
  averageTip: 'Average value of an account with funds.',
  largest: 'Largest account',
  largestTip: 'Value of the largest single account. No account is named.',
  signIn: 'Sign in',
  na: 'n/a',
  today: 'Today',
  /** otto/mamoru#518 (prototype v26e): a card showing its last value because the figure is withheld now. */
  staleLabel: 'Not updated',
  stale: (at: string) => `Not updated since ${at}. This is the last value Mamoru could confirm; it updates by itself when fresh data arrives.`,
  /** otto/mamoru#518 (Ot, 5 Dec): an average over the days of its window that have data points. */
  ...windowCopy,
  gapApr: 'No data points on this date. The 7-day average here comes from the days around it.',
  gapDay: 'No data points on this date.',
  /** otto/mamoru#518 (review of 78bc4da): a gap day with too few days around it for a 7-day figure either. */
  gapAprNone: 'No data points on this date, and too few days around it for a 7-day average.',
  failed: 'Stats did not load.',
  retry: 'Try again',
  /** otto/mamoru#474 (Ot, 9 Dec): one time for the page, near the title; a figure shows its own only when it is older. */
  updated: (label: string) => `Updated ${label}`,
  source: 'Read from Base and Monad. Accounts are added up; any group of fewer than 3 accounts is shown inside a larger one.',
}

/** A label and its ⓘ: the ⓘ stays with the last word wherever the label wraps, the same on every card and block. */
function Titled({ text, tipLabel, tip }: { text: string; tipLabel: string; tip: ReactNode }) {
  const cut = text.lastIndexOf(' ')
  return (
    <>
      {cut === -1 ? null : text.slice(0, cut + 1)}
      <span className="sx-tend">
        {text.slice(cut + 1)}
        <InfoTip label={tipLabel}>{tip}</InfoTip>
      </span>
    </>
  )
}

function Lab({ children, tip }: { children: string; tip: string }) {
  return (
    <span className="sx-lab">
      <Titled text={children} tipLabel={`How "${children}" is computed`} tip={tip} />
    </span>
  )
}

type Split = 'asset' | 'chain'

/** Mockup v4 colours: assets in the chart order, chains emerald then blue; "Other" is always stone. */
const ORDER: Record<Split, readonly string[]> = { asset: [CATS[0]!, CATS[1]!, CATS[2]!], chain: [CATS[0]!, CATS[2]!, CATS[1]!] }
const colourOf = (mode: Split, key: string, i: number) => (key === 'Other' ? CATS[3]! : ORDER[mode][i % ORDER[mode].length]!)

/** The hero bar (otto/mamoru#455): the split by asset (default) or by chain, as one bar and its keys. */
function SplitBar({ byToken, byChain }: { byToken?: StatsSlice[]; byChain?: StatsSlice[] }) {
  const [want, setWant] = useState<Split>('asset')
  const options: { v: Split; label: string }[] = []
  if (byToken?.length) options.push({ v: 'asset', label: statsCopy.byAsset })
  if (byChain?.length) options.push({ v: 'chain', label: statsCopy.byChain })
  if (!options.length) return null
  // A refresh can drop the chosen split: fall back to the one that is there, never a blank bar.
  const mode: Split = options.some((o) => o.v === want) ? want : options[0]!.v
  const rows = (mode === 'asset' ? byToken : byChain)!
  return (
    <section className="sx-split" aria-label={mode === 'asset' ? statsCopy.byAsset : statsCopy.byChain}>
      <Toggle label="Split" value={mode} options={options} onChange={setWant} />
      <div className="sx-alloc" role="img" aria-label={rows.map((p) => `${p.key} ${usd(p.usd)}, ${pct(p.pct, 0)}`).join('; ')} data-testid="stats-split">
        {rows.map((p, i) => (
          <span key={p.key} style={{ flex: p.usd, background: colourOf(mode, p.key, i), animationDelay: `${i * 60}ms` }} title={`${p.key}: ${usd(p.usd)}`} />
        ))}
      </div>
      <ul className="sx-alloc-keys">
        {rows.map((p, i) => (
          <li key={p.key}>
            <span className="n">
              <span className="sw" style={{ background: colourOf(mode, p.key, i) }} />
              {p.key}
              <OtherTip slice={p} amount={(x) => usd(x.usd)} />
            </span>
            <span className="v">
              {usd(p.usd)}
              <small>{pct(p.pct, 0)}</small>
            </span>
          </li>
        ))}
      </ul>
    </section>
  )
}

/**
 * otto/mamoru#518 (prototype v26e, review of 80225a1): the hero figures behave as the cards. A figure withheld now keeps
 * its last published value with its date and the amber ⓘ, so Total value never drops the section and Money working, a
 * share of two figures, shows only while both are published now.
 */
function Hero({ v }: { v: StatsView }) {
  const last = v.last ?? {}
  const dep = v.snapshots.totalDeposits ?? last.totalDeposits
  const depStale = !v.snapshots.totalDeposits && !!last.totalDeposits
  // Reviews of d5e7e1a and 1cd3620: a share is shown only when both figures are published now. A retained Money working
  // is never divided by any Total value (equal timestamps do not prove the same read), so it could show a share that
  // was never true; withheld, it is left out until it is published again.
  const work = v.snapshots.moneyWorking && v.snapshots.totalDeposits ? v.snapshots.moneyWorking : undefined
  const held = !!v.distributions.byPlace?.some((p) => p.key === 'Held bitcoin')
  if (!dep) return null
  return (
    <section className="sx-hero" aria-labelledby="sx-dep">
      <Stat size="big" id="deposits" labelId="sx-dep" name={statsCopy.value} tip={statsCopy.depositsTip} shown={dep} stale={depStale} fmt={usd} />
      {work && dep.value > 0 ? (
        <Stat size="wv" id="working" name={statsCopy.working} tip={held ? statsCopy.workingTipHeld : statsCopy.workingTip} shown={{ value: (work.value / dep.value) * 100, dataAsOf: dep.dataAsOf }} stale={false} fmt={(v) => `${Math.round(v)}%`} className="sx-working" />
      ) : null}
    </section>
  )
}

/**
 * otto/mamoru#474 (Ot, 9 Dec): the one figure of the page, from the hero to the cards. Label and ⓘ, the value (easing to
 * a new read), and under it nothing: the page says when it was updated. Only a value kept from an earlier read (the amber
 * ⓘ, #518) carries its own date. With no value ever published, n/a.
 */
function Stat({ size, id, labelId, name, tip, shown, stale, fmt, window, className }: {
  size: 'big' | 'wv' | 'val'
  id: string
  labelId?: string
  name: string
  tip: string
  shown: StatsFigure | undefined
  stale: boolean
  fmt: (v: number) => string
  window?: { w?: StatsWindow; published: boolean }
  className?: string
}) {
  const valueClass = { big: 'sx-big', wv: 'sx-wv', val: 'sx-val' }[size]
  return (
    <div className={`sx-stat${className ? ` ${className}` : ''}`}>
      <div id={labelId}>
        <Lab tip={tip}>{name}</Lab>
      </div>
      <div className={`${valueClass}${shown ? '' : ' sx-na'}`} data-testid={`stats-${id}`} data-stale={stale ? 'true' : undefined}>
        {shown ? <Num value={shown.value} fmt={fmt} /> : statsCopy.na}
        {shown && stale ? <StaleMark at={shown.dataAsOf} /> : null}
      </div>
      {shown && stale ? (
        <div className="sx-asof" data-testid={`stats-${id}-asof`}>
          {asOfLabel(shown.dataAsOf)}
        </div>
      ) : null}
      {window ? <WindowNote w={window.w} published={window.published} id={id} /> : null}
    </div>
  )
}

/** A time as the page writes it (prototype v26e): "Today, 14:31 UTC", or "3 Dec, 12:38 UTC" on another UTC day. */
export function asOfLabel(at: string, now = Date.now()): string {
  const day = at.slice(0, 10)
  const time = `${new Date(at).toISOString().slice(11, 16)} UTC`
  return `${day === new Date(now).toISOString().slice(0, 10) ? statsCopy.today : dayLabel(day)}, ${time}`
}

/** otto/mamoru#518 (prototype v26e): the amber ⓘ beside a value that is the last one published; hover, focus or tap says since when. */
function StaleMark({ at }: { at: string }) {
  const since = `${dayLabel(at.slice(0, 10))}, ${new Date(at).toISOString().slice(11, 16)} UTC`
  return (
    <span className="sx-stale">
      <InfoTip tone="warn" label={statsCopy.staleLabel}>
        {statsCopy.stale(since)}
      </InfoTip>
    </span>
  )
}

type FigureItem = {
  id: string
  name: string
  tip: string
  /** The figure published now; absent when withheld. */
  fig?: StatsFigure
  /** otto/mamoru#518: its last published value, shown dated with the amber ⓘ while the figure is withheld. */
  last?: StatsFigure
  fmt: (v: number) => string
  /** otto/mamoru#518: never dropped; withheld with no value ever published, it says n/a. */
  keep?: boolean
  /** otto/mamoru#518: an average's window when a day had no data points: how many days it covers, or why it is withheld. */
  window?: StatsWindow
}

/** otto/mamoru#518: the faint line under an average: the days it covers when one was missing, or why it is not shown. */
function WindowNote({ w, published, id }: { w?: StatsWindow; published: boolean; id: string }) {
  const note = windowState(w, published)
  if (!note) return null
  return (
    <div className="sx-asof sx-win" data-testid={`stats-${id}-window`}>
      {note.text}
      <InfoTip label={`About "${note.text}"`}>{note.tip}</InfoTip>
    </div>
  )
}

function Figures({ items, label }: { items: FigureItem[]; label: string }) {
  const shown = items.filter((x) => x.fig || x.last || x.keep)
  if (!shown.length) return null
  return (
    <section className={`sx-figs n${shown.length}`} aria-label={label}>
      {shown.map((x) => (
        <Stat key={x.id} size="val" id={x.id} name={x.name} tip={x.tip} shown={x.fig ?? x.last} stale={!x.fig && !!x.last} fmt={x.fmt} window={{ w: x.window, published: !!x.fig }} className="sx-fig" />
      ))}
    </section>
  )
}

function Block({ id, title, tip, side, children }: { id: string; title: string; tip: string; side?: ReactNode; children: ReactNode }) {
  return (
    <div className="sx-block" aria-labelledby={id}>
      <header className="sx-bh">
        <h2 id={id}>
          <Titled text={title} tipLabel={`About "${title}"`} tip={tip} />
        </h2>
        {side}
      </header>
      {children}
    </div>
  )
}

/** Text tabs with the chosen one underlined (APR over time's period). */
function Seg<T extends string | number>({ label, value, options, onChange }: { label: string; value: T; options: { v: T; label: string }[]; onChange: (v: T) => void }) {
  return (
    <div className="sx-seg" role="group" aria-label={label}>
      {options.map((o) => (
        <button key={String(o.v)} type="button" aria-pressed={o.v === value} onClick={() => onChange(o.v)}>
          {o.label}
        </button>
      ))}
    </div>
  )
}

/** A boxed two-way switch, the chosen side filled (the hero bar's By asset / By chain). */
function Toggle<T extends string>({ label, value, options, onChange }: { label: string; value: T; options: { v: T; label: string }[]; onChange: (v: T) => void }) {
  return (
    <div className="sx-tg" role="group" aria-label={label}>
      {options.map((o) => (
        <button key={o.v} type="button" aria-pressed={o.v === value} onClick={() => onChange(o.v)}>
          {o.label}
        </button>
      ))}
    </div>
  )
}

/** APR over time (otto/mamoru#435): the total only, with a period selector. */
function AprBlock({ apr, asOf }: { apr: NonNullable<StatsView['series']['apr']>; asOf: string | null }) {
  const [range, setRange] = useState<number>(0)
  // otto/mamoru#518: a day with no data points has no daily dot; the API gives it the 7-day figure from the days around
  // it, and any other day it does not send stays as an empty day, so the points keep their dates. Both are marked.
  const all = withGaps(apr.all) as typeof apr.all
  const rows = range ? all.slice(-range) : all
  if (!apr.all.length) return null
  const today = asOf?.slice(0, 10)
  return (
    <section className="sx-apr">
      <Block
        id="sx-apr"
        title={statsCopy.apr}
        tip={statsCopy.aprTip}
        side={
          <Seg
            label="Period"
            value={range}
            options={[
              { v: 7, label: '1W' },
              { v: 30, label: '1M' },
              { v: 0, label: 'ALL' },
            ]}
            onChange={setRange}
          />
        }
      >
        <DayChart
          rows={rows}
          h={240}
          ends="labels"
          label="APR by day and its 7-day average"
          fmtAxis={(v) => `${Math.round(v)}%`}
          series={[
            { key: 'apr', kind: 'dots' },
            { key: 'apr7d', kind: 'line' },
          ]}
          mark={(r) => r.apr === undefined}
          tip={(r) => (
            <>
              {dayLabel(r.day)}
              {r.day === today ? ' (today so far)' : ''}
              {r.apr7d !== undefined ? (
                <b>
                  {pct(r.apr7d)} <span className="sx-tip-sub">7-day average</span>
                </b>
              ) : null}
              {r.apr !== undefined ? `${pct(r.apr)} that day` : <span className="sx-tip-gap">{r.apr7d !== undefined ? statsCopy.gapApr : statsCopy.gapAprNone}</span>}
            </>
          )}
        />
        <p className="sx-key">
          <span className="k-line" />
          7-day average <span className="k-dot" />
          daily
        </p>
      </Block>
    </section>
  )
}

/**
 * otto/mamoru#474: a day the API does not publish (not known, or fewer than 3 owners) stays in the chart as an empty
 * day, so the bars keep their dates; the Total value line places its points by day itself.
 */
export function withGaps<R extends { day: string }>(rows: readonly R[]): (R | { day: string })[] {
  const out: (R | { day: string })[] = []
  for (const r of rows) {
    const prev = out[out.length - 1]
    if (prev) for (let t = Date.parse(`${prev.day}T00:00:00Z`) + 86_400_000; t < Date.parse(`${r.day}T00:00:00Z`); t += 86_400_000) out.push({ day: new Date(t).toISOString().slice(0, 10) })
    out.push(r)
  }
  return out
}

export function StatsBody({ v }: { v: StatsView }) {
  const s = v.snapshots
  const last = v.last ?? {}
  const d = v.distributions
  const series = v.series
  const tvl = series.totalDeposits
  const perDay = series.earnedPerDay ? withGaps(series.earnedPerDay) : undefined
  return (
    <>
      {v.dataAsOf ? (
        <p className="sx-updated" data-testid="stats-updated">
          {statsCopy.updated(asOfLabel(v.dataAsOf).replace(/^Today/, 'today'))}
        </p>
      ) : null}
      <Hero v={v} />
      <SplitBar byToken={d.byToken} byChain={d.byChain} />
      <Figures
        label="Earnings"
        items={[
          { id: 'earned24h', name: statsCopy.earned24h, tip: statsCopy.earned24hTip, fig: s.earned24h, last: last.earned24h, fmt: usdCents },
          { id: 'total-earned', name: statsCopy.totalEarned, tip: statsCopy.totalEarnedTip, fig: s.totalEarned, last: last.totalEarned, fmt: usdCents },
          // otto/mamoru#518: the APR card stays when the figure is withheld (fewer than 30 clean days, a late reading, an
          // older build's view): its last published value with the amber ⓘ, or n/a if none was ever published.
          { id: 'apr30d', name: statsCopy.apr30d, tip: statsCopy.apr30dTip, fig: s.apr30d, last: last.apr30d, fmt: (v) => pct(v), keep: true, window: v.aprWindow?.apr30d },
        ]}
      />
      {tvl?.length || perDay?.length ? (
        <section className="sx-two">
          {tvl && tvl.length > 1 ? (
            <Block id="sx-tvl" title={statsCopy.value} tip={statsCopy.depositsChartTip}>
              <AreaChart rows={tvl.map((r) => ({ day: r.day, v: r.usd }))} h={220} axes ends label="Total value at each day's close, USD" fmtAxis={axisUsd} fmtTip={usd} />
            </Block>
          ) : null}
          {perDay?.length ? (
            <Block id="sx-epd" title={statsCopy.perDay} tip={statsCopy.perDayTip}>
              <DayChart
                rows={perDay}
                h={220}
                ends="bare"
                label="Earned per day, USD"
                fmtAxis={axisUsd}
                series={[{ key: 'usd', kind: 'bars' }]}
                mark={(r) => !('usd' in r)}
                tip={(r) => (
                  <>
                    {'usd' in r ? <b>{usd(r.usd)}</b> : null}
                    {dayLabel(r.day)}
                    {'usd' in r ? null : <span className="sx-tip-gap">{statsCopy.gapDay}</span>}
                  </>
                )}
              />
            </Block>
          ) : null}
        </section>
      ) : null}
      {series.apr ? <AprBlock apr={series.apr} asOf={v.dataAsOf} /> : null}
      <Figures
        label="Accounts"
        items={[
          { id: 'accounts', name: statsCopy.accounts, tip: statsCopy.accountsTip, fig: s.totalAccounts, last: last.totalAccounts, fmt: (v) => Math.round(v).toLocaleString('en-US') },
          { id: 'average', name: statsCopy.average, tip: statsCopy.averageTip, fig: s.averageAccount, last: last.averageAccount, fmt: usd },
          { id: 'largest', name: statsCopy.largest, tip: statsCopy.largestTip, fig: s.largestAccount, last: last.largestAccount, fmt: usd },
        ]}
      />
      {v.dataAsOf ? (
        <p className="sx-src">
          <span className="ok" />
          {statsCopy.source}
        </p>
      ) : null}
    </>
  )
}

/**
 * otto/mamoru#595 (Ot, 9 Dec: a reload drew Stats three times): Stats is drawn by three frames, the public page while the
 * session is read, then the visitor's page or Home once it is known, and each swap mounts it again. Only the first draw
 * in this document animates in; later mounts (a frame swap, coming back to the tab) show the figures as they are.
 */
let statsDrawn = false
export const statsDrawnBefore = () => statsDrawn

/** The figures, or their skeleton on a first visit, or the failure with a retry. Public page and the signed-in Stats tab. */
export function StatsContent() {
  const stats = useStats()
  const [still] = useState(statsDrawnBefore)
  const shown = !!stats.data
  useEffect(() => {
    if (shown) statsDrawn = true
  }, [shown])
  return stats.data ? (
    <div className="sx-body" data-still={still || undefined}>
      <StatsBody v={stats.data} />
    </div>
  ) : stats.isError ? (
    <p className="err">
      {statsCopy.failed}{' '}
      <button type="button" className="underline" onClick={() => void stats.refetch()}>
        {statsCopy.retry}
      </button>
    </p>
  ) : (
    // otto/mamoru#517 (6): first visit only (later visits show the last read at once): the tabs' one loading look.
    <TabSkeleton />
  )
}

/** /stats without a session (otto/mamoru#510: signed in, Stats is a tab of Home and keeps its frame). */
export function StatsPage() {
  const session = useSession()
  return (
    <main className="page sx">
      <title>Mamoru · Stats</title>
      <TopNav
        live={
          session.isSuccess && !session.data?.accountKey ? (
            <Link to="/" search={{ signin: true }} className="sx-signin">
              {statsCopy.signIn}
            </Link>
          ) : null
        }
      />
      <TabHead tab="stats" />
      <StatsContent />
      <SiteFooter />
    </main>
  )
}
