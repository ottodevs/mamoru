import { isChainId } from '@mamoru/domain'
import { oneAuthV4RemoteMonad } from './one-auth-v4.ts'
import { FALL_FREEZE_DEFAULTS } from './policies.ts'
import { liveWmonUsdcMonadV6 } from './policies-monad.ts'
import { STRATEGY_STOP, stopOf } from './strategy.ts'
import type { LazyRerange, PolicyVersion, Stop } from './types.ts'

/**
 * Spec 006 (otto/mamoru#147): the engine knobs that used to live in the operator's env, as one versioned object.
 * Bounds live here, in code: the writer (/ops) validates against a copy for its form, the operator validates
 * against this file and refuses anything outside it. Settings never change a grant an account already holds. The cap
 * also sizes the session limits of approvals signed after it changes (the owner sees that cap in the summary they
 * sign); depth sizing and the guard only change how much an entry places and which entries pause.
 */
export type EngineSettings = {
  /** Depth sizing (#127), or null for off. */
  depth: { impactBps: number; shareBps: number; stablesImpactBps?: number } | null
  /** Cap per account at Start, whole USDC; null = the code default (LIVE_CAP_USDC). */
  capUsdc: number | null
  /** Fall freeze (#101): no new money into a volatile bucket while its pool falls with high volatility. */
  guard: { enabled: boolean; btc: { fallBps: number; volBps: number }; eth: { fallBps: number; volBps: number } }
  /**
   * otto/mamoru#172: how the engine re-ranges a position. Absent or `eager`: today's trigger (out of range or within 10%
   * of an edge, then the policy cooldown). `lazy`: the Lab rule `range.lazy` of spec 004 (#101 experiment 4): past
   * the edge by `edgeBufferTicks`, out of range for `minDwellSeconds`, and only when the fees of a new range over
   * `horizonSeconds` beat its gas, swap and LVR (weighted by `lvrWeightBps`); no near-edge trigger. Optional so
   * every version written before it keeps its canonical JSON and hash. In `eager` the four numbers may be kept (a
   * form switching back and forth); they are checked against the bounds and ignored.
   */
  rerange?: RerangeSetting
  /** Move to Base for USDC found on Ethereum (#133). Absent = off, so versions stored before it keep their hash. */
  bridgeOut?: { enabled: boolean }
  /**
   * otto/mamoru#195: the smallest entry is also `gasMultiple` times the gas of its swap and mint at the current fee,
   * never under the policy's own minimum (0.10 USDC). Absent = only the policy minimum, so older versions keep their hash.
   */
  minEntry?: { gasMultiple: number }
  /**
   * otto/mamoru#245: minutes a CCTP burn to Monad may stay 'sending' or 'burned' before the operator flags it stuck and
   * pages ops once. A flag only: the burn keeps counting in the cap and keeps being retried. Absent = the code defaults
   * (DEFAULT_BRIDGE_STUCK_AFTER_MIN), so older versions keep their hash.
   */
  bridge?: { stuckAfterMin: BridgeStuckAfterMin }
  /**
   * otto/mamoru#415: no new money into a chain's volatile buckets until `until` (unix seconds), ahead of a known market
   * event (Monad's MON unlock of 24 Nov 2026). On that chain every pool bucket takes no entry (vault buckets go on); a
   * policy elsewhere bridges nothing to its bucket on that chain. Positions, re-ranges, harvests and sales back to
   * savings go on, and the pause lifts by itself at `until`. At most one entry per chain. Absent = none, so older
   * versions keep their hash.
   */
  entryPause?: EntryPause[]
  /**
   * otto/mamoru#427: leave a chain's pools. On that chain every pool position is taken out in full (decrease, collect,
   * burn) and the volatile token is sold for the savings asset, which stays on the Safe: nothing is bridged or
   * transferred. No entry goes into that chain meanwhile, there or from a policy elsewhere (as an `entryPause` without an
   * end). Monad (143) only. At most one entry per chain. Absent = none, so older versions keep their hash.
   */
  chainExit?: ChainExit[]
  /**
   * otto/mamoru#552: how much of the policy's volatile weight is in force, `volatileBps` of 10000. The pool buckets'
   * preferences are multiplied by it and the difference goes to the Stable bucket: a bucket over its new weight is
   * reduced, its volatile token sold for the savings asset and the savings placed, all by the ordinary operations and
   * within the sessions the owner signed. 0 empties the pool buckets other than the Stable bucket (whose own pool, where
   * it has one, takes the freed weight) and keeps them empty (the brake); 6000 turns
   * 50/25/25 into 70/15/15. A bucket is reduced only past the usual 5-point drift band, so on v8 a share over 8000
   * sells nothing by itself: it only makes later entries smaller. A policy without a Stable bucket (a remote sleeve:
   * EXPOSURE_NOT_COVERED, the Monad WMON/USDC Safe) is not scaled at any share, and a Base account's remote bucket keeps
   * its weight; `chainExit` is what exits Monad. Absent = 10000, so older versions keep their hash.
   */
  exposure?: { volatileBps: number }
  /**
   * otto/mamoru#553 (spec 021 SP-02): the automatic stop of the accounts whose strategy admits one (`STRATEGY_STOP`, which
   * decides: this never gives one to a strategy that refuses it). The volatile buckets hold at most `multiplier` times what
   * the account has over `floorBps` of its high; `reentry` says how it gets back in. `null`: none, also where the strategy
   * has its own. Absent = what the strategy says, none for any today, so older versions keep their hash.
   */
  stop?: Stop | null
}

/** otto/mamoru#415: one chain's pause of new money into its volatile buckets. */
export type EntryPause = { chainId: number; until: number }

/** otto/mamoru#427: one chain whose pool positions are unwound to the savings asset. */
export type ChainExit = { chainId: number }

/** otto/mamoru#245: per journal state, minutes until a burn to Monad is flagged stuck. */
export type BridgeStuckAfterMin = { sending: number; burned: number }

/** otto/mamoru#245: Standard finality Base to Monad takes 13-19 min; these leave room for a slow attestation before paging. */
export const DEFAULT_BRIDGE_STUCK_AFTER_MIN: BridgeStuckAfterMin = { sending: 30, burned: 45 }

/**
 * otto/mamoru#245: the deadlines in force under these settings. Clamped here, per field, whatever the settings came from
 * (D1, last-known-good, the local file): a value that is not a whole number within the bounds is that field's default.
 */
export function bridgeStuckAfterOf(s: EngineSettings): BridgeStuckAfterMin {
  const m = s.bridge?.stuckAfterMin as Record<string, unknown> | undefined
  const { min, max } = ENGINE_SETTINGS_BOUNDS.stuckAfterMin
  const pick = (k: keyof BridgeStuckAfterMin): number => {
    const v = m && typeof m === 'object' ? m[k] : undefined
    return typeof v === 'number' && Number.isInteger(v) && v >= min && v <= max ? v : DEFAULT_BRIDGE_STUCK_AFTER_MIN[k]
  }
  return { sending: pick('sending'), burned: pick('burned') }
}

/** `maxPerWeek` (#218): at most this many re-ranges per pool in 7 days, either mode; absent = no cap. */
export type RerangeSetting = (({ mode: 'eager' } & Partial<LazyRerange>) | ({ mode: 'lazy' } & LazyRerange)) & { maxPerWeek?: number }

/** The cap the operator ran with before settings existed; above it, depth sizing must be on. */
export const DEFAULT_CAP_USDC = 100

export const ENGINE_SETTINGS_BOUNDS = {
  impactBps: { min: 1, max: 500 },
  shareBps: { min: 1, max: 5000 },
  stablesImpactBps: { min: 1, max: 500 },
  capUsdc: { min: 1, max: 1_000_000 },
  fallBps: { min: 100, max: 3000 },
  volBps: { min: 1000, max: 50_000 },
  // #172. The Lab grid (spec 004 results/rebalance-policy-2026-10-16.md) ran buffers 0-400 ticks, dwell 0-2 h, H 6-24 h,
  // LVR weight 1. The bounds leave room around it, never past half a 2000-tick range, a day of waiting or a week of H.
  edgeBufferTicks: { min: 0, max: 1000 },
  minDwellSeconds: { min: 0, max: 86_400 },
  horizonSeconds: { min: 3_600, max: 604_800 },
  lvrWeightBps: { min: 0, max: 20_000 },
  // #195: 1x is break-even on gas alone; past 50x a 2-cent entry gas would hold back a dollar.
  gasMultiple: { min: 1, max: 50 },
  // #218: re-ranges per pool in 7 days.
  maxPerWeek: { min: 1, max: 50 },
  // Live wait rule (Ot, 1 Nov): the buffer as a share of the range width, and the longest a position waits out of range.
  edgeBufferBps: { min: 0, max: 10_000 },
  maxWaitSeconds: { min: 1_800, max: 604_800 },
  // otto/mamoru#245: never under Standard finality (13-19 min), never past a day without a page.
  stuckAfterMin: { min: 20, max: 1_440 },
  // otto/mamoru#415: an end in unix seconds from 2026-01-01 to 2100-01-01 (a value in ms is refused), on at most 4 chains.
  pauseUntil: { min: 1_767_225_600, max: 4_102_444_800 },
  pauseChains: { min: 1, max: 4 },
  // otto/mamoru#552: a share of the signed volatile weight, never more than it.
  volatileBps: { min: 0, max: 10_000 },
  // otto/mamoru#553: a floor under half of the high cuts nothing before the pools lost everything; one over 95 % leaves no
  // room to be in them. 1 / multiplier is the fall of the volatile side between two reviews that breaks the floor.
  stopFloorBps: { min: 5_000, max: 9_500 },
  stopMultiplier: { min: 1, max: 5 },
  stopDecayDays: { min: 1, max: 365 },
} as const

export const DEFAULT_ENGINE_SETTINGS: EngineSettings = {
  depth: null,
  capUsdc: null,
  guard: {
    enabled: false,
    btc: { ...FALL_FREEZE_DEFAULTS['btc-usdc'] },
    eth: { ...FALL_FREEZE_DEFAULTS.risk },
  },
}

/** Seeded templates (spec 006). Names are the keys /ops shows and stores. */
export const ENGINE_SETTINGS_TEMPLATES: Record<string, EngineSettings> = {
  'conservador-live-v2 (today)': DEFAULT_ENGINE_SETTINGS,
  'conservador + depth 30/500/5, cap 1000': {
    ...DEFAULT_ENGINE_SETTINGS,
    depth: { impactBps: 30, shareBps: 500, stablesImpactBps: 5 },
    capUsdc: 1000,
  },
  'lab guards (fall freeze 7%/9%)': {
    ...DEFAULT_ENGINE_SETTINGS,
    guard: { ...DEFAULT_ENGINE_SETTINGS.guard, enabled: true },
  },
  // #172: the TRAIN/TEST candidate `lazy-h24h-b100-d30` of spec 004 (results/variants/test-candidates.json).
  'conservador-live-v2 + lazy-h24h-b100-d30': {
    ...DEFAULT_ENGINE_SETTINGS,
    rerange: { mode: 'lazy', edgeBufferTicks: 100, minDwellSeconds: 1800, horizonSeconds: 86_400, lvrWeightBps: 10_000 },
  },
}

const LAZY_KEYS = ['edgeBufferTicks', 'minDwellSeconds', 'horizonSeconds', 'lvrWeightBps'] as const
/** Optional lazy keys (live wait rule): absent keeps a version's canonical JSON and hash. */
const LAZY_OPTIONAL = ['edgeBufferBps', 'maxWaitSeconds'] as const

/**
 * The `range.lazy` these settings ask for, or null for the eager trigger. Always fail closed (`requireCostEstimate`):
 * live, a missing fee or volatility history holds the position instead of skipping the cost test (GPT-6 review of #172).
 */
export function lazyOf(s: EngineSettings): LazyRerange | null {
  const r = s.rerange
  if (!r || r.mode !== 'lazy') return null
  return {
    edgeBufferTicks: r.edgeBufferTicks,
    minDwellSeconds: r.minDwellSeconds,
    horizonSeconds: r.horizonSeconds,
    lvrWeightBps: r.lvrWeightBps,
    requireCostEstimate: true,
    ...(r.edgeBufferBps !== undefined ? { edgeBufferBps: r.edgeBufferBps } : {}),
    ...(r.maxWaitSeconds !== undefined ? { maxWaitSeconds: r.maxWaitSeconds } : {}),
    ...(r.costTest !== undefined ? { costTest: r.costTest } : {}),
  }
}

const isInt = (n: unknown): n is number => typeof n === 'number' && Number.isInteger(n)

function inRange(errors: string[], field: string, v: unknown, b: { min: number; max: number }): void {
  if (!isInt(v) || v < b.min || v > b.max) errors.push(`${field} must be a whole number from ${b.min} to ${b.max}`)
}

/** What is wrong with a `stop` setting; absent and `null` are right. */
function stopErrors(v: unknown): string[] {
  const B = ENGINE_SETTINGS_BOUNDS
  const errors: string[] = []
  if (v === undefined || v === null) return errors
  const x = v as Record<string, unknown>
  if (typeof v !== 'object' || Array.isArray(v) || Object.keys(x).some((k) => !['floorBps', 'multiplier', 'reentry', 'rearmAt'].includes(k))) return ['stop must be null or { floorBps, multiplier, reentry, rearmAt? }']
  inRange(errors, 'stop.floorBps', x.floorBps, B.stopFloorBps)
  inRange(errors, 'stop.multiplier', x.multiplier, B.stopMultiplier)
  if (x.rearmAt !== undefined) inRange(errors, 'stop.rearmAt', x.rearmAt, B.pauseUntil)
  const r = x.reentry as Record<string, unknown> | string | null | undefined
  if (r === 'hand' || r === 'ema') return errors
  if (!r || typeof r !== 'object' || Array.isArray(r) || Object.keys(r).some((k) => k !== 'decayDays')) errors.push("stop.reentry must be 'hand', 'ema' or { decayDays }")
  else inRange(errors, 'stop.reentry.decayDays', r.decayDays, B.stopDecayDays)
  return errors
}

/**
 * Every reason the object is not valid settings, empty when it is. Strict: unknown keys are refused, so a typo
 * never silently means "default". `capUsdc` above the default needs depth sizing: without it a large account would
 * be entered as a 100 USDC one, whatever the pool can take.
 */
export function validateEngineSettings(s: unknown): string[] {
  const errors: string[] = []
  if (!s || typeof s !== 'object' || Array.isArray(s)) return ['settings must be an object']
  const o = s as Record<string, unknown>
  for (const k of Object.keys(o)) if (!['depth', 'capUsdc', 'guard', 'rerange', 'bridgeOut', 'minEntry', 'bridge', 'entryPause', 'chainExit', 'exposure', 'stop'].includes(k)) errors.push(`unknown setting ${k}`)
  if (o.bridgeOut !== undefined) {
    const b = o.bridgeOut as Record<string, unknown> | null
    if (!b || typeof b !== 'object' || Array.isArray(b) || Object.keys(b).some((k) => k !== 'enabled') || typeof b.enabled !== 'boolean') errors.push('bridgeOut must be { enabled: true | false }')
  }
  const B = ENGINE_SETTINGS_BOUNDS
  if (o.bridge !== undefined) {
    const b = o.bridge as Record<string, unknown> | null
    const m = b && typeof b === 'object' && !Array.isArray(b) ? (b.stuckAfterMin as Record<string, unknown> | null) : null
    if (!b || typeof b !== 'object' || Array.isArray(b) || Object.keys(b).some((k) => k !== 'stuckAfterMin') || !m || typeof m !== 'object' || Array.isArray(m) || Object.keys(m).some((k) => k !== 'sending' && k !== 'burned'))
      errors.push('bridge must be { stuckAfterMin: { sending, burned } }')
    else {
      inRange(errors, 'bridge.stuckAfterMin.sending', m.sending, B.stuckAfterMin)
      inRange(errors, 'bridge.stuckAfterMin.burned', m.burned, B.stuckAfterMin)
    }
  }
  if (o.entryPause !== undefined) {
    const list = o.entryPause
    if (!Array.isArray(list) || list.length < B.pauseChains.min || list.length > B.pauseChains.max) errors.push(`entryPause must be a list of ${B.pauseChains.min} to ${B.pauseChains.max} { chainId, until }`)
    else {
      const seen = new Set<unknown>()
      list.forEach((e: unknown, i) => {
        const r = e as Record<string, unknown> | null
        if (!r || typeof r !== 'object' || Array.isArray(r) || Object.keys(r).some((k) => k !== 'chainId' && k !== 'until')) return void errors.push(`entryPause[${i}] must be { chainId, until }`)
        // A chain Mamoru does not run (a typo such as 144) would pause nothing: refused, never silently ignored.
        if (!isInt(r.chainId) || !isChainId(r.chainId)) errors.push(`entryPause[${i}].chainId must be a chain Mamoru runs on (8453 or 143)`)
        else if (seen.has(r.chainId)) errors.push(`entryPause names chain ${r.chainId} twice`)
        seen.add(r.chainId)
        inRange(errors, `entryPause[${i}].until`, r.until, B.pauseUntil)
      })
    }
  }
  if (o.chainExit !== undefined) {
    const list = o.chainExit
    if (!Array.isArray(list) || list.length < B.pauseChains.min || list.length > B.pauseChains.max) errors.push(`chainExit must be a list of ${B.pauseChains.min} to ${B.pauseChains.max} { chainId }`)
    else {
      const seen = new Set<unknown>()
      list.forEach((e: unknown, i) => {
        const r = e as Record<string, unknown> | null
        if (!r || typeof r !== 'object' || Array.isArray(r) || Object.keys(r).some((k) => k !== 'chainId')) return void errors.push(`chainExit[${i}] must be { chainId }`)
        // A chain Mamoru does not run would unwind nothing: refused, never silently ignored.
        // Only Monad for now: Base's buckets hold vaults and pools that do not all pair the savings asset, which this
        // exit was not designed for. A typo would unwind nothing: refused too.
        if (r.chainId !== 143) errors.push(`chainExit[${i}].chainId must be 143 (Monad): no other chain can be exited`)
        else if (seen.has(r.chainId)) errors.push(`chainExit names chain ${r.chainId} twice`)
        seen.add(r.chainId)
      })
    }
  }
  if (o.exposure !== undefined) {
    const x = o.exposure as Record<string, unknown> | null
    if (!x || typeof x !== 'object' || Array.isArray(x) || Object.keys(x).some((k) => k !== 'volatileBps')) errors.push('exposure must be { volatileBps }')
    else inRange(errors, 'exposure.volatileBps', x.volatileBps, B.volatileBps)
  }
  errors.push(...stopErrors(o.stop))
  if (o.minEntry !== undefined) {
    const m = o.minEntry as Record<string, unknown> | null
    if (!m || typeof m !== 'object' || Array.isArray(m) || Object.keys(m).some((k) => k !== 'gasMultiple')) errors.push('minEntry must be { gasMultiple }')
    else inRange(errors, 'minEntry.gasMultiple', m.gasMultiple, B.gasMultiple)
  }
  if (o.depth !== null) {
    if (!o.depth || typeof o.depth !== 'object' || Array.isArray(o.depth)) errors.push('depth must be an object or null')
    else {
      const d = o.depth as Record<string, unknown>
      for (const k of Object.keys(d)) if (!['impactBps', 'shareBps', 'stablesImpactBps'].includes(k)) errors.push(`unknown depth setting ${k}`)
      inRange(errors, 'depth.impactBps', d.impactBps, B.impactBps)
      inRange(errors, 'depth.shareBps', d.shareBps, B.shareBps)
      if (d.stablesImpactBps !== undefined) inRange(errors, 'depth.stablesImpactBps', d.stablesImpactBps, B.stablesImpactBps)
    }
  }
  if (o.capUsdc !== null) {
    inRange(errors, 'capUsdc', o.capUsdc, B.capUsdc)
    if (isInt(o.capUsdc) && o.capUsdc > DEFAULT_CAP_USDC && o.depth === null) errors.push(`capUsdc above ${DEFAULT_CAP_USDC} needs depth sizing`)
  }
  if (!o.guard || typeof o.guard !== 'object' || Array.isArray(o.guard)) errors.push('guard must be an object')
  else {
    const g = o.guard as Record<string, unknown>
    for (const k of Object.keys(g)) if (!['enabled', 'btc', 'eth'].includes(k)) errors.push(`unknown guard setting ${k}`)
    if (typeof g.enabled !== 'boolean') errors.push('guard.enabled must be true or false')
    for (const side of ['btc', 'eth'] as const) {
      const r = g[side] as Record<string, unknown> | undefined
      if (!r || typeof r !== 'object' || Array.isArray(r)) {
        errors.push(`guard.${side} must be an object`)
        continue
      }
      for (const k of Object.keys(r)) if (!['fallBps', 'volBps'].includes(k)) errors.push(`unknown guard.${side} setting ${k}`)
      inRange(errors, `guard.${side}.fallBps`, r.fallBps, B.fallBps)
      inRange(errors, `guard.${side}.volBps`, r.volBps, B.volBps)
    }
  }
  if (o.rerange !== undefined) {
    if (!o.rerange || typeof o.rerange !== 'object' || Array.isArray(o.rerange)) errors.push('rerange must be an object')
    else {
      const r = o.rerange as Record<string, unknown>
      for (const k of Object.keys(r)) if (!['mode', 'maxPerWeek', 'costTest', ...LAZY_KEYS, ...LAZY_OPTIONAL].includes(k)) errors.push(`unknown rerange setting ${k}`)
      if (r.mode !== 'eager' && r.mode !== 'lazy') errors.push("rerange.mode must be 'eager' or 'lazy'")
      // Lazy needs every number; eager may carry them, and then they must still be in bounds.
      for (const k of LAZY_KEYS) if (r.mode === 'lazy' || r[k] !== undefined) inRange(errors, `rerange.${k}`, r[k], B[k])
      if (r.maxPerWeek !== undefined) inRange(errors, 'rerange.maxPerWeek', r.maxPerWeek, B.maxPerWeek)
      for (const k of LAZY_OPTIONAL) if (r[k] !== undefined) inRange(errors, `rerange.${k}`, r[k], B[k])
      if (r.costTest !== undefined && r.costTest !== 'veto' && r.costTest !== 'off') errors.push("rerange.costTest must be 'veto' or 'off'")
      // The wait is a dwell too: never shorter than the dwell a far move waits.
      if (isInt(r.maxWaitSeconds) && isInt(r.minDwellSeconds) && r.maxWaitSeconds < r.minDwellSeconds) errors.push('rerange.maxWaitSeconds must be at least rerange.minDwellSeconds')
    }
  }
  return errors
}

/** An account key as the app stores it (a UUID today): letters, digits, `-` and `_`, at most 128 characters. */
const ACCOUNT_KEY = /^[0-9A-Za-z_-]{1,128}$/

/**
 * otto/mamoru#26 (UI: otto/mamoru-astro#25): one row of `account_cap_overrides`. `capUsdc` is whole USDC within the
 * same bounds as the environment cap, or null to remove the override (the account is back on its environment's cap).
 * The /ops writer, the app Worker and the operator all check with this. Whether a cap above the default may run is
 * decided at the operator (depth sizing applied, target-weights policy), as for the environment cap.
 */
export function validateAccountCapOverride(o: { accountKey: unknown; capUsdc: unknown }): string[] {
  const errors: string[] = []
  if (typeof o.accountKey !== 'string' || !ACCOUNT_KEY.test(o.accountKey)) errors.push('accountKey must be 1 to 128 letters, digits, - or _')
  if (o.capUsdc !== null) inRange(errors, 'capUsdc', o.capUsdc, ENGINE_SETTINGS_BOUNDS.capUsdc)
  return errors
}

/**
 * The `accountCaps` map of the engine-settings payload: lowercase account key to whole USDC, removals already left
 * out. Every reason it is not valid, empty when it is.
 */
export function validateAccountCaps(m: unknown): string[] {
  if (!m || typeof m !== 'object' || Array.isArray(m)) return ['accountCaps must be an object']
  const errors: string[] = []
  for (const [k, v] of Object.entries(m as Record<string, unknown>)) {
    if (k !== k.toLowerCase()) errors.push(`accountCaps key ${k.slice(0, 8)} must be lowercase`)
    if (v === null) errors.push(`accountCaps.${k.slice(0, 8)} must be a number`)
    else errors.push(...validateAccountCapOverride({ accountKey: k, capUsdc: v }).map((e) => `accountCaps.${k.slice(0, 8)}: ${e}`))
  }
  return errors
}

/** The validated value, or throws with every reason. */
export function parseEngineSettings(s: unknown): EngineSettings {
  const errors = validateEngineSettings(s)
  if (errors.length) throw new Error(`invalid engine settings: ${errors.join('; ')}`)
  return s as EngineSettings
}

/**
 * Changes that need a confirm step on /ops (spec 006): more money per account, less protection. Each line says what
 * the change does in plain words, for the confirm screen.
 */
export function riskyChanges(from: EngineSettings, to: EngineSettings): string[] {
  const out: string[] = []
  const cap = (s: EngineSettings) => s.capUsdc ?? DEFAULT_CAP_USDC
  if (cap(to) > cap(from)) out.push(`cap per account rises from ${cap(from)} to ${cap(to)} USDC`)
  if (from.guard.enabled && !to.guard.enabled) out.push('the fall guard turns off')
  if (to.guard.enabled) {
    for (const side of ['btc', 'eth'] as const) {
      if (to.guard[side].fallBps > from.guard[side].fallBps) out.push(`the ${side} guard needs a bigger fall before it pauses entries`)
      if (to.guard[side].volBps > from.guard[side].volBps) out.push(`the ${side} guard needs more volatility before it pauses entries`)
    }
  }
  if (from.depth && !to.depth) out.push('depth sizing turns off')
  // #195: a lower multiple lets through entries whose gas is a larger share of what they place.
  if (from.minEntry && (!to.minEntry || to.minEntry.gasMultiple < from.minEntry.gasMultiple)) out.push('smaller entries go through, where gas is a larger share of what they place')
  // otto/mamoru#245: a later deadline pages ops later about a stuck bridge.
  const sf = bridgeStuckAfterOf(from)
  const st = bridgeStuckAfterOf(to)
  if (st.sending > sf.sending || st.burned > sf.burned) out.push('a stuck bridge to Monad is flagged and paged later')
  // otto/mamoru#415: a pause removed or ended sooner lets new money into that chain's volatile pools earlier.
  for (const f of from.entryPause ?? []) {
    const t = (to.entryPause ?? []).find((e) => e.chainId === f.chainId)
    if (!t || t.until < f.until) out.push(`new money goes into the volatile pools on chain ${f.chainId} sooner`)
  }
  // otto/mamoru#427: an exit closes every pool position on its chain and sells the volatile side; lifting one lets new
  // money back in.
  for (const t of to.chainExit ?? []) if (!(from.chainExit ?? []).some((f) => f.chainId === t.chainId)) out.push(`every pool position on chain ${t.chainId} is closed and its volatile token sold for USDC`)
  for (const f of from.chainExit ?? []) if (!(to.chainExit ?? []).some((t) => t.chainId === f.chainId)) out.push(`new money goes into the pools on chain ${f.chainId} again`)
  // otto/mamoru#552: less volatile weight sells part of every pool position; more buys it back at today's price.
  const xf = volatileExposureOf(from)
  const xt = volatileExposureOf(to)
  // It scales only policies with a Stable bucket (`weightTargets`): the confirm screen names what it leaves as it is.
  // A bucket moves only past the 5-point drift band (DRIFT_BPS in @mamoru/decide) unless its new weight is 0, and a pool the
  // Stable bucket itself holds is never scaled: it takes the freed weight.
  if (xt < xf) out.push(xt === 0 ? 'on every policy with a Stable bucket (the Base accounts) every pool position outside the Stable bucket is closed, its other token sold for USDC, and no new money goes into those pools; a pool the Stable bucket itself holds (USDC/USDT, where the policy puts one there) is not closed and takes the freed weight' : `on every policy with a Stable bucket (the Base accounts) the targets of the pool buckets outside the Stable bucket are cut to ${xt / 100}% of their weight; a bucket is reduced and its token sold for USDC only once it is more than 5 points over its new target (or its new weight is 0), so a small cut may sell nothing now and only makes later entries smaller`)
  if (xt > xf) out.push(`on every policy with a Stable bucket (the Base accounts) the volatile buckets go back to ${xt / 100}% of their weight: USDC buys the volatile tokens at the current price`)
  if (xt !== xf) out.push(exposureNotCoveredLine())
  out.push(...stopChanges(from.stop, to.stop))
  if (!from.bridgeOut?.enabled && to.bridgeOut?.enabled) out.push('owners can move USDC from Ethereum to Base, and the relayer pays the Ethereum gas')
  if (from.depth && to.depth) {
    if (to.depth.impactBps > from.depth.impactBps) out.push('entries may move the pool price more')
    if (to.depth.shareBps > from.depth.shareBps) out.push('entries may take a bigger share of a pool')
    // Without its own value the stables pool uses the general impact limit, so compare what each side really allows.
    if ((to.depth.stablesImpactBps ?? to.depth.impactBps) > (from.depth.stablesImpactBps ?? from.depth.impactBps)) out.push('stables entries may move the pool price more')
  }
  // #172: lazy re-ranges spend less gas but leave a position out of range (all in one token, earning nothing) for
  // longer, or for good when the cost test keeps saying no; the Lab measured worst max drawdown +0.4 pp. That is the
  // direction that needs a second look. Back to eager is today's trigger, measured and live since September: not risky.
  const lf = lazyOf(from)
  const lt = lazyOf(to)
  if (!lf && lt) out.push('re-ranges become lazy: an out-of-range position waits for the buffer, the dwell and the cost test, and may stay out of range')
  // #218: a higher cap, or none, lets more re-ranges (each a gas cost and a swap) through in a week.
  const cf = from.rerange?.maxPerWeek
  const ct = to.rerange?.maxPerWeek
  if (cf !== undefined && (ct === undefined || ct > cf)) out.push('more re-ranges per week are allowed')
  if (lf && lt) {
    if (lt.edgeBufferTicks > lf.edgeBufferTicks) out.push('a position must be further out of range before it is re-ranged')
    if (lt.minDwellSeconds > lf.minDwellSeconds) out.push('a position waits longer out of range before it is re-ranged')
    // Fees and LVR both scale with the horizon and gas does not: a shorter horizon passes the cost test less often.
    if (lt.horizonSeconds < lf.horizonSeconds) out.push('the cost test counts fewer hours of fees, so it lets fewer re-ranges through')
    if (lt.lvrWeightBps > lf.lvrWeightBps) out.push('the cost test weighs LVR more, so it lets fewer re-ranges through')
    // Live wait rule: each of these moves positions back into range sooner, spending gas more often.
    if (lf.costTest !== 'off' && lt.costTest === 'off') out.push('re-ranges no longer wait for the cost test: an out-of-range position is moved even when the next day of fees does not pay the gas')
    if (lt.maxWaitSeconds !== undefined && (lf.maxWaitSeconds === undefined || lt.maxWaitSeconds < lf.maxWaitSeconds)) out.push('a position out of range for a while is moved at any distance from the edge')
    if (lt.edgeBufferBps !== undefined && (lf.edgeBufferBps === undefined || lt.edgeBufferBps < lf.edgeBufferBps)) out.push('narrow ranges are moved closer to their edge')
  }
  return out
}

const admitting = () => Object.entries(STRATEGY_STOP).filter(([, d]) => d !== 'refused').map(([id]) => id).join(', ')
const reentryWords = (r: Stop['reentry']): string =>
  r === 'hand' ? 'only when somebody starts its high again' : r === 'ema' ? 'when every pool is back over its 7-day average' : `as its high comes down to the current value over ${r.decayDays} days`

/** otto/mamoru#553: every change of the stop moves money, so every one is named. */
function stopChanges(from: EngineSettings['stop'], to: EngineSettings['stop']): string[] {
  if (canonical(from ?? null) === canonical(to ?? null)) return []
  const who = `on the strategies that admit a stop (${admitting()}; never 100% vault nor 70 / 30)`
  if (!to) return [`${who} the automatic stop turns off: an account it holds in Stable buys back into the pools at the current price, and the high of every account is forgotten`]
  const most = Math.floor(((10_000 - to.floorBps) * to.multiplier) / 100)
  const rule = `the pools outside the Stable bucket hold at most ${most}% of the account at its high and nothing from about ${(10_000 - to.floorBps) / 100}% under it, and it gets back in ${reentryWords(to.reentry)}`
  if (!from) return [`${who} the automatic stop turns on: ${rule}. The high starts at today's value, whatever was lost before, and what the pools hold over that is sold now`]
  const out: string[] = []
  if (to.floorBps !== from.floorBps || to.multiplier !== from.multiplier || canonical(to.reentry) !== canonical(from.reentry)) out.push(`${who} the automatic stop changes: ${rule}. Accounts sell or buy at the current price to get there`)
  if (to.rearmAt !== undefined && to.rearmAt !== from.rearmAt) out.push(`${who} every high made before ${new Date(to.rearmAt * 1000).toISOString()} starts again from the value at that time: an account the stop holds in Stable buys back into the pools`)
  return out
}

/** Canonical JSON (sorted keys): the same settings always hash the same, on /ops and in the operator. */
export function canonicalSettingsJson(s: EngineSettings): string {
  return canonical(s)
}

function canonical(v: unknown): string {
  const sort = (v: unknown): unknown =>
    v && typeof v === 'object' && !Array.isArray(v) ? Object.fromEntries(Object.keys(v as object).sort().map((k) => [k, sort((v as Record<string, unknown>)[k])])) : v
  return JSON.stringify(sort(v))
}

/** Base units of USDC (6 decimals) for the cap, or null for the code default. */
export function capBaseUnits(s: EngineSettings): bigint | null {
  return s.capUsdc === null ? null : BigInt(s.capUsdc) * 1_000_000n
}

/**
 * The policy the engine decides with under these settings: the account's policy plus depth sizing (target-weights
 * policies only, as #127), the fall guard on the buckets the policy has, and the lazy re-range (#172) as
 * `range.lazy`. A new object: the PolicyVersion that grants and `policyHash` are built from is never touched, and
 * `session` and `buckets` stay the same references (`Engine.retune` checks them).
 */
export function withEngineSettings(p: PolicyVersion, s: EngineSettings): PolicyVersion {
  let out = p
  // Off means off, even if a base policy ever carried its own depth, guards or lazy re-range.
  if (!s.depth && out.depth) out = { ...out, depth: undefined }
  if (!s.guard.enabled && out.guards) out = { ...out, guards: undefined }
  const lazy = lazyOf(s)
  if (!lazy && out.range.lazy) {
    const { lazy: _drop, ...range } = out.range
    out = { ...out, range }
  }
  // #218: the weekly cap rides on the range, in both modes; absent means none, even if a base policy carried one.
  const cap = s.rerange?.maxPerWeek
  if (cap !== undefined) out = { ...out, range: { ...out.range, maxPerWeek: cap } }
  else if (out.range.maxPerWeek !== undefined) {
    const { maxPerWeek: _cap, ...range } = out.range
    out = { ...out, range }
  }
  // Lazy replaces the near-edge trigger: `rerangeOf` reads `range.lazy` and never looks at the edge then.
  if (lazy) out = { ...out, range: { ...out.range, lazy } }
  // #195: off means only the policy minimum, even if a base policy ever carried a multiple.
  if (s.minEntry) out = { ...out, minEntryGasMultiple: s.minEntry.gasMultiple }
  else if (out.minEntryGasMultiple !== undefined) out = { ...out, minEntryGasMultiple: undefined }
  if (s.depth && p.allocation === 'target-weights') {
    out = {
      ...out,
      depth: {
        maxImpactBps: s.depth.impactBps,
        maxShareBps: s.depth.shareBps,
        ...(s.depth.stablesImpactBps === undefined ? {} : { maxImpactBpsByPool: { 'pool:USDC/USDT/100': s.depth.stablesImpactBps } }),
      },
    }
  }
  // otto/mamoru#415: the pause names chains; the policy gets the buckets it pauses here, its own volatile ones on its chain
  // and its remote ones on a paused chain. Off means none, even if a base policy ever carried one.
  const paused = entryPauseFor(p, s)
  if (paused) out = { ...out, entryPauseUntil: paused }
  else if (out.entryPauseUntil) out = { ...out, entryPauseUntil: undefined }
  // otto/mamoru#427: a policy on an exited chain unwinds its pools. Off means off, as above.
  if (chainExitOf(p, s)) out = { ...out, chainExit: true }
  else if (out.chainExit) out = { ...out, chainExit: undefined }
  // otto/mamoru#552: the whole weight is no rule at all. Off means off, as above.
  const exposure = volatileExposureOf(s)
  if (exposure < 10_000) out = { ...out, volatileExposureBps: exposure }
  else if (out.volatileExposureBps !== undefined) out = { ...out, volatileExposureBps: undefined }
  // otto/mamoru#553: `stopOf` decides, by what the strategy says first. No stop leaves no field, as above.
  // A second line behind `parseEngineSettings`, as `volatileExposureOf`: a damaged stop is none, which sells nothing.
  const stop = stopOf(p, stopErrors(s.stop).length ? null : s.stop)
  if (stop) out = { ...out, stop }
  else if (out.stop) out = { ...out, stop: undefined }
  if (s.guard.enabled) {
    const ids = new Set(p.buckets.map((b) => b.id))
    const byBucket: NonNullable<PolicyVersion['guards']>['byBucket'] = {}
    if (ids.has('btc-usdc')) byBucket['btc-usdc'] = { fallFreeze: { ...s.guard.btc } }
    if (ids.has('risk')) byBucket.risk = { fallFreeze: { ...s.guard.eth } }
    out = { ...out, guards: { byBucket } }
  }
  return out
}

/**
 * otto/mamoru#552: the volatile weight in force under these settings, in basis points of the policy's own. A second
 * line behind `parseEngineSettings`, which refuses a version whose share is not a whole number within the bounds (the
 * operator then keeps the last version it accepted, a brake included). Should a value get past it all the same, it
 * reads as the whole weight: of the two ways to be wrong, that one sells nothing.
 */
export function volatileExposureOf(s: EngineSettings): number {
  const v = (s.exposure as { volatileBps?: unknown } | undefined)?.volatileBps
  const { min, max } = ENGINE_SETTINGS_BOUNDS.volatileBps
  return typeof v === 'number' && Number.isInteger(v) && v >= min && v <= max ? v : max
}

/**
 * otto/mamoru#552: whether `exposure` scales this policy. `weightTargets` gives the weight it frees to the Stable bucket,
 * so a policy without one keeps its whole volatile weight at any share, 0 included.
 */
export function exposureCovers(p: Pick<PolicyVersion, 'buckets'>): boolean {
  return p.buckets.some((b) => b.id === 'stables')
}

/** otto/mamoru#552: the live policies `exposure` does not reach (no Stable bucket): their Safes keep their volatile exposure. */
export const EXPOSURE_NOT_COVERED: readonly string[] = [liveWmonUsdcMonadV6, oneAuthV4RemoteMonad].filter((p) => !exposureCovers(p)).map((p) => p.policyId)

/** The confirm screen's line for what an exposure change leaves as it is. */
function exposureNotCoveredLine(): string {
  return `not covered: the Monad WMON/USDC sleeves (${EXPOSURE_NOT_COVERED.join(', ')}) have no Stable bucket and keep their whole WMON exposure, and a Base account's Monad bucket keeps its weight, so USDC can still be bridged to it; to leave Monad, exit chain 143`
}

/** Base (8453): the chain of every policy without `sourceChainId`. */
const HOME_CHAIN_ID = 8453

/**
 * otto/mamoru#415: bucket id to the end of its pause for policy `p` under these settings, or null for none. A local
 * bucket pauses when the policy's own chain is paused and it is a pool bucket that takes money (not a vault bucket or
 * one being left); a remote bucket when its chain is.
 */
export function entryPauseFor(p: PolicyVersion, s: EngineSettings): Record<string, number> | null {
  if (!s.entryPause?.length && !s.chainExit?.length) return null
  const until = new Map((s.entryPause ?? []).map((e) => [e.chainId, e.until]))
  // otto/mamoru#427: an exited chain takes no entry for as long as the exit stands, whatever its pause says.
  for (const e of s.chainExit ?? []) until.set(e.chainId, ENGINE_SETTINGS_BOUNDS.pauseUntil.max)
  const out: Record<string, number> = {}
  const local = until.get(p.sourceChainId ?? HOME_CHAIN_ID)
  // By what the bucket holds, never by its name: every pool bucket that takes money pauses, stable pairs included (fail
  // closed: a bucket id never lets a volatile pool through). Only vault buckets (ERC-4626 vaults of the savings asset) go on.
  if (local !== undefined) for (const b of p.buckets) if (b.preference > 0 && b.pools.length > 0) out[b.id] = local
  for (const rb of p.remoteBuckets ?? []) {
    const end = until.get(rb.chainId)
    if (end !== undefined) out[rb.id] = end
  }
  return Object.keys(out).length ? out : null
}

/** otto/mamoru#427: whether policy `p` runs on a chain these settings exit. */
export function chainExitOf(p: PolicyVersion, s: EngineSettings): boolean {
  const chain = p.sourceChainId ?? HOME_CHAIN_ID
  return (s.chainExit ?? []).some((e) => e.chainId === chain)
}
