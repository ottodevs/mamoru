import { useEffect, useState } from 'react'
import { StrategiesNotice, StrategyRow } from '../components/strategies-notice.tsx'
import { Strategies } from '../components/strategies.tsx'
import { STRATEGIES, strategiesCopy, type Mix, type StrategyCheck, type StrategyCost, type StrategyId, type StrategyScene, type StrategyVault } from '../lib/strategies.ts'

// otto/mamoru#617: the strategies stage with fixture data, in the component catalogue and, with VITE_FIXTURES=1, alone at
// /dev/strategies. There, ?scene=choose&pick=mix opens it on one scene (strategies.pw.ts uses it). Nothing is signed or sent.

/** An account with half in the vault and half in two pools, and a vault with a made-up rate. */
export const strategyNow: Mix = { vault: 5000, pools: 5000, bitcoin: 0, idle: 0 }
export const strategyVault: StrategyVault = { label: 'Morpho · Gauntlet USDC Prime', ratePct: 4.61 }

const COSTS: Record<StrategyCost['state'], StrategyCost> = { ready: { state: 'ready', usdc: '1.84' }, loading: { state: 'loading' }, unavailable: { state: 'unavailable' } }
/** `late`: what is signed is read once the page hears `bench-ready`. On `bench-cost` the cost is another one, and on `bench-check` what is said of the approval is its detail. `warn`: it comes with something to read first. */
type Bench = { scene: StrategyScene; pick?: StrategyId; cost: StrategyCost['state']; refuse?: boolean; vault?: StrategyVault; late?: boolean; warn?: boolean }

const pause = (ms: number) => new Promise((r) => setTimeout(r, ms))

export function StrategiesBench({ start = null }: { start?: Bench | null }) {
  const [bench, setBench] = useState<Bench | null>(start)
  const [cost, setCost] = useState<StrategyCost['state']>(start?.cost ?? 'ready')
  /** What the stage asked for: approvals started, the ones it called off, and whether a browser would have shown the passkey. */
  const [asked, setAsked] = useState({ approvals: 0, aborted: 0, gesture: false })
  const [here, setHere] = useState(!start?.late)
  const [dearer, setDearer] = useState(false)
  const [said, setSaid] = useState<StrategyCheck | null>(null)
  useEffect(() => {
    const more = () => setDearer(true)
    const say = (e: Event) => setSaid((e as CustomEvent<StrategyCheck>).detail)
    window.addEventListener('bench-cost', more)
    window.addEventListener('bench-check', say)
    return () => {
      window.removeEventListener('bench-cost', more)
      window.removeEventListener('bench-check', say)
    }
  }, [])
  useEffect(() => {
    if (here) return
    const come = () => setHere(true)
    window.addEventListener('bench-ready', come)
    return () => window.removeEventListener('bench-ready', come)
  }, [here])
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
    <div data-testid="strategies-bench" data-approvals={asked.approvals} data-aborted={asked.aborted} data-gesture={asked.gesture}>
      <StrategiesNotice onOpen={() => show({ scene: 'intro' })} />
      <div className="flex flex-wrap gap-2">
        {scenes.map(([label, run]) => (
          <button key={label} type="button" className="chipbtn" onClick={run}>
            {label}
          </button>
        ))}
      </div>
      <StrategyRow strategy={null} state="set" onChange={() => show({ scene: 'choose' })} />
      <StrategyRow strategy={null} next="mix" state="signing" onChange={() => show({ scene: 'choose' })} />
      <StrategyRow strategy="vault" state="moving" onChange={() => show({ scene: 'choose' })} />
      <Strategies
        open={bench !== null}
        onClose={() => setBench(null)}
        onKeep={() => undefined}
        now={strategyNow}
        vault={bench?.vault ?? strategyVault}
        cost={dearer && cost === 'ready' ? { state: 'ready', usdc: '2.10' } : COSTS[cost]}
        check={said ?? (here ? { state: 'ready', of: 'bench', ...(bench?.warn ? { warning: strategiesCopy.review.pauseEnds } : {}) } : { state: 'loading' })}
        onRetry={() => {
          setCost('loading')
          setTimeout(() => setCost('ready'), 900)
        }}
        onApprove={async (_s, signal) => {
          setAsked((a) => ({ ...a, approvals: a.approvals + 1, gesture: navigator.userActivation?.isActive ?? false }))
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
  return { scene, pick: (q.get('pick') as StrategyId | null) ?? undefined, cost: (q.get('cost') as StrategyCost['state'] | null) ?? 'ready', refuse: q.has('refuse'), late: q.has('late'), warn: q.has('warn'), ...(q.has('vault') ? { vault: { label: q.get('vault')!, ratePct: q.has('unread') ? null : strategyVault.ratePct } } : {}) }
}

export function StrategiesDevPage() {
  const [start] = useState(fromAddress)
  return (
    <main className="page">
      <StrategiesBench start={start} />
    </main>
  )
}
