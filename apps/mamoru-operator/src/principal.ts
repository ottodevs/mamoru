// otto/mamoru#519 ("vs. mix", Revert-style): reading position principal moves from logs. A move is one IncreaseLiquidity
// (`in`: a mint or a top-up; `mint` when the same transaction minted the token id to this Safe) or one DecreaseLiquidity
// (`out`: principal freed by an exit, a reduce or an unwind) of the position manager, with the pool named by the pool's
// own Mint/Burn right before it. Amounts are the logs' own, raw token units. Data recording only.
//
// The principal scan (principal-scan.ts) uses this on a mint's receipt to learn the token id's pool; the moves themselves
// come from the finalized history it reads, so nothing here depends on a receipt that a reorg could replace.
import { isAddressEqual, keccak256, parseAbi, parseEventLogs, toHex, zeroAddress, type Address, type Hex, type Log } from 'viem'
import { address, entryPointV07Abi, nameOf, type Registry } from '@mamoru/registry'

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

const erc20Abi = parseAbi(['event Transfer(address indexed from, address indexed to, uint256 value)'])
const SAFE_EXECUTED = [keccak256(toHex('ExecutionSuccess(bytes32,uint256)')), keccak256(toHex('ExecutionFromModuleSuccess(address)'))]

/**
 * Security review of #538: whether `tokenId`'s mint in this receipt is the Safe's own, and its pool if so. All of:
 * - the Safe sent it: the mint sits inside a successful UserOperation of the Safe (EntryPoint UserOperationEvent with
 *   sender = Safe, the mint's logs between the bundle's previous UserOperationEvent and this one), or the Safe executed
 *   the transaction itself (its own ExecutionSuccess or ExecutionFromModuleSuccess, which only its owners or enabled
 *   modules can cause);
 * - the NFT went to the Safe (ERC-721 Transfer from 0x0) and the position manager's IncreaseLiquidity names it;
 * - the Safe paid the minted pool exactly the IncreaseLiquidity amounts, non-zero, in the pool's own tokens (ERC-20
 *   Transfer from the Safe to that pool). A zero-value transferFrom anyone can make, or a mint paid by someone else, is not.
 */
export function ownMint(logs: readonly Log[], safe: Address, registry: Registry, tokenId: string): string | null {
  const npm = address('NonfungiblePositionManager', registry)
  const entryPoint = address('EntryPointV07', registry)
  const npmLogs = parseEventLogs({ abi: npmAbi, logs: logs.filter((l) => isAddressEqual(l.address, npm)) as Log[] })
  const transfer = npmLogs.find((e) => e.eventName === 'Transfer' && isAddressEqual(e.args.from, zeroAddress) && isAddressEqual(e.args.to, safe) && (e.args as { tokenId: bigint }).tokenId.toString() === tokenId)
  const inc = npmLogs.find((e) => e.eventName === 'IncreaseLiquidity' && (e.args as { tokenId: bigint }).tokenId.toString() === tokenId)
  if (!transfer || !inc) return null
  // Sent by the Safe.
  const ops = parseEventLogs({ abi: entryPointV07Abi, eventName: 'UserOperationEvent', logs: logs.filter((l) => isAddressEqual(l.address, entryPoint)) as Log[] }).sort((a, b) => a.logIndex - b.logIndex)
  const i = ops.findIndex((o) => o.logIndex > inc.logIndex)
  const enclosing = i >= 0 ? ops[i]! : undefined
  const after = i > 0 ? ops[i - 1]!.logIndex : -1
  const byUserOp = !!enclosing && isAddressEqual(enclosing.args.sender, safe) && enclosing.args.success && transfer.logIndex > after
  const byExec = !enclosing && logs.some((l) => isAddressEqual(l.address, safe) && SAFE_EXECUTED.includes((l.topics[0] ?? '') as Hex))
  if (!byUserOp && !byExec) return null
  // Paid by the Safe to the minted pool, exactly.
  const move = principalFromLogs(logs, safe, registry, new Set([tokenId])).find((m) => m.tokenId === tokenId && m.dir === 'in' && m.mint)
  // Sent by the Safe but into a pool the registry does not know: its own, unpriceable ('': the account is not complete).
  if (!move) return ''
  const pool = registry.entries.find((e) => e.name === move.pool) as { address: string; token0?: string; token1?: string } | undefined
  const t0 = registry.entries.find((e) => e.name === pool?.token0)?.address
  const t1 = registry.entries.find((e) => e.name === pool?.token1)?.address
  if (!pool || !t0 || !t1) return null
  const lo = i > 0 && byUserOp ? after : -1
  const hi = byUserOp ? enclosing!.logIndex : Number.MAX_SAFE_INTEGER
  const paid = (token: string) => {
    let n = 0n
    for (const e of parseEventLogs({ abi: erc20Abi, logs: logs.filter((l) => isAddressEqual(l.address, token as Address) && l.logIndex !== null && l.logIndex > lo && l.logIndex < hi) as Log[] }))
      if (isAddressEqual(e.args.from, safe) && isAddressEqual(e.args.to, pool.address as Address)) n += e.args.value
    return n
  }
  const a0 = BigInt(move.amount0)
  const a1 = BigInt(move.amount1)
  if (a0 + a1 === 0n || paid(t0) !== a0 || paid(t1) !== a1) return null
  return move.pool
}
