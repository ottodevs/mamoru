// otto/mamoru#569, spec 015: what a harvest's collect really pays, proven on a Base fork.
//
// A harvest is one NonfungiblePositionManager.collect. The manager computes what the NFT is owed and asks the pool for
// it; the pool pays min(asked, what ITS position (owner = manager, same ticks) is owed). Both owed amounts are floored on
// their own schedule, so the pool can pay a few units less than the manager's Collect event says. This script:
//   1. reads, at the fork block, the manager's and the pool's position state and predicts both amounts with the
//      contracts' arithmetic (Position.update / FullMath.mulDiv floor, uint128 owed), then
//   2. runs the real collect on the fork as the Safe that owns the NFT and compares: prediction, the pool's Collect
//      event, the manager's Collect event and the Safe's balanceOf delta.
//
// Cases (--case):
//   prod      account c9d4179b's NFT 6767647 (USDC/cbBTC/500) at block 67315592: the 2-wei gap behind 157 discards.
//   agree     another account's NFT on the same pool at the same block, where manager and pool agree.
//   diverge   the prod NFT with the pool position's USDC owed cut by storage write (synthetic): a large gap the
//             divergence guard must halt on.
//   all       the three, each on a fresh fork.
//
// Not part of `bun test` (needs anvil and an archive RPC). Run:
//   bun packages/scenarios/fork/harvest-collect-569.ts --case all
// RPC: BASE_FORK_RPC_URL (default https://mainnet.base.org), through the loopback fork proxy (never in argv).
// Reads only; every write is to the local fork. Exit code 0 only when every case matches its expectation.
import { spawn } from 'node:child_process'
import { createPublicClient, createTestClient, createWalletClient, encodePacked, http, keccak256, maxUint128, numberToHex, pad, parseAbi, parseEventLogs, type Address, type Hex, type Log } from 'viem'
import { address, baseRegistry, entry } from '@mamoru/registry'
import { feeGrowthInside, positionFees } from '@mamoru/uniswap-v3/fees'
import { startForkProxy } from '../proxy/index.ts'
import { checkHarvestCollect, HARVEST_COLLECT_GAP_MAX } from '../driver/harvest-collect.ts'

const BLOCK = 67_315_592n
const POOL_NAME = 'pool:USDC/cbBTC/500'
/** NFTs by id; the Safe that owns each is read on chain (ownerOf), so no account address is written here. */
const CASES = { prod: 6_767_647n, agree: 6_781_718n } as const

const npmAbi = parseAbi([
  'function positions(uint256) view returns (uint96 nonce, address operator, address token0, address token1, uint24 fee, int24 tickLower, int24 tickUpper, uint128 liquidity, uint256 feeGrowthInside0LastX128, uint256 feeGrowthInside1LastX128, uint128 tokensOwed0, uint128 tokensOwed1)',
  'function ownerOf(uint256) view returns (address)',
  'function collect((uint256 tokenId, address recipient, uint128 amount0Max, uint128 amount1Max)) returns (uint256 amount0, uint256 amount1)',
  'event Collect(uint256 indexed tokenId, address recipient, uint256 amount0, uint256 amount1)',
])
const poolAbi = parseAbi([
  'function slot0() view returns (uint160 sqrtPriceX96, int24 tick, uint16 observationIndex, uint16 observationCardinality, uint16 observationCardinalityNext, uint8 feeProtocol, bool unlocked)',
  'function feeGrowthGlobal0X128() view returns (uint256)',
  'function feeGrowthGlobal1X128() view returns (uint256)',
  'function ticks(int24) view returns (uint128 liquidityGross, int128 liquidityNet, uint256 feeGrowthOutside0X128, uint256 feeGrowthOutside1X128, int56 tickCumulativeOutside, uint160 secondsPerLiquidityOutsideX128, uint32 secondsOutside, bool initialized)',
  'function positions(bytes32) view returns (uint128 liquidity, uint256 feeGrowthInside0LastX128, uint256 feeGrowthInside1LastX128, uint128 tokensOwed0, uint128 tokensOwed1)',
  'event Collect(address indexed owner, address recipient, int24 indexed tickLower, int24 indexed tickUpper, uint128 amount0, uint128 amount1)',
])
const erc20Abi = parseAbi(['function balanceOf(address) view returns (uint256)'])

/** UniswapV3Pool storage: `positions` is the mapping at slot 7; Position.Info = liquidity | fgi0 | fgi1 | (owed1 << 128 | owed0). */
const POOL_POSITIONS_SLOT = 7n

type Pair = [bigint, bigint]
type Outcome = { name: string; ok: boolean; lines: string[] }

function startAnvil(port: number): Promise<() => void> {
  process.env.BASE_FORK_RPC_URL ??= 'https://mainnet.base.org'
  const proxy = startForkProxy('BASE_FORK_RPC_URL')
  // A lab chain id, never 8453: nothing signed here can be replayed on Base.
  const child = spawn('anvil', ['--fork-url', proxy.url, '--fork-block-number', BLOCK.toString(), '--port', String(port), '--host', '127.0.0.1', '--silent', '--chain-id', '84531337'], { stdio: 'ignore' })
  const stop = () => {
    child.kill('SIGTERM')
    proxy.stop()
  }
  const url = `http://127.0.0.1:${port}`
  return (async () => {
    for (let i = 0; i < 100; i++) {
      try {
        const r = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'eth_blockNumber', params: [] }) })
        if (r.ok) return stop
      } catch {}
      await new Promise((r) => setTimeout(r, 200))
    }
    stop()
    throw new Error('anvil did not start')
  })()
}

async function runCase(name: 'prod' | 'agree' | 'diverge', port: number): Promise<Outcome> {
  const lines: string[] = []
  const stop = await startAnvil(port)
  try {
    const transport = http(`http://127.0.0.1:${port}`)
    const pub = createPublicClient({ transport })
    const test = createTestClient({ mode: 'anvil', transport })
    const tokenId = name === 'agree' ? CASES.agree : CASES.prod
    const npm = address('NonfungiblePositionManager', baseRegistry)
    const pool = entry(POOL_NAME, baseRegistry)
    const poolAddr = pool.address as Address
    const tokens = [address(pool.token0!, baseRegistry), address(pool.token1!, baseRegistry)] as const
    const safe = await pub.readContract({ address: npm, abi: npmAbi, functionName: 'ownerOf', args: [tokenId] })
    const nft = await pub.readContract({ address: npm, abi: npmAbi, functionName: 'positions', args: [tokenId] })
    const [, , t0, t1, , tl, tu, nftL, nftFg0, nftFg1, nftOwed0, nftOwed1] = nft
    if (t0.toLowerCase() !== tokens[0].toLowerCase() || t1.toLowerCase() !== tokens[1].toLowerCase()) throw new Error('NFT is not on the registry pool')
    const key = keccak256(encodePacked(['address', 'int24', 'int24'], [npm, tl, tu]))

    if (name === 'diverge') {
      // Synthetic: the pool position's own USDC owed is zeroed and its checkpoint moved to now, so the pool pays far less
      // than the manager asks. Only the fork's storage is written.
      const base = BigInt(keccak256(encodePacked(['bytes32', 'uint256'], [key, POOL_POSITIONS_SLOT])))
      const slot0 = await pub.readContract({ address: poolAddr, abi: poolAbi, functionName: 'slot0' })
      const g0 = await pub.readContract({ address: poolAddr, abi: poolAbi, functionName: 'feeGrowthGlobal0X128' })
      const g1 = await pub.readContract({ address: poolAddr, abi: poolAbi, functionName: 'feeGrowthGlobal1X128' })
      const lo = await pub.readContract({ address: poolAddr, abi: poolAbi, functionName: 'ticks', args: [tl] })
      const hi = await pub.readContract({ address: poolAddr, abi: poolAbi, functionName: 'ticks', args: [tu] })
      const inside = feeGrowthInside(slot0[1], tl, tu, g0, g1, { feeGrowthOutside0X128: lo[2], feeGrowthOutside1X128: lo[3] }, { feeGrowthOutside0X128: hi[2], feeGrowthOutside1X128: hi[3] })
      const pp = await pub.readContract({ address: poolAddr, abi: poolAbi, functionName: 'positions', args: [key] })
      const usdcIs0 = pool.token0 === 'USDC'
      // checkpoint of the USDC side := inside now (no accrual), USDC owed := 1000 units; the other side untouched.
      const fgSlot = base + (usdcIs0 ? 1n : 2n)
      await test.setStorageAt({ address: poolAddr, index: numberToHex(fgSlot, { size: 32 }), value: numberToHex(usdcIs0 ? inside.inside0 : inside.inside1, { size: 32 }) })
      const owed0 = usdcIs0 ? 1000n : pp[3]
      const owed1 = usdcIs0 ? pp[4] : 1000n
      await test.setStorageAt({ address: poolAddr, index: numberToHex(base + 3n, { size: 32 }), value: pad(numberToHex((owed1 << 128n) | owed0), { size: 32 }) })
      lines.push(`synthetic: pool position ${key.slice(0, 10)}… USDC owed set to 1000 units, checkpoint moved to now`)
    }

    // 1. Prediction from state, with the contracts' arithmetic.
    const slot0 = await pub.readContract({ address: poolAddr, abi: poolAbi, functionName: 'slot0' })
    const g0 = await pub.readContract({ address: poolAddr, abi: poolAbi, functionName: 'feeGrowthGlobal0X128' })
    const g1 = await pub.readContract({ address: poolAddr, abi: poolAbi, functionName: 'feeGrowthGlobal1X128' })
    const lo = await pub.readContract({ address: poolAddr, abi: poolAbi, functionName: 'ticks', args: [tl] })
    const hi = await pub.readContract({ address: poolAddr, abi: poolAbi, functionName: 'ticks', args: [tu] })
    const pp = await pub.readContract({ address: poolAddr, abi: poolAbi, functionName: 'positions', args: [key] })
    const inside = feeGrowthInside(slot0[1], tl, tu, g0, g1, { feeGrowthOutside0X128: lo[2], feeGrowthOutside1X128: lo[3] }, { feeGrowthOutside0X128: hi[2], feeGrowthOutside1X128: hi[3] })
    // The manager pokes the pool (burn 0) only when the NFT has liquidity; without it neither side accrues.
    const poke = nftL > 0n
    const nftFees = positionFees({ liquidity: poke ? nftL : 0n, feeGrowthInside0LastX128: nftFg0, feeGrowthInside1LastX128: nftFg1, tokensOwed0: nftOwed0, tokensOwed1: nftOwed1 }, inside)
    const poolFees = positionFees({ liquidity: poke ? pp[0] : 0n, feeGrowthInside0LastX128: pp[1], feeGrowthInside1LastX128: pp[2], tokensOwed0: pp[3], tokensOwed1: pp[4] }, inside)
    const asked: Pair = [nftFees.collectable0, nftFees.collectable1]
    const poolOwed: Pair = [poolFees.collectable0, poolFees.collectable1]
    const predicted: Pair = [asked[0] < poolOwed[0] ? asked[0] : poolOwed[0], asked[1] < poolOwed[1] ? asked[1] : poolOwed[1]]
    lines.push(`NFT ${tokenId} ticks [${tl}, ${tu}] liquidity ${nftL}; pool position liquidity ${pp[0]} (${pp[0] === nftL ? 'this NFT only' : 'shared with other NFTs'})`)
    lines.push(`predicted: manager asks ${asked[0]} / ${asked[1]}, pool owes ${poolOwed[0]} / ${poolOwed[1]} after the poke, pays ${predicted[0]} / ${predicted[1]} (${pool.token0} / ${pool.token1})`)

    // 2. The real collect on the fork, as the Safe.
    const bal = (t: Address) => pub.readContract({ address: t, abi: erc20Abi, functionName: 'balanceOf', args: [safe] })
    const before: Pair = [await bal(tokens[0]), await bal(tokens[1])]
    await test.impersonateAccount({ address: safe })
    await test.setBalance({ address: safe, value: 10n ** 18n })
    const wallet = createWalletClient({ account: safe, transport })
    const hash = await wallet.writeContract({ address: npm, abi: npmAbi, functionName: 'collect', args: [{ tokenId, recipient: safe, amount0Max: maxUint128, amount1Max: maxUint128 }], chain: null })
    const receipt = await pub.waitForTransactionReceipt({ hash })
    if (receipt.status !== 'success') throw new Error(`collect reverted: ${hash}`)
    const after: Pair = [await bal(tokens[0]), await bal(tokens[1])]
    const delta: Pair = [after[0] - before[0], after[1] - before[1]]
    const logs = receipt.logs as Log[]
    const npmCollect = parseEventLogs({ abi: npmAbi, eventName: 'Collect', logs: logs.filter((l) => l.address.toLowerCase() === npm.toLowerCase()) })
    const poolCollect = parseEventLogs({ abi: poolAbi, eventName: 'Collect', logs: logs.filter((l) => l.address.toLowerCase() === poolAddr.toLowerCase()) })
    if (npmCollect.length !== 1 || poolCollect.length !== 1) throw new Error(`${npmCollect.length} manager and ${poolCollect.length} pool Collect events`)
    const m: Pair = [npmCollect[0]!.args.amount0, npmCollect[0]!.args.amount1]
    const p: Pair = [poolCollect[0]!.args.amount0, poolCollect[0]!.args.amount1]
    lines.push(`fork: manager Collect ${m[0]} / ${m[1]}, pool Collect ${p[0]} / ${p[1]}, Safe balanceOf delta ${delta[0]} / ${delta[1]}`)

    // 3. The checks spec 015 asks for.
    const exactPool = p[0] === delta[0] && p[1] === delta[1]
    const exactPrediction = predicted[0] === delta[0] && predicted[1] === delta[1] && asked[0] === m[0] && asked[1] === m[1]
    const gap: Pair = [m[0] - p[0], m[1] - p[1]]
    lines.push(`gap manager - pool: ${gap[0]} / ${gap[1]}; pool Collect = delta: ${exactPool}; prediction = delta and manager ask: ${exactPrediction}`)
    // The engine's guard (packages/scenarios/driver/harvest-collect.ts) on these exact events and deltas.
    const verdict = checkHarvestCollect({
      tokens: [pool.token0!, pool.token1!],
      account: safe,
      pool: poolAddr,
      ticks: [tl, tu],
      manager: npm,
      managerCollect: { tokenId, recipient: npmCollect[0]!.args.recipient, amounts: m },
      paid: { owner: poolCollect[0]!.args.owner, recipient: poolCollect[0]!.args.recipient, tickLower: poolCollect[0]!.args.tickLower, tickUpper: poolCollect[0]!.args.tickUpper, amounts: p },
      moved: { [pool.token0!]: delta[0], [pool.token1!]: delta[1] },
    })
    lines.push(`guard: ${verdict ? `${verdict.code} ${verdict.detail}` : 'pass'} (divergence bound ${HARVEST_COLLECT_GAP_MAX} units per token)`)
    let ok: boolean
    if (name === 'prod') ok = exactPool && exactPrediction && gap[0] + gap[1] > 0n && verdict === null
    else if (name === 'agree') ok = exactPool && exactPrediction && gap[0] === 0n && gap[1] === 0n && verdict === null
    else ok = exactPool && exactPrediction && verdict?.code === 'EHG_COLLECT_DIVERGENCE'
    return { name, ok, lines }
  } finally {
    stop()
  }
}

const arg = process.argv.indexOf('--case')
const which = arg > 0 ? process.argv[arg + 1] : 'all'
const names = which === 'all' ? (['prod', 'agree', 'diverge'] as const) : ([which] as ('prod' | 'agree' | 'diverge')[])
let failed = 0
let port = 18_545 + Math.floor(Math.random() * 1000)
console.log(`# otto/mamoru#569 fork evidence, Base block ${BLOCK}, ${POOL_NAME}`)
for (const n of names) {
  const r = await runCase(n, port++)
  console.log(`\n## ${n}: ${r.ok ? 'PASS' : 'FAIL'}`)
  for (const l of r.lines) console.log(`- ${l}`)
  if (!r.ok) failed++
}
process.exit(failed ? 1 : 0)
