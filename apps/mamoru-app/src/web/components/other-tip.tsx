import type { StatsOtherPart, StatsSlice } from '@mamoru/domain'
import { InfoTip } from './info-tip.tsx'

/** A part as the page shows it: a view stored before Ot's 9 Dec decision has the name alone (no amount, no share). */
type Part = { key: string; usd?: number; pct?: number }

const num = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v)

/** The parts of an "Other" slice in either stored form; anything else in the array is skipped. */
export function otherParts(slice: StatsSlice): Part[] {
  const out: Part[] = []
  for (const p of (slice.parts ?? []) as unknown[]) {
    if (typeof p === 'string' && p) out.push({ key: p })
    else if (p && typeof p === 'object' && typeof (p as StatsOtherPart).key === 'string') {
      const { key, usd, pct } = p as StatsOtherPart
      out.push({ key, ...(num(usd) ? { usd } : {}), ...(num(pct) ? { pct } : {}) })
    }
  }
  return out
}

/**
 * otto/mamoru#455: the (i) on "Other" lists what it holds, one row per part: the name on the left, its amount and share
 * of the whole on the right (Ot, 9 Dec). `amount` writes a part's amount as its list does (Stats in dollars, the example
 * account in its own USDC). No parts, no (i).
 */
export function OtherTip({ slice, amount }: { slice: StatsSlice; amount: (p: { usd: number; pct: number }) => string }) {
  const parts = slice.key === 'Other' ? otherParts(slice) : []
  if (!parts.length) return null
  return (
    <InfoTip label="What is in Other">
      <span className="ot-rows">
        {parts.map((p) => (
          <span className="ot-row" key={p.key}>
            <span className="ot-k">{p.key}</span>{' '}
            {p.usd !== undefined && p.pct !== undefined ? (
              <span className="ot-v">
                {amount({ usd: p.usd, pct: p.pct })}{' '}
                <small>{`${p.pct.toFixed(1)}%`}</small>
              </span>
            ) : null}{' '}
          </span>
        ))}
      </span>
    </InfoTip>
  )
}
