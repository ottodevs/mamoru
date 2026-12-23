import { useState } from 'react'
import { Strategies, StrategiesNotice, type StrategyScene } from '../components/strategies.tsx'
import type { SplitRow } from '../components/monad-consent.tsx'
import { STRATEGIES, strategiesCopy, type StrategyCost, type StrategyId } from '../lib/strategies.ts'

// otto/mamoru#617: the strategies stage with fixture data, in the component catalogue and, with VITE_FIXTURES=1, alone at
// /dev/strategies. There, ?scene=choose&pick=mix opens it on one scene (strategies.pw.ts uses it). Nothing is signed or sent.

const now = (vaultTo: number, more: SplitRow[] = []): SplitRow[] => [
  { pool: 'USDC lending', chain: 'Base', fromBps: 5000, toBps: vaultTo },
  ...more,
  { pool: 'WETH / USDC', chain: 'Base', fromBps: 2500, toBps: 0 },
  { pool: 'USDC / cbBTC', chain: 'Base', fromBps: 2500, toBps: 0 },
]
/** An account on v8 (50 / 25 / 25). */
export const strategyChanges: Record<StrategyId, SplitRow[]> = {
  vault: now(10_000),
  mix: now(7000, [{ pool: 'cbBTC', chain: 'Held in your Safe', fromBps: null, toBps: 3000 }]),
}

const COSTS: Record<StrategyCost['state'], StrategyCost> = { ready: { state: 'ready', usdc: '1.84' }, loading: { state: 'loading' }, unavailable: { state: 'unavailable' } }
type Bench = { scene: StrategyScene; pick?: StrategyId; cost: StrategyCost['state']; refuse?: boolean }

const pause = (ms: number) => new Promise((r) => setTimeout(r, ms))

export function StrategiesBench({ start = null }: { start?: Bench | null }) {
  const [bench, setBench] = useState<Bench | null>(start)
  const [cost, setCost] = useState<StrategyCost['state']>(start?.cost ?? 'ready')
  /** What the stage asked for: approvals started, and the ones it called off. */
  const [asked, setAsked] = useState({ approvals: 0, aborted: 0 })
  const show = (b: Omit<Bench, 'cost'>, c: StrategyCost['state'] = 'ready') => {
    setCost(c)
    setBench({ ...b, cost: c })
  }
  const scenes: [string, () => void][] = [
    ['Choice', () => show({ scene: 'choose' })],
    ...STRATEGIES.map((s): [string, () => void] => [`Review ${strategiesCopy.of[s].name}`, () => show({ scene: 'review', pick: s })]),
    ['Review, no cost', () => show({ scene: 'review', pick: 'mix' }, 'unavailable')],
    ['Review, refused', () => show({ scene: 'review', pick: 'vault', refuse: true })],
    ...STRATEGIES.map((s): [string, () => void] => [`Close ${strategiesCopy.of[s].name}`, () => show({ scene: 'done', pick: s })]),
  ]
  return (
    <div data-testid="strategies-bench" data-approvals={asked.approvals} data-aborted={asked.aborted}>
      <StrategiesNotice onOpen={() => show({ scene: 'intro' })} />
      <div className="flex flex-wrap gap-2">
        {scenes.map(([label, run]) => (
          <button key={label} type="button" className="chipbtn" onClick={run}>
            {label}
          </button>
        ))}
      </div>
      <Strategies
        open={bench !== null}
        onClose={() => setBench(null)}
        onKeep={() => undefined}
        changes={strategyChanges}
        cost={COSTS[cost]}
        onRetryCost={() => {
          setCost('loading')
          setTimeout(() => setCost('ready'), 900)
        }}
        onApprove={async (_s, signal) => {
          setAsked((a) => ({ ...a, approvals: a.approvals + 1 }))
          signal.addEventListener('abort', () => setAsked((a) => ({ ...a, aborted: a.aborted + 1 })))
          await pause(1200)
          return bench?.refuse ? { ok: false, message: strategiesCopy.review.failed } : { ok: true }
        }}
        initial={bench ?? undefined}
      />
    </div>
  )
}

function fromAddress(): Bench | null {
  const q = new URLSearchParams(typeof location === 'undefined' ? '' : location.search)
  const scene = q.get('scene') as StrategyScene | null
  if (!scene) return null
  return { scene, pick: (q.get('pick') as StrategyId | null) ?? undefined, cost: (q.get('cost') as StrategyCost['state'] | null) ?? 'ready', refuse: q.has('refuse') }
}

export function StrategiesDevPage() {
  const [start] = useState(fromAddress)
  return (
    <main className="page">
      <StrategiesBench start={start} />
    </main>
  )
}
