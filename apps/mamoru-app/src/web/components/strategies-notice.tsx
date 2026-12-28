// otto/mamoru#617 (spec 019 ST-10, ST-14): the notice on Portfolio and the strategy on Positions. Apart from the stage they
// open, which loads when it is needed.
import { strategiesCopy, type StrategyId } from '../lib/strategies.ts'
import { SignBanner, type BannerPos } from './sign-banner.tsx'

/** The notice on Portfolio, in the place and the colour of the signature band. It asks for no signature: no lock. */
export function StrategiesNotice({ onOpen, pos = null }: { onOpen: () => void; pos?: BannerPos | null }) {
  const { kicker, sentence, open } = strategiesCopy.notice
  return <SignBanner testid="strategies-notice" kicker={kicker} sentence={sentence} label={open} onSign={onOpen} btnTestid="strategies-open" pos={pos} icon={<path d="M11 19v-6M11 13 5 7M11 13l6-6M5 11V7h4M13 7h4v4" />} />
}

/** ST-14, on Positions: the strategy in force, the change while it runs, and the way to choose another one. */
export function StrategyRow({ strategy, state, onChange }: { strategy: StrategyId | null; state: 'moving' | 'signing' | 'set'; /** Absent for who may only look. */ onChange?: () => void }) {
  const { row, of } = strategiesCopy
  return (
    <div className="st-row" data-testid="strategy-row" data-state={state}>
      <p className="st-now">
        <span className="wc-kicker">{row.label}</span>
        <span className="st-name">{strategy ? of[strategy].name : row.pools}</span>
      </p>
      <p className="st-state" role="status">
        {state === 'set' ? null : (
          <>
            <span className="progress-dot" aria-hidden="true" />
            {row[state]}
          </>
        )}
      </p>
      {onChange ? (
        <button type="button" className="chipbtn" onClick={onChange} aria-label={`${row.change} ${row.label.toLowerCase()}`} data-testid="strategy-change">
          {row.change}
        </button>
      ) : null}
    </div>
  )
}
