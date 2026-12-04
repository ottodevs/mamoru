import { describe, expect, test } from 'bun:test'
import { encodeAbiParameters, encodeEventTopics, keccak256, parseAbi, toHex, zeroAddress, type Address, type Hex, type Log } from 'viem'
import { address, baseRegistry, entryPointV07Abi } from '@mamoru/registry'
import { livePool } from '../src/chain.ts'
import { ownMint, principalFromLogs } from '../src/principal.ts'

// otto/mamoru#519: the principal moves of an op, read from the receipt the operator already reads. Fixtures are the
// events a real mint, re-range and exit emit: the pool's Mint/Burn (owner = position manager) right before the manager's
// IncreaseLiquidity/DecreaseLiquidity, and the manager's ERC-721 Transfer from 0x0 on a mint.

const SAFE = '0x1111111111111111111111111111111111111111' as Address
const OTHER = '0x2222222222222222222222222222222222222222' as Address
const NPM = address('NonfungiblePositionManager', baseRegistry)
const POOL_NAME = livePool(baseRegistry)
const POOL = address(POOL_NAME, baseRegistry)

const npmAbi = parseAbi([
  'event IncreaseLiquidity(uint256 indexed tokenId, uint128 liquidity, uint256 amount0, uint256 amount1)',
  'event DecreaseLiquidity(uint256 indexed tokenId, uint128 liquidity, uint256 amount0, uint256 amount1)',
  'event Transfer(address indexed from, address indexed to, uint256 indexed tokenId)',
])
const poolAbi = parseAbi([
  'event Mint(address sender, address indexed owner, int24 indexed tickLower, int24 indexed tickUpper, uint128 amount, uint256 amount0, uint256 amount1)',
  'event Burn(address indexed owner, int24 indexed tickLower, int24 indexed tickUpper, uint128 amount, uint256 amount0, uint256 amount1)',
])

let idx = 0
const log = (addr: Address, topics: Hex[], data: Hex): Log => ({ address: addr, topics: topics as [Hex, ...Hex[]], data, logIndex: idx++, blockNumber: 1n, blockHash: '0x01', transactionHash: '0x02', transactionIndex: 0, removed: false }) as Log
const u = (n: bigint) => encodeAbiParameters([{ type: 'uint128' }, { type: 'uint256' }, { type: 'uint256' }], [1n, n, n])
const poolMint = (a0: bigint, a1: bigint, owner: Address = NPM) => log(POOL, encodeEventTopics({ abi: poolAbi, eventName: 'Mint', args: { owner, tickLower: -10, tickUpper: 10 } }) as Hex[], encodeAbiParameters([{ type: 'address' }, { type: 'uint128' }, { type: 'uint256' }, { type: 'uint256' }], [NPM, 1n, a0, a1]))
const poolBurn = (a0: bigint, a1: bigint) => log(POOL, encodeEventTopics({ abi: poolAbi, eventName: 'Burn', args: { owner: NPM, tickLower: -10, tickUpper: 10 } }) as Hex[], encodeAbiParameters([{ type: 'uint128' }, { type: 'uint256' }, { type: 'uint256' }], [1n, a0, a1]))
const increase = (tokenId: bigint, a0: bigint, a1: bigint) => log(NPM, encodeEventTopics({ abi: npmAbi, eventName: 'IncreaseLiquidity', args: { tokenId } }) as Hex[], encodeAbiParameters([{ type: 'uint128' }, { type: 'uint256' }, { type: 'uint256' }], [1n, a0, a1]))
const decrease = (tokenId: bigint, a0: bigint, a1: bigint) => log(NPM, encodeEventTopics({ abi: npmAbi, eventName: 'DecreaseLiquidity', args: { tokenId } }) as Hex[], encodeAbiParameters([{ type: 'uint128' }, { type: 'uint256' }, { type: 'uint256' }], [1n, a0, a1]))
const minted = (tokenId: bigint, to: Address = SAFE) => log(NPM, encodeEventTopics({ abi: npmAbi, eventName: 'Transfer', args: { from: zeroAddress, to, tokenId } }) as Hex[], '0x')
void u

/** A mint of `tokenId` with these amounts, as the receipt has it. */
const mintTx = (tokenId: bigint, a0: bigint, a1: bigint) => [poolMint(a0, a1), minted(tokenId), increase(tokenId, a0, a1)]
/** A re-range: A's principal out, then the new position minted from it. */
const rerangeTx = (from: bigint, out0: bigint, out1: bigint, to: bigint, in0: bigint, in1: bigint) => [poolBurn(out0, out1), decrease(from, out0, out1), ...mintTx(to, in0, in1)]

describe('principalFromLogs (otto/mamoru#519)', () => {
  test('a mint: one `in`, flagged mint, with the pool and the exact amounts', () => {
    expect(principalFromLogs(mintTx(7n, 500_000_000n, 250_000_000_000_000_000n), SAFE, baseRegistry)).toEqual([
      { tokenId: '7', pool: POOL_NAME, dir: 'in', amount0: '500000000', amount1: '250000000000000000', logIndex: expect.any(Number), mint: true },
    ])
  })

  test('a re-range: `out` of the old position, then `in` of the new one, in log order', () => {
    const moves = principalFromLogs(rerangeTx(7n, 600n, 200n, 8n, 400n, 300n), SAFE, baseRegistry)
    expect(moves.map((m) => [m.tokenId, m.dir, m.amount0, m.amount1, m.mint ?? false])).toEqual([
      ['7', 'out', '600', '200', false],
      ['8', 'in', '400', '300', true],
    ])
  })

  test('a top-up is an `in` without mint; a position minted to someone else is not flagged; an unknown pool is left out', () => {
    expect(principalFromLogs([poolMint(1n, 2n), increase(7n, 1n, 2n)], SAFE, baseRegistry)[0]).not.toHaveProperty('mint')
    expect(principalFromLogs([poolMint(1n, 2n), minted(9n, OTHER), increase(9n, 1n, 2n)], SAFE, baseRegistry)[0]).not.toHaveProperty('mint')
    expect(principalFromLogs([increase(7n, 1n, 2n)], SAFE, baseRegistry)).toEqual([])
  })
})

describe('only the Safe\'s own positions (review of #538)', () => {
  test('with `owned`, another position\'s moves in the same transaction are left out', () => {
    const logs = [poolMint(1n, 2n), minted(9n, OTHER), increase(9n, 1n, 2n), poolMint(3n, 4n), increase(7n, 3n, 4n)]
    expect(principalFromLogs(logs, SAFE, baseRegistry, new Set(['7'])).map((m) => m.tokenId)).toEqual(['7'])
  })
})

describe('ownMint (security reviews of #538)', () => {
  const EP = address('EntryPointV07', baseRegistry)
  const pe = baseRegistry.entries.find((e) => e.name === POOL_NAME) as { token0: string; token1: string }
  const T0 = address(pe.token0 as never, baseRegistry)
  const T1 = address(pe.token1 as never, baseRegistry)
  const erc20 = parseAbi(['event Transfer(address indexed from, address indexed to, uint256 value)'])
  const pay = (token: Address, from: Address, to: Address, v: bigint) => log(token, encodeEventTopics({ abi: erc20, eventName: 'Transfer', args: { from, to } }) as Hex[], encodeAbiParameters([{ type: 'uint256' }], [v]))
  const userOp = (sender: Address, success = true) =>
    log(EP, encodeEventTopics({ abi: entryPointV07Abi, eventName: 'UserOperationEvent', args: { userOpHash: `0x${'ab'.repeat(32)}`, sender, paymaster: zeroAddress } }) as Hex[], encodeAbiParameters([{ type: 'uint256' }, { type: 'bool' }, { type: 'uint256' }, { type: 'uint256' }], [0n, success, 1n, 1n]))
  // The real order: the payment in the mint callback, then the pool's Mint, the NFT, IncreaseLiquidity, the UserOperation's end.
  const mintBy = (sender: Address, payer: Address, p0: bigint, p1: bigint, success = true) => [pay(T0, payer, POOL, p0), pay(T1, payer, POOL, p1), poolMint(10n, 20n), minted(7n), increase(7n, 10n, 20n), userOp(sender, success)]

  test('the Safe\'s own userOp paying the minted pool exactly: its own, with the pool', () => {
    expect(ownMint(mintBy(SAFE, SAFE, 10n, 20n), SAFE, baseRegistry, '7')).toBe(POOL_NAME)
  })
  test('another sender or a failed UserOperation: not its own (null, ignored)', () => {
    expect(ownMint(mintBy(OTHER, SAFE, 10n, 20n), SAFE, baseRegistry, '7')).toBeNull()
    expect(ownMint(mintBy(SAFE, SAFE, 10n, 20n, false), SAFE, baseRegistry, '7')).toBeNull()
  })
  test('sent by the Safe but someone else paid, nothing was paid, or the amounts do not match: kept unverified (\'\', fail closed)', () => {
    expect(ownMint(mintBy(SAFE, OTHER, 10n, 20n), SAFE, baseRegistry, '7')).toBe('')
    expect(ownMint(mintBy(SAFE, SAFE, 0n, 0n), SAFE, baseRegistry, '7')).toBe('')
    expect(ownMint(mintBy(SAFE, SAFE, 10n, 19n), SAFE, baseRegistry, '7')).toBe('')
  })
  test('two mints in one execution: each payment counts for its own mint only', () => {
    const second = [pay(T0, SAFE, POOL, 10n), pay(T1, SAFE, POOL, 20n), poolMint(10n, 20n), minted(8n), increase(8n, 10n, 20n)]
    const logs = [pay(T0, SAFE, POOL, 10n), pay(T1, SAFE, POOL, 20n), poolMint(10n, 20n), minted(7n), increase(7n, 10n, 20n), ...second, userOp(SAFE)]
    expect(ownMint(logs, SAFE, baseRegistry, '7')).toBe(POOL_NAME)
    expect(ownMint(logs, SAFE, baseRegistry, '8')).toBe(POOL_NAME)
    // 8 paid by nobody: the first mint's payment is not counted twice.
    const unpaid = [pay(T0, SAFE, POOL, 10n), pay(T1, SAFE, POOL, 20n), poolMint(10n, 20n), minted(7n), increase(7n, 10n, 20n), poolMint(10n, 20n), minted(8n), increase(8n, 10n, 20n), userOp(SAFE)]
    expect(ownMint(unpaid, SAFE, baseRegistry, '8')).toBe('')
  })
  test('the first UserOperation of a bundle starts at the EntryPoint\'s BeforeExecution; a mint before it is not inside', () => {
    const before = log(EP, [keccak256(toHex('BeforeExecution()'))], '0x')
    expect(ownMint([before, ...mintBy(SAFE, SAFE, 10n, 20n)], SAFE, baseRegistry, '7')).toBe(POOL_NAME)
    // Logs are numbered as they are made: the mint's, then a BeforeExecution, then the Safe's UserOperationEvent.
    const mintLogs = [pay(T0, SAFE, POOL, 10n), pay(T1, SAFE, POOL, 20n), poolMint(10n, 20n), minted(7n), increase(7n, 10n, 20n)]
    const later = log(EP, [keccak256(toHex('BeforeExecution()'))], '0x')
    expect(ownMint([...mintLogs, later, userOp(SAFE)], SAFE, baseRegistry, '7')).toBeNull()
  })
})
