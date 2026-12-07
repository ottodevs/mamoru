import { cleanText } from '@mamoru/agent-contract'

// Compact, typed views of the app's JSON for the tools (spec 015 R14). The app's payloads are read defensively: a
// missing or malformed field becomes null, never a guess. Every string that can come from a third party (token symbol,
// pool or vault name, reason codes) goes through cleanText; the text rendering of a tool never interpolates them.
// Shapes read: FundingView, YieldLedgerView, the vs-idle payload and OpView in packages/domain/src/app-api.ts and
// apps/mamoru-app/src/api/accounts/vs-idle.ts.

type Obj = Record<string, unknown>

function obj(v: unknown): Obj | null {
  return v !== null && typeof v === 'object' && !Array.isArray(v) ? (v as Obj) : null
}
function arr(v: unknown): unknown[] {
  return Array.isArray(v) ? v : []
}
function num(v: unknown): number | null {
  return typeof v === 'number' && Number.isFinite(v) ? v : null
}
function int(v: unknown): number | null {
  return typeof v === 'number' && Number.isSafeInteger(v) ? v : null
}
function bool(v: unknown): boolean | null {
  return typeof v === 'boolean' ? v : null
}
/** An ISO timestamp, re-serialized; anything else null. */
function iso(v: unknown): string | null {
  if (typeof v !== 'string' || v.length > 40) return null
  const t = Date.parse(v)
  return Number.isFinite(t) ? new Date(t).toISOString() : null
}
function unixIso(v: unknown): string | null {
  const n = int(v)
  return n === null || n <= 0 ? null : new Date(n * 1000).toISOString()
}
/** A short machine code (enum-like), sanitized and capped. */
function code(v: unknown): string | null {
  const s = cleanText(v, 48)
  return s ? s : null
}
function label(v: unknown, max = 64): string | null {
  const s = cleanText(v, max)
  return s ? s : null
}

/** Base units (a non-negative or negative integer string) to a decimal string, trailing zeros trimmed. */
export function units(v: unknown, decimals: number): string | null {
  if (typeof v !== 'string' || !/^-?\d{1,60}$/.test(v) || !Number.isInteger(decimals) || decimals < 0 || decimals > 36) return null
  const neg = v.startsWith('-')
  const digits = (neg ? v.slice(1) : v).replace(/^0+(?=\d)/, '')
  const padded = digits.padStart(decimals + 1, '0')
  const whole = padded.slice(0, padded.length - decimals)
  const frac = padded.slice(padded.length - decimals).replace(/0+$/, '')
  const out = frac ? `${whole}.${frac}` : whole
  return neg && out !== '0' ? `-${out}` : out
}
const usdc = (v: unknown) => units(v, 6)

/** USDC base units as a bigint, for comparisons; null when not an integer string. */
export function usdcUnits(v: unknown): bigint | null {
  return typeof v === 'string' && /^-?\d{1,60}$/.test(v) ? BigInt(v) : null
}

const TX_HASH = /^0x[0-9a-fA-F]{64}$/

const CHAIN_NAMES: Record<number, string> = { 8453: 'Base', 143: 'Monad' }
export function chainName(chainId: number | null): string | null {
  return chainId === null ? null : (CHAIN_NAMES[chainId] ?? null)
}

// ---------- account_summary (FundingView) ----------

export type EngineState = 'working' | 'waiting' | 'paused' | 'stopped' | 'unknown'

export type Waiting = { bucket: string | null; pool: string | null; code: string | null; amountUsdc: string | null }

export type AccountSummary = {
  totalUsdc: string | null
  complete: boolean | null
  chains: { chainId: number | null; name: string | null; totalUsdc: string | null; idleUsdc: string | null; positionsUsdc: string | null; readAt: string | null; stale: boolean | null }[]
  engine: {
    state: EngineState
    step: string | null
    nextReviewAt: string | null
    reviewedAt: string | null
    waiting: Waiting[]
    approvalValidUntil: string | null
    approvalExpired: boolean | null
  }
  inFlightUsdc: string | null
  updatedAt: string | null
}

function sumUnits(values: unknown[]): string | null {
  let total = 0n
  let any = false
  for (const v of values) {
    const u = usdcUnits(v)
    if (u === null) continue
    total += u
    any = true
  }
  return any ? total.toString() : null
}

function waitingOf(engine: Obj | null): Waiting[] {
  return arr(engine?.waiting)
    .slice(0, 20)
    .map((w) => {
      const o = obj(w)
      return { bucket: label(o?.bucket, 32), pool: label(o?.pool), code: code(o?.code), amountUsdc: usdc(o?.amountUsdc) }
    })
}

export function engineState(f: Obj): EngineState {
  if (f.source === 'chain') return 'unknown'
  const approval = obj(f.approval)
  if (approval?.paused === true) return 'paused'
  if (f.active !== true) return f.active === false ? 'stopped' : 'unknown'
  const engine = obj(f.engine)
  if (obj(f.progress) || engine?.placing === true) return 'working'
  if (arr(engine?.waiting).length > 0) return 'waiting'
  return 'working'
}

export function mapSummary(body: unknown): AccountSummary {
  const f = obj(body) ?? {}
  const money = obj(f.money)
  const engine = obj(f.engine)
  const approval = obj(f.approval)
  const progress = obj(f.progress)
  const chains = money
    ? arr(money.chains)
        .slice(0, 8)
        .map((c) => {
          const o = obj(c)
          const read = obj(o?.read)
          const chainId = int(o?.chainId)
          const idle = arr(o?.idle).map((i) => obj(i)?.valueUsdc)
          const positions = arr(o?.positions).map((p) => obj(p)?.valueUsdc)
          return {
            chainId,
            name: chainName(chainId),
            totalUsdc: usdc(o?.totalUsdc),
            idleUsdc: usdc(sumUnits(idle)),
            positionsUsdc: usdc(sumUnits(positions)),
            readAt: iso(read?.at),
            stale: bool(read?.stale),
          }
        })
    : []
  const fallbackTotal = sumUnits([...arr(f.idle).map((i) => obj(i)?.valueUsdc), ...arr(f.positions).map((p) => obj(p)?.valueUsdc)])
  const readTimes = chains.map((c) => c.readAt).filter((t): t is string => t !== null).sort()
  return {
    totalUsdc: usdc(money ? money.totalUsdc : fallbackTotal),
    complete: money ? bool(money.complete) : null,
    chains,
    engine: {
      state: engineState(f),
      step: progress ? code(progress.step) : null,
      nextReviewAt: iso(engine?.nextReviewAt),
      reviewedAt: iso(engine?.reviewedAt),
      waiting: waitingOf(engine),
      approvalValidUntil: unixIso(approval?.validUntil),
      approvalExpired: bool(approval?.expired),
    },
    inFlightUsdc: money ? usdc(sumUnits(arr(money.inFlight).map((i) => obj(i)?.amountUsdc))) : null,
    updatedAt: readTimes[0] ?? null,
  }
}

/**
 * What the account could withdraw at most, in USDC base units: the money on its chains (idle and in positions), in
 * flight left out. An upper bound for `withdraw_link`, not the app's exact per-chain withdraw maximum: the withdraw
 * dialog computes and enforces that when the owner signs. Null when the read does not say.
 */
export function withdrawableUnits(body: unknown): bigint | null {
  const f = obj(body)
  if (!f) return null
  const money = obj(f.money)
  if (money) {
    const total = sumUnits(arr(money.chains).map((c) => obj(c)?.totalUsdc))
    return total === null ? null : BigInt(total)
  }
  const total = sumUnits([...arr(f.idle).map((i) => obj(i)?.valueUsdc), ...arr(f.positions).map((p) => obj(p)?.valueUsdc)])
  if (total !== null) return BigInt(total)
  return usdcUnits(f.usdc)
}

// ---------- positions (FundingView positions, per chain when the money map has them) ----------

export type Position = {
  chainId: number | null
  kind: 'lp' | 'vault'
  pool: string | null
  inRange: boolean | null
  valueUsdc: string | null
  range: { lowerTick: number; upperTick: number; currentTick: number } | null
  tokens: { symbol: string | null; amount: string | null; valueUsdc: string | null }[]
  vault: { label: string | null; withdrawableUsdc: string | null } | null
  engineHold: string | null
}

export type PositionsView = { positions: Position[]; waiting: Waiting[]; truncated: boolean }

export const MAX_POSITIONS = 50

export function mapPositions(body: unknown): PositionsView {
  const f = obj(body) ?? {}
  const engine = obj(f.engine)
  const holds = new Map<string, string | null>()
  for (const h of arr(engine?.rangeHolds)) {
    const o = obj(h)
    if (typeof o?.tokenId === 'string') holds.set(o.tokenId, code(o.code))
  }
  const money = obj(f.money)
  const raw: { chainId: number | null; p: Obj }[] = []
  if (money) {
    for (const c of arr(money.chains)) {
      for (const p of arr(obj(c)?.positions)) {
        const o = obj(p)
        if (o) raw.push({ chainId: int(o.chainId) ?? int(obj(c)?.chainId), p: o })
      }
    }
  } else {
    for (const p of arr(f.positions)) {
      const o = obj(p)
      if (o) raw.push({ chainId: null, p: o })
    }
  }
  const positions = raw.slice(0, MAX_POSITIONS).map(({ chainId, p }): Position => {
    const range = obj(p.range)
    const lower = int(range?.lower)
    const upper = int(range?.upper)
    const tick = int(range?.tick)
    const vault = obj(p.vault)
    return {
      chainId,
      kind: vault ? 'vault' : 'lp',
      pool: vault ? label(vault.name) : label(p.pool),
      inRange: vault ? null : bool(p.inRange),
      valueUsdc: usdc(p.valueUsdc),
      range: lower !== null && upper !== null && tick !== null ? { lowerTick: lower, upperTick: upper, currentTick: tick } : null,
      tokens: arr(p.amounts)
        .slice(0, 4)
        .map((a) => {
          const o = obj(a)
          const decimals = int(o?.decimals)
          return { symbol: label(o?.token, 16), amount: decimals === null ? null : units(o?.amount, decimals), valueUsdc: usdc(o?.valueUsdc) }
        }),
      vault: vault ? { label: label(vault.label), withdrawableUsdc: usdc(vault.withdrawableUsdc) } : null,
      engineHold: typeof p.tokenId === 'string' ? (holds.get(p.tokenId) ?? null) : null,
    }
  })
  return { positions, waiting: waitingOf(engine), truncated: raw.length > MAX_POSITIONS }
}

// ---------- earnings (YieldLedgerView + vs-idle) ----------

export type Earnings = {
  asOf: string | null
  earnedSoFarUsdc: string | null
  earnedStatus: 'complete' | 'partial' | null
  notCounted: string[]
  accruedUsdc: string | null
  earned24hUsdc: string | null
  earnedLast7d: { usdc: string | null; days: number | null }
  earnedLast30d: { usdc: string | null; days: number | null }
  aprPct: number | null
  aprReason: string | null
  apr24hPct: number | null
  vsIdle: { netUsd: number | null; feesUsd: number | null; priceMoveUsd: number | null; costsUsd: number | null; mamoruFeeUsd: number | null } | null
  netDepositedUsd: number | null
  valueUsd: number | null
}

const DAY_MS = 86_400_000

/** earnedDaily is cumulative at each UTC day's close: the window's figure is the latest minus the close `days` before. */
function earnedOver(daily: unknown, days: number): { usdc: string | null; days: number | null } {
  const rows = arr(daily)
    .map((r) => {
      const o = obj(r)
      const t = typeof o?.day === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(o.day) ? Date.parse(`${o.day}T00:00:00Z`) : NaN
      const u = usdcUnits(o?.earnedUsd)
      return Number.isFinite(t) && u !== null ? { t, u } : null
    })
    .filter((r): r is { t: number; u: bigint } => r !== null)
    .sort((a, b) => a.t - b.t)
  const latest = rows.at(-1)
  if (!latest) return { usdc: null, days: null }
  // The closest close at or after `days` before the latest: a shorter window when history is shorter, and it says so.
  const base = rows.find((r) => r.t >= latest.t - days * DAY_MS && r.t < latest.t)
  if (!base) return { usdc: null, days: null }
  return { usdc: usdc((latest.u - base.u).toString()), days: Math.round((latest.t - base.t) / DAY_MS) }
}

export function mapEarnings(yieldBody: unknown, vsIdleBody: unknown): Earnings {
  const y = obj(yieldBody) ?? {}
  const v = obj(vsIdleBody) ?? {}
  const apr = obj(v.apr)
  const apr24h = obj(v.apr24h)
  const breakdown = obj(v.breakdown)
  const status = y.earnedStatus === 'complete' || y.earnedStatus === 'partial' ? y.earnedStatus : null
  return {
    asOf: iso(y.asOf) ?? iso(v.asOf),
    earnedSoFarUsdc: usdc(y.earnedSoFarUsd),
    earnedStatus: status,
    notCounted: arr(y.notCounted)
      .map((c) => code(c))
      .filter((c): c is string => c !== null)
      .slice(0, 8),
    accruedUsdc: usdc(y.accruedUsd),
    earned24hUsdc: usdc(y.earned24hUsd),
    earnedLast7d: earnedOver(y.earnedDaily, 7),
    earnedLast30d: earnedOver(y.earnedDaily, 30),
    aprPct: num(apr?.pct),
    aprReason: code(apr?.reason),
    apr24hPct: num(apr24h?.pct),
    vsIdle: breakdown
      ? {
          netUsd: num(breakdown.netUsd),
          feesUsd: num(breakdown.feesUsd),
          priceMoveUsd: num(breakdown.priceMoveUsd),
          costsUsd: num(breakdown.costsUsd),
          mamoruFeeUsd: num(breakdown.mamoruFeeUsd),
        }
      : null,
    netDepositedUsd: num(obj(v.netDeposited)?.usd),
    valueUsd: num(v.valueUsd),
  }
}

// ---------- activity (OpView[] from the operator, through the app) ----------

export type Activity = {
  ops: {
    id: string | null
    kind: string | null
    step: string | null
    state: string | null
    code: string | null
    amountUsdc: string | null
    feeUsdc: string | null
    asset: string | null
    pool: string | null
    txHash: string | null
    block: number | null
    updatedAt: string | null
  }[]
  truncated: boolean
}

export function mapActivity(body: unknown, limit: number): Activity {
  const ops = arr(obj(body)?.ops)
    .map((o) => obj(o))
    .filter((o): o is Obj => o !== null)
    .map((o) => ({
      id: label(o.opId, 96),
      kind: code(o.kind),
      step: code(o.step),
      state: code(o.state),
      code: code(o.code),
      amountUsdc: usdc(o.amountUsdc),
      feeUsdc: usdc(o.feeUsdc),
      asset: label(o.asset, 16),
      pool: label(o.pool),
      txHash: typeof o.txHash === 'string' && TX_HASH.test(o.txHash) ? o.txHash.toLowerCase() : null,
      block: int(o.block),
      updatedAt: iso(o.updatedAt),
    }))
    .sort((a, b) => (b.updatedAt ?? '').localeCompare(a.updatedAt ?? ''))
  return { ops: ops.slice(0, limit), truncated: ops.length > limit }
}
