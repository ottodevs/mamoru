// otto/mamoru#564: replay of the refused increase of 5a7e0036 (tokenId 6792366, USDC/cbBTC/500), op 0x287073d0, decided
// at Base block 66519336, against MamoruActionPolicyV3's own checkAction at the blocks after it. Read-only eth_calls at
// historical blocks (an archive RPC; nothing is sent). Run with MAMORU_FORK_564=1 [BASE_FORK_RPC_URL=…]; skipped otherwise.
//
// Desired amounts are the account's balances at the decision block, as in the ticket's replay; minimums are the
// engine's: at-spot 50 bps (`quoteMint`, before this fix) and tolerant of 10 ticks then 50 bps (`quoteProvide`).
import { describe, expect, test } from 'bun:test'
import { createPublicClient, encodeFunctionData, encodePacked, erc20Abi, http, keccak256, parseAbi, toFunctionSelector, type Address, type Hex } from 'viem'
import { base } from 'viem/chains'
import { address, baseRegistry, entry, mamoruActionPolicyV2Abi, uniswapV3PoolAbi } from '@mamoru/registry'
import { PROVIDE_TOLERANCE_TICKS, quoteMint, quoteProvide } from '@mamoru/uniswap-v3/quote'

const RUN = process.env.MAMORU_FORK_564 === '1'
const RPC = process.env.BASE_FORK_RPC_URL ?? ''
if (RUN && !RPC) throw new Error("BASE_FORK_RPC_URL is not set: name a node that is not one of the operators' (docs/process/rpc-providers.md)")

const DECISION_BLOCK = 66519336n
const V3: Address = '0xDD2E387B748420C6501EC96Ec48F87cDEdf16749'
const SAFE: Address = '0x5a7e00000000000000000000000000000000003C'
const TOKEN_ID = 6792366n
const TICK_LOWER = -61320
const TICK_UPPER = -59310
// The account's session permission (the signature of its mint of this tokenId, tx 0xaf748e3c… at block 66431153).
const PERMISSION_ID: Hex = '0x992ac0550fc1876b83f7aa1201c1e97d52bc41757e999c84b75511d8840b8adb'

const v3Abi = parseAbi([
  'function SMART_SESSION() view returns (address)',
  'function checkAction(bytes32 id, address account, address target, uint256 value, bytes data) returns (uint256)',
])

/** Smart Sessions IdLib: an action policy's config id, keccak(account, keccak(permissionId, keccak(target, selector))). */
function actionConfigId(account: Address, permissionId: Hex, target: Address, selector: Hex): Hex {
  const actionId = keccak256(encodePacked(['address', 'bytes4'], [target, selector]))
  return keccak256(encodePacked(['address', 'bytes32'], [account, keccak256(encodePacked(['bytes32', 'bytes32'], [permissionId, actionId]))]))
}

describe.skipIf(!RUN)('#564 replay: block 66519336, 5a7e0036 increase on tokenId 6792366', () => {
  test('the at-spot minimums are refused from +3; the tolerant minimums pass checkAction at +0..+10', async () => {
    const client = createPublicClient({ chain: base, transport: http(RPC, { retryCount: 5, retryDelay: 1_500 }) })
    const pool = entry('pool:USDC/cbBTC/500', baseRegistry)
    const [[sqrtPriceX96, tick], amount0Desired, amount1Desired, smartSession] = await Promise.all([
      client.readContract({ address: pool.address, abi: uniswapV3PoolAbi, functionName: 'slot0', blockNumber: DECISION_BLOCK }),
      client.readContract({ address: address('USDC', baseRegistry), abi: erc20Abi, functionName: 'balanceOf', args: [SAFE], blockNumber: DECISION_BLOCK }),
      client.readContract({ address: address('cbBTC', baseRegistry), abi: erc20Abi, functionName: 'balanceOf', args: [SAFE], blockNumber: DECISION_BLOCK }),
      client.readContract({ address: V3, abi: v3Abi, functionName: 'SMART_SESSION' }),
    ])
    expect(tick).toBe(-60979)
    const range = { tickLower: TICK_LOWER, tickUpper: TICK_UPPER, amount0Desired, amount1Desired }
    const today = quoteMint({ sqrtPriceX96, ...range, slippageBps: 50 })
    const next = quoteProvide({ sqrtPriceX96, tick, ...range, slippageBps: 50, toleranceTicks: PROVIDE_TOLERANCE_TICKS })
    const id = actionConfigId(SAFE, PERMISSION_ID, V3, toFunctionSelector(mamoruActionPolicyV2Abi.find((x) => x.type === 'function' && x.name === 'increase')!))
    const deadline = 2_000_000_000n
    const check = async (m: { amount0Min: bigint; amount1Min: bigint }, blockNumber: bigint): Promise<boolean> => {
      const data = encodeFunctionData({ abi: mamoruActionPolicyV2Abi, functionName: 'increase', args: [{ tokenId: TOKEN_ID, amount0Desired, amount1Desired, amount0Min: m.amount0Min, amount1Min: m.amount1Min, deadline }] })
      const r = await client.simulateContract({ account: smartSession, address: V3, abi: v3Abi, functionName: 'checkAction', args: [id, SAFE, V3, 0n, data], blockNumber })
      return r.result === 0n // VALIDATION_SUCCESS
    }
    const rows: string[] = []
    for (let n = 0n; n <= 10n; n++) {
      const b = DECISION_BLOCK + n
      const [[, t], oldOk, newOk] = await Promise.all([client.readContract({ address: pool.address, abi: uniswapV3PoolAbi, functionName: 'slot0', blockNumber: b }), check(today, b), check(next, b)])
      rows.push(`+${n} tick ${t}: at-spot ${oldOk ? 'OK' : 'refused'}, tolerant ${newOk ? 'OK' : 'refused'}`)
      expect(newOk).toBe(true)
      if (n === 3n) expect(oldOk).toBe(false)
    }
    console.log(['#564 replay', `desired ${amount0Desired}/${amount1Desired}`, `at-spot minimums ${today.amount0Min}/${today.amount1Min}`, `tolerant minimums ${next.amount0Min}/${next.amount1Min}`, ...rows].join('\n'))
  }, 120_000)
})
