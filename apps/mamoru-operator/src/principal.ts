// otto/mamoru#519 ("vs. mix", Revert-style): the exact principal each position took in and gave back, read from the
// receipts the operator already reads (yield-receipts.ts), so the app can hold, for the owner's fresh capital, the token
// amounts its positions entered with. Data recording only: nothing here decides, signs or sends anything, and a failure
// to read is logged and retried later; it never blocks an operation.
//
// A move is one IncreaseLiquidity (`in`: a mint or a top-up; `mint` when the same transaction minted the token id to
// this Safe) or one DecreaseLiquidity (`out`: principal freed by an exit, a reduce or an unwind) of the position
// manager, with the pool named by the pool's own Mint/Burn right before it. Amounts are the receipt's own, raw token
// units. Where the money of an `in` came from is the app's to derive (api/accounts/mix.ts on PR #530): within one
// transaction the moves are in log order, so a re-range's `out` precedes its `in`, and across transactions the app
// keeps the owner's freed principal and collected fees apart from fresh deposits.
import { isAddressEqual, parseAbi, parseEventLogs, zeroAddress, type Address, type Hex, type Log } from 'viem'
import { address, nameOf, type Registry } from '@mamoru/registry'
import type { StoredOp } from './state.ts'
import { scanPriced, type PrincipalScan } from './principal-scan.ts'

const npmAbi = parseAbi([
  'event IncreaseLiquidity(uint256 indexed tokenId, uint128 liquidity, uint256 amount0, uint256 amount1)',
  'event DecreaseLiquidity(uint256 indexed tokenId, uint128 liquidity, uint256 amount0, uint256 amount1)',
  'event Transfer(address indexed from, address indexed to, uint256 indexed tokenId)',
])
const poolAbi = parseAbi([
  'event Mint(address sender, address indexed owner, int24 indexed tickLower, int24 indexed tickUpper, uint128 amount, uint256 amount0, uint256 amount1)',
  'event Burn(address indexed owner, int24 indexed tickLower, int24 indexed tickUpper, uint128 amount, uint256 amount0, uint256 amount1)',
])

export type PrincipalMove = { tokenId: string; pool: string; dir: 'in' | 'out'; amount0: string; amount1: string; logIndex: number; mint?: true }
/** What one op's receipt said, kept on the stored op (never in its facts: those feed the yield fee and the books). */
export type OpPrincipal = { txHash: string; at: string; block: string; moves: PrincipalMove[]; v: number }

/** Version of the reading: a stored reading of an older version is read again. */
export const PRINCIPAL_VERSION = 1

/**
 * The principal moves of `logs` (already cut to the op's own userOp when it has one, as factsFromLogs does). A move whose
 * pool is not in the registry is left out: nothing could price it.
 */
export function principalFromLogs(logs: readonly Log[], safe: Address, registry: Registry): PrincipalMove[] {
  const npm = address('NonfungiblePositionManager', registry)
  const npmLogs = parseEventLogs({ abi: npmAbi, logs: logs.filter((l) => isAddressEqual(l.address, npm)) as Log[] })
  const minted = new Set(npmLogs.filter((e) => e.eventName === 'Transfer' && isAddressEqual(e.args.from, zeroAddress) && isAddressEqual(e.args.to, safe)).map((e) => (e.args as { tokenId: bigint }).tokenId))
  const poolEvents = parseEventLogs({ abi: poolAbi, logs: logs.filter((l) => !isAddressEqual(l.address, npm)) as Log[] })
    .filter((e) => isAddressEqual(e.args.owner, npm))
    .map((e) => ({ logIndex: e.logIndex, pool: e.address, kind: e.eventName }))
  const out: PrincipalMove[] = []
  for (const e of npmLogs.sort((a, b) => a.logIndex - b.logIndex)) {
    if (e.eventName === 'Transfer') continue
    const args = e.args as { tokenId: bigint; amount0: bigint; amount1: bigint }
    const want = e.eventName === 'IncreaseLiquidity' ? 'Mint' : 'Burn'
    const at = poolEvents.filter((p) => p.logIndex < e.logIndex && p.kind === want).at(-1)
    const pool = at ? nameOf(at.pool, registry) : undefined
    if (!pool) continue
    if (args.amount0 === 0n && args.amount1 === 0n) continue
    out.push({
      tokenId: args.tokenId.toString(),
      pool,
      dir: e.eventName === 'IncreaseLiquidity' ? 'in' : 'out',
      amount0: args.amount0.toString(),
      amount1: args.amount1.toString(),
      logIndex: e.logIndex,
      ...(e.eventName === 'IncreaseLiquidity' && minted.has(args.tokenId) ? { mint: true as const } : {}),
    })
  }
  return out
}

/** An op whose transaction's principal is not read yet (or was read for another transaction). */
export function needsPrincipal(op: StoredOp): boolean {
  if (!(op.opId.startsWith('eng-') || op.opId.startsWith('own-')) || !op.txHash) return false
  const p = op.principal
  return !p || p.txHash.toLowerCase() !== op.txHash.toLowerCase() || p.v !== PRINCIPAL_VERSION
}

/** One move on the wire: `id` = `<txHash>:<logIndex>`, `t` block time (unix s). */
export type PrincipalWire = PrincipalMove & { id: string; t: number; block: number }
/**
 * The account's moves, chain order, one per id (two stored ops can read the same transaction). `complete`: no op of the
 * account is still waiting for its reading or on its way, so the moves are the whole story of the ops the operator
 * holds. Positions opened before the operator held their op are not in it: the app marks those "observed, not entry".
 */
export type AccountPrincipalWire = { moves: PrincipalWire[]; complete: boolean }

/**
 * `scan` (principal-scan.ts): the moves read from the chain's history. With it the account is complete only once the scan
 * reached the finalized head and knows every position's pool; the two sources merge by id.
 */
export function principalWire(ops: readonly StoredOp[], onTheirWay: (op: StoredOp) => boolean, scan?: PrincipalScan | null): AccountPrincipalWire | undefined {
  const byId = new Map<string, PrincipalWire>()
  for (const m of scan?.moves ?? []) {
    const { txHash, block, t, ...move } = m
    byId.set(`${txHash}:${m.logIndex}`, { ...move, id: `${txHash}:${m.logIndex}`, t, block: Number(block) })
  }
  for (const op of ops) {
    const p = op.principal
    if (!p || needsPrincipal(op)) continue
    const t = Math.floor(Date.parse(p.at) / 1000)
    for (const m of p.moves) {
      const id = `${p.txHash.toLowerCase()}:${m.logIndex}`
      if (!byId.has(id)) byId.set(id, { ...m, id, t, block: Number(p.block) })
    }
  }
  const complete = !ops.some((o) => needsPrincipal(o) || onTheirWay(o)) && (scan === undefined || (!!scan && scan.caught && scanPriced(scan)))
  // Nothing moved yet: nothing to say (an account with no position needs no cover; the app reads it so).
  if (!byId.size) return undefined
  const moves = [...byId.values()].sort((a, b) => a.block - b.block || a.logIndex - b.logIndex)
  return { moves, complete }
}

/** The reading kept on the op; `v` marks the version. */
export function principalOf(txHash: Hex, logs: readonly Log[], safe: Address, at: string, block: bigint, registry: Registry): OpPrincipal {
  return { txHash, at, block: block.toString(), moves: principalFromLogs(logs, safe, registry), v: PRINCIPAL_VERSION }
}
