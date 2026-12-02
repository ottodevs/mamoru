import type { ApyView, FundingView, PoolsResponse } from '@mamoru/domain'
import { Sheet } from './activity-detail.tsx'
import type { VsIdleView } from '../api/client.ts'
import { explorerAddress, type SleeveChain } from '../lib/chain.tsx'
import { rangeLabel, tickPriceLabel } from '../lib/moves.ts'
import { useMask } from '../lib/mask.ts'
import '../working-history.css'

// otto/mamoru#486 (mockup v32): a tap on a Working capital row opens what Mamoru knows of that pool or vault. Only
// figures the app already reads are shown (funding, /api/apy, /api/pools, vs-idle); a figure nobody reads yet is left
// out, never shown as 0. Not read today: a vault's size, the TVL of pools outside the plan's /api/pools rows (Monad).

export const positionSheetCopy = {
  venue: 'Venue',
  chain: 'Chain',
  range: 'Range',
  priceNow: 'Price now',
  inRange: 'in range',
  outOfRange: 'out of range',
  poolApr30: 'Pool APR · 30d',
  poolApr24: 'Pool APR · 24h',
  vaultApy30: 'Vault APY · 30d',
  vaultApy24: 'Vault APY · 24h',
  poolTvl: 'Pool TVL',
  share: 'Your share of the account',
  earned: 'Earned for you',
  savings: 'Savings inside',
  explorer: 'See on explorer',
  noteVault: "Lends USDC. No price risk on the token; the risk is the vault's borrowers and its curator.",
  notePool: 'Earns trading fees while the price stays inside the range. Mamoru moves the range when the price leaves it and the move pays for itself.',
}

type Position = FundingView['positions'][number] & { chainId?: number }

/** "0.30%" from a pool's registry name ("pool:WETH/USDC/3000"); null without a fee in the name. */
export function feeTier(pool: string): string | null {
  const m = /\/(\d+)$/.exec(pool)
  return m ? `${(Number(m[1]) / 10_000).toFixed(2)}%` : null
}

/** The venue as the row and the sheet name it: "Morpho" (a vault's label's first part) or "Uniswap v3". */
export function venueOf(p: Position): string {
  return p.vault ? (p.vault.label.split(' · ')[0] ?? p.vault.label) : 'Uniswap v3'
}

/** The line under a row's name (v32): "Morpho · Base", "Uniswap v3 · 0.05% · Base". */
export function venueLine(p: Position, chainName: string): string {
  const fee = p.vault ? null : feeTier(p.pool)
  return [venueOf(p), fee, chainName].filter(Boolean).join(' · ')
}

const pct1 = (v: number | null | undefined) => (v === null || v === undefined ? null : `${v.toFixed(1)}%`)
const COMPACT = new Intl.NumberFormat('en-US', { notation: 'compact', maximumFractionDigits: 1 })

export type PositionInfo = {
  p: Position
  bucket: string
  desc: string
  chain: SleeveChain
  chainName: string
  known: boolean
  address: string | null
  sharePct: number | null
  earn: VsIdleView['pools'][number] | null | undefined
  savingsUsd: number
}

/** The facts of the sheet, in the mockup's order; a fact without a reading is left out. */
export function positionFacts(info: PositionInfo, apy: ApyView | undefined, pools: PoolsResponse | undefined): [string, string][] {
  const { p, chainName } = info
  const c = positionSheetCopy
  const rate = apy?.byPool?.find((b) => b.pool === p.pool)
  const r30 = pct1(rate?.monthlyPct)
  // The plan's current rate is a 24 h figure only when the source says so (it can fall back to the last hour).
  const r24 = apy?.currentWindow === '24h' ? pct1(rate?.currentPct) : null
  const earned = info.earn ? `${info.earn.earnedUsd >= 0 ? '+' : ''}${info.earn.earnedUsd.toFixed(2)} USDC` : null
  const out: [string, string | null][] = []
  if (p.vault) {
    out.push([c.venue, p.vault.label], [c.chain, chainName], [c.vaultApy30, r30], [c.vaultApy24, r24])
    out.push([c.share, info.sharePct === null ? null : `${Math.round(info.sharePct)}%`], [c.earned, earned])
    if (info.savingsUsd > 0) out.push([c.savings, `${info.savingsUsd.toFixed(2)} USDC`])
  } else {
    const fee = feeTier(p.pool)
    const now = tickPriceLabel(p.pool, p.range?.tick)
    out.push([c.venue, `${venueOf(p)}${fee ? ` · fee ${fee}` : ''}`], [c.chain, chainName])
    out.push([c.range, p.range ? rangeLabel(p.pool, p.range.lower, p.range.upper) : null])
    out.push([c.priceNow, now ? `${now.price} · ${p.inRange ? c.inRange : c.outOfRange}` : null])
    out.push([c.poolApr30, r30], [c.poolApr24, r24])
    // /api/pools lists the plan's pools on its own chain only, with their value in USDC base units.
    const row = pools && (p.chainId === undefined || p.chainId === pools.chainId) ? pools.pools.find((x) => x.pool.name === p.pool) : undefined
    const tvl = row ? Number(row.balances.value.value) / 1e6 : NaN
    out.push([c.poolTvl, Number.isFinite(tvl) && tvl > 0 ? COMPACT.format(tvl) : null])
    out.push([c.earned, earned])
  }
  return out.filter((x): x is [string, string] => x[1] !== null)
}

export function PositionSheet({ info, apy, pools, onClose }: { info: PositionInfo | null; apy?: ApyView; pools?: PoolsResponse; onClose: () => void }) {
  const facts = info ? positionFacts(info, apy, pools) : []
  // otto/mamoru#486 (12): the owner's own money in the sheet (earned, savings) follows the masked total.
  const mask = useMask()
  const own = new Set<string>([positionSheetCopy.earned, positionSheetCopy.savings])
  return (
    <Sheet open={!!info} onClose={onClose} kicker={info?.bucket ?? ''} title={info?.desc ?? ''}>
      {info ? (
        <div className="ps" data-testid="position-sheet">
          <p className="ps-venue">{venueLine(info.p, info.chainName)}</p>
          <dl className="drawer-facts">
            {facts.map(([k, v]) => (
              <div key={k} className="drawer-fact">
                <dt>{k}</dt>
                <dd>{own.has(k) ? mask(v) : v}</dd>
              </div>
            ))}
          </dl>
          <p className="ps-note">{info.p.vault ? positionSheetCopy.noteVault : positionSheetCopy.notePool}</p>
          {info.address && info.known ? (
            <a className="ps-link" href={explorerAddress(info.chain, info.address)} target="_blank" rel="noreferrer">
              {positionSheetCopy.explorer} <span aria-hidden="true">↗</span>
            </a>
          ) : null}
        </div>
      ) : null}
    </Sheet>
  )
}
