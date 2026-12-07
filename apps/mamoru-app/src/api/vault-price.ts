// otto/mamoru#577: the share price of an ERC-4626 vault at a past moment, from the chain, cross-checked by sources that
// do not share the first one's path, with where it came from stored beside it.
//
// The yield ledger measures vault yield between two stored samples (income-ledger.ts). A sample written by a Worker
// older than #518 has no block, so a flow mined while that sample was being read is placed by time and the interval
// comes out not counted, for good. This module gives such a sample the block its state was read at, proven on chain:
//   1. the block at the sample's time, deterministically: the highest block whose timestamp is at or before it
//      (blockAtTime: a bracket from the head, then interpolation and bisection);
//   2. the Safe's share balance: the snapshot read at one block in its read window, and the balance only changes at
//      the account's flows, so the candidates are that block and the block just below each flow mined in the window.
//      Exactly one must hold the sample's shares; none, or several (a flow and its reverse put the balance back), and
//      the sample is unverified;
//   3. a second provider of another company confirms that block: same hash, same balance, same boundary;
//   4. the vault's assets per share at that block (convertToAssets) from the first provider, checked against: the same
//      read on every other provider, the vault's own Deposit/Withdraw events within 5 minutes (read from another
//      provider when there is one), Morpho's indexed share price for a Morpho vault, and the sample's stored value.
//      Each source has a tolerance: 0.1 ppm, plus the rounding of the amount the first price expects for that source's
//      shares, plus the yield the vault could earn (at most 20 % a year) between its reading and the block.
// Verified (every reading agrees, at least one independent of the first provider's company): the repair pass measures
// the sample's interval at that block. Any disagreement: 'unverified', an alert, and the interval stays not counted
// (fail-closed); it is checked again after a day, and never replaced by a verified reading of another run within that
// day. Sources that did not answer are recorded as missing. Nothing here interpolates a price.
import { BASE_CHAIN_ID } from '@mamoru/domain'
import { entry, registryFor } from '@mamoru/registry'
import { providerUrls } from './accounts/other-chains.ts'
import type { Db, Env } from './env.ts'
import type { VaultFlowWire } from './income-ledger.ts'
import { card, notifier } from './operator-link-watch.ts'

/** Assets (raw units of the vault's asset) per `shares` (raw share units). */
export type Price = { assets: bigint; shares: bigint }

export type ChainLog = { topics: string[]; data: string; blockNumber: number }

/**
 * One RPC provider, read-only. Every method throws on any failure. `label` names it without its URL or key (its
 * company's domain: two keys of one company share a label and never count as independent of each other).
 */
export type ChainReader = {
  label: string
  head(): Promise<number>
  blockTime(block: number): Promise<number>
  blockHash(block: number): Promise<string>
  call(to: string, data: string, block: number): Promise<string>
  logs(address: string, topic0s: string[], from: number, to: number): Promise<ChainLog[]>
}

/** Morpho's indexed share price of a vault: points (unix seconds, assets per whole share as a decimal) around `t`. */
export type MorphoHistory = (chainId: number, vault: string, from: number, to: number) => Promise<{ t: number; perShare: number }[]>

const SEL = { convertToAssets: '0x07a2d13a', balanceOf: '0x70a08231' } as const
/** ERC-4626 Deposit(sender, owner, assets, shares) and Withdraw(sender, receiver, owner, assets, shares). */
export const TOPIC = {
  deposit: '0xdcbc1c05240f31ff3ad067ef1ee35ce4997762752e3a095284754544f4c709d7',
  withdraw: '0xfbde797d201c681b91056529119e0b02407c7bb96a4a2c75c01fc9667232c8db',
} as const

/** A snapshot reads at a block fixed when it starts and stamps its time when it ends: at most this long apart. */
export const READ_WINDOW_S = 120
/** Base tolerance between two readings of one price, in parts per 1e12 (0.1 ppm). */
export const BASE_TOL = 100_000n
/** The fastest a share price is allowed to move: 20 % a year, in parts per 1e12 per second. */
export const DRIFT_PER_S = 6_342n
/** How far around the block the vault's own events are looked for, in seconds each side. */
export const EVENT_SPAN_S = 300
/** Blocks per eth_getLogs request at most (paid keyed plans allow more; this keeps every plan in range). */
export const LOG_CHUNK = 1_000
/** Events checked at most (the largest ones in the window, each with its own tolerance). */
export const MAX_EVENTS = 5
/** How far around the block Morpho's hourly points are asked for, in seconds each side. */
export const MORPHO_SPAN_S = 3_600

const SCALE = 10n ** 12n
const word = (n: bigint) => n.toString(16).padStart(64, '0')
const abs = (n: bigint) => (n < 0n ? -n : n)
/** One ABI word, exactly: an empty answer (`0x`, no code at that block) is an error, never a zero. */
const toBig = (hex: string): bigint => {
  if (!/^0x[0-9a-f]{64}$/i.test(hex)) throw new Error('not a uint256 word')
  return BigInt(hex)
}

/** |a − b| / b in parts per 1e12. */
export function relDiff(a: Price, b: Price): bigint {
  if (a.shares <= 0n || b.shares <= 0n || b.assets <= 0n) return SCALE
  return (abs(a.assets * b.shares - b.assets * a.shares) * SCALE) / (b.assets * a.shares)
}

/**
 * The highest block whose timestamp is at or before `t`. Deterministic: whatever path the search takes, the answer is
 * that block. Throws when `t` is not before the head's time (the block is not settled yet) or before genesis.
 */
export async function blockAtTime(chain: Pick<ChainReader, 'head' | 'blockTime'>, t: number, maxReads = 80): Promise<number> {
  let reads = 0
  const time = async (n: number) => {
    if (++reads > maxReads) throw new Error('block at time: too many reads')
    return chain.blockTime(n)
  }
  let hi = await chain.head()
  let hiT = await time(hi)
  if (hiT <= t) throw new Error('block at time: not settled yet')
  // A bracket below t: step back from the head by the recent block rate, doubling until the block is at or before t.
  const back = Math.min(hi, 1000)
  const rate = back > 0 ? back / Math.max(1, hiT - (await time(hi - back))) : 1
  let step = Math.max(1, Math.ceil((hiT - t) * rate * 1.05))
  let lo = Math.max(0, hi - step)
  let loT = await time(lo)
  while (loT > t) {
    if (lo === 0) throw new Error('block at time: before genesis')
    hi = lo
    hiT = loT
    step *= 2
    lo = Math.max(0, hi - step)
    loT = await time(lo)
  }
  // lo at or before t, hi after it. Interpolation while it halves the bracket, bisection when it does not.
  let interpolate = true
  while (hi - lo > 1) {
    const width = hi - lo
    let m = interpolate && hiT > loT ? lo + Math.floor(((t - loT) * width) / (hiT - loT)) : lo + Math.floor(width / 2)
    m = Math.min(hi - 1, Math.max(lo + 1, m))
    const mT = await time(m)
    if (mT <= t) {
      lo = m
      loT = mT
    } else {
      hi = m
      hiT = mT
    }
    interpolate = hi - lo <= width / 2
  }
  return lo
}

const callUint = async (chain: ChainReader, to: string, data: string, block: number): Promise<bigint> => toBig(await chain.call(to, data, block))
const balanceAt = (chain: ChainReader, vault: string, safe: string, block: number) => callUint(chain, vault, `${SEL.balanceOf}${word(BigInt(safe))}`, block)

export type BlockFind = { block: number; blockT: number; method: 'block-at-time' | 'block-before-flow' } | { block: null; reason: string }

/**
 * The block a block-less sample's state was read at. Candidates: the block at its time, and the block just below each
 * flow of the vault mined in the read window (the balance only changes at a flow, so each stretch of equal balance in
 * the window has one candidate, its last block). Exactly one must hold the sample's shares. None: the stored shares
 * are not what the chain held. Several: a flow and its reverse put the balance back, and the read block is ambiguous.
 */
export async function findSampleBlock(chain: ChainReader, vault: string, safe: string, sample: { t: number; shares: bigint }, flows: readonly VaultFlowWire[]): Promise<BlockFind> {
  const atT = await blockAtTime(chain, sample.t)
  const flowBlocks = [...new Set(flows.filter((f) => f.block && f.block <= atT && f.t >= sample.t - READ_WINDOW_S).map((f) => f.block!))].sort((a, b) => b - a)
  const candidates: { block: number; method: 'block-at-time' | 'block-before-flow' }[] = [{ block: atT, method: 'block-at-time' }]
  for (const fb of flowBlocks) if (fb - 1 !== atT && !candidates.some((c) => c.block === fb - 1)) candidates.push({ block: fb - 1, method: 'block-before-flow' })
  const matches: { block: number; blockT: number; method: 'block-at-time' | 'block-before-flow' }[] = []
  for (const c of candidates) {
    const bT = await chain.blockTime(c.block)
    if (bT < sample.t - READ_WINDOW_S) continue
    if ((await balanceAt(chain, vault, safe, c.block)) === sample.shares) matches.push({ ...c, blockT: bT })
  }
  if (!matches.length) return { block: null, reason: 'no block in the read window holds the sample shares' }
  if (matches.length > 1) return { block: null, reason: `ambiguous: the sample shares are held at blocks ${matches.map((m) => m.block).join(' and ')}` }
  return matches[0]!
}

/**
 * A second provider's word on a found block: same hash, the sample's shares there, and the same boundary (the block
 * at the time is the last one at or before it; the block before a flow is followed by a different balance).
 */
export async function confirmBlock(chain: ChainReader, first: ChainReader, vault: string, safe: string, sample: { t: number; shares: bigint }, found: Extract<BlockFind, { block: number }>): Promise<string | null> {
  const [h1, h2] = await Promise.all([first.blockHash(found.block), chain.blockHash(found.block)])
  if (h1.toLowerCase() !== h2.toLowerCase()) return `${chain.label} has another block ${found.block}`
  if ((await balanceAt(chain, vault, safe, found.block)) !== sample.shares) return `${chain.label} holds other shares at block ${found.block}`
  if (found.method === 'block-at-time') {
    if ((await chain.blockTime(found.block)) > sample.t || (await chain.blockTime(found.block + 1)) <= sample.t) return `${chain.label} puts another block at the sample time`
  } else if ((await balanceAt(chain, vault, safe, found.block + 1)) === sample.shares) return `${chain.label} sees no flow after block ${found.block}`
  return null
}

/** A cross-check. `independent`: it does not come from the first provider's company (another company, Morpho). */
export type Reading = { source: string; price: Price; at: number; independent: boolean }
export type SourceReading = Reading & { tol: string; diff: string; ok: boolean }
export type PriceCheck = {
  status: 'verified' | 'unverified' | 'insufficient'
  price: Price | null
  sources: SourceReading[]
  /** Sources asked that did not answer, so an absence is on record (never silent). */
  missing: string[]
  reason?: string
}

const rounding = (assets: bigint) => (assets > 0n ? SCALE / assets + 1n : SCALE)
/** A reading whose amounts round by more than this (10 ppm) is too coarse to vouch for the price: listed, never counted. */
export const MAX_ROUNDING = 10_000_000n

/**
 * Tolerance of a reading of `shares` against the primary price, `dt` seconds apart: the rounding of the amount the
 * primary price expects for those shares (never of the reading's own amount, so a zeroed or dust value cannot widen
 * its own tolerance), the primary's rounding, and the yield allowance.
 */
export const toleranceOf = (expected: bigint, primaryAssets: bigint, dt: number): bigint => BASE_TOL + rounding(expected) + rounding(primaryAssets) + BigInt(Math.ceil(Math.abs(dt))) * DRIFT_PER_S
const expectedFor = (primary: Price, shares: bigint) => (primary.shares > 0n ? (primary.assets * shares) / primary.shares : 0n)

/**
 * The agreement rule. `primary` is the first provider's reading at the block; `others` are the cross-checks, each
 * with its own time. Verified only when the primary exists, every reading (the stored sample's too) is within its
 * tolerance, and at least one independent reading fine enough to vouch agreed.
 */
export function agree(primary: { source: string; price: Price; at: number } | null, others: Reading[], stored: { price: Price; dt: number } | null, missing: string[] = []): PriceCheck {
  if (!primary) return { status: 'insufficient', price: null, sources: [], missing, reason: 'the chain did not answer' }
  const rows: SourceReading[] = [{ ...primary, tol: '0', diff: '0', ok: primary.price.assets > 0n, independent: false }]
  let vouching = 0
  for (const o of others) {
    const expected = expectedFor(primary.price, o.price.shares)
    const diff = relDiff(o.price, primary.price)
    const tol = toleranceOf(expected, primary.price.assets, o.at - primary.at)
    const ok = primary.price.assets > 0n && diff <= tol
    if (ok && o.independent && rounding(expected) <= MAX_ROUNDING) vouching++
    rows.push({ ...o, tol: tol.toString(), diff: diff.toString(), ok })
  }
  if (stored) {
    // Shares 0 with a value, or a value for shares the price says are worth something else: the stored row is wrong.
    const empty = stored.price.shares === 0n
    const diff = empty ? (stored.price.assets === 0n ? 0n : SCALE) : relDiff(stored.price, primary.price)
    const tol = empty ? 0n : toleranceOf(expectedFor(primary.price, stored.price.shares), primary.price.assets, stored.dt)
    rows.push({ source: 'sample', price: stored.price, at: primary.at, tol: tol.toString(), diff: diff.toString(), ok: diff <= tol, independent: false })
  }
  const bad = rows.filter((r) => !r.ok)
  if (bad.length) return { status: 'unverified', price: primary.price, sources: rows, missing, reason: `${bad.map((r) => r.source).join(', ')} disagree` }
  if (!vouching) return { status: 'insufficient', price: primary.price, sources: rows, missing, reason: 'no independent source answered' }
  return { status: 'verified', price: primary.price, sources: rows, missing }
}

export type VaultMeta = { address: string; shareDecimals: number; assetDecimals: number; morpho: boolean }

/** The vault's address, share and asset decimals, and whether Morpho indexes it, from the chain's registry. */
export function vaultMeta(chainId: number, name: string): VaultMeta | null {
  try {
    const registry = registryFor(chainId)
    const e = entry(name, registry)
    const asset = e.asset ? entry(e.asset, registry) : null
    if (e.kind !== 'vault' || e.decimals === undefined || asset?.decimals === undefined) return null
    return { address: e.address, shareDecimals: e.decimals, assetDecimals: asset.decimals, morpho: (e.label ?? '').startsWith('Morpho') }
  } catch {
    return null
  }
}

const decodeEvent = (log: ChainLog): Price | null => {
  const d = log.data.replace(/^0x/, '')
  if (d.length < 128 || !/^[0-9a-f]+$/i.test(d)) return null
  // Deposit and Withdraw both end their data with assets, shares (the addresses are indexed).
  const assets = BigInt(`0x${d.slice(d.length - 128, d.length - 64)}`)
  const shares = BigInt(`0x${d.slice(d.length - 64)}`)
  return assets > 0n && shares > 0n ? { assets, shares } : null
}

/** The vault's events within EVENT_SPAN_S of the block, from `c`, the largest MAX_EVENTS with their times. */
async function eventReadings(c: ChainReader, meta: VaultMeta, block: number, blockT: number, independent: boolean): Promise<Reading[]> {
  const t0 = await c.blockTime(Math.max(0, block - 1000))
  // Blocks per second over the 1,000 below, with half again as margin; the times of the events found decide.
  const rate = blockT > t0 ? 1000 / (blockT - t0) : 1
  const span = Math.ceil(EVENT_SPAN_S * rate * 1.5)
  const logs: ChainLog[] = []
  for (let from = Math.max(0, block - span); from <= block + span; from += LOG_CHUNK) logs.push(...(await c.logs(meta.address, [TOPIC.deposit, TOPIC.withdraw], from, Math.min(block + span, from + LOG_CHUNK - 1))))
  const decoded = logs.map((l) => ({ l, p: decodeEvent(l) })).filter((x): x is { l: ChainLog; p: Price } => x.p !== null)
  decoded.sort((a, b) => (b.p.assets > a.p.assets ? 1 : b.p.assets < a.p.assets ? -1 : 0))
  const out: Reading[] = []
  for (const { l, p } of decoded) {
    if (out.length >= MAX_EVENTS) break
    const at = await c.blockTime(l.blockNumber)
    if (Math.abs(at - blockT) <= EVENT_SPAN_S) out.push({ source: `events:${l.blockNumber}@${c.label}`, price: p, at, independent })
  }
  return out
}

/**
 * The vault's assets per share at `block`, checked by every source available. `stored`: the sample's own value and
 * shares, checked like a source (a stored value the chain does not confirm is never used).
 */
export async function priceAt(
  chains: readonly ChainReader[],
  chainId: number,
  meta: VaultMeta,
  block: number,
  blockT: number,
  stored: { value: bigint; shares: bigint } | null,
  morpho?: MorphoHistory,
): Promise<PriceCheck> {
  // A million whole shares: convertToAssets rounds once, so the price keeps six more digits than one share's.
  const one = 10n ** BigInt(meta.shareDecimals + 6)
  const data = `${SEL.convertToAssets}${word(one)}`
  const reads = await Promise.all(chains.map(async (c) => ({ c, v: await callUint(c, meta.address, data, block).catch(() => null) })))
  const missing = reads.filter((r) => r.v === null).map((r) => `rpc:${r.c.label}`)
  // A zero is an answer (it disagrees); only a failed call is missing.
  const answered = reads.filter((r): r is { c: ChainReader; v: bigint } => r.v !== null)
  const first = answered[0]
  const primary = first ? { source: `rpc:${first.c.label}`, price: { assets: first.v, shares: one }, at: blockT } : null
  const others: Reading[] = answered.slice(1).map((r) => ({ source: `rpc:${r.c.label}`, price: { assets: r.v, shares: one }, at: blockT, independent: r.c.label !== first!.c.label }))
  if (first) {
    // Events from another company's provider when there is one: from the first one's, they vouch for nothing.
    const order = [...answered.filter((r) => r.c.label !== first.c.label), first].map((r) => r.c)
    let got = false
    for (const c of order) {
      const ev = await eventReadings(c, meta, block, blockT, c.label !== first.c.label).catch(() => null)
      if (ev === null) continue
      others.push(...ev)
      got = true
      break
    }
    if (!got) missing.push('events')
  }
  if (meta.morpho) {
    const points = morpho ? await morpho(chainId, meta.address, blockT - MORPHO_SPAN_S, blockT + MORPHO_SPAN_S).catch(() => null) : null
    const near = (points ?? [])
      .filter((p) => Number.isFinite(p.perShare) && p.perShare > 1e-6 && p.perShare < 1e6 && Math.abs(p.t - blockT) <= MORPHO_SPAN_S)
      .sort((a, b) => Math.abs(a.t - blockT) - Math.abs(b.t - blockT))[0]
    // perShare (whole assets per whole share) is a decimal with ~15 significant digits: kept as assets per 1e12 whole shares.
    if (near) others.push({ source: `morpho:${near.t}`, price: { assets: BigInt(Math.round(near.perShare * 1e12)) * 10n ** BigInt(meta.assetDecimals), shares: SCALE * 10n ** BigInt(meta.shareDecimals) }, at: near.t, independent: true })
    else missing.push('morpho')
  }
  const storedPrice = stored ? { price: { assets: stored.value, shares: stored.shares }, dt: READ_WINDOW_S } : null
  return agree(primary, others, storedPrice, missing)
}

// ---- references stored in D1 (migrations/d1/XXXX_vault_price_refs.sql)

export type SampleKey = { chainId: number; accountKey: string; vault: string; t: number }
export type RefRow = { vault: string; t_s: number; block: number | null; method: string | null; status: string; sources_json: string; reason: string | null; resolved_at: string; alerted_at: string | null }
/** An account's references by `${vault}:${t_s}`, read once per pull. */
export type Refs = Map<string, RefRow>

/** Samples resolved per Worker run at most: each costs some 30 to 50 RPC reads. */
export const RESOLVE_PER_RUN = 3
/** Wall time the resolver may spend per Worker run, all samples together. */
export const RUN_BUDGET_MS = 60_000
/** 'insufficient' (no independent source, or the providers failed) is asked again after this long. */
export const RETRY_INSUFFICIENT_MS = 6 * 3_600_000
/** 'unverified' is checked again after this long; within it, no other run's verified reading replaces it. */
export const RECHECK_UNVERIFIED_MS = 24 * 3_600_000

/** An account's references, or null when the table is not migrated yet (then nothing is resolved). */
export async function loadRefs(db: Db, chainId: number, accountKey: string): Promise<Refs | null> {
  try {
    const rows = (
      await db
        .prepare('SELECT vault, t_s, block, method, status, sources_json, reason, resolved_at, alerted_at FROM yield_ledger_vault_price_refs WHERE chain_id = ? AND account_key = ?')
        .bind(chainId, accountKey)
        .all<RefRow>()
    ).results
    return new Map(rows.map((r) => [`${r.vault}:${r.t_s}`, r]))
  } catch {
    return null
  }
}

// One row per sample. An 'unverified' result always replaces (a fresh disagreement demotes); anything replaces an
// 'insufficient' one; only a verified reading replaces an 'unverified' one, and only once it is a day old. An
// 'insufficient' recheck never clears a disagreement on record (it only moves its recheck time: RECHECKED_REF).
const UPSERT_REF = `INSERT INTO yield_ledger_vault_price_refs (chain_id, account_key, vault, t_s, block, method, status, price_assets, price_shares, sources_json, reason, resolved_at, alerted_at)
  VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)
  ON CONFLICT(chain_id, account_key, vault, t_s) DO UPDATE SET block = excluded.block, method = excluded.method, status = excluded.status,
    price_assets = excluded.price_assets, price_shares = excluded.price_shares, sources_json = excluded.sources_json, reason = excluded.reason,
    resolved_at = excluded.resolved_at, alerted_at = CASE WHEN excluded.status = 'unverified' THEN NULL ELSE yield_ledger_vault_price_refs.alerted_at END
  WHERE excluded.status = 'unverified' OR yield_ledger_vault_price_refs.status = 'insufficient'
    OR (yield_ledger_vault_price_refs.status = 'unverified' AND excluded.status = 'verified' AND yield_ledger_vault_price_refs.resolved_at <= ?)
  RETURNING status`
const RECHECKED_REF = "UPDATE yield_ledger_vault_price_refs SET resolved_at = ? WHERE chain_id = ? AND account_key = ? AND vault = ? AND t_s = ? AND status = 'unverified'"

type Outcome = { block: number | null; method: string | null; check: PriceCheck }

/**
 * Gives block-less samples of one chain their block through the references. One instance per cron run (its budgets
 * are per run). `blockFor` answers a verified block, or null: another chain, not resolvable now, disagreeing sources
 * (stored, alerted), or a budget spent. It never throws: a failure leaves the row as it was.
 */
export class VaultSampleBlocks {
  private left = RESOLVE_PER_RUN
  private alertsLeft = RESOLVE_PER_RUN
  private readonly deadline: number
  private readonly chains: readonly ChainReader[]
  constructor(
    readonly chainId: number,
    chains: readonly ChainReader[],
    private readonly alert: (text: string) => Promise<boolean>,
    private readonly morpho?: MorphoHistory,
    budgetMs = RUN_BUDGET_MS,
  ) {
    this.deadline = Date.now() + budgetMs
    // Every provider read checks the run's wall-time budget first.
    this.chains = chains.map((c) => this.timed(c))
  }

  private timed(c: ChainReader): ChainReader {
    const guard = <A extends unknown[], R>(f: (...a: A) => Promise<R>) => (...a: A) => (Date.now() > this.deadline ? Promise.reject(new Error('time budget spent')) : f(...a))
    return { label: c.label, head: guard(c.head), blockTime: guard(c.blockTime), blockHash: guard(c.blockHash), call: guard(c.call), logs: guard(c.logs) }
  }

  /** The verified block of a sample, from its reference: null when it has none or it is not verified. */
  static verified(refs: Refs | null, vault: string, t: number): number | null {
    const r = refs?.get(`${vault}:${t}`)
    return r?.status === 'verified' ? r.block : null
  }

  /** The sample's reference says its stored reading must not be used (a disagreement on record). */
  static rejected(refs: Refs | null, vault: string, t: number): boolean {
    return refs?.get(`${vault}:${t}`)?.status === 'unverified'
  }

  /** A disagreement on record whose alert was never delivered is sent again (once per run budget). */
  async remind(db: Db, refs: Refs | null, key: SampleKey): Promise<void> {
    const ref = refs?.get(`${key.vault}:${key.t}`)
    if (key.chainId === this.chainId && ref?.status === 'unverified' && !ref.alerted_at) {
      await this.sendAlert(db, key, alertFromRef(key, ref))
      ref.alerted_at = 'sent'
    }
  }

  async blockFor(db: Db, refs: Refs | null, key: SampleKey, safe: string, sample: { shares: bigint; value: bigint }, flows: readonly VaultFlowWire[], at: string): Promise<number | null> {
    if (key.chainId !== this.chainId || !this.chains.length || refs === null) return null
    const ref = refs.get(`${key.vault}:${key.t}`)
    if (ref?.status === 'verified') return ref.block
    await this.remind(db, refs, key)
    const age = ref ? Date.parse(at) - Date.parse(ref.resolved_at) : Infinity
    if (ref && age < (ref.status === 'unverified' ? RECHECK_UNVERIFIED_MS : RETRY_INSUFFICIENT_MS)) return null
    if (this.left <= 0 || Date.now() > this.deadline) return null
    const meta = vaultMeta(key.chainId, key.vault)
    if (!meta) return null
    this.left--
    try {
      const outcome = await this.resolve(meta, safe, key.t, sample, flows)
      if (!outcome) return null
      const { check } = outcome
      if (ref?.status === 'unverified' && check.status === 'insufficient') {
        // A recheck that could not decide keeps the disagreement; it only waits another day.
        await db.prepare(RECHECKED_REF).bind(at, key.chainId, key.accountKey, key.vault, key.t).run()
        ref.resolved_at = at
        return null
      }
      const cutoff = new Date(Date.parse(at) - RECHECK_UNVERIFIED_MS).toISOString()
      const sources = JSON.stringify({
        readings: check.sources.map((s) => ({ source: s.source, assets: s.price.assets.toString(), shares: s.price.shares.toString(), at: s.at, diff: s.diff, tol: s.tol, ok: s.ok, independent: s.independent })),
        missing: check.missing,
      })
      const written = await db
        .prepare(UPSERT_REF)
        .bind(key.chainId, key.accountKey, key.vault, key.t, outcome.block, outcome.method, check.status, check.price?.assets.toString() ?? null, check.price?.shares.toString() ?? null, sources, check.reason ?? null, at, cutoff)
        .first<{ status: string }>()
      if (check.status === 'insufficient') console.error('vault-price: not verified yet', check.reason)
      if (written?.status === 'unverified') await this.sendAlert(db, key, alertText(key, outcome))
      if (written) {
        refs.set(`${key.vault}:${key.t}`, { vault: key.vault, t_s: key.t, block: outcome.block, method: outcome.method, status: written.status, sources_json: sources, reason: check.reason ?? null, resolved_at: at, alerted_at: null })
        return written.status === 'verified' ? outcome.block : null
      }
      // Not written: another run holds a reading D1 keeps. Its word decides, and a disagreement between the two runs
      // is never priced and always said.
      const kept = await db.prepare('SELECT status, block FROM yield_ledger_vault_price_refs WHERE chain_id = ? AND account_key = ? AND vault = ? AND t_s = ?').bind(key.chainId, key.accountKey, key.vault, key.t).first<{ status: string; block: number | null }>()
      if (kept && (kept.status !== check.status || (check.status === 'verified' && kept.block !== outcome.block))) {
        await this.alert(`${alertText(key, outcome)}\nAnother run stored ${kept.status} at block ${kept.block ?? 'none'}: the two runs disagree.`).catch(() => false)
        return null
      }
      return kept?.status === 'verified' ? kept.block : null
    } catch (e) {
      console.error('vault-price: not resolved', e instanceof Error ? e.message : 'error')
      return null
    }
  }

  /** Block found on the first provider that answers, confirmed by one of another company, then the price. */
  private async resolve(meta: VaultMeta, safe: string, t: number, sample: { shares: bigint; value: bigint }, flows: readonly VaultFlowWire[]): Promise<Outcome | null> {
    let found: BlockFind | null = null
    let first: ChainReader | null = null
    for (const c of this.chains) {
      try {
        found = await findSampleBlock(c, meta.address, safe, { t, shares: sample.shares }, flows)
        first = c
        break
      } catch (e) {
        if (Date.now() > this.deadline) return null
        console.error('vault-price: block not found', e instanceof Error ? e.message : 'error')
      }
    }
    const insufficient = (reason: string): Outcome => ({ block: null, method: null, check: { status: 'insufficient', price: null, sources: [], missing: [], reason } })
    if (!found || !first) return insufficient('no provider answered')
    const second = this.chains.find((c) => c.label !== first!.label)
    if (!second) return insufficient('one company of providers only: the block has no second word')
    if (found.block === null) {
      // A sample the first provider cannot place is unverified only when another company's provider sees the same.
      const again = await findSampleBlock(second, meta.address, safe, { t, shares: sample.shares }, flows).catch(() => null)
      if (!again) return insufficient('the second provider did not answer')
      if (again.block !== null) return { block: null, method: null, check: { status: 'unverified', price: null, sources: [], missing: [], reason: `providers disagree on the block: ${first.label} finds none (${found.reason}), ${second.label} finds ${again.block}` } }
      return { block: null, method: null, check: { status: 'unverified', price: null, sources: [], missing: [], reason: found.reason } }
    }
    const doubt = await confirmBlock(second, first, meta.address, safe, { t, shares: sample.shares }, found).catch(() => undefined)
    if (doubt === undefined) return insufficient('the second provider did not answer')
    if (doubt !== null) return { block: found.block, method: found.method, check: { status: 'unverified', price: null, sources: [], missing: [], reason: doubt } }
    const check = await priceAt([first, ...this.chains.filter((c) => c !== first)], this.chainId, meta, found.block, found.blockT, { value: sample.value, shares: sample.shares }, this.morpho)
    return { block: found.block, method: found.method, check }
  }

  /** Sends an alert and records its delivery; a failed one is sent again on a later pull. */
  private async sendAlert(db: Db, key: SampleKey, text: string): Promise<void> {
    if (this.alertsLeft <= 0) return
    this.alertsLeft--
    const delivered = await this.alert(text).catch(() => false)
    if (!delivered) {
      console.error('vault-price: alert not delivered')
      return
    }
    await db
      .prepare("UPDATE yield_ledger_vault_price_refs SET alerted_at = ? WHERE chain_id = ? AND account_key = ? AND vault = ? AND t_s = ? AND status = 'unverified'")
      .bind(new Date().toISOString(), key.chainId, key.accountKey, key.vault, key.t)
      .run()
      .catch(() => console.error('vault-price: alert delivery not recorded'))
  }
}

const ppm = (parts: string) => (Number(parts) / 1e6).toFixed(3)
const head = (key: SampleKey) => `Vault price not verified: ${key.vault} of account ${key.accountKey.slice(0, 8)} at ${new Date(key.t * 1000).toISOString()} (chain ${key.chainId}).`
const tail = 'The yield row stays not counted until someone checks these sources (otto/mamoru#577). Rows already measured with this sample are not changed: check them too.'

/** The alert of a disagreement: which sample, what was read, which sources disagree and by how much, what was missing. */
export function alertText(key: SampleKey, o: Outcome): string {
  return [
    head(key),
    o.block === null ? `No block: ${o.check.reason}.` : `Block ${o.block} (${o.method}). ${o.check.reason ?? ''}`.trim(),
    ...o.check.sources.map((s) => `- ${s.source}: ${s.price.assets}/${s.price.shares}, ${ppm(s.diff)} ppm off, tolerance ${ppm(s.tol)} ppm${s.ok ? '' : ' (disagrees)'}`),
    ...(o.check.missing.length ? [`- did not answer: ${o.check.missing.join(', ')}`] : []),
    tail,
  ].join('\n')
}

/** The same alert rebuilt from a stored reference (a delivery that failed earlier). */
function alertFromRef(key: SampleKey, r: RefRow): string {
  let readings: { source: string; assets: string; shares: string; diff: string; tol: string; ok: boolean }[] = []
  let missing: string[] = []
  try {
    const parsed = JSON.parse(r.sources_json) as { readings?: typeof readings; missing?: string[] }
    readings = parsed.readings ?? []
    missing = parsed.missing ?? []
  } catch {
    // an unreadable record still alerts with what it has
  }
  return [
    head(key),
    r.block === null ? `No block: ${r.reason ?? 'unknown'}.` : `Block ${r.block} (${r.method}). ${r.reason ?? ''}`.trim(),
    ...readings.map((s) => `- ${s.source}: ${s.assets}/${s.shares}, ${ppm(s.diff)} ppm off, tolerance ${ppm(s.tol)} ppm${s.ok ? '' : ' (disagrees)'}`),
    ...(missing.length ? [`- did not answer: ${missing.join(', ')}`] : []),
    tail,
  ].join('\n')
}

// ---- adapters

const RPC_TIMEOUT_MS = 8_000
type Fetch = (input: string, init: RequestInit) => Promise<Response>

/** The provider's company without its key: the registrable domain of its host. */
export const providerLabel = (url: string): string => {
  try {
    return new URL(url).hostname.split('.').slice(-2).join('.')
  } catch {
    return 'rpc'
  }
}

/**
 * A JSON-RPC reader over one https URL, for `chainId` only: the first read checks eth_chainId and a provider on another
 * chain fails every read. Errors are fixed text: the URL (and its key) never reaches a log.
 */
export function jsonRpcReader(url: string, fetcher: Fetch, chainId: number, label = providerLabel(url)): ChainReader {
  const raw = async <T>(method: string, params: unknown[]): Promise<T> => {
    let body: { result?: T; error?: unknown } | null
    try {
      const res = await fetcher(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }), signal: AbortSignal.timeout(RPC_TIMEOUT_MS) })
      body = res.ok ? ((await res.json()) as typeof body) : null
    } catch {
      throw new Error(`${label}: unreachable`)
    }
    if (!body || body.error !== undefined || body.result === undefined || body.result === null) throw new Error(`${label}: ${method} failed`)
    return body.result
  }
  let onChain: Promise<void> | null = null
  const call = async <T>(method: string, params: unknown[]): Promise<T> => {
    onChain ??= raw<string>('eth_chainId', []).then((id) => {
      if (Number(BigInt(id)) !== chainId) throw new Error(`${label}: another chain`)
    })
    await onChain.catch((e) => {
      onChain = null
      throw e
    })
    return raw<T>(method, params)
  }
  const hex = (n: number) => `0x${n.toString(16)}`
  const blocks = new Map<number, Promise<{ timestamp: string; hash: string }>>()
  const block = (n: number) => {
    let p = blocks.get(n)
    if (!p) {
      p = call<{ timestamp: string; hash: string }>('eth_getBlockByNumber', [hex(n), false])
      p.catch(() => blocks.delete(n))
      blocks.set(n, p)
    }
    return p
  }
  return {
    label,
    head: async () => Number(BigInt(await call<string>('eth_blockNumber', []))),
    blockTime: async (n) => Number(BigInt((await block(n)).timestamp)),
    blockHash: async (n) => (await block(n)).hash,
    call: (to, data, b) => call<string>('eth_call', [{ to, data }, hex(b)]),
    logs: async (address, topic0s, from, to) =>
      (await call<{ topics: string[]; data: string; blockNumber: string }[]>('eth_getLogs', [{ address, topics: [topic0s], fromBlock: hex(from), toBlock: hex(to) }])).map((l) => ({ topics: l.topics, data: l.data, blockNumber: Number(BigInt(l.blockNumber)) })),
  }
}

// Morpho's GraphQL API is announced for retirement on 2027-01-31 and its REST API has no history yet: when it stops
// answering, Morpho is recorded as missing and the other sources decide (a follow-up ticket moves it).
const MORPHO_API = 'https://api.morpho.org/graphql'

/** Morpho's hourly share price of a vault (GraphQL `historicalState.sharePriceNumber`). */
export function morphoHistory(fetcher: Fetch): MorphoHistory {
  return async (chainId, vault, from, to) => {
    if (!/^0x[0-9a-fA-F]{40}$/.test(vault)) throw new Error('morpho: not an address')
    const query = `{ vaultByAddress(address: "${vault}", chainId: ${Math.floor(chainId)}) { historicalState { sharePriceNumber(options: { startTimestamp: ${Math.floor(from)}, endTimestamp: ${Math.ceil(to)}, interval: HOUR }) { x y } } } }`
    const res = await fetcher(MORPHO_API, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ query }), signal: AbortSignal.timeout(RPC_TIMEOUT_MS) })
    if (!res.ok) throw new Error('morpho: http')
    const body = (await res.json()) as { data?: { vaultByAddress?: { historicalState?: { sharePriceNumber?: { x: number; y: number | null }[] } } } }
    return (body.data?.vaultByAddress?.historicalState?.sharePriceNumber ?? []).filter((p) => typeof p.x === 'number' && typeof p.y === 'number').map((p) => ({ t: p.x, perShare: p.y as number }))
  }
}

/**
 * The resolver of one cron run on Base, from the Worker's BASE_RPC_URLS (keyed archive providers of at least two
 * companies, in order) and Morpho's API; its alerts go to the ops channel through the link watch's notifier. Null
 * when no provider is set.
 */
export function vaultSampleBlocksFromEnv(env: Env, fetcher: Fetch): VaultSampleBlocks | null {
  const chains = providerUrls(env.BASE_RPC_URLS).map((u) => jsonRpcReader(u, fetcher, BASE_CHAIN_ID))
  if (!chains.length) return null
  const notify = notifier(env, fetcher)
  const alert = async (text: string) => {
    const [title, ...facts] = text.split('\n')
    return (await notify({ chat: card('🔴', 'Vault price not verified', title!, facts, 'compare the sources above; the row stays not counted until then.'), telegram: text })).delivered
  }
  return new VaultSampleBlocks(BASE_CHAIN_ID, chains, alert, morphoHistory(fetcher))
}
