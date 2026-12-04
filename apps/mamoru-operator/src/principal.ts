// otto/mamoru#519 ("vs. mix", Revert-style): reading position principal moves from logs. A move is one IncreaseLiquidity
// (`in`: a mint or a top-up; `mint` when the same transaction minted the token id to this Safe) or one DecreaseLiquidity
// (`out`: principal freed by an exit, a reduce or an unwind) of the position manager, with the pool named by the pool's
// own Mint/Burn right before it. Amounts are the logs' own, raw token units. Data recording only.
//
// The principal scan (principal-scan.ts) uses this on a mint's receipt to learn the token id's pool; the moves themselves
// come from the finalized history it reads, so nothing here depends on a receipt that a reorg could replace.
import { isAddressEqual, parseAbi, parseEventLogs, zeroAddress, type Address, type Log } from 'viem'
import { address, nameOf, type Registry } from '@mamoru/registry'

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

/**
 * The principal moves of `logs` for the token ids in `owned` (the Safe's own positions; review of #538: a bundle or a
 * batch can carry another Safe's moves). A move whose pool is not in the registry is left out: nothing could price it.
 */
export function principalFromLogs(logs: readonly Log[], safe: Address, registry: Registry, owned?: ReadonlySet<string>): PrincipalMove[] {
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
    const id = args.tokenId.toString()
    if (owned && !owned.has(id) && !minted.has(args.tokenId)) continue
    const want = e.eventName === 'IncreaseLiquidity' ? 'Mint' : 'Burn'
    const at = poolEvents.filter((p) => p.logIndex < e.logIndex && p.kind === want).at(-1)
    const pool = at ? nameOf(at.pool, registry) : undefined
    if (!pool) continue
    if (args.amount0 === 0n && args.amount1 === 0n) continue
    out.push({
      tokenId: id,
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
