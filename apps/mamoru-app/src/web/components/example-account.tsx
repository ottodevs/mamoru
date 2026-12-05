// otto/mamoru#521 (Ot, 3 Dec): an empty account can look at an example account, only when it asks for it (never by
// default). The amount is made up; every rate and share is Mamoru's own, from the public Stats payload (GET /api/stats,
// aggregates of every account), never a curve drawn for the example. Nothing here reads or writes the owner's account,
// and no action (add, withdraw, report) works on it: the frame's notice is the way to deposit or to leave.
import type { StatsSlice, StatsView, StatsWindow } from '@mamoru/domain'
import { windowState } from '../lib/apr-window.ts'
import { InfoPopover } from './ui.tsx'
import '../deposit-first.css'
import '../top-row.css'

/** The example's made-up amount, whole USDC. */
export const EXAMPLE_USDC = 10_000

export const exampleCopy = {
  kicker: 'Example',
  notice: `This is an example account: ${EXAMPLE_USDC.toLocaleString('en-US')} USDC at Mamoru's real rates. Add capital to see your own.`,
  add: 'Add capital',
  exit: 'Exit example',
  total: 'Example account',
  apr30: '30-day avg',
  apr7: '7-day avg',
  na: 'n/a',
  placedTitle: 'Placed like Mamoru money today',
  source: (asOf: string | null) => `Rates and shares: every Mamoru account, from Stats${asOf ? `, as of ${asOf}` : ''}. The amount is made up.`,
  positionsLine: 'Shares of all Mamoru money today, applied to the example amount.',
  history: 'An example account has no history.',
}

const usd2 = (v: number) => v.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })
const day = (iso: string | null | undefined) => (iso ? new Date(iso).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', timeZone: 'UTC' }) : null)

/** otto/mamoru#520: the same notice for a visitor without an account: the way in is opening one, not a deposit. */
export const visitorExampleCopy = {
  notice: `This is an example account: ${EXAMPLE_USDC.toLocaleString('en-US')} USDC at Mamoru's real rates, not your money. Open an account to see your own.`,
  add: 'Open account',
}

/** The frame's notice while the example shows: what it is, the way to deposit (or, for a visitor, to open an account), the way out. */
export function ExampleNotice({ onAdd, onExit, addOff = false, visitor = false }: { onAdd: () => void; onExit: () => void; addOff?: boolean; visitor?: boolean }) {
  return (
    <span className="ex-note" role="status" data-testid="example-notice">
      <span className="wc-note-k">{exampleCopy.kicker}</span>
      <span className="ex-note-t">{visitor ? visitorExampleCopy.notice : exampleCopy.notice}</span>
      <span className="ex-note-acts">
        <button type="button" className="tr-btn dark" onClick={onAdd} disabled={addOff} data-testid="example-add">
          {visitor ? visitorExampleCopy.add : exampleCopy.add}
        </button>
        <button type="button" className="chipbtn" onClick={onExit} data-testid="example-exit">
          {exampleCopy.exit}
        </button>
      </span>
    </span>
  )
}

function Places({ slices }: { slices: StatsSlice[] | undefined }) {
  if (!slices?.length) return <p className="ex-na">{exampleCopy.na}</p>
  return (
    <ul className="ex-places" data-testid="example-places">
      {slices.map((s) => (
        <li key={s.key}>
          <span className="ex-k">{s.key}</span>
          <span className="ex-pct">{s.pct.toFixed(1)}%</span>
          <span className="ex-amt">{usd2((EXAMPLE_USDC * s.pct) / 100)} USDC</span>
        </li>
      ))}
    </ul>
  )
}

/** otto/mamoru#518: an average whose window had a day with no data points says so in its ⓘ. */
function Rate({ pct, what, window }: { pct: number | undefined; what: string; window?: StatsWindow }) {
  const note = windowState(window, pct !== undefined)
  return (
    <div className="tr-apr">
      <p className={`n${pct === undefined ? ' na' : ''}`}>{pct === undefined ? exampleCopy.na : `${pct.toFixed(1)}%`}</p>
      <p className="c">
        <b>APR</b> · {what.toUpperCase()}
        {note ? <InfoPopover label={`About "${note.text}"`}>{`${note.text}. ${note.tip}`}</InfoPopover> : null}
      </p>
    </div>
  )
}

/** Portfolio or Positions of the example account. `stats` undefined while it loads. */
export function ExampleAccount({ stats, view }: { stats: StatsView | undefined; view: 'portfolio' | 'positions' }) {
  const asOf = day(stats?.dataAsOf)
  if (view === 'positions')
    return (
      <section className="ex" data-testid="example-positions">
        <p className="tr-lbl">{exampleCopy.placedTitle}</p>
        <p className="ex-sub">{exampleCopy.positionsLine}</p>
        <Places slices={stats?.distributions.byPlace} />
        <p className="ex-src">{exampleCopy.source(asOf)}</p>
      </section>
    )
  return (
    <section className="ex tr" data-testid="example-account">
      <div className="tr-main">
        <div className="tr-left">
          <div>
            <p className="tr-lbl">{exampleCopy.total}</p>
            <p className="tr-tv" data-testid="example-total">
              <span className="n">{usd2(EXAMPLE_USDC)}</span>
              <span className="u">USDC</span>
            </p>
          </div>
          <div className="tr-aprs">
            <Rate pct={stats?.snapshots.apr30d?.value} what={exampleCopy.apr30} window={stats?.aprWindow?.apr30d} />
            <Rate pct={stats?.snapshots.apr7d?.value} what={exampleCopy.apr7} window={stats?.aprWindow?.apr7d} />
          </div>
        </div>
        <div>
          <p className="tr-lbl sm">{exampleCopy.placedTitle}</p>
          <Places slices={stats?.distributions.byPlace} />
        </div>
      </div>
      <p className="ex-src">{exampleCopy.source(asOf)}</p>
    </section>
  )
}
