// otto/mamoru#140 (part2 #3-#7): a small fake Base for the owner-flow hardening tests (owner-hardening.test.ts): one
// counterfactual Safe, its USDC and ETH, position NFTs in the USDC/cbBTC 0.05% pool, the relayer, and optional
// trusted providers. Kept apart from over-cap.test.ts's world so the two evolve without stepping on each other.
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { decodeFunctionData, encodeAbiParameters, encodeFunctionResult, getAddress, isAddressEqual, keccak256, stringToHex, toFunctionSelector, toHex, type Hex, type PublicClient, type TransactionReceipt } from 'viem'
import type { AccountContext, Address, OwnerSignature, OwnerTxToSign } from '@mamoru/domain'
import { baseRegistry, address, entry, nonfungiblePositionManagerAbi, uniswapV3PoolAbi } from '@mamoru/registry'
import { POLICIES } from '@mamoru/policy'
import { quoterV2Abi, sqrtRatioAtTick } from '@mamoru/uniswap-v3/quote'
import { accountSetup, counterfactualAddress } from '@mamoru/account/recovery'
import { webAuthnSigner } from '@mamoru/account/safe'
import { deployCall, liveAccountFromContext } from '@mamoru/account/live'
import { RECOVERY_MODULE } from '@mamoru/account/guardian'
import { passkeyOwner, SIGNER_FACTORY, signerFactoryAbi } from '@mamoru/account/passkey-owner'
import { recoveryModuleCode } from '../../../packages/scenarios/recovery-module/index.ts'
import { PASSKEY_SCALARS, SoftwarePasskey } from '../../../packages/scenarios/webauthn/index.ts'
import { Operator, type OperatorConfig } from '../src/operator.ts'
import type { Relayer } from '../src/relayer.ts'
import { StateStore, type AccountState } from '../src/state.ts'
import { answerAggregate3 } from './fake-multicall.ts'

export const RELAYER = `0x${'7'.repeat(40)}` as const
const SIMULATE_AND_REVERT = toFunctionSelector('simulateAndRevert(address,bytes)')
export const TO = getAddress(`0x${'c'.repeat(40)}`)
const EXECUTION_SUCCESS = keccak256(stringToHex('ExecutionSuccess(bytes32,uint256)'))
const TRUE = `0x${'0'.repeat(63)}1` as const
const POOL = 'pool:USDC/cbBTC/500'

export const passkey = new SoftwarePasskey(PASSKEY_SCALARS.a1)
export const odd = new SoftwarePasskey(PASSKEY_SCALARS.a2)
const owners = [address('SafeWebAuthnSharedSigner', baseRegistry)]
const saltNonce = 42n
export const ctx: AccountContext = {
  accountKey: 'k',
  chainId: 8453,
  address: counterfactualAddress(accountSetup(owners, saltNonce, webAuthnSigner(passkey.x, passkey.y))),
  owners,
  saltNonce: saltNonce.toString(),
  passkey: { credentialId: 'unit', x: toHex(passkey.x, { size: 32 }), y: toHex(passkey.y, { size: 32 }) },
}
export const SAFE = ctx.address

export type Answer = 'ok' | 'revert' | 'down' | 'empty'

/** A trusted provider: answers eth_simulateV1 and eth_call of execTransaction with `answer`. */
export function trusted(answer: { v: Answer }): PublicClient {
  return {
    getBlockNumber: async () => 100n,
    request: async ({ params }: { params: [{ blockStateCalls: [{ calls: unknown[] }] }] }) => {
      if (answer.v === 'down') throw new Error('HTTP request failed. Status: 429')
      const calls = params[0].blockStateCalls[0].calls
      const last = calls.length - 1
      return [{ calls: calls.map((_, i) => (answer.v === 'revert' && i === last ? { status: '0x0', returnData: '0x', gasUsed: '0x5208', logs: [], error: { message: 'GS026' } } : { status: '0x1', returnData: answer.v === 'empty' && i === last ? '0x' : TRUE, gasUsed: '0x5208', logs: [] })) }]
    },
    call: async () => {
      if (answer.v === 'down') throw new Error('HTTP request failed. Status: 429')
      if (answer.v === 'revert') throw Object.assign(new Error('execution reverted: GS026'), { code: 3, data: '0x08c379a0' })
      return { data: answer.v === 'empty' ? '0x' : TRUE }
    },
  } as unknown as PublicClient
}

export function world(usdc: bigint, cfgExtra: Partial<OperatorConfig> = {}) {
  const sent: { to: string; data?: Hex; value?: bigint }[] = []
  const chain = { deployed: false, usdc, nonce: 0n, safeEth: 0n, positions: [] as { tokenId: bigint; liquidity: bigint }[] }
  const knobs = {
    /** What a cached head read answers (viem keeps the head for its polling interval); an uncached one reads the chain. */
    cachedHead: null as bigint | null,
    sim: 'ok' as Answer,
    call: 'ok' as Answer,
    /** Reads of position NFTs fail (an inventory too large for the provider). */
    npmDown: false,
    /** While set, every Multicall3 read waits for it. */
    stall: null as Promise<void> | null,
    gasPrice: 10_000_000n,
    /** Permissions the owner enabled again outside Mamoru (read enabled on top of the operator's own record). */
    reenabled: new Set<string>(),
    /** otto/mamoru#434: ids SmartSession lists as enabled beyond the recorded ones; listDown: that list unreadable. */
    listed: [] as Hex[],
    listDown: false,
    /** isPermissionEnabled throws (an unreadable chain). */
    grantsDown: false,
    /** otto/mamoru#163: execTransactions revert (GS013: the Safe nonce stays where it was) while false. */
    execOk: true,
    /** Receipts by relayer tx hash, and the Safe's ExecutionSuccess logs (`topics[1]`: the Safe tx hash). */
    receipts: new Map<string, TransactionReceipt>(),
    safeLogs: [] as { topics: Hex[]; data: Hex; transactionHash: Hex; blockNumber: bigint; blockHash?: Hex }[],
    /** The head `getBlock()` answers, and hashes a node answers for a height instead of its own. */
    blockHead: 100n,
    blockHashes: new Map<bigint, Hex>(),
    /** otto/mamoru#163: the Safe nonce at a past block (default: today's), and a node that cannot serve a block's logs by hash. */
    nonceAt: null as ((block: bigint) => bigint) | null,
    blockLogsDown: false,
    /** A log backend behind the chain: a range search answers empty, whatever happened. */
    rangeLogsLag: false,
    /** The Safe's guard slot, and every range-search request made (block ranges). */
    guard: `0x${'0'.repeat(64)}` as Hex,
    /** Fork blocks (by hash) and the Safe nonce in them; a block's parent hash when not the canonical one. */
    forks: new Map<Hex, bigint>(),
    parents: new Map<bigint, Hex>(),
    rangeScans: [] as { from: bigint; to: bigint }[],
    /** otto/mamoru#528: the finalized block `getBlock({ blockTag: 'finalized' })` answers (null: the head), or a throw. */
    finalized: null as bigint | null,
    finalizedDown: false,
    /** otto/mamoru#528: a range search answers only the logs inside its range (default: every log, whatever the range). */
    rangeFiltered: false,
    /**
     * otto/mamoru#155: every pool's slot0 tick and 30-minute TWAP tick (null: observe reverts), what QuoterV2 answers
     * (default: the input after the pool fee, the fair price at tick 0), the Safe's idle balance of non-USDC tokens by
     * registry name, and the recipient's balance gain a payout simulation shows.
     */
    spotTick: 0,
    twapTick: 0 as number | null,
    quote: null as ((q: { tokenIn: string; tokenOut: string; fee: number; amountIn: bigint }) => bigint) | null,
    quotes: 0,
    idle: {} as Record<string, bigint>,
    payoutGain: null as bigint | null,
    /** otto/mamoru#15: every block's timestamp, the relayer's ETH, and a pool's own TWAP tick (by address) over `twapTick`. */
    blockTime: 1_790_000_000n,
    relayerWei: 10n ** 18n,
    twapByPool: new Map<string, number | null>(),
    /**
     * otto/mamoru#287: a Monad provider. eth_simulateV1 refuses a sender with code ("sender not eoa") unless the block
     * gives it none, and every call's gasUsed is the whole gas it was given; `sarOk` is the inner success
     * Safe.simulateAndRevert answers from the relayer (null: an answer too short to read).
     */
    monad: false,
    sarOk: true as boolean | null,
    /** otto/mamoru#446: what eth_estimateGas of the owner's pre-validated execTransaction answers (null: refused), and each request. */
    ownerEstimate: null as bigint | ((data: Hex) => bigint) | null,
    estimates: [] as { account: unknown; to: string; data: Hex; blockNumber?: bigint }[],
    /**
     * otto/mamoru#613: the Safe's owners now (null: the ones it was created with; 'down': unreadable), code at an address other
     * than the Safe's own answer ('0x': none), and a createSigner whose transaction reverts.
     */
    owners: null as Address[] | 'down' | null,
    code: new Map<string, Hex>(),
    createOk: true,
    /** Reads of code that answer "none" at an address before the chain shows it: a provider a few blocks behind. */
    lag: new Map<string, number>(),
    /** What was asked about owners and code, in order: 'getOwners', 'getThreshold', 'code:<address>'. */
    asked: [] as string[],
    /** Set: the Safe answers the recovery module's reads (guardian.ts, backup-owner.ts). */
    module: null as { enabled: boolean; guardians: Address[]; request: { newOwners: Address[]; executeAfter: bigint } | null } | null,
    /** Runs once, as the next simulation of an owner transaction answers: a change behind the checks made before it. */
    afterSim: null as (() => void) | null,
    /** What the Safe's execTransaction does to this world, beyond spending its nonce. */
    onExec: null as (() => void) | null,
  }
  const npmCalls: string[] = []
  /** Canonical block hashes, and the height each one is at. */
  const byHash = new Map<Hex, bigint>()
  const hashOf = (n: bigint): Hex => {
    const h = keccak256(stringToHex(`block-${n}`))
    byHash.set(h, n)
    return h
  }
  let saves = 0
  const factory = deployCall(liveAccountFromContext(ctx))
  const npm = address('NonfungiblePositionManager', baseRegistry).toLowerCase()
  const positionResult = (tokenId: bigint) => {
    const p = chain.positions.find((x) => x.tokenId === tokenId)
    if (!p) throw new Error('Invalid token ID')
    const e = entry(POOL, baseRegistry)
    return encodeFunctionResult({ abi: nonfungiblePositionManagerAbi, functionName: 'positions', result: [0n, `0x${'0'.repeat(40)}`, address(e.token0!, baseRegistry), address(e.token1!, baseRegistry), e.fee!, -600, 600, p.liquidity, 0n, 0n, 0n, 0n] })
  }
  const client = {
    getBlockNumber: async (a: { cacheTime?: number } = {}) => (a.cacheTime !== 0 && knobs.cachedHead !== null ? knobs.cachedHead : knobs.blockHead > 101n ? knobs.blockHead : 101n), // at least the block its receipts land in (101): #60 never reads grants below it
    // A block has a hash of its own; `blockHashes` is what a read of that height by number answers instead (another
    // node, behind or on another view, than the one that gave the head).
    getBlock: async (a: { blockNumber?: bigint; blockTag?: string } = {}) => {
      if (a.blockTag === 'finalized') {
        if (knobs.finalizedDown) throw new Error('HTTP request failed. Status: 503')
        const f = knobs.finalized ?? knobs.blockHead
        return { number: f, hash: hashOf(f), parentHash: hashOf(f - 1n), timestamp: knobs.blockTime }
      }
      const n = a.blockNumber ?? knobs.blockHead
      return { number: n, hash: (a.blockNumber !== undefined ? knobs.blockHashes.get(n) : undefined) ?? hashOf(n), parentHash: knobs.parents.get(n) ?? hashOf(n - 1n), timestamp: knobs.blockTime }
    },
    getGasPrice: async () => knobs.gasPrice,
    estimateGas: async (a: { account: unknown; to: string; data: Hex; blockNumber?: bigint }) => {
      knobs.estimates.push(a)
      if (knobs.ownerEstimate === null) throw new Error('execution reverted')
      return typeof knobs.ownerEstimate === 'function' ? knobs.ownerEstimate(a.data) : knobs.ownerEstimate
    },
    getTransactionReceipt: async ({ hash }: { hash: string }) => {
      const r = knobs.receipts.get(hash.toLowerCase())
      if (r) return r
      throw new Error('no receipt')
    },
    getLogs: async (a: { blockHash?: Hex } = {}) => {
      // EIP-234, a block's logs by its hash: the Safe executions of that block, in order.
      if (a.blockHash) {
        if (knobs.blockLogsDown) throw new Error('HTTP request failed. Status: 503')
        return knobs.safeLogs.filter((l) => hashOf(l.blockNumber) === a.blockHash).map((l, i) => ({ address: SAFE, logIndex: i, ...l }))
      }
      const r = a as { fromBlock?: bigint; toBlock?: bigint }
      knobs.rangeScans.push({ from: r.fromBlock ?? 0n, to: r.toBlock ?? 0n })
      const inRange = (l: { blockNumber: bigint }) => !knobs.rangeFiltered || (l.blockNumber >= (r.fromBlock ?? 0n) && l.blockNumber <= (r.toBlock ?? 0n))
      return knobs.rangeLogsLag ? [] : knobs.safeLogs.filter(inRange).map((l) => ({ blockHash: hashOf(l.blockNumber), ...l }))
    },
    getCode: async (a: { address?: string } = {}) => {
      const at = a.address?.toLowerCase() ?? ''
      knobs.asked.push(`code:${at}`)
      const behind = knobs.lag.get(at) ?? 0
      if (behind > 0 && knobs.code.get(at) !== '0x') {
        knobs.lag.set(at, behind - 1)
        return '0x'
      }
      return knobs.code.get(at) ?? (at && recoveryModuleCode(at as Address)) ?? (chain.deployed ? '0x01' : undefined)
    },
    getBalance: async ({ address: at }: { address: string }) => (at.toLowerCase() === RELAYER.toLowerCase() ? knobs.relayerWei : at.toLowerCase() === SAFE.toLowerCase() ? chain.safeEth : 0n),
    getTransactionCount: async () => 5,
    readContract: async ({ address: at, functionName, args, blockNumber }: { address: string; functionName: string; args?: readonly unknown[]; blockNumber?: bigint }) => {
      if (functionName === 'slot0') return [sqrtRatioAtTick(knobs.spotTick), knobs.spotTick, 0, 0, 0, 0, true]
      // #64: activations and engine swaps price at the pool TWAP; tick 0, as slot0, unless a test moves it.
      if (functionName === 'observe') {
        const tick = knobs.twapByPool.has(at.toLowerCase()) ? knobs.twapByPool.get(at.toLowerCase())! : knobs.twapTick
        if (tick === null) throw new Error('execution reverted: OLD')
        return [[0n, BigInt(tick) * 1800n], [0n, 0n]]
      }
      if (functionName === 'getOwners' || functionName === 'getThreshold') knobs.asked.push(functionName)
      if (functionName === 'getOwners') {
        if (knobs.owners === 'down') throw new Error('HTTP request failed. Status: 503')
        return knobs.owners ?? owners
      }
      if (functionName === 'nonce') return blockNumber !== undefined && knobs.nonceAt ? knobs.nonceAt(blockNumber) : chain.nonce
      if (functionName === 'balanceOf' && at.toLowerCase() === npm) {
        if (knobs.npmDown) throw new Error('HTTP request failed. Status: 503')
        return BigInt(chain.positions.length)
      }
      if (functionName === 'balanceOf') return at.toLowerCase() === address('USDC', baseRegistry).toLowerCase() ? chain.usdc : 0n
      if (functionName === 'isPermissionEnabled') return enabled(args?.[0])
      // otto/mamoru#434: SmartSession's own list of what is enabled on the Safe.
      if (functionName === 'getPermissionIDs') return listed()
      const m = knobs.module
      if (m) {
        const safe7579 = address('Safe7579', baseRegistry)
        if (functionName === 'getThreshold') return 1n
        if (functionName === 'getModulesPaginated') return [m.enabled ? [RECOVERY_MODULE, safe7579] : [safe7579], '0x0000000000000000000000000000000000000001']
        if (functionName === 'getStorageAt') return `0x${'0'.repeat(64)}`
        // Of the registry's recovery modules, the 7-day one: the other is off and holds nothing.
        const other = !isAddressEqual((functionName === 'isModuleEnabled' ? args![0] : at) as Address, RECOVERY_MODULE)
        if (functionName === 'isModuleEnabled') return m.enabled && !other
        if (functionName === 'getGuardians') return m.guardians
        if (functionName === 'threshold') return BigInt(m.guardians.length)
        const q = other ? null : m.request
        if (functionName === 'getRecoveryRequest') return { guardiansApprovalCount: q ? 1n : 0n, newThreshold: q ? 1n : 0n, executeAfter: q?.executeAfter ?? 0n, newOwners: q?.newOwners ?? [] }
      }
      throw new Error(`unexpected read ${functionName}`)
    },
    request: async ({ method, params }: { method?: string; params: [{ blockStateCalls: [{ calls: { from?: string; to: string; data: Hex }[] }] }] }) => {
      // The Safe's guard slot (otto/mamoru#163): no guard unless a test sets one.
      if (method === 'eth_getStorageAt') return knobs.guard
      // otto/mamoru#163: state at a block given by its hash (EIP-1898). A canonical block answers its nonce; a fork block
      // answers what `forks` says, and a hash this chain never had is an error.
      if (method === 'eth_getCode' || method === 'eth_call') {
        const at = (params as unknown as [unknown, { blockHash: Hex }])[1].blockHash
        const fork = knobs.forks.get(at)
        const n = byHash.get(at)
        if (fork === undefined && n === undefined) throw new Error('header not found')
        if (method === 'eth_getCode') return '0x01'
        return toHex(fork ?? (knobs.nonceAt ? knobs.nonceAt(n!) : chain.nonce), { size: 32 })
      }
      const calls = params[0].blockStateCalls[0].calls
      if (knobs.sim === 'down') throw new Error('the method eth_simulateV1 does not exist')
      const gasUsed = knobs.monad ? '0x1c9c380' : '0x5208'
      if (knobs.monad) {
        const overrides = (params[0].blockStateCalls[0] as { stateOverrides?: Record<string, { code?: Hex }> }).stateOverrides ?? {}
        const noCode = Object.entries(overrides).some(([a, o]) => a.toLowerCase() === SAFE.toLowerCase() && o.code === '0x')
        if (!noCode && calls.some((c) => c.from?.toLowerCase() === SAFE.toLowerCase())) throw Object.assign(new Error('Missing or invalid parameters.'), { details: 'sender not eoa' })
        if (calls.length === 1 && calls[0]!.from?.toLowerCase() === RELAYER.toLowerCase() && calls[0]!.data.startsWith(SIMULATE_AND_REVERT)) {
          const returnData = knobs.sarOk === null ? '0x' : encodeAbiParameters([{ type: 'bool' }, { type: 'bytes' }], [knobs.sarOk, '0x'])
          return [{ calls: [{ status: '0x0', returnData, gasUsed, logs: [] }] }]
        }
      }
      const last = calls.length - 1
      simulated()
      // A payout's recipient balance probe: read first and last from the Safe, around the batch.
      const probed = knobs.payoutGain !== null && last > 0 && calls[0]!.data.startsWith('0x70a08231') && calls[last]!.data === calls[0]!.data
      return [
        {
          calls: calls.map((c, i) => {
            if (knobs.sim === 'revert' && i === last) return { status: '0x0', returnData: '0x', gasUsed, logs: [], error: { message: 'GS026' } }
            if (probed && (i === 0 || i === last)) return { status: '0x1', returnData: toHex(i === 0 ? 0n : knobs.payoutGain!, { size: 32 }), gasUsed, logs: [] }
            // A collect of a position pays out USDC worth a fiftieth of its liquidity, whatever the decrease before it.
            const isCollect = c.data.startsWith(toFunctionSelector('collect((uint256,address,uint128,uint128))'))
            const tokenId = isCollect ? (decodeFunctionData({ abi: nonfungiblePositionManagerAbi, data: c.data }).args[0] as { tokenId: bigint }).tokenId : 0n
            const owed = (chain.positions.find((x) => x.tokenId === tokenId)?.liquidity ?? 0n) / 50n
            const data = isCollect ? encodeFunctionResult({ abi: nonfungiblePositionManagerAbi, functionName: 'collect', result: [owed, 0n] }) : TRUE
            return { status: '0x1', returnData: data, gasUsed, logs: [] }
          }),
        },
      ]
    },
    call: async ({ to, data }: { to: string; data: Hex }) => {
      if (to.toLowerCase() === address('Multicall3', baseRegistry).toLowerCase()) {
        if (knobs.stall) await knobs.stall
        const word = (v: bigint) => toHex(v, { size: 32 })
        return {
          data: answerAggregate3(data, (target, callData) => {
            // otto/mamoru#613: createSigner and the owner's execTransaction in one call.
            if (target.toLowerCase() === SIGNER_FACTORY.toLowerCase()) return '0x'
            if (target.toLowerCase() === SAFE.toLowerCase() && knobs.call === 'ok') {
              simulated()
              return TRUE
            }
            if (target.toLowerCase() === npm) {
              npmCalls.push(callData.slice(0, 10))
              if (knobs.npmDown) throw new Error('execution reverted')
              if (callData.startsWith('0x70a08231')) return word(BigInt(chain.positions.length))
              if (callData.startsWith(toFunctionSelector('tokenOfOwnerByIndex(address,uint256)'))) {
                const i = Number(BigInt(`0x${callData.slice(74)}`))
                const p = chain.positions[i]
                if (!p) throw new Error('index out of bounds')
                return word(p.tokenId)
              }
              const call = decodeFunctionData({ abi: nonfungiblePositionManagerAbi, data: callData })
              if (call.functionName === 'positions') return positionResult(call.args[0] as bigint)
              if (call.functionName === 'ownerOf') {
                if (!chain.positions.some((p) => p.tokenId === call.args[0])) throw new Error('execution reverted: ERC721: invalid token ID')
                return encodeFunctionResult({ abi: nonfungiblePositionManagerAbi, functionName: 'ownerOf', result: SAFE })
              }
              throw new Error('execution reverted')
            }
            if (callData.startsWith('0x3850c7bd')) return encodeFunctionResult({ abi: uniswapV3PoolAbi, functionName: 'slot0', result: [sqrtRatioAtTick(knobs.spotTick), knobs.spotTick, 0, 0, 0, 0, true] })
            if (callData.startsWith('0x70a08231')) {
              if (target.toLowerCase() === address('USDC', baseRegistry).toLowerCase()) return word(chain.usdc)
              const idle = Object.entries(knobs.idle).find(([t]) => address(t as never, baseRegistry).toLowerCase() === target.toLowerCase())
              return word(idle?.[1] ?? 0n)
            }
            if (callData.startsWith('0x4d2301cc')) return word(chain.safeEth)
            if (callData.startsWith(toFunctionSelector('getBlockNumber()'))) return word(100n)
            if (callData.startsWith(toFunctionSelector('isPermissionEnabled(bytes32,address)'))) return word(enabled(`0x${callData.slice(10, 74)}`) ? 1n : 0n)
            throw new Error('execution reverted')
          }),
        }
      }
      if (to.toLowerCase() === address('QuoterV2', baseRegistry).toLowerCase()) {
        knobs.quotes++
        const q = decodeFunctionData({ abi: quoterV2Abi, data }).args[0] as { tokenIn: string; tokenOut: string; fee: number; amountIn: bigint }
        const out = knobs.quote ? knobs.quote(q) : (q.amountIn * BigInt(1_000_000 - q.fee)) / 1_000_000n
        return { data: encodeFunctionResult({ abi: quoterV2Abi, functionName: 'quoteExactInputSingle', result: [out, 0n, 0, 0n] }) }
      }
      if (knobs.call === 'revert') throw Object.assign(new Error('execution reverted: GS026'), { code: 3, data: '0x08c379a0' })
      if (knobs.call === 'down') throw new Error('HTTP request failed. Status: 429')
      simulated()
      return { data: knobs.call === 'empty' ? '0x' : TRUE }
    },
  } as unknown as PublicClient
  const simulated = () => {
    const then = knobs.afterSim
    knobs.afterSim = null
    then?.()
  }
  /** #60's grant sweeps: a permission reads enabled while the operator's own record has it (grants or superseded). */
  const enabled = (id: unknown) => {
    if (knobs.grantsDown) throw new Error('HTTP request failed. Status: 429')
    return knobs.reenabled.has(String(id).toLowerCase()) || recorded(id)
  }
  /** What SmartSession lists: the recorded grants and the re-enabled ids, and any a test adds (`knobs.listed`). */
  const listed = (): Hex[] => {
    if (knobs.grantsDown || knobs.listDown) throw new Error('HTTP request failed. Status: 429')
    const ids = [...Object.values(state.accounts).flatMap((a) => [...a.grants.map((g) => g.permissionId), ...(a.superseded ?? [])]), ...[...knobs.reenabled].map((x) => x as Hex), ...knobs.listed]
    return [...new Set(ids.map((x) => x.toLowerCase() as Hex))]
  }
  const recorded = (id: unknown) => Object.values(state.accounts).some((a) => [...a.grants.map((g) => g.permissionId), ...(a.superseded ?? [])].some((x) => x.toLowerCase() === String(id).toLowerCase()))
  const relayer = {
    address: RELAYER,
    send: async (tx: { to: string; data?: Hex; value?: bigint }, onSent?: (h: Hex) => void, onSending?: (maxFeeWei: bigint, signed: { hash: Hex; nonce: number }) => void, onSigned?: (hash: Hex, nonce: number) => void) => {
      const nth = sent.length + 1
      const hash = toHex(nth, { size: 32 })
      onSending?.(0n, { hash, nonce: 4 + nth })
      onSigned?.(hash, 4 + nth)
      // Out only now: what one of the two throws stops it before it leaves.
      sent.push(tx)
      onSent?.(hash)
      if (tx.to.toLowerCase() === SIGNER_FACTORY.toLowerCase()) {
        // createSigner: the proxy of the key in the calldata gets code; the Safe's nonce does not move.
        const call = decodeFunctionData({ abi: signerFactoryAbi, data: tx.data! })
        if (call.functionName !== 'createSigner') throw new Error(`unexpected factory call ${call.functionName}`)
        if (knobs.createOk) knobs.code.set(passkeyOwner(call.args[0], call.args[1]).address.toLowerCase(), '0x01')
        return { hash, receipt: { transactionHash: hash, status: knobs.createOk ? 'success' : 'reverted', blockNumber: 101n, logs: [], gasUsed: 150_000n, effectiveGasPrice: knobs.gasPrice } as unknown as TransactionReceipt }
      }
      const isDeploy = tx.to.toLowerCase() === factory.to.toLowerCase()
      if (isDeploy) chain.deployed = true
      else if (tx.data && knobs.execOk) {
        chain.nonce++
        knobs.onExec?.()
      }
      const logs = isDeploy || !knobs.execOk ? [] : [{ address: SAFE, topics: [EXECUTION_SUCCESS], data: '0x' }]
      return { hash, receipt: { transactionHash: hash, status: 'success', blockNumber: 101n, logs, gasUsed: 200_000n, effectiveGasPrice: knobs.gasPrice } as unknown as TransactionReceipt }
    },
  } as unknown as Relayer
  const state = { accounts: {} as Record<string, AccountState> }
  const store = { state, save: () => void saves++ } as unknown as StateStore
  // otto/mamoru#445: this world's heights and receipts were written at Base's old 2 s blocks; it keeps that pace.
  const cfg = { chainId: 8453, registry: baseRegistry, blockTimeMs: 2_000, live: true, rpcUrl: '', bundlerUrl: '', policy: POLICIES['conservador-live-v2']!, reviewMs: 1, waitBlockMs: 1, maxWaitBlocks: 1, ...cfgExtra } satisfies OperatorConfig
  const op = new Operator(cfg, client, relayer, store)
  ;(op as unknown as { retryMs: number }).retryMs = 0
  /** otto/mamoru#613: the operator started again from the state file the first one wrote, over the same chain. */
  const restart = (extra: Partial<OperatorConfig> = {}) => {
    const dir = mkdtempSync(join(tmpdir(), 'mamoru-owner-world-'))
    const written = new StateStore(dir)
    Object.assign(written.state, state)
    written.save()
    const read = new StateStore(dir)
    const next = new Operator({ ...cfg, ...extra }, client, relayer, read)
    ;(next as unknown as { retryMs: number }).retryMs = 0
    return { op: next, state: read.state }
  }
  return { op, chain, sent, knobs, factory, state, npmCalls, saves: () => saves, restart, client, relayer }
}

function der(r: bigint, s: bigint): Uint8Array {
  const int = (v: bigint) => {
    let b = Buffer.from(v.toString(16).padStart(64, '0'), 'hex')
    while (b.length > 1 && b[0] === 0 && !(b[1]! & 0x80)) b = b.subarray(1)
    if (b[0]! & 0x80) b = Buffer.concat([Buffer.from([0]), b])
    return Buffer.concat([Buffer.from([0x02, b.length]), b])
  }
  const body = Buffer.concat([int(r), int(s)])
  return Buffer.concat([Buffer.from([0x30, body.length]), body])
}

export function sign(t: OwnerTxToSign, key = passkey): OwnerSignature {
  const a = key.assert(t.safeTxHash)
  return {
    prepareId: t.prepareId,
    authenticatorData: Buffer.from(a.authenticatorData.slice(2), 'hex').toString('base64url'),
    clientDataJSON: Buffer.from(a.clientDataJSON).toString('base64url'),
    signature: Buffer.from(der(a.r, a.s)).toString('base64url'),
  }
}

/** Runs `fn` with console.error captured. */
export async function quiet<T>(fn: () => Promise<T>): Promise<{ out: T; logged: string[] }> {
  const logged: string[] = []
  const error = console.error
  console.error = (...args: unknown[]) => void logged.push(args.map(String).join(' '))
  try {
    return { out: await fn(), logged }
  } finally {
    console.error = error
  }
}
