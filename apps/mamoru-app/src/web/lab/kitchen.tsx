import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { useEffect, useMemo, useState } from 'react'
import { ApiContext } from '../api/client.ts'
import { fixtureClient } from '../fixtures/client.ts'
import { AreaChart, CATS, DayChart, Donut, EMERALD } from '../components/charts.tsx'
import { Chevron, Fig, Fold, LiveSync, Spark, TweenPct, TweenUsd } from '../components/motion.tsx'
import { showToast } from '../components/toast.tsx'
import { TokenMark } from '../components/token-mark.tsx'
import { AddressBlock, BasescanLink, Brand, Copy, Modal, Qr, Waiting } from '../components/ui.tsx'
import { InfoTip } from '../components/info-tip.tsx'
import { FIXTURE_ADDRESS } from '../fixtures/empty-account.ts'
import { KitchenComponents } from './kitchen-components.tsx'
import { Section, Spec, States } from './kitchen-kit.tsx'

// otto/mamoru#544: the kitchen sink. Every component of src/web/components (and the exported pieces of routes/) as the
// app renders it, with its variants and states, on one page, mounted at /dev/kitchen with VITE_FIXTURES=1 and at /kitchen behind the /ops flag kitchen_sink (lazy chunk, fetched only
// when the flag covers the session). Nothing here is a copy: the real components,
// the real stylesheet, the fixture client. A component that throws is shown as an error tile, never takes the page down.
// `docs/design/component-audit.md` is the written audit of what this page shows.

const TOKENS: { name: string; use: string }[] = [
  { name: 'paper', use: 'cards, bars, dialogs' },
  { name: 'rice', use: 'page background under the Kami A tile, light text on ink' },
  { name: 'ink', use: 'text, primary button' },
  { name: 'wash', use: 'hairlines and borders' },
  { name: 'emerald', use: 'accent, hover, focus ring, gain' },
  { name: 'stone', use: 'secondary text, kickers (below AA on paper)' },
  { name: 'muted', use: 'captions that must read (6:1)' },
  { name: 'alert', use: 'loss, errors' },
  { name: 'alert-ink', use: 'text on an alert tint' },
]

// Hex literals written in a stylesheet next to the tokens (bun scripts/design/type-census.ts --colors). Not tokens.
const OFF_TOKEN = ['#c9c1af', '#e6dfd0', '#f6f3ec', '#1d1c1a', '#a9b8ae', '#d2a9a5', '#f5e8cc', '#b7a27a', '#6c6859', '#8a5a14', '#c08a3e', '#5b7a99']

// Every distinct font size declared in the app, px at 16 px per rem (bun scripts/design/type-census.ts).
const SIZES = [9, 9.5, 9.6, 9.92, 10, 10.24, 10.5, 10.56, 10.88, 11, 11.2, 11.5, 11.52, 11.84, 12, 12.48, 12.8, 13, 13.12, 13.5, 13.6, 14, 14.08, 14.4, 14.72, 15, 15.2, 15.68, 16, 16.32, 16.8, 17, 17.6, 18, 18.4, 19.2, 20, 20.8, 21.6, 22, 24, 26, 26.4, 28, 28.8, 29.6, 30, 30.4, 32, 33.6, 34, 35.2, 36, 38, 40, 44, 44.8, 46, 54, 56, 60, 64, 72, 80, 104]

function Swatch({ name, value }: { name: string; value: string }) {
  return (
    <div className="grid grid-cols-[2.5rem_1fr] items-center gap-2">
      <span className="h-8 border border-wash" style={{ background: value }} />
      <span className="font-mono text-[0.72rem] leading-tight">
        {name}
        <br />
        <span className="text-muted">{value}</span>
      </span>
    </div>
  )
}

function useTokenValue(name: string): string {
  const [v, setV] = useState('')
  useEffect(() => setV(getComputedStyle(document.documentElement).getPropertyValue(`--color-${name}`).trim()), [name])
  return v
}

function TokenSwatch({ name, use }: { name: string; use: string }) {
  const v = useTokenValue(name)
  return (
    <div className="grid grid-cols-[2.5rem_1fr] items-center gap-2">
      <span className="h-10 border border-wash" style={{ background: `var(--color-${name})` }} />
      <span className="font-mono text-[0.72rem] leading-tight">
        <b>--color-{name}</b> {v}
        <br />
        <span className="text-muted">{use}</span>
      </span>
    </div>
  )
}

function Foundations() {
  return (
    <>
      <Section id="colour" title="Colour tokens" note="Read live from :root. The second block lists hex literals the stylesheets write instead of a token.">
        <Spec name="@theme tokens" file="src/web/styles.css (@theme)" wide>
          <div className="grid grid-cols-[repeat(auto-fill,minmax(15rem,1fr))] gap-3">
            {TOKENS.map((t) => (
              <TokenSwatch key={t.name} {...t} />
            ))}
          </div>
        </Spec>
        <Spec name="Off-token hex literals" file="*.css, charts.tsx, token-mark.tsx" note="Repeated hairline #c9c1af has no token; the chart categories live in charts.tsx." wide>
          <div className="grid grid-cols-[repeat(auto-fill,minmax(11rem,1fr))] gap-3">
            {OFF_TOKEN.map((h) => (
              <Swatch key={h} name="literal" value={h} />
            ))}
            {CATS.map((h, i) => (
              <Swatch key={h} name={`CATS[${i}]`} value={h} />
            ))}
            <Swatch name="EMERALD (charts)" value={EMERALD} />
          </div>
        </Spec>
      </Section>
      <Section id="type" title="Typography" note="The roles the app names, then every size it declares. Sizes under 12 px are marked.">
        <Spec name="Roles" file="styles.css (.kicker, .mono-label, .title), Tailwind in components" wide>
          <div className="grid gap-3">
            <p className="kicker">kicker · 0.68rem · mono · 0.16em · caps</p>
            <p className="mono-label m-0">mono-label · 0.78rem · mono · 0.05em · caps</p>
            <h1 className="m-0 text-[2rem] font-normal">h1 page title · 2rem serif</h1>
            <h2 className="m-0 text-[1.5rem] font-normal">h2 section title · 1.5rem serif</h2>
            <p className="m-0 text-base">Body · 1rem serif (Noto Serif). Mamoru keeps your capital working.</p>
            <p className="m-0 text-[0.95rem] text-muted">Caption · 0.95rem muted</p>
            <p className="m-0 font-mono text-[0.85rem]">Mono body · 0.85rem · IBM Plex Mono · 1,234.56 USDC</p>
            <p className="m-0 font-serif text-[2.4rem] leading-none tabular-nums">12,345.67</p>
          </div>
        </Spec>
        <Spec name="Every declared size" file="bun scripts/design/type-census.ts" note="65 distinct px values in the app. Red: under 12 px." wide>
          <div className="grid grid-cols-[repeat(auto-fill,minmax(14rem,1fr))] gap-x-4 gap-y-1">
            {SIZES.map((px) => (
              <div key={px} className="flex items-baseline gap-2 overflow-hidden whitespace-nowrap" data-kitchen-size={px}>
                <span className={`w-14 shrink-0 font-mono text-[0.72rem] ${px < 12 ? 'text-alert' : 'text-muted'}`}>{px}px</span>
                <span style={{ fontSize: `${px}px`, lineHeight: 1.15 }}>Mamoru 12,34</span>
              </div>
            ))}
          </div>
        </Spec>
      </Section>
      <Section id="space" title="Spacing, radius, borders" note="What the stylesheets use: 4 px steps in Tailwind, ad hoc rem in the hand-written CSS.">
        <Spec name="Spacing steps (Tailwind 0.25rem)" file="Tailwind utilities in components/*.tsx">
          <div className="grid gap-1">
            {[1, 2, 3, 4, 6, 8, 10, 12, 16].map((n) => (
              <div key={n} className="flex items-center gap-2 font-mono text-[0.72rem]">
                <span className="w-16 text-muted">{n} · {n * 4}px</span>
                <span className="h-3 bg-emerald" style={{ width: `${n * 4}px` }} />
              </div>
            ))}
          </div>
        </Spec>
        <Spec name="Radius and borders in use" file="styles.css, top-row.css, ui.tsx">
          <States
            rows={[
              ['0 (cards)', <span key="a" className="h-10 w-24 border border-wash" />],
              ['3-4 px', <span key="b" className="h-10 w-24 rounded-[4px] border border-wash" />],
              ['999 (pill)', <span key="c" className="h-10 w-24 rounded-full border border-wash" />],
              ['40 px (tr-pill)', <span key="d" className="h-10 w-24 rounded-[40px] border border-wash" />],
              ['1.5 px ink', <span key="e" className="h-10 w-24 border-[1.5px] border-ink" />],
              ['4 px bottom', <span key="f" className="h-10 w-24 border-[1.5px] border-b-4 border-ink" />],
            ]}
          />
        </Spec>
      </Section>
    </>
  )
}

function Motion() {
  const [n, setN] = useState(1234.5)
  const [sync, setSync] = useState(Date.now() - 20_000)
  return (
    <Section id="motion" title="Motion" note="The keyframes in styles.css and the motion helpers. Reduced motion switches them off (media query in styles.css).">
      <Spec name="Waiting (pulse)" file="components/ui.tsx">
        <Waiting>Waiting for the passkey</Waiting>
      </Spec>
      <Spec name="TweenUsd / TweenPct (count up)" file="components/motion.tsx">
        <div className="grid gap-2">
          <p className="m-0 font-serif text-[2rem] tabular-nums">
            <TweenUsd raw={BigInt(Math.round(n * 1_000_000))} countUp />
          </p>
          <p className="m-0 text-[1.2rem]">
            <TweenPct value={n / 100} countUp />
          </p>
          <button type="button" className="chipbtn w-fit" onClick={() => setN((v) => v + 500)}>
            +500
          </button>
        </div>
      </Spec>
      <Spec name="Fold (panel) + Chevron" file="components/motion.tsx" note="The whole head is the control; the body height animates.">
        <div className="grid gap-3">
          <Fold head={<span>Panel head</span>} status={<p className="m-0 px-4 text-[0.85rem] text-muted">Status line stays visible.</p>}>
            <p className="m-0 border border-wash p-3 text-[0.9rem]">Folded content. Height animates, content stays mounted.</p>
          </Fold>
          <Fold head={<span>With words</span>} toggle={{ show: 'SHOW +', hide: 'HIDE −' }} defaultOpen>
            <p className="m-0 p-3 text-[0.9rem]">Open by default.</p>
          </Fold>
          <span className="flex items-center gap-3 font-mono text-[0.72rem]">
            <Chevron open={false} /> closed <Chevron open /> open <Chevron open={false} dir="right" /> right
          </span>
        </div>
      </Spec>
      <Spec name="Fig (masked amount)" file="components/motion.tsx">
        <p className="m-0 font-mono">
          <Fig text="1,234.56" /> USDC
        </p>
      </Spec>
      <Spec name="LiveSync" file="components/motion.tsx" note="The refresh ring and its label.">
        <States
          rows={[
            ['idle', <LiveSync key="a" updatedAt={sync} intervalMs={60_000} fetching={false} down={false} onRefresh={() => setSync(Date.now())} />],
            ['fetching', <LiveSync key="b" updatedAt={sync} intervalMs={60_000} fetching down={false} onRefresh={() => undefined} />],
            ['down', <LiveSync key="c" updatedAt={sync - 600_000} intervalMs={60_000} fetching={false} down onRefresh={() => undefined} />],
          ]}
        />
      </Spec>
      <Spec name="Spark" file="components/motion.tsx">
        <Spark values={[3, 4, 3.5, 5, 6, 5.5, 7]} width={120} height={32} />
      </Spec>
    </Section>
  )
}

const dayRows = (n: number, f: (i: number) => number) =>
  Array.from({ length: n }, (_, i) => ({ day: new Date(Date.UTC(2026, 10, 1 + i)).toISOString().slice(0, 10), v: f(i) }))

function Charts() {
  const area = dayRows(30, (i) => 1000 + i * 12 + Math.sin(i / 3) * 20)
  const bars = dayRows(30, (i) => 0.4 + Math.abs(Math.sin(i / 2)) * 0.8).map((r) => ({ day: r.day, earned: r.v, apr: 4 + r.v * 3, avg: 5 + Math.cos(r.v) }))
  return (
    <Section id="charts" title="Charts" note="With fixture series. Hover or tap the plot for the tooltip.">
      <Spec name="AreaChart (axes)" file="components/charts.tsx">
        <AreaChart rows={area} h={180} axes label="Total value, USD" fmtAxis={(v) => v.toFixed(0)} fmtTip={(v) => `$${v.toFixed(2)}`} />
      </Spec>
      <Spec name="AreaChart (ends, Stats v4)" file="components/charts.tsx">
        <AreaChart rows={area} h={180} axes ends label="Total value, USD" fmtAxis={(v) => v.toFixed(0)} fmtTip={(v) => `$${v.toFixed(2)}`} />
      </Spec>
      <Spec name="AreaChart (schematic)" file="components/charts.tsx">
        <AreaChart rows={area} h={120} axes={false} label="Total value, USD" fmtTip={(v) => `$${v.toFixed(2)}`} />
      </Spec>
      <Spec name="DayChart (bars)" file="components/charts.tsx">
        <DayChart rows={bars} h={180} series={[{ key: 'earned', kind: 'bars' }]} label="Earned per day" fmtAxis={(v) => v.toFixed(1)} tip={(r) => <b>{r.earned.toFixed(2)}</b>} ends="labels" />
      </Spec>
      <Spec name="DayChart (dots + line)" file="components/charts.tsx">
        <DayChart
          rows={bars}
          h={180}
          series={[
            { key: 'apr', kind: 'dots' },
            { key: 'avg', kind: 'line' },
          ]}
          label="APR"
          fmtAxis={(v) => `${v.toFixed(0)}%`}
          tip={(r) => <b>{r.apr.toFixed(1)}%</b>}
        />
      </Spec>
      <Spec name="Donut" file="components/charts.tsx">
        <Donut
          rows={[
            { name: 'USDC', usd: 6200, pct: 62 },
            { name: 'WETH', usd: 2400, pct: 24, note: 'in WETH / USDC' },
            { name: 'cbBTC', usd: 1400, pct: 14 },
          ]}
          centre={{ value: '$10,000', label: 'total' }}
          fmtUsd={(v) => `$${v.toLocaleString('en-US')}`}
        />
      </Spec>
    </Section>
  )
}

function Basics() {
  const [open, setOpen] = useState<'plain' | 'titled' | null>(null)
  return (
    <>
      <Section id="marks" title="Marks and small pieces" note="Token marks, brand, address, QR, copy, explorer link, info popover.">
        <Spec name="Brand" file="components/ui.tsx">
          <Brand site="https://mamoru.lol" />
        </Spec>
        <Spec name="TokenMark" file="components/token-mark.tsx" note="28 px default; sizes 16, 20, 28, 40.">
          <div className="grid gap-2">
            {['USDC', 'USDT', 'WETH', 'ETH', 'cbBTC', 'EURC', 'JPYC', 'MON'].map((s) => (
              <div key={s} className="flex items-center gap-2 font-mono text-[0.72rem]">
                <span className="w-12 text-muted">{s}</span>
                {[16, 20, 28, 40].map((z) => (
                  <TokenMark key={z} symbol={s} size={z} />
                ))}
              </div>
            ))}
          </div>
        </Spec>
        <Spec name="AddressBlock / Copy / BasescanLink / Qr" file="components/ui.tsx">
          <div className="grid gap-3">
            <AddressBlock address={FIXTURE_ADDRESS} />
            <div className="flex items-center gap-2">
              <Copy text={FIXTURE_ADDRESS} />
              <Copy text={FIXTURE_ADDRESS} label="Copy address" />
              <BasescanLink tx={`0x${'a'.repeat(64)}`} />
            </div>
            <Qr text={FIXTURE_ADDRESS} size={132} />
          </div>
        </Spec>
        <Spec name="InfoTip (default / warn)" file="components/info-tip.tsx" note="Hover, tap or focus. One panel everywhere: mono 13 px on ink, never clipped, flips and stays inside the screen.">
          <div className="grid gap-3">
            <p className="m-0 flex items-center gap-2">
              What is APR
              <InfoTip label="About APR">The yearly rate your capital would earn if the last 30 days repeated. Not a promise.</InfoTip>
            </p>
            <p className="m-0 flex items-center gap-2">
              $9,824
              <InfoTip tone="warn" label="Last published value">Not updated since 2 Dec, 12:38 UTC. This is the last value Mamoru could confirm; it updates by itself when fresh data arrives.</InfoTip>
            </p>
          </div>
        </Spec>
        <Spec name="Modal (titled / plain)" file="components/ui.tsx">
          <div className="flex gap-2">
            <button type="button" className="act" onClick={() => setOpen('titled')}>
              Titled
            </button>
            <button type="button" className="act quiet" onClick={() => setOpen('plain')}>
              Plain
            </button>
          </div>
          <Modal open={open === 'titled'} onClose={() => setOpen(null)} title="A titled dialog">
            <p className="m-0">Body copy of the dialog. Escape or a click outside closes it.</p>
          </Modal>
          <Modal open={open === 'plain'} onClose={() => setOpen(null)} title="A plain dialog" plain>
            <p className="m-0">The content brings its own eyebrow; the title is read by screen readers only.</p>
          </Modal>
        </Spec>
        <Spec name="Toast" file="components/toast.tsx" note="Shows at the top of the page for 4 s; stops while hovered or focused.">
          <div className="flex gap-2">
            <button type="button" className="act" onClick={() => showToast({ text: 'Confirmed on Base. 25.00 USDC added.', href: 'https://basescan.org', linkLabel: 'View on Basescan' })}>
              With link
            </button>
            <button type="button" className="act quiet" onClick={() => showToast({ text: 'Copied.' })}>
              Text only
            </button>
          </div>
        </Spec>
      </Section>
    </>
  )
}

/**
 * The page with its own fixture API and query cache: whoever opens it (a flagged /ops session on a real build, or the
 * fixtures dev server), every component reads fixture data, never the account's own.
 */
export function KitchenPage() {
  const client = useMemo(() => new QueryClient({ defaultOptions: { queries: { retry: 0, refetchOnWindowFocus: false } } }), [])
  return (
    <ApiContext.Provider value={fixtureClient}>
      <QueryClientProvider client={client}>
        <Kitchen />
      </QueryClientProvider>
    </ApiContext.Provider>
  )
}

function Kitchen() {
  return (
    <main className="mx-auto w-[min(80rem,calc(100%-2rem))] pt-8 pb-28" data-testid="kitchen">
      <title>Mamoru · Kitchen sink</title>
      <p className="m-0 w-fit border border-ink px-2 py-1 font-mono text-[0.78rem] tracking-[0.08em] uppercase" data-testid="kitchen-note">
        Component catalogue · fixture data
      </p>
      <header className="mt-4 grid gap-2">
        <Brand />
        <h1 className="m-0 text-[2rem] font-normal">Kitchen sink</h1>
        <p className="m-0 max-w-[60rem] text-[0.95rem] text-muted">
          Every component, its variants and states, from the real source. Every figure here is a fixture, none is from an account. Opens at /kitchen for accounts under the /ops flag kitchen_sink, and at /dev/kitchen on the fixtures dev server. Hover and press states are live: use the pointer. The written audit is docs/design/component-audit.md.
        </p>
        <nav className="flex flex-wrap gap-x-4 gap-y-1 font-mono text-[0.78rem]" aria-label="Sections">
          {['colour', 'type', 'space', 'motion', 'buttons', 'marks', 'inputs', 'pills', 'dialogs', 'bands', 'rows', 'charts', 'nav'].map((s) => (
            <a key={s} href={`#${s}`} className="underline decoration-wash underline-offset-4">
              {s}
            </a>
          ))}
        </nav>
      </header>
      <Foundations />
      <Motion />
      <KitchenComponents />
      <Basics />
      <Charts />
    </main>
  )
}
