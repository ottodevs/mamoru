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
/** Safe 1.4.1: the end of one of its executions (by an owner, or by a module). */
export const SAFE_EXECUTED = [keccak256(toHex('ExecutionSuccess(bytes32,uint256)')), keccak256(toHex('ExecutionFromModuleSuccess(address)'))] as Hex[]
/** EntryPoint v0.7: a UserOperation's end, and the start of a bundle's executions. */
export const USER_OP_EVENT = keccak256(toHex('UserOperationEvent(bytes32,address,address,uint256,bool,uint256,uint256)'))
const BEFORE_EXECUTION = keccak256(toHex('BeforeExecution()'))

/**
 * How a transaction is anchored to the Safe (security reviews of #538), decided from the transaction itself (its sender
 * and recipient, principal-scan.ts) before any of its logs is trusted:
 * - 'userops': sent by Mamoru's own relayer/bundler to the EntryPoint: the Safe's part is its UserOperation, bounded by
 *   the EntryPoint's own events (the previous UserOperationEvent or BeforeExecution, and its own UserOperationEvent);
 * - 'whole': sent by Mamoru's own relayer to anything else, or to the Safe by one of its owners: the transaction is the
 *   Safe's own, and the mint must precede the Safe's own ExecutionSuccess / ExecutionFromModuleSuccess.
 * A transaction with no anchor is an outsider's: none of its mints is the Safe's (and none can hold completeness back).
 */
export type MintAnchor = 'userops' | 'whole'

/**
 * What one mint to the Safe in an anchored transaction is: `null`, not the Safe's (outside its execution); `''`, inside
 * the Safe's execution but not verifiable (paid otherwise than exactly to its pool, or a pool the registry does not know):
 * kept, the account not complete (fail closed); a pool name, the Safe's own, verified. Only events emitted by the
 * EntryPoint or by the Safe itself count as boundaries (anyone can emit look-alikes elsewhere). Paid: inside that
 * execution, the ERC-20 Transfers from the Safe to the minted pool after the pool's previous event (a Swap, a Mint, any)
 * and before this Mint (Uniswap v3 pulls the payment in the mint callback, before the pool's Mint event), each counted for
 * one mint only, equal to the IncreaseLiquidity amounts, not both zero.
 */
export function ownMint(logs: readonly Log[], safe: Address, registry: Registry, tokenId: string, anchor: MintAnchor): string | null {
  const npm = address('NonfungiblePositionManager', registry)
  const entryPoint = address('EntryPointV07', registry)
  const sorted = [...logs].filter((l) => l.logIndex !== null).sort((a, b) => a.logIndex! - b.logIndex!)
  const npmLogs = parseEventLogs({ abi: npmAbi, logs: sorted.filter((l) => isAddressEqual(l.address, npm)) as Log[] })
  const transfer = npmLogs.find((e) => e.eventName === 'Transfer' && isAddressEqual(e.args.from, zeroAddress) && isAddressEqual(e.args.to, safe) && (e.args as { tokenId: bigint }).tokenId.toString() === tokenId)
  const inc = npmLogs.find((e) => e.eventName === 'IncreaseLiquidity' && (e.args as { tokenId: bigint }).tokenId.toString() === tokenId)
  if (!transfer || !inc) return null
  const topic = (l: Log) => (l.topics[0] ?? '').toLowerCase()
  const fromEntryPoint = (l: Log) => isAddressEqual(l.address, entryPoint) && (topic(l) === USER_OP_EVENT || topic(l) === BEFORE_EXECUTION)
  let start = -1
  if (anchor === 'userops') {
    // The UserOperation that holds the mint: the EntryPoint's next UserOperationEvent, for the Safe, successful; it began
    // after the EntryPoint's previous event (the previous UserOperationEvent, or BeforeExecution for the first).
    const next = sorted.find((l) => l.logIndex! > inc.logIndex && fromEntryPoint(l))
    if (!next || topic(next) !== USER_OP_EVENT) return null
    const ev = parseEventLogs({ abi: entryPointV07Abi, eventName: 'UserOperationEvent', logs: [next] })[0]
    if (!ev || !isAddressEqual(ev.args.sender, safe) || !ev.args.success) return null
    const before = [...sorted].reverse().find((l) => l.logIndex! < inc.logIndex && fromEntryPoint(l))
    if (!before) return null // no positive start marker: not inside a UserOperation the EntryPoint ran
    start = before.logIndex!
    // The Safe's own execution ends after the mint and before the UserOperationEvent (a paymaster's postOp runs after it).
    if (!sorted.some((l) => l.logIndex! > inc.logIndex && l.logIndex! < next.logIndex! && isAddressEqual(l.address, safe) && SAFE_EXECUTED.includes(topic(l) as Hex))) return null
  } else {
    // The Safe's own transaction: its own successful execution event after the mint.
    if (!sorted.some((l) => l.logIndex! > inc.logIndex && isAddressEqual(l.address, safe) && SAFE_EXECUTED.includes(topic(l) as Hex))) return null
  }
  if (transfer.logIndex <= start) return null
  // From here the Safe sent it: anything that does not check out is '' (kept, not complete), never dropped.
  const move = principalFromLogs(sorted, safe, registry, new Set([tokenId])).find((m) => m.tokenId === tokenId && m.dir === 'in' && m.mint)
  if (!move) return ''
  const pool = registry.entries.find((e) => e.name === move.pool) as { address: string; token0?: string; token1?: string } | undefined
  const t0 = registry.entries.find((e) => e.name === pool?.token0)?.address
  const t1 = registry.entries.find((e) => e.name === pool?.token1)?.address
  if (!pool || !t0 || !t1) return ''
  const poolMints = parseEventLogs({ abi: poolAbi, logs: sorted.filter((l) => l.logIndex! > start && l.logIndex! < inc.logIndex && !isAddressEqual(l.address, npm)) as Log[] }).filter((e) => e.eventName === 'Mint' && isAddressEqual(e.args.owner, npm))
  const own = poolMints.at(-1)
  if (!own || !isAddressEqual(own.address, pool.address as Address)) return ''
  // The mint's own pull: after the pool's previous event of any kind (review r3 of #538: a swap on the same pool in the
  // same execution, the engine's swap-then-mint, pulled its input before its Swap event) and before this Mint.
  const lastPoolEvent = [...sorted].reverse().find((l) => l.logIndex! < own.logIndex && isAddressEqual(l.address, pool.address as Address))?.logIndex ?? -1
  const lo = Math.max(start, poolMints.at(-2)?.logIndex ?? -1, lastPoolEvent)
  const paid = (token: string) => {
    let n = 0n
    for (const e of parseEventLogs({ abi: erc20Abi, logs: sorted.filter((l) => isAddressEqual(l.address, token as Address) && l.logIndex! > lo && l.logIndex! < own.logIndex) as Log[] }))
      if (isAddressEqual(e.args.from, safe) && isAddressEqual(e.args.to, pool.address as Address)) n += e.args.value
    return n
  }
  const a0 = BigInt(move.amount0)
  const a1 = BigInt(move.amount1)
  if (a0 + a1 === 0n || paid(t0) !== a0 || paid(t1) !== a1) return ''
  return move.pool
}
