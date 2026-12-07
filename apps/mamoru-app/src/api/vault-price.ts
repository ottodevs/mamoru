// otto/mamoru#577: the share price of an ERC-4626 vault at a past moment, from the chain, cross-checked by sources that
// do not share the first one's path, with where it came from stored beside it.
//
// The yield ledger measures vault yield between two stored samples (income-ledger.ts). A sample written by a Worker
// older than #518 has no block, so a flow mined while that sample was being read is placed by time and the interval
// comes out not counted, for good. This module gives such a sample the block its state was read at, proven on chain:
//   1. the block at the sample's time, deterministically: the highest block whose timestamp is at or before it
//      (blockAtTime: a bracket from the head, then interpolation and bisection);
//   2. the Safe's share balance at that block must equal the sample's shares; when it does not, the read started before
//      a flow of the vault mined in the read window, and the block just below that flow must match instead;
//   3. the vault's assets per share at that block (convertToAssets of one whole share) from the first provider, checked
//      against: the same read on every other configured provider, the vault's own Deposit/Withdraw events near that
//      block (assets / shares of the largest one), Morpho's indexed share price for a Morpho vault, and the sample's own
//      stored value. Each source has a tolerance: 0.1 ppm, plus the rounding its integer amounts allow, plus the yield
//      the vault could earn (at most 20 % a year) over the time between its reading and the block.
// Verified (every source that answered agrees, at least one of them independent of the first provider, and the
// stored value agrees): the sample gets the block and its row is measured as usual. Any disagreement: the reference is
// stored as unverified, an alert goes out, and the row stays not counted (fail-closed). No source answered: nothing is
// stored and a later pull asks again. Nothing here interpolates a price.
import { BASE_CHAIN_ID } from '@mamoru/domain'
import { entry, registryFor } from '@mamoru/registry'
import { providerUrls } from './accounts/other-chains.ts'
import type { Db, Env } from './env.ts'
import type { VaultFlowWire } from './income-ledger.ts'
import { card, notifier } from './operator-link-watch.ts'

/** Assets (raw units of the vault's asset) per `shares` (raw share units). */
export type Price = { assets: bigint; shares: bigint }

export type ChainLog = { topics: string[]; data: string; blockNumber: number }

/** One RPC provider, read-only. Every method throws on any failure; `label` names it without its URL or key. */
export type ChainReader = {
  label: string
  head(): Promise<number>
  blockTime(block: number): Promise<number>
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
export const EVENT_SPAN_S = 900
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

async function callUint(chain: ChainReader, to: string, data: string, block: number): Promise<bigint> {
  return toBig(await chain.call(to, data, block))
}

const balanceAt = (chain: ChainReader, vault: string, safe: string, block: number) => callUint(chain, vault, `${SEL.balanceOf}${word(BigInt(safe))}`, block)

export type BlockFind = { block: number; blockT: number; method: 'block-at-time' | 'block-before-flow' } | { block: null; reason: string }

/**
 * The block a block-less sample's state was read at: the block at its time when the Safe's shares there are the
 * sample's; else, for each flow of the vault mined in the read window up to that block (latest first), the block just
 * below it. Null when none matches: the stored shares are not what the chain held in the read window.
 */
export async function findSampleBlock(chain: ChainReader, vault: string, safe: string, sample: { t: number; shares: bigint }, flows: readonly VaultFlowWire[]): Promise<BlockFind> {
  const atT = await blockAtTime(chain, sample.t)
  if ((await balanceAt(chain, vault, safe, atT)) === sample.shares) return { block: atT, blockT: await chain.blockTime(atT), method: 'block-at-time' }
  const inWindow = [...new Set(flows.filter((f) => f.block && f.block <= atT && f.t >= sample.t - READ_WINDOW_S).map((f) => f.block!))].sort((a, b) => b - a)
  for (const fb of inWindow) {
    const b = fb - 1
    const bT = await chain.blockTime(b)
    if (bT < sample.t - READ_WINDOW_S) break
    if ((await balanceAt(chain, vault, safe, b)) === sample.shares) return { block: b, blockT: bT, method: 'block-before-flow' }
  }
  return { block: null, reason: 'no block in the read window holds the sample shares' }
}

/** A cross-check. `independent`: it does not come from the first provider (a second provider, Morpho, another provider's logs). */
export type Reading = { source: string; price: Price; at: number; independent: boolean }
export type SourceReading = { source: string; price: Price; at: number; tol: string; diff: string; ok: boolean; independent: boolean }
export type PriceCheck = {
  status: 'verified' | 'unverified' | 'insufficient'
  price: Price | null
  sources: SourceReading[]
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
const expectedFor = (primary: Price, shares: bigint) => (primary.assets * shares) / primary.shares

/**
 * The agreement rule. `primary` is the first provider's reading at the block; `others` are the cross-checks, each
 * with its own time. Verified only when the primary exists, at least one independent source answered, and every
 * reading (the stored sample's too) is within its tolerance of the primary.
 */
export function agree(primary: { source: string; price: Price; at: number } | null, others: Reading[], stored: { price: Price; dt: number } | null): PriceCheck {
  if (!primary) return { status: 'insufficient', price: null, sources: [], reason: 'the chain did not answer' }
  const rows: SourceReading[] = [{ ...primary, tol: '0', diff: '0', ok: true, independent: false }]
  let vouching = 0
  for (const o of others) {
    const expected = expectedFor(primary.price, o.price.shares)
    const diff = relDiff(o.price, primary.price)
    const tol = toleranceOf(expected, primary.price.assets, o.at - primary.at)
    const ok = diff <= tol
    if (ok && o.independent && rounding(expected) <= MAX_ROUNDING) vouching++
    rows.push({ ...o, tol: tol.toString(), diff: diff.toString(), ok })
  }
  if (stored) {
    // Shares 0 with a value, or a value for shares the price says are worth something else: the stored row is wrong.
    const expected = expectedFor(primary.price, stored.price.shares)
    const empty = stored.price.shares === 0n
    const diff = empty ? (stored.price.assets === 0n ? 0n : SCALE) : relDiff(stored.price, primary.price)
    const tol = empty ? 0n : toleranceOf(expected, primary.price.assets, stored.dt)
    rows.push({ source: 'sample', price: stored.price, at: primary.at, tol: tol.toString(), diff: diff.toString(), ok: diff <= tol, independent: false })
  }
  const bad = rows.filter((r) => !r.ok)
  if (bad.length) return { status: 'unverified', price: primary.price, sources: rows, reason: `${bad.map((r) => r.source).join(', ')} disagree` }
  if (!vouching) return { status: 'insufficient', price: primary.price, sources: rows, reason: 'no independent source answered' }
  return { status: 'verified', price: primary.price, sources: rows }
}

export type VaultMeta = { address: string; shareDecimals: number; assetDecimals: number; morpho: boolean }

/** The vault's address, share decimals and whether Morpho indexes it, from the chain's registry. Null for a name it lacks. */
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
  // Deposit: data = assets, shares. Withdraw: data = assets, shares (owner is indexed).
  const assets = BigInt(`0x${d.slice(0, 64)}`)
  const shares = BigInt(`0x${d.slice(64, 128)}`)
  return assets > 0n && shares > 0n ? { assets, shares } : null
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
  const answered = reads.filter((r) => r.v !== null && r.v > 0n)
  const first = answered[0]
  const primary = first ? { source: `rpc:${first.c.label}`, price: { assets: first.v!, shares: one }, at: blockT } : null
  const others: Reading[] = answered.slice(1).map((r) => ({ source: `rpc:${r.c.label}`, price: { assets: r.v!, shares: one }, at: blockT, independent: true }))
  // The vault's own events: the largest one within EVENT_SPAN_S of the block (the smallest rounding), any owner. Asked
  // of another provider than the first when there is one: from the first, they are listed but vouch for nothing.
  const rate = await blockRate(first?.c ?? chains[0], block, blockT).catch(() => null)
  if (rate && first) {
    const span = Math.ceil(EVENT_SPAN_S * rate)
    for (const c of [...chains.filter((x) => x !== first.c), first.c]) {
      const logs = await c.logs(meta.address, [TOPIC.deposit, TOPIC.withdraw], Math.max(0, block - span), block + span).catch(() => null)
      if (!logs) continue
      const best = logs
        .filter((l) => l.blockNumber >= block - span && l.blockNumber <= block + span)
        .map((l) => ({ l, p: decodeEvent(l) }))
        .filter((x) => x.p !== null)
        .sort((a, b) => (b.p!.assets > a.p!.assets ? 1 : b.p!.assets < a.p!.assets ? -1 : 0))[0]
      if (best) {
        const at = await c.blockTime(best.l.blockNumber).catch(() => null)
        if (at !== null && Math.abs(at - blockT) <= EVENT_SPAN_S * 2) others.push({ source: `events:${best.l.blockNumber}@${c.label}`, price: best.p!, at, independent: c !== first.c && c.label !== first.c.label })
      }
      break
    }
  }
  if (meta.morpho && morpho) {
    const points = await morpho(chainId, meta.address, blockT - MORPHO_SPAN_S, blockT + MORPHO_SPAN_S).catch(() => [])
    const near = points
      .filter((p) => Number.isFinite(p.perShare) && p.perShare > 1e-6 && p.perShare < 1e6 && Math.abs(p.t - blockT) <= MORPHO_SPAN_S)
      .sort((a, b) => Math.abs(a.t - blockT) - Math.abs(b.t - blockT))[0]
    // perShare (whole assets per whole share) is a decimal with ~15 significant digits: kept as assets per 1e12 whole shares.
    if (near) others.push({ source: `morpho:${near.t}`, price: { assets: BigInt(Math.round(near.perShare * 1e12)) * 10n ** BigInt(meta.assetDecimals), shares: SCALE * 10n ** BigInt(meta.shareDecimals) }, at: near.t, independent: true })
  }
  const storedPrice = stored ? { price: { assets: stored.value, shares: stored.shares }, dt: READ_WINDOW_S } : null
  return agree(primary, others, storedPrice)
}

/** Blocks per second around `block`, from the 1,000 blocks below it. */
async function blockRate(chain: ChainReader | undefined, block: number, blockT: number): Promise<number | null> {
  if (!chain || block < 1000) return null
  const t0 = await chain.blockTime(block - 1000)
  return blockT > t0 ? 1000 / (blockT - t0) : null
}

// ---- references stored in D1 (migrations/d1/XXXX_vault_price_refs.sql)

export type SampleKey = { chainId: number; accountKey: string; vault: string; t: number }
type RefRow = { block: number | null; status: string; resolved_at: string }

/** Samples resolved per Worker run at most: each costs some 25 to 40 RPC reads. */
export const RESOLVE_PER_RUN = 3
/** A sample no independent source could vouch for is asked again after this long, not on every run. */
export const RETRY_INSUFFICIENT_MS = 6 * 3_600_000

const SELECT_REF = 'SELECT block, status, resolved_at FROM yield_ledger_vault_price_refs WHERE chain_id = ? AND account_key = ? AND vault = ? AND t_s = ?'
// One row per sample. Only an 'insufficient' row is ever replaced (by a later attempt); a verified or unverified one stays.
const UPSERT_REF = `INSERT INTO yield_ledger_vault_price_refs (chain_id, account_key, vault, t_s, block, method, status, price_assets, price_shares, sources_json, reason, resolved_at)
  VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  ON CONFLICT(chain_id, account_key, vault, t_s) DO UPDATE SET block = excluded.block, method = excluded.method, status = excluded.status,
    price_assets = excluded.price_assets, price_shares = excluded.price_shares, sources_json = excluded.sources_json, reason = excluded.reason, resolved_at = excluded.resolved_at
  WHERE yield_ledger_vault_price_refs.status = 'insufficient'
  RETURNING status`

/**
 * Gives block-less samples of one chain their block through the references. One instance per cron run (its budget is
 * per run). `blockFor` answers a verified block, or null: another chain, not resolvable now, disagreeing sources
 * (stored, alerted once), or the run's budget spent. It never throws: a failure leaves the row as it was.
 */
export class VaultSampleBlocks {
  private left = RESOLVE_PER_RUN
  constructor(
    readonly chainId: number,
    private readonly chains: readonly ChainReader[],
    private readonly alert: (text: string) => Promise<void>,
    private readonly morpho?: MorphoHistory,
  ) {}

  async blockFor(db: Db, key: SampleKey, safe: string, sample: { shares: bigint; value: bigint }, flows: readonly VaultFlowWire[], at: string): Promise<number | null> {
    if (key.chainId !== this.chainId || !this.chains.length) return null
    const read = () => db.prepare(SELECT_REF).bind(key.chainId, key.accountKey, key.vault, key.t).first<RefRow>()
    let ref: RefRow | null
    try {
      ref = await read()
    } catch {
      // The table is not migrated yet: nothing is resolved, and the rest of the pull is written as before.
      return null
    }
    if (ref && ref.status !== 'insufficient') return ref.status === 'verified' ? ref.block : null
    if (ref && Date.parse(at) - Date.parse(ref.resolved_at) < RETRY_INSUFFICIENT_MS) return null
    if (this.left <= 0) return null
    const meta = vaultMeta(key.chainId, key.vault)
    if (!meta) return null
    this.left--
    try {
      const found = await this.findBlock(meta, safe, key.t, sample.shares, flows)
      if (!found) return null
      const check: PriceCheck =
        found.block === null
          ? { status: 'unverified', price: null, sources: [], reason: found.reason }
          : await priceAt(this.chains, key.chainId, meta, found.block, found.blockT, { value: sample.value, shares: sample.shares }, this.morpho)
      const written = await db
        .prepare(UPSERT_REF)
        .bind(
          key.chainId,
          key.accountKey,
          key.vault,
          key.t,
          found.block,
          found.block === null ? null : found.method,
          check.status,
          check.price?.assets.toString() ?? null,
          check.price?.shares.toString() ?? null,
          JSON.stringify(check.sources.map((s) => ({ source: s.source, assets: s.price.assets.toString(), shares: s.price.shares.toString(), at: s.at, diff: s.diff, tol: s.tol, ok: s.ok, independent: s.independent }))),
          check.reason ?? null,
          at,
        )
        .first<{ status: string }>()
      if (check.status === 'insufficient') console.error('vault-price: not verified yet', check.reason)
      if (written?.status === 'unverified') await this.alert(alertText(key, found, check)).catch(() => console.error('vault-price: alert not delivered'))
      // What D1 holds decides, not this run's reading: another Worker may have stored its own result first.
      if (written) return written.status === 'verified' ? found.block : null
      const stored = await read()
      return stored?.status === 'verified' ? stored.block : null
    } catch (e) {
      console.error('vault-price: not resolved', e instanceof Error ? e.message : 'error')
      return null
    }
  }

  /** findSampleBlock on the first provider that answers; null when none does. */
  private async findBlock(meta: VaultMeta, safe: string, t: number, shares: bigint, flows: readonly VaultFlowWire[]): Promise<BlockFind | null> {
    for (const c of this.chains) {
      try {
        return await findSampleBlock(c, meta.address, safe, { t, shares }, flows)
      } catch (e) {
        console.error('vault-price: block not found', e instanceof Error ? e.message : 'error')
      }
    }
    return null
  }
}

const ppm = (parts: string) => (Number(parts) / 1e6).toFixed(3)

/** The alert of a disagreement: which sample, what was read, which sources disagree and by how much. */
export function alertText(key: SampleKey, found: BlockFind, check: PriceCheck): string {
  const lines = [
    `Vault price not verified: ${key.vault} of ${key.accountKey.slice(0, 8)} at ${new Date(key.t * 1000).toISOString()} (chain ${key.chainId}).`,
    found.block === null ? `No block: ${found.reason}.` : `Block ${found.block} (${found.method}).`,
    ...check.sources.map((s) => `- ${s.source}: ${s.price.assets}/${s.price.shares}, ${ppm(s.diff)} ppm off, tolerance ${ppm(s.tol)} ppm${s.ok ? '' : ' (disagrees)'}`),
    'The yield row stays not counted until someone checks these sources (otto/mamoru#577).',
  ]
  return lines.join('\n')
}

// ---- adapters

const RPC_TIMEOUT_MS = 8_000
type Fetch = (input: string, init: RequestInit) => Promise<Response>

/** The provider's name without its key: the registrable domain of its host. */
export const providerLabel = (url: string): string => {
  try {
    return new URL(url).hostname.split('.').slice(-2).join('.')
  } catch {
    return 'rpc'
  }
}

/** A JSON-RPC reader over one https URL. Errors are fixed text: the URL (and its key) never reaches a log. */
export function jsonRpcReader(url: string, fetcher: Fetch, label = providerLabel(url)): ChainReader {
  const call = async <T>(method: string, params: unknown[]): Promise<T> => {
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
  const hex = (n: number) => `0x${n.toString(16)}`
  return {
    label,
    head: async () => Number(BigInt(await call<string>('eth_blockNumber', []))),
    blockTime: async (n) => Number(BigInt((await call<{ timestamp: string }>('eth_getBlockByNumber', [hex(n), false])).timestamp)),
    call: (to, data, block) => call<string>('eth_call', [{ to, data }, hex(block)]),
    logs: async (address, topic0s, from, to) =>
      (await call<{ topics: string[]; data: string; blockNumber: string }[]>('eth_getLogs', [{ address, topics: [topic0s], fromBlock: hex(from), toBlock: hex(to) }])).map((l) => ({ topics: l.topics, data: l.data, blockNumber: Number(BigInt(l.blockNumber)) })),
  }
}

const MORPHO_API = 'https://api.morpho.org/graphql'

/** Morpho's hourly share price of a vault (GraphQL `historicalState.sharePriceNumber`). */
export function morphoHistory(fetcher: Fetch): MorphoHistory {
  return async (chainId, vault, from, to) => {
    const query = `{ vaultByAddress(address: "${vault}", chainId: ${chainId}) { historicalState { sharePriceNumber(options: { startTimestamp: ${Math.floor(from)}, endTimestamp: ${Math.ceil(to)}, interval: HOUR }) { x y } } } }`
    const res = await fetcher(MORPHO_API, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ query }), signal: AbortSignal.timeout(RPC_TIMEOUT_MS) })
    if (!res.ok) throw new Error('morpho: http')
    const body = (await res.json()) as { data?: { vaultByAddress?: { historicalState?: { sharePriceNumber?: { x: number; y: number | null }[] } } } }
    return (body.data?.vaultByAddress?.historicalState?.sharePriceNumber ?? []).filter((p) => typeof p.y === 'number').map((p) => ({ t: p.x, perShare: p.y as number }))
  }
}

/**
 * The resolver of one cron run on Base, from the Worker's BASE_RPC_URLS (keyed archive providers, in order) and
 * Morpho's API; its alerts go to the ops channel through the link watch's notifier. Null when no provider is set.
 */
export function vaultSampleBlocksFromEnv(env: Env, fetcher: Fetch): VaultSampleBlocks | null {
  const chains = providerUrls(env.BASE_RPC_URLS).map((u) => jsonRpcReader(u, fetcher))
  if (!chains.length) return null
  const notify = notifier(env, fetcher)
  const alert = async (text: string) => {
    const [title, ...facts] = text.split('\n')
    const { delivered } = await notify({ chat: card('🔴', 'Vault price not verified', title!, facts, 'compare the sources above; the row stays not counted until then.'), telegram: text })
    if (!delivered) console.error('vault-price: alert not delivered')
  }
  return new VaultSampleBlocks(BASE_CHAIN_ID, chains, alert, morphoHistory(fetcher))
}
