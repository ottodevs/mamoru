import { GuardReadsState } from './guard-reads-state.ts'
import { join } from 'node:path'
import { $ } from 'bun'
import { TransactionReceiptNotFoundError, createPublicClient, custom, getAddress, http, isAddress, type Hex, type PublicClient } from 'viem'
import { generatePrivateKey } from 'viem/accounts'
import { BASE_CHAIN_ID, chainOf, chainWritesOptIn, isChainId, type Address } from '@mamoru/domain'
import { address as registryAddress, baseRegistry, entry, isDeployed, messageTransmitterV2Abi, monadRegistry, registryFor, type Registry } from '@mamoru/registry'
import { LIVE_CAP_USDC } from '@mamoru/account/live'
import { assertPolicyChain, bridgeStuckAfterOf, conservadorLabV4, conservadorLabV5, conservadorLabV6, conservadorLabV7, conservadorLabV8, conservadorLabV9, conservadorLiveV4, conservadorLiveV5, conservadorLiveV6, conservadorLiveV7, conservadorLiveV8, conservadorLiveV9, liveWmonUsdcMonadV6, MONAD_LAB_POLICIES, oneAuthV4Deployment, POLICIES, withActionPolicy, withTestOverrides, V4_GAS_CAPS, V4_POOLS, V6_POOLS, V8_POOLS, V9_POOLS, type PolicyVersion } from '@mamoru/policy'
import { monadV6Deployed } from '@mamoru/account/remote'
import { teamSafesFromEnv, type TeamSafeIds } from '@mamoru/account/team-safe'
import { PAGE_NODES_READ_MS, pageNodesFor } from './page-nodes.ts'
import { TEAM_SAFE_READ_MS, TeamSafeReads, teamSafesDiffer, teamSafesLost } from './team-safe.ts'
import { RemotePeer } from './remote-peer.ts'
import { rpcBudget } from './budget.ts'
import { startLiveBundler } from './bundler.ts'
import { RpcMetrics, logErr, safeMetrics, type Component } from './metrics.ts'
import { countingHttp, scoped, scopedHttp } from './rpc-scope.ts'
import { FleetTick, fleetTickModeFromEnv } from './fleet-tick.ts'
import { livePool, writeRefusal } from './chain.ts'
import { writeRegistry } from './chain-writes.ts'
import { makeScrubber, Operator, type OperatorConfig } from './operator.ts'
import { readPoolDepth } from './remote-depth.ts'
import { recoveryTeller } from './recovery-state.ts'
import { WatchNodes, watchLine, watchNodes, watchProviders } from './recovery-watch-nodes.ts'
import { namesSetting, recoveryWitnesses, rpcOperators, witnessLine } from './recovery-witnesses.ts'
import { noncePeers, Relayer } from './relayer.ts'
import { BRIDGE_MONAD_CHAIN_ID, MonadBridge } from './bridge-monad.ts'
import { ReturnHome } from './return-home.ts'
import { CCTP_DOMAIN_MONAD, MESSAGE_TRANSMITTER_V2 } from './cctp.ts'
import { BridgeOut, ETHEREUM_CHAIN_ID, L1_BUNDLER_TIMEOUT_MS, L1_HANDLE_OPS_GAS, L1_USDC } from './bridge-out.ts'
import { L1Bundler, paymasterFromEnv } from './paymaster.ts'
import { QuotaBook } from './quota.ts'
import { historyCapFor } from './history-cap.ts'
import { fallbacksFromEnv, HYPERSYNC_LABEL, L1_PUBLIC_FALLBACKS, isLoopback, labelProviders, registrableDomain, sameUrlKey, MONAD_PUBLIC_FALLBACKS, proveChain, routersFromEnv, startRpcProxy, trustedFromEnv, urlsFromEnv, wrongChainCount, type RpcProxyOptions } from './rpc-proxy.ts'
import { hypersyncDead, hypersyncFromEnv, sharedLimiter } from './hypersync.ts'
import { chainTailFromEnv } from './chain-tail.ts'
import { startServer } from './server.ts'
import { readSnapshot, SnapshotLoop, snapshotIntervalMs, withBridges, withSavings, type Snapshot } from './snapshot.ts'
import { MULTICALL3, multicall3Of } from '@mamoru/rpc'
import { StateStore, loadOrCreateKey, stampVaultFeeFrom } from './state.ts'
import { EntryStore, withHoldValue } from './yield-entries.ts'
import { codeAt, coverSource, hypersyncTransfers, transfersTo, usdcBalanceAt, withCover, type CoverSource } from './flow-cover.ts'
import { withReceipts, type BlockTimeReader, type ReceiptReader, type ReceiptSource, type SafeBlockReader } from './yield-receipts.ts'
import { EngineSettingsSource, heldStrategies, type SettingsOverride } from './engine-settings.ts'
import { DecisionLog } from './decision-log.ts'
import { ReplayLog } from './replay-log.ts'
import { PrincipalScanLoop, scanStart, type PrincipalScan, type RawLog, type ScanDeps } from './principal-scan.ts'
import { LiveStateFollower, liveStateDirs, liveStateFileOf, SHADOW_FOLLOW_MS, SHADOW_REFUSAL, shadowBootRefusal, shadowStateRoot, shadowSwitches } from './shadow.ts'
import { PeerExposure, parsePeerOperators } from './exposure.ts'
import { decisionAsker } from './recovery-attempt.ts'

/** otto/mamoru#343: the Monad snapshot loop reads every 5 minutes (RPC budget, otto/mamoru#285); the worked reader tolerates gaps up to 25. */
const MONAD_SNAPSHOT_MS = 5 * 60_000

/**
 * Wraps a snapshot reader with #129's hold-value baseline, stored in its own file under `stateDir`, and the per-day
 * gas and collected fees of every account's engine ops (yield-receipts.ts), kept on their stored rows.
 */
function withYieldLedger(stateDir: string, read: () => Promise<Snapshot>, receipts: { source: ReceiptSource; readReceipt: ReceiptReader; blockTime: BlockTimeReader; safeBlock: SafeBlockReader }): () => Promise<Snapshot> {
  const entries = new EntryStore(stateDir)
  const tried = new Map<string, number>()
  return async () => withReceipts(withHoldValue(await read(), entries), receipts.source, receipts.readReceipt, receipts.blockTime, receipts.safeBlock, tried)
}

const SAFE_OWNERS_ABI = [{ type: 'function', name: 'getOwners', stateMutability: 'view', inputs: [], outputs: [{ type: 'address[]' }] }] as const

type ScanAccount = { accountKey: string; ctx: { address: Address }; principalScan?: PrincipalScan; deposits?: { block: string }[]; ops: { facts?: { block?: string } }[]; flowCover?: { fromBlock: string; verified?: true } }

/** otto/mamoru#519: what the snapshot puts on the wire: each account's principal scan, read only. */
function principalScanOf(store: { state: { accounts: Record<string, ScanAccount> } }): NonNullable<ReceiptSource['principalScan']> {
  return (k) => store.state.accounts[k]?.principalScan ?? null
}

/**
 * otto/mamoru#519: the principal scan's own loop (principal-scan.ts) on its own RPC path (`principal`, counted apart),
 * with its own per-run budget, held whenever the snapshot's RPC budget is over: it never runs inside the snapshot loop
 * and never draws on its receipts. eth_getLogs goes through the proxy (HyperSync first, then the RPC providers).
 */
function startPrincipalScan(store: { state: { accounts: Record<string, ScanAccount> }; save(): void }, client: PublicClient, registry: Registry, hold: () => boolean, senders: readonly Address[]): PrincipalScanLoop {
  const request = client.request as unknown as (args: { method: string; params: unknown[] }) => Promise<unknown>
  const deps: ScanDeps = {
    // Mamoru's own sending address on this chain: the relayer, which also sends the bundles (bundler.ts). Public.
    senders,
    tx: async (hash) => {
      const t = await client.getTransaction({ hash }).catch(() => null)
      return t ? { from: t.from, to: t.to, blockNumber: t.blockNumber! } : null
    },
    owners: async (safe, blockNumber) => (await client.readContract({ address: safe, abi: SAFE_OWNERS_ABI, functionName: 'getOwners', blockNumber })) as readonly Address[],
    logs: async (filter, from, to) => (await request({ method: 'eth_getLogs', params: [{ address: filter.address, topics: filter.topics, fromBlock: `0x${from.toString(16)}`, toBlock: `0x${to.toString(16)}` }] })) as RawLog[],
    finalized: async () => {
      const n = (await client.getBlock({ blockTag: 'finalized' })).number
      if (n === null) throw new Error('no finalized block')
      return n
    },
    receipt: async (hash) => {
      const r = await client.getTransactionReceipt({ hash }).catch((e: unknown) => {
        if (e instanceof TransactionReceiptNotFoundError) return null
        throw e
      })
      return r ? { logs: r.logs, blockNumber: r.blockNumber } : null
    },
    blockTime: async (blockNumber) => (await client.getBlock({ blockNumber })).timestamp,
  }
  const loop = new PrincipalScanLoop(
    {
      accounts: () => Object.values(store.state.accounts).map((a) => ({ accountKey: a.accountKey, safe: a.ctx.address, start: scanStart(a), scan: a.principalScan })),
      set: (k, sc) => {
        const a = store.state.accounts[k]
        if (a) a.principalScan = sc
      },
      save: () => store.save(),
    },
    deps,
    registry,
    hold,
  )
  loop.start()
  return loop
}

/**
 * otto/mamoru#129: starts or stops `loop` to match the `yield_ledger` ops flag, called after every settings pull
 * (boot.ts's onChange, plus once right after the first pull). A no-op, and silent, when `on` has not changed
 * since the last call: a steady flag must not restart the loop or spam the boot log on every settings poll.
 * Returns the value to pass back in as `wasOn` next time.
 */
export function syncYieldLedgerFlag(loop: Pick<SnapshotLoop, 'start' | 'stop'>, on: boolean, wasOn: boolean, log: (line: string) => void = console.log): boolean {
  if (on === wasOn) return wasOn
  if (on) loop.start()
  else loop.stop()
  log(`[flags] yield_ledger ${on ? 'on' : 'off'}`)
  return on
}

/** `conservadorLiveV4`/`conservadorLabV4`, keyed by their own `policyId` — never in `POLICIES` (policies.ts). */
const V4_POLICIES_BY_ID: Record<string, PolicyVersion> = { [conservadorLiveV4.policyId]: conservadorLiveV4, [conservadorLabV4.policyId]: conservadorLabV4 }
/** otto/mamoru#151: `conservadorLiveV5`/`conservadorLabV5`, the policy version for MamoruActionPolicyV2 — never in `POLICIES` either. */
const V5_POLICIES_BY_ID: Record<string, PolicyVersion> = { [conservadorLiveV5.policyId]: conservadorLiveV5, [conservadorLabV5.policyId]: conservadorLabV5 }
/** otto/mamoru#214: `conservadorLiveV6`/`conservadorLabV6` (Base + Monad growth, bridge-out behind MamoruPauseGate) — never in `POLICIES` either. */
const V6_POLICIES_BY_ID: Record<string, PolicyVersion> = { [conservadorLiveV6.policyId]: conservadorLiveV6, [conservadorLabV6.policyId]: conservadorLabV6 }
/** otto/mamoru#210: `conservadorLiveV7`/`conservadorLabV7` (v6 with Stable in ERC-4626 vaults, on v6's contracts) — never in `POLICIES` either. */
const V7_POLICIES_BY_ID: Record<string, PolicyVersion> = { [conservadorLiveV7.policyId]: conservadorLiveV7, [conservadorLabV7.policyId]: conservadorLabV7 }
/** otto/mamoru#428: `conservadorLiveV8`/`conservadorLabV8` (v7 without Monad, on v6's contracts) — never in `POLICIES` either. */
const V8_POLICIES_BY_ID: Record<string, PolicyVersion> = { [conservadorLiveV8.policyId]: conservadorLiveV8, [conservadorLabV8.policyId]: conservadorLabV8 }
/** otto/mamoru#618: `conservadorLiveV9`/`conservadorLabV9` (`70 / 30`: cbBTC held beside the vault, on v6's contracts) — never in `POLICIES` either. */
const V9_POLICIES_BY_ID: Record<string, PolicyVersion> = { [conservadorLiveV9.policyId]: conservadorLiveV9, [conservadorLabV9.policyId]: conservadorLabV9 }

/**
 * Spec 007 (otto/mamoru#151) T7: a v2/v3 `policyId` (the only kind any live account names today) resolves exactly
 * as it always has, straight from `POLICIES` — this function changes nothing for them. A v4 `policyId` resolves
 * only with both an explicit opt-in, `MAMORU_ONCHAIN_POLICY_V4=1` (read here, not from the D1 ops-flags table:
 * this runs before `EngineSettingsSource` exists, at the one point `bootOperator` picks the process-wide policy —
 * see `OPS_FLAGS.onchain_action_policy_v4`'s own doc for the D1-backed flag this mirrors for anything that CAN
 * wait for the settings pull), and a deployed `MamoruActionPolicy` address, `MAMORU_ACTION_POLICY_ADDRESS` — never
 * hardcoded, read here and nowhere else. `budgetsByPool` is deliberately left unset (`withActionPolicy` without
 * `opts.caps`): that budget is sized per account from its own deposit (`computeCaps`), which a per-process,
 * boot-time policy object cannot carry for every account at once — T7's operator activation wires it in per
 * account when it builds each account's engine config, not here. Until then precheck's budget mirror is a no-op
 * (fail safe, same as any pool `actionPolicy.budgetsByPool` does not list) and the deployed contract's own
 * `checkAction` is still the real enforcement. Off, or the address unset: an unrecognized policyId throws exactly
 * the same `unknown policy` error it always has — nothing changes for any account while the flag is off.
 */
export function resolveNamedPolicy(policyId: string, env: Record<string, string | undefined>, opts: { chainWrites?: boolean; registry?: Registry } = {}): PolicyVersion | undefined {
  const named = POLICIES[policyId] ?? MONAD_LAB_POLICIES[policyId]
  if (named) return named
  // otto/mamoru#251: the policy of the accounts' own Safes on Monad, wired to the contracts the Monad registry pins
  // (MamoruActionPolicyV3, MamoruGasPolicy); only for an operator opted into writing to Monad (otto/mamoru#61).
  if (policyId === liveWmonUsdcMonadV6.policyId) return opts.chainWrites ? monadV6Deployed(opts.registry?.chainId === monadRegistry.chainId ? opts.registry : monadRegistry) : undefined
  if (env.MAMORU_ONCHAIN_POLICY_V4 !== '1') return undefined
  const v5 = V5_POLICIES_BY_ID[policyId]
  if (v5) return env.MAMORU_ACTION_POLICY_V2_ADDRESS ? deployedV5(v5, env) : undefined
  // otto/mamoru#251: v6 needs MamoruActionPolicyV3 and its MamoruPauseGate pinned in the registry; without them it is not
  // offered. Boot refuses it as the default (assertBootPolicies).
  const v6 = V6_POLICIES_BY_ID[policyId]
  const reg = opts.registry?.chainId === BASE_CHAIN_ID ? opts.registry : baseRegistry
  if (v6) return v6Deployable(env, reg) ? deployedV6(v6, env, reg) : undefined
  // otto/mamoru#210: v7 runs on exactly v6's contracts; without them it is not offered either.
  const v7 = V7_POLICIES_BY_ID[policyId]
  if (v7) return v6Deployable(env, reg) ? deployedV7(v7, env, reg) : undefined
  // otto/mamoru#428: v8 runs on the same contracts as v7.
  const v8 = V8_POLICIES_BY_ID[policyId]
  if (v8) return v6Deployable(env, reg) ? deployedV8(v8, env, reg) : undefined
  // otto/mamoru#618: v9 too.
  const v9 = V9_POLICIES_BY_ID[policyId]
  if (v9) return v6Deployable(env, reg) ? deployedV9(v9, env, reg) : undefined
  const v4 = V4_POLICIES_BY_ID[policyId]
  if (!v4) return undefined
  return deployedV4(v4, env)
}

/**
 * Spec 007 T7 (GPT-6 review of #97, P1 2/3): the v4 policy wired to BOTH deployed contracts, MamoruActionPolicy
 * (`MAMORU_ACTION_POLICY_ADDRESS`) and MamoruGasPolicy (`MAMORU_GAS_POLICY_ADDRESS`, with V4_GAS_CAPS). These two
 * addresses are what every v4 grant's guard (`toSmartSession`) binds to. Either one missing or malformed: throws.
 */
function deployedV4(v4: PolicyVersion, env: Record<string, string | undefined>): PolicyVersion {
  const deployed = env.MAMORU_ACTION_POLICY_ADDRESS
  if (!deployed) throw new Error('MAMORU_ONCHAIN_POLICY_V4=1 but MAMORU_ACTION_POLICY_ADDRESS is not set')
  const gas = env.MAMORU_GAS_POLICY_ADDRESS
  if (!gas) throw new Error('MAMORU_ONCHAIN_POLICY_V4=1 but MAMORU_GAS_POLICY_ADDRESS is not set')
  for (const [name, a] of [['MAMORU_ACTION_POLICY_ADDRESS', deployed], ['MAMORU_GAS_POLICY_ADDRESS', gas]] as const) {
    if (!isAddress(a, { strict: false }) || /^0x0{40}$/i.test(a)) throw new Error(`${name} is not a contract address`)
  }
  if (deployed.toLowerCase() === gas.toLowerCase()) throw new Error('MAMORU_ACTION_POLICY_ADDRESS and MAMORU_GAS_POLICY_ADDRESS are the same')
  return withActionPolicy(v4, getAddress(deployed), Object.values(V4_POOLS), { gasPolicy: { address: getAddress(gas), caps: V4_GAS_CAPS } })
}

/**
 * otto/mamoru#151: the v5 policy wired to MamoruActionPolicyV2 (`MAMORU_ACTION_POLICY_V2_ADDRESS`, a new address, not
 * the V1 one) and the same MamoruGasPolicy (`MAMORU_GAS_POLICY_ADDRESS`), marked `contractVersion: 2` (the engine reads
 * the guardian pause). Needs the same opt-in as v4. Malformed, zero, or equal to the V1 or the gas policy address:
 * throws, so a V1 address can never stand in for V2 (V1 refuses increase and the deadline: the engine would stall).
 */
function deployedV5(v5: PolicyVersion, env: Record<string, string | undefined>): PolicyVersion {
  const v2 = env.MAMORU_ACTION_POLICY_V2_ADDRESS
  if (!v2) throw new Error('MAMORU_ACTION_POLICY_V2_ADDRESS is not set')
  const gas = env.MAMORU_GAS_POLICY_ADDRESS
  if (!gas) throw new Error('MAMORU_ACTION_POLICY_V2_ADDRESS is set but MAMORU_GAS_POLICY_ADDRESS is not')
  for (const [name, a] of [['MAMORU_ACTION_POLICY_V2_ADDRESS', v2], ['MAMORU_GAS_POLICY_ADDRESS', gas]] as const) {
    if (!isAddress(a, { strict: false }) || /^0x0{40}$/i.test(a)) throw new Error(`${name} is not a contract address`)
  }
  if (v2.toLowerCase() === gas.toLowerCase()) throw new Error('MAMORU_ACTION_POLICY_V2_ADDRESS and MAMORU_GAS_POLICY_ADDRESS are the same')
  if (env.MAMORU_ACTION_POLICY_ADDRESS && v2.toLowerCase() === env.MAMORU_ACTION_POLICY_ADDRESS.toLowerCase()) throw new Error('MAMORU_ACTION_POLICY_V2_ADDRESS is the V1 address (MAMORU_ACTION_POLICY_ADDRESS)')
  return withActionPolicy(v5, getAddress(v2), Object.values(V4_POOLS), { gasPolicy: { address: getAddress(gas), caps: V4_GAS_CAPS }, contractVersion: 2 })
}

/** otto/mamoru#251: v6's contracts are pinned in the Base registry and its gas policy is set (the same MamoruGasPolicy as v4/v5). */
function v6Deployable(env: Record<string, string | undefined>, registry: Registry = baseRegistry): boolean {
  return !!env.MAMORU_GAS_POLICY_ADDRESS && isDeployed('MamoruActionPolicyV3', registry) && isDeployed('MamoruPauseGate', registry)
}

/**
 * otto/mamoru#251: the v6 policy wired to MamoruActionPolicyV3 (the only action policy of its Uniswap grants, one
 * manage-any per pool, so one approval is one owner transaction), MamoruPauseGate bound to V3 (bridge-out stops while the
 * guardian has the account paused there; boot checks the binding on chain, `assertV6Gate`), both from the Base registry,
 * and MamoruGasPolicy (`MAMORU_GAS_POLICY_ADDRESS`). Unset, malformed or one address standing for another: throws.
 */
function deployedV6(v6: PolicyVersion, env: Record<string, string | undefined>, registry: Registry = baseRegistry): PolicyVersion {
  const gas = env.MAMORU_GAS_POLICY_ADDRESS
  if (!gas || !isAddress(gas, { strict: false }) || /^0x0{40}$/i.test(gas)) throw new Error('MAMORU_GAS_POLICY_ADDRESS is not a contract address')
  const v3 = registryAddress('MamoruActionPolicyV3', registry)
  const gate = registryAddress('MamoruPauseGate', registry)
  if (new Set([v3, gate, gas].map((a) => a.toLowerCase())).size !== 3) throw new Error('MamoruActionPolicyV3, MamoruPauseGate and MAMORU_GAS_POLICY_ADDRESS must be three contracts')
  return withActionPolicy(v6, v3, [V6_POOLS.stables, V6_POOLS.balance, V4_POOLS.btc], { gasPolicy: { address: getAddress(gas), caps: V4_GAS_CAPS }, contractVersion: 3, pauseGate: gate })
}

/**
 * otto/mamoru#210: the v7 policy on v6's contracts: MamoruActionPolicyV3 (its Uniswap grants and, new, the vault-family
 * grants of the Stable bucket: V3's own vault allowlist, gtUSDCp and waBasUSDC on Base), MamoruPauseGate bound to V3 for
 * v6's bridge-out, and MamoruGasPolicy. The same checks as deployedV6; v6 itself is not touched.
 */
function deployedV7(v7: PolicyVersion, env: Record<string, string | undefined>, registry: Registry = baseRegistry): PolicyVersion {
  const v6 = deployedV6(conservadorLiveV6, env, registry)
  return withActionPolicy(v7, v6.actionPolicy!.address, [V4_POOLS.stables, V6_POOLS.balance, V4_POOLS.btc], { gasPolicy: v6.actionPolicy!.gasPolicy!, contractVersion: 3, pauseGate: v6.actionPolicy!.pauseGate! })
}

/**
 * otto/mamoru#428: the v8 policy on v6's contracts: MamoruActionPolicyV3 (its Uniswap and vault grants) and
 * MamoruGasPolicy. No MamoruPauseGate: v8 has no bridge-out, the gate's only user. The same checks as deployedV6.
 */
function deployedV8(v8: PolicyVersion, env: Record<string, string | undefined>, registry: Registry = baseRegistry): PolicyVersion {
  const v6 = deployedV6(conservadorLiveV6, env, registry)
  return withActionPolicy(v8, v6.actionPolicy!.address, [V8_POOLS.stables, V8_POOLS.balance, V8_POOLS.btc], { gasPolicy: v6.actionPolicy!.gasPolicy!, contractVersion: 3 })
}

/** otto/mamoru#618 (spec 020 HB-01): the v9 policy on the contracts v8 runs on, with the same checks. */
function deployedV9(v9: PolicyVersion, env: Record<string, string | undefined>, registry: Registry = baseRegistry): PolicyVersion {
  const v6 = deployedV6(conservadorLiveV6, env, registry)
  return withActionPolicy(v9, v6.actionPolicy!.address, [V9_POOLS.stables, V9_POOLS.balance, V9_POOLS.btc], { gasPolicy: v6.actionPolicy!.gasPolicy!, contractVersion: 3 })
}

/** otto/mamoru#251: the v6 pause gate reads MamoruActionPolicyV3's pause, on chain: a gate bound to another policy is refused. */
export async function assertV6Gate(client: PublicClient, v6: PolicyVersion): Promise<void> {
  const ap = v6.actionPolicy
  if (!ap?.pauseGate) throw new Error(`${v6.policyId} has no MamoruPauseGate`)
  const bound = await client.readContract({ address: ap.pauseGate, abi: [{ type: 'function', name: 'ACTION_POLICY', stateMutability: 'view', inputs: [], outputs: [{ type: 'address' }] }], functionName: 'ACTION_POLICY' })
  if ((bound as string).toLowerCase() !== ap.address.toLowerCase()) throw new Error(`MamoruPauseGate ${ap.pauseGate} reads ${bound}, not MamoruActionPolicyV3 ${ap.address}: v6 is not offered`)
}

/**
 * otto/mamoru#151: the v5 policy (MamoruActionPolicyV2) the renew row may move this operator's v2/v3/v4 accounts to,
 * or undefined when the v4 opt-in is off or `MAMORU_ACTION_POLICY_V2_ADDRESS` is unset (V2 undeployed: nothing of v5
 * exists). Whether an account is offered the move is the D1 flag `onchain_action_policy_v5`, read on every view.
 */
export function resolveV5Policy(chain: PolicyVersion['chain'], env: Record<string, string | undefined>): PolicyVersion | undefined {
  // otto/mamoru#214: a Monad operator has no Base policy to migrate accounts to.
  if (chain === 'monad') return undefined
  if (env.MAMORU_ONCHAIN_POLICY_V4 !== '1' || !env.MAMORU_ACTION_POLICY_V2_ADDRESS) return undefined
  return deployedV5(chain === conservadorLiveV5.chain ? conservadorLiveV5 : conservadorLabV5, env)
}

/**
 * otto/mamoru#214: the v6 policy the renew row may move this operator's v2-v5 accounts to, or undefined when the v4
 * opt-in is off or `MAMORU_ACTION_POLICY_V2_ADDRESS` / `MAMORU_PAUSE_GATE_ADDRESS` is unset (fail closed: v6 is not
 * offered). Whether an account is offered the move is the D1 flag `multichain_v6`, read on every view.
 */
export function resolveV6Policy(chain: PolicyVersion['chain'], env: Record<string, string | undefined>, registry: Registry = baseRegistry): PolicyVersion | undefined {
  if (chain === 'monad') return undefined
  if (env.MAMORU_ONCHAIN_POLICY_V4 !== '1' || !v6Deployable(env, registry)) return undefined
  return deployedV6(chain === conservadorLiveV6.chain ? conservadorLiveV6 : conservadorLabV6, env, registry)
}

/**
 * otto/mamoru#210: the v7 policy the renew row may move this operator's v2-v6 accounts to, on the same conditions as v6
 * (the v4 opt-in, MamoruActionPolicyV3 and MamoruPauseGate pinned, the gas policy set), or undefined. Whether an account
 * is offered the move is the D1 flag `vaults_v7`, scoped per account and read on every view.
 */
export function resolveV7Policy(chain: PolicyVersion['chain'], env: Record<string, string | undefined>, registry: Registry = baseRegistry): PolicyVersion | undefined {
  if (chain === 'monad') return undefined
  if (env.MAMORU_ONCHAIN_POLICY_V4 !== '1' || !v6Deployable(env, registry)) return undefined
  return deployedV7(chain === conservadorLiveV7.chain ? conservadorLiveV7 : conservadorLabV7, env, registry)
}

/**
 * otto/mamoru#428: the v8 policy a Start activates and the renew row may move this operator's v6/v7 accounts to, on the
 * same conditions as v7, or undefined. Whether an account is offered it is the D1 flag `base_v8`, scoped per account.
 */
export function resolveV8Policy(chain: PolicyVersion['chain'], env: Record<string, string | undefined>, registry: Registry = baseRegistry): PolicyVersion | undefined {
  if (chain === 'monad') return undefined
  if (env.MAMORU_ONCHAIN_POLICY_V4 !== '1' || !v6Deployable(env, registry)) return undefined
  return deployedV8(chain === conservadorLiveV8.chain ? conservadorLiveV8 : conservadorLabV8, env, registry)
}

/**
 * otto/mamoru#618: the v9 policy an owner's choice of `70 / 30` puts an account on, on the same conditions as v8, or
 * undefined. Never a default nor a renewal's own move: only the choice reaches it.
 */
export function resolveV9Policy(chain: PolicyVersion['chain'], env: Record<string, string | undefined>, registry: Registry = baseRegistry): PolicyVersion | undefined {
  if (chain === 'monad') return undefined
  if (env.MAMORU_ONCHAIN_POLICY_V4 !== '1' || !v6Deployable(env, registry)) return undefined
  // The Worker rebuilds what the owner signs with the registry's gas policy: with any other one it is not offered.
  if (!isDeployed('MamoruGasPolicy', registry) || env.MAMORU_GAS_POLICY_ADDRESS!.toLowerCase() !== registryAddress('MamoruGasPolicy', registry).toLowerCase()) return undefined
  return deployedV9(chain === conservadorLiveV9.chain ? conservadorLiveV9 : conservadorLabV9, env, registry)
}

/**
 * Spec 007 T7 (d): the v4 policy the renew row may move this operator's v2/v3 accounts to (same chain as the
 * operator's own policy), or undefined when the opt-in is off. Read at boot like `resolveNamedPolicy`; whether an
 * account is offered the move is the D1 flag `onchain_action_policy_v4`, read on every view.
 */
export function resolveV4Policy(chain: PolicyVersion['chain'], env: Record<string, string | undefined>): PolicyVersion | undefined {
  if (chain === 'monad') return undefined
  if (env.MAMORU_ONCHAIN_POLICY_V4 !== '1') return undefined
  return deployedV4(chain === conservadorLiveV4.chain ? conservadorLiveV4 : conservadorLabV4, env)
}

/** Accounts whose stored policy is a v4 one, when this operator was started without the v4 opt-in or its addresses. */
export function assertV4Resolvable(accounts: readonly { accountKey: string; policyId?: string }[], env: Record<string, string | undefined>): void {
  // otto/mamoru#618: v9 accounts need v6's contracts too.
  const v9Ids = new Set([conservadorLiveV9.policyId, conservadorLabV9.policyId])
  const onV9 = accounts.filter((a) => a.policyId && v9Ids.has(a.policyId))
  if (onV9.length) {
    let v9: PolicyVersion | undefined
    try {
      v9 = resolveV9Policy(conservadorLiveV9.chain, env) ?? resolveV9Policy(conservadorLabV9.chain, env)
    } catch {
      v9 = undefined
    }
    if (!v9) throw new Error(`${onV9.length} account(s) run conservador-live-v9 (${onV9.map((a) => a.accountKey.slice(0, 8)).join(', ')}): start with MAMORU_ONCHAIN_POLICY_V4=1 and MAMORU_GAS_POLICY_ADDRESS set, MamoruActionPolicyV3 and MamoruPauseGate pinned in the registry`)
  }
  // otto/mamoru#428: v8 accounts need v6's contracts too.
  const v8Ids = new Set([conservadorLiveV8.policyId, conservadorLabV8.policyId])
  const onV8 = accounts.filter((a) => a.policyId && v8Ids.has(a.policyId))
  if (onV8.length) {
    let v8: PolicyVersion | undefined
    try {
      v8 = resolveV8Policy(conservadorLiveV8.chain, env) ?? resolveV8Policy(conservadorLabV8.chain, env)
    } catch {
      v8 = undefined
    }
    if (!v8) throw new Error(`${onV8.length} account(s) run conservador-live-v8 (${onV8.map((a) => a.accountKey.slice(0, 8)).join(', ')}): start with MAMORU_ONCHAIN_POLICY_V4=1 and MAMORU_GAS_POLICY_ADDRESS set, MamoruActionPolicyV3 and MamoruPauseGate pinned in the registry`)
  }
  // otto/mamoru#210: v7 accounts need v6's contracts too.
  const v7Ids = new Set([conservadorLiveV7.policyId, conservadorLabV7.policyId])
  const onV7 = accounts.filter((a) => a.policyId && v7Ids.has(a.policyId))
  if (onV7.length) {
    let v7: PolicyVersion | undefined
    try {
      v7 = resolveV7Policy(conservadorLiveV7.chain, env) ?? resolveV7Policy(conservadorLabV7.chain, env)
    } catch {
      v7 = undefined
    }
    if (!v7) throw new Error(`${onV7.length} account(s) run conservador-live-v7 (${onV7.map((a) => a.accountKey.slice(0, 8)).join(', ')}): start with MAMORU_ONCHAIN_POLICY_V4=1 and MAMORU_GAS_POLICY_ADDRESS set, MamoruActionPolicyV3 and MamoruPauseGate pinned in the registry`)
  }
  const v6Ids = new Set([conservadorLiveV6.policyId, conservadorLabV6.policyId])
  const onV6 = accounts.filter((a) => a.policyId && v6Ids.has(a.policyId))
  if (onV6.length) {
    let v6: PolicyVersion | undefined
    try {
      v6 = resolveV6Policy(conservadorLiveV6.chain, env) ?? resolveV6Policy(conservadorLabV6.chain, env)
    } catch {
      v6 = undefined
    }
    if (!v6) throw new Error(`${onV6.length} account(s) run conservador-live-v6 (${onV6.map((a) => a.accountKey.slice(0, 8)).join(', ')}): start with MAMORU_ONCHAIN_POLICY_V4=1 and MAMORU_GAS_POLICY_ADDRESS set, MamoruActionPolicyV3 and MamoruPauseGate pinned in the registry`)
  }
  const v5Ids = new Set([conservadorLiveV5.policyId, conservadorLabV5.policyId])
  const onV5 = accounts.filter((a) => a.policyId && v5Ids.has(a.policyId))
  if (onV5.length) {
    let v5: PolicyVersion | undefined
    try {
      v5 = resolveV5Policy(conservadorLiveV5.chain, env) ?? resolveV5Policy(conservadorLabV5.chain, env)
    } catch {
      v5 = undefined
    }
    if (!v5) throw new Error(`${onV5.length} account(s) run MamoruActionPolicyV2 (${onV5.map((a) => a.accountKey.slice(0, 8)).join(', ')}): start with MAMORU_ONCHAIN_POLICY_V4=1, MAMORU_ACTION_POLICY_V2_ADDRESS and MAMORU_GAS_POLICY_ADDRESS set`)
  }
  const v4Ids = new Set([conservadorLiveV4.policyId, conservadorLabV4.policyId])
  const onV4 = accounts.filter((a) => a.policyId && v4Ids.has(a.policyId))
  if (!onV4.length) return
  let resolved: PolicyVersion | undefined
  try {
    resolved = resolveV4Policy(conservadorLiveV4.chain, env) ?? resolveV4Policy(conservadorLabV4.chain, env)
  } catch {
    resolved = undefined
  }
  if (!resolved) {
    throw new Error(`${onV4.length} account(s) run the on-chain action policy (${onV4.map((a) => a.accountKey.slice(0, 8)).join(', ')}): start with MAMORU_ONCHAIN_POLICY_V4=1, MAMORU_ACTION_POLICY_ADDRESS and MAMORU_GAS_POLICY_ADDRESS set`)
  }
}

/**
 * The operator's commit, read once at boot. MAMORU_GIT_SHA when set: the standby VPS runs a code archive, not a git
 * checkout (otto/mamoru#249). Otherwise `git rev-parse --short HEAD` at the operator's cwd; 'unknown' when neither.
 */
export async function gitShaOnce(cwd: string, fromEnv = process.env.MAMORU_GIT_SHA): Promise<string> {
  if (fromEnv && /^[0-9a-f]{7,40}$/.test(fromEnv)) return fromEnv.slice(0, 8)
  try {
    return (await $`git rev-parse --short HEAD`.cwd(cwd).quiet().text()).trim() || 'unknown'
  } catch {
    return 'unknown'
  }
}

export type BootOptions = {
  rpcUrl: string
  /**
   * otto/mamoru#449: the HTTP server's idle timeout in seconds (default 120). The e2e scripts pass 0 (none): a prepare on
   * a fork of a public node reads every new slot through a rate-limited upstream and can run for minutes.
   */
  httpIdleTimeoutSec?: number
  /** Ethereum Mainnet RPC for bridge-out (#133). Unset: bridge-out off. */
  l1RpcUrl?: string
  /**
   * otto/mamoru#215: Monad mainnet RPC (MAMORU_MONAD_RPC_URL) for the bridge leg of v6 accounts, on the Base operator
   * only: their sleeves' value and readiness on Monad, and the CCTP mints there. Unset: no remote value, no bridge.
   */
  monadRpcUrl?: string
  /** #180: ERC-20 paymaster on Ethereum (keyed URL, never logged) and its kind (pimlico | candide; else from the host). Set: moves are userOps paid in USDC, bundled by the operator itself. */
  l1PaymasterUrl?: string
  l1Paymaster?: string
  secret: string
  stateDir: string
  hostname?: string
  port?: number
  policyId?: string
  reviewMs?: number
  waitBlockMs?: number
  maxWaitBlocks?: number
  /** MAMORU_BLOCK_TIME_MS (otto/mamoru#445): a lab fork's block time (anvil --block-time); absent: the chain's reference. */
  blockTimeMs?: number
  /** MAMORU_CAP_USDC, whole USDC (otto/mamoru#127); absent: LIVE_CAP_USDC. */
  capUsdc?: string
  /** MAMORU_DEPTH = `impactBps,shareBps[,stablesImpactBps]` (otto/mamoru#127); absent: depth sizing off. */
  depth?: string
  /** MAMORU_SETTINGS_URL (spec 006, otto/mamoru#147): the app Worker that serves the engine settings. Unset: no pull, code defaults and the env knobs above. */
  settingsUrl?: string
  /** MAMORU_RPC_TRUSTED (otto/mamoru#140 part2 #5), see parseTrustedRpc. */
  trustedRpc?: string
  /** MAMORU_PEER_OPERATORS (otto/mamoru#212), see parsePeerOperators. Unset: the cap counts this chain only. */
  peerOperators?: string
  /** MAMORU_OPERATOR_SHADOW=1 (otto/mamoru#523, shadow.ts): decide only, send nothing, on a copy of the live state. */
  shadow?: boolean
}

/**
 * otto/mamoru#523: the release runner starts a sha as a shadow only when its boot.ts carries this line (with shadow.ts),
 * so a build from before every check below is never handed the live state. Change it when a later build must be required.
 */
export const SHADOW_BOOT_MARKER = 'otto/mamoru#523 shadow boot v3'

/** otto/mamoru#523: a shadow's peer requests (all POSTs that ask another operator to act) never leave. */
const shadowFetch = (): Promise<Response> => Promise.reject(new Error(SHADOW_REFUSAL))

/**
 * Spec 006: with settings pulled from D1, MAMORU_DEPTH and MAMORU_CAP_USDC become an emergency override. They win for
 * the knobs they name, the boot log says so, and /metrics reports it, so they cannot be left on unseen.
 */
export function settingsOverride(c: Pick<OperatorConfig, 'capUsdc' | 'depth'>, o: Pick<BootOptions, 'capUsdc' | 'depth'>): SettingsOverride {
  const out: SettingsOverride = {}
  if (o.capUsdc) out.capUsdc = Number((c.capUsdc ?? 0n) / 1_000_000n)
  // MAMORU_DEPTH=off forces depth sizing off over D1.
  if (o.depth === 'off') out.depth = null
  else if (o.depth && c.depth) {
    const stables = c.depth.maxImpactBpsByPool?.['pool:USDC/USDT/100']
    out.depth = { impactBps: c.depth.maxImpactBps, shareBps: c.depth.maxShareBps, ...(stables === undefined ? {} : { stablesImpactBps: stables }) }
  }
  return out
}

/**
 * otto/mamoru#140 (part2 #5): MAMORU_RPC_TRUSTED, comma-separated RPC URLs of independent providers. Each must be
 * https (http only for a loopback host). They are asked directly, not through the loopback proxy, and only to prove an
 * owner signature the off-chain check refused; the label in logs is the provider domain (`alchemy.com#2`), never the
 * URL or a subdomain (either may carry a key). otto/mamoru#601: several keys of one provider (two accounts, or one
 * account on two subdomains) are extra capacity and are allowed when their URLs differ, but they are ONE source:
 * independence is counted by registrable provider domain, the same one the proxy's labels and witnesses use, and needs
 * at least two of them. A URL is compared lower-cased, without a fragment or a trailing slash, with its query sorted, so
 * one key spelled two ways is refused as a duplicate (user info included: two basic-auth keys on one host differ).
 * `#n` is the running proxy's own (`proxy.labelOf`, in any spelling of the URL), so `domain#n` names one endpoint in
 * the proxy's counters, quota and budgets and here. A URL that is also in MAMORU_RPC_ROUTERS is refused: a router is
 * never trusted. Unset: none.
 */
export function parseTrustedRpc(v: string | undefined, proxy?: { labelOf: (url: string) => string; routers?: readonly string[] }): { label: string; url: string }[] {
  if (v === undefined || v.trim() === '') return []
  const parsed: { url: string; norm: string }[] = []
  for (const raw of v.split(',').map((x) => x.trim()).filter(Boolean)) {
    let u: URL
    try {
      u = new URL(raw)
    } catch {
      throw new Error('MAMORU_RPC_TRUSTED: an entry is not a URL')
    }
    const loopback = u.hostname === '127.0.0.1' || u.hostname === 'localhost'
    if (u.protocol !== 'https:' && !(u.protocol === 'http:' && loopback)) throw new Error(`MAMORU_RPC_TRUSTED: ${registrableDomain(u.hostname)} is not https`)
    const norm = sameUrlKey(raw)
    if (parsed.some((o) => o.norm === norm)) throw new Error(`MAMORU_RPC_TRUSTED: the same URL for ${registrableDomain(u.hostname)} is listed twice`)
    parsed.push({ url: raw, norm })
  }
  if (new Set(parsed.map((p) => registrableDomain(new URL(p.url).hostname))).size < 2) throw new Error('MAMORU_RPC_TRUSTED needs at least two providers on distinct provider domains')
  const routerKeys = new Set((proxy?.routers ?? []).map(sameUrlKey))
  if (parsed.some((p) => routerKeys.has(sameUrlKey(p.url)))) throw new Error('MAMORU_RPC_TRUSTED names a MAMORU_RPC_ROUTERS URL: a router is never trusted')
  const labels = labelProviders(parsed.map((p) => p.url))
  return parsed.map((p) => ({ label: proxy ? proxy.labelOf(p.url) : labels.get(p.url)!, url: p.url }))
}

/**
 * otto/mamoru#601: MAMORU_RECOVERY_WATCH_MS, how often the read-only recovery watch (otto/mamoru#512) reads every served
 * Safe: a whole number of milliseconds from 60 s to 1 h. Unset or empty: 5 min. Anything else is refused at boot.
 */
export const DEFAULT_RECOVERY_WATCH_MS = 5 * 60_000
export function parseRecoveryWatchMs(v: string | undefined): number {
  if (v === undefined || v.trim() === '') return DEFAULT_RECOVERY_WATCH_MS
  const t = v.trim()
  const n = Number(t)
  if (!/^[0-9]+$/.test(t) || !Number.isSafeInteger(n) || n < 60_000 || n > 3_600_000) throw new Error(`MAMORU_RECOVERY_WATCH_MS must be a whole number of milliseconds from 60000 to 3600000: ${v}`)
  return n
}

/**
 * otto/mamoru#607: MAMORU_PRINCIPAL_SCAN, whether the principal scan (otto/mamoru#519) reads the chain: `off` (the default)
 * or `on`. Its only reader, the vs-mix benchmark, is hidden (MIX_LISTED = false in the app), and the scan cost up to 480
 * log reads an hour per chain. Off keeps every stored scan and still serves it read-only on the snapshot; it only stops
 * new reads. Anything else is refused at boot.
 */
export function parsePrincipalScan(v: string | undefined): 'off' | 'on' {
  if (v === undefined || v.trim() === '') return 'off'
  const t = v.trim()
  if (t !== 'off' && t !== 'on') throw new Error(`MAMORU_PRINCIPAL_SCAN must be off or on: ${v}`)
  return t
}

/** Whole USDC from the env, as base units; refuses anything that is not a positive whole number up to 1e9. */
export function parseCapUsdc(v: string | undefined): bigint | undefined {
  if (v === undefined || v === '') return undefined
  if (!/^[1-9][0-9]{0,8}$/.test(v)) throw new Error(`MAMORU_CAP_USDC must be a whole number of USDC, 1 to 999999999: ${v}`)
  return BigInt(v) * 1_000_000n
}

/** `impactBps,shareBps[,stablesImpactBps]`, integers: impact 1 to 500 bps, share 1 to 5000 bps. */
export function parseDepth(v: string | undefined): OperatorConfig['depth'] {
  if (v === undefined || v === '') return undefined
  const parts = v.split(',').map((x) => x.trim())
  if (parts.length < 2 || parts.length > 3 || !parts.every((x) => /^[0-9]+$/.test(x))) throw new Error(`MAMORU_DEPTH must be impactBps,shareBps[,stablesImpactBps]: ${v}`)
  const [impact, share, stables] = parts.map(Number) as [number, number, number | undefined]
  const okImpact = (n: number) => n >= 1 && n <= 500
  if (!okImpact(impact) || share < 1 || share > 5000 || (stables !== undefined && !okImpact(stables))) throw new Error(`MAMORU_DEPTH out of range: ${v}`)
  return { maxImpactBps: impact, maxShareBps: share, ...(stables === undefined ? {} : { maxImpactBpsByPool: { 'pool:USDC/USDT/100': stables } }) }
}

/**
 * A cap above LIVE_CAP_USDC only with depth sizing on: without it, a large account would be entered as the 100 USDC
 * accounts are, whatever the pool can take. Accounts activated before keep the session limits they signed; only new
 * activations (and, in phase 2, an extend approval) get limits sized from the new cap.
 */
export function capAndDepth(o: Pick<BootOptions, 'capUsdc' | 'depth'>, policy: PolicyVersion): Pick<OperatorConfig, 'capUsdc' | 'depth'> {
  const capUsdc = parseCapUsdc(o.capUsdc)
  const depth = parseDepth(o.depth === 'off' ? undefined : o.depth)
  if (capUsdc !== undefined && capUsdc > LIVE_CAP_USDC && !depth) throw new Error('MAMORU_CAP_USDC above the default cap needs MAMORU_DEPTH')
  // Depth sizing applies to target-weights policies only: under any other, a raised cap would be entered unsized.
  if (capUsdc !== undefined && capUsdc > LIVE_CAP_USDC && policy.allocation !== 'target-weights') throw new Error(`MAMORU_CAP_USDC above the default cap needs a target-weights policy, not ${policy.policyId}`)
  return { ...(capUsdc === undefined ? {} : { capUsdc }), ...(depth ? { depth } : {}) }
}

/**
 * otto/mamoru#63: the registry of the chain the operator reads. On a supported chain (8453, 143) it is that chain's.
 * On any other chain id (a lab fork) it is the forked chain's, named by MAMORU_SOURCE_CHAIN_ID; unset, Base, which
 * is what every fork the operator ran on so far was. A MAMORU_SOURCE_CHAIN_ID that is not a supported chain, or that
 * contradicts the chain the RPC answers, is refused.
 */
export function operatorRegistry(chainId: number, env: Record<string, string | undefined>): Registry {
  const raw = env.MAMORU_SOURCE_CHAIN_ID
  const source = raw === undefined || raw === '' ? undefined : Number(raw)
  if (source !== undefined && !isChainId(source)) throw new Error(`MAMORU_SOURCE_CHAIN_ID=${raw} is not a supported chain`)
  if (isChainId(chainId)) {
    if (source !== undefined && source !== chainId) throw new Error(`MAMORU_SOURCE_CHAIN_ID=${raw} but the RPC is chain ${chainId}`)
    return registryFor(chainId)
  }
  return registryFor(source ?? BASE_CHAIN_ID)
}

/**
 * otto/mamoru#63: every pool the policy allocates to, and the chain's live pool, are entries of `registry`; else
 * POLICY_TARGET_NOT_IN_REGISTRY / CHAIN_UNSUPPORTED at boot, before any account is read. A Base policy on a Monad
 * registry stops here instead of resolving Base names later.
 */
export function assertPolicyOnRegistry(policy: PolicyVersion, registry: Registry): void {
  for (const pool of policy.buckets.flatMap((b) => b.pools)) entry(pool, registry)
  livePool(registry)
}

/**
 * otto/mamoru#63: what only exists on Base is refused on any other chain at boot: the v4/v5 on-chain action policies
 * (deployed on Base only; v5 through its V2 address as well) and bridge-out (moves USDC from Ethereum to Base).
 */
export function assertBaseOnlyFeatures(registry: Registry, env: Record<string, string | undefined>, o: Pick<BootOptions, 'l1RpcUrl' | 'monadRpcUrl'>, chainId?: number): void {
  if (registry.chainId === BASE_CHAIN_ID) return
  if (env.MAMORU_ONCHAIN_POLICY_V4 === '1') throw new Error(`MAMORU_ONCHAIN_POLICY_V4 is Base only; this operator reads ${registry.chain}`)
  // v5 needs the v4 opt-in above; its deployed address alone is refused too, so no env turns it on off Base. A remote
  // chain's contracts come from its registry (otto/mamoru#251), never from these.
  if (env.MAMORU_PAUSE_GATE_ADDRESS) throw new Error(`MAMORU_PAUSE_GATE_ADDRESS is retired (v6 reads MamoruPauseGate from the registry); this operator reads ${registry.chain}`)
  if (env.MAMORU_ACTION_POLICY_V2_ADDRESS) throw new Error(`MAMORU_ACTION_POLICY_V2_ADDRESS is Base only; this operator reads ${registry.chain}`)
  if (o.l1RpcUrl) throw new Error(`MAMORU_L1_RPC_URL (bridge-out to Base) is Base only; this operator reads ${registry.chain}`)
  if (o.monadRpcUrl) throw new Error(`MAMORU_MONAD_RPC_URL (the v6 bridge leg to Monad) is Base only; this operator reads ${registry.chain}`)
}

/**
 * otto/mamoru#215: the Monad RPC of the bridge leg must answer chain 143, and CCTP's MessageTransmitterV2 there must be
 * domain 15; anything else refuses the boot. viem errors quote the URL (it may carry a key): only fixed text leaves.
 * Unreachable is its own error (MonadRpcUnreachable): the boot goes on with the bridge leg waiting for Monad (review of #144).
 */
export class MonadRpcUnreachable extends Error {}

/**
 * Review of #144: why the Base operator's relayer key may not send mints on Monad, or null when it may: only a live
 * operator (MAMORU_LIVE=1) on Base, the same switch that lets it write on Base. Refused, the bridge leg gets no relayer
 * (a mint by anyone else is still recorded) and the Relayer itself carries the refusal.
 */
export function monadMintRefusal(o: { chainId: number; live: boolean }): string | null {
  if (o.chainId !== BASE_CHAIN_ID) return `the bridge leg runs on the Base operator only (chain ${o.chainId})`
  if (!o.live) return 'read only (MAMORU_LIVE is not 1): no mint is sent on Monad'
  return null
}

export async function checkMonadRpc(monad: Pick<PublicClient, 'getChainId' | 'readContract'>): Promise<void> {
  let chainId: number
  let domain: number
  try {
    chainId = await monad.getChainId()
    domain = chainId === BRIDGE_MONAD_CHAIN_ID ? await monad.readContract({ address: MESSAGE_TRANSMITTER_V2, abi: messageTransmitterV2Abi, functionName: 'localDomain' }) : -1
  } catch {
    throw new MonadRpcUnreachable('MAMORU_MONAD_RPC_URL is not a reachable Monad RPC (unreachable)')
  }
  if (chainId !== BRIDGE_MONAD_CHAIN_ID) throw new Error(`MAMORU_MONAD_RPC_URL is not a Monad Mainnet RPC (chain ${chainId}, want ${BRIDGE_MONAD_CHAIN_ID})`)
  if (domain !== CCTP_DOMAIN_MONAD) throw new Error(`MAMORU_MONAD_RPC_URL: MessageTransmitterV2 answers domain ${domain}, not Monad's ${CCTP_DOMAIN_MONAD}`)
}

/**
 * otto/mamoru#214 (peer review of #137, P1): off Base, the env addresses the policy is wired to must be entries of the
 * pinned registry: an operator never signs a session for a contract the registry does not name. A name that is
 * `undeployed` or absent refuses the boot (fail closed): the sleeve cannot go live before MamoruActionPolicyV2 and
 * MamoruGasPolicy are pinned, and `writeRegistry` has then checked every entry's code hash on chain. Base and policies
 * without an action policy: nothing to check.
 */
export function assertActionPolicyOnRegistry(policy: PolicyVersion, registry: Registry): void {
  const ap = policy.actionPolicy
  if (!ap || registry.chainId === BASE_CHAIN_ID) return
  // otto/mamoru#251: the entry is the contract the policy says it is (V3 for the Monad v6 Safes), never V2 by default.
  const actionName = ap.contractVersion === 3 ? 'MamoruActionPolicyV3' : 'MamoruActionPolicyV2'
  const pairs: [string, string | undefined][] = [[actionName, ap.address], ['MamoruGasPolicy', ap.gasPolicy?.address]]
  for (const [name, wired] of pairs) {
    if (!wired) continue
    if (!isDeployed(name, registry)) throw new Error(`${name} is ${wired} in the environment but is not pinned in the ${registry.chain} registry (undeployed or absent): refusing to sign sessions for it`)
    if (registryAddress(name, registry).toLowerCase() !== wired.toLowerCase()) throw new Error(`${name} is ${wired} in the environment but ${registryAddress(name, registry)} in the ${registry.chain} registry`)
  }
}

/**
 * otto/mamoru#214: once the registry pins MamoruPauseGate (base.json moves it from `undeployed` to `entries`), the env
 * address v6 is wired to must be that entry: an operator never signs a bridge-out session for a gate the pinned registry
 * does not name. While it is `undeployed` the env address stands alone. No pause gate on the policy: nothing to check.
 */
export function assertPauseGateOnRegistry(policy: PolicyVersion, registry: Registry): void {
  const gate = policy.actionPolicy?.pauseGate
  if (!gate || !isDeployed('MamoruPauseGate', registry)) return
  const pinned = registryAddress('MamoruPauseGate', registry)
  if (pinned.toLowerCase() !== gate.toLowerCase()) throw new Error(`MamoruPauseGate is ${gate} in the environment but ${pinned} in the ${registry.chain} registry`)
}

/**
 * otto/mamoru#214, review of PR #141 (P1 2, P1 3): what boot checks of the process-wide policy and of the v6 renew target.
 * A policy with a bucket on another chain (v6) is never the default: an activation does not check that the owner's
 * sleeve on that chain runs (only the Worker's renewal guard does), so a fresh account would bridge to a sleeve nobody
 * runs. The v6 renew target gets the same registry checks as the default policy, the pause-gate pin included, so a
 * stale `MAMORU_PAUSE_GATE_ADDRESS` refuses the boot even while the default policy is v5.
 * Round 2 (GPT-6 Sol P1): an operator that signs (`live`, or writes off Base) never offers a pause gate the registry
 * has not pinned: while MamoruPauseGate is `undeployed` such a boot is refused, so v6 goes live only with base.json's
 * pin. With writes off Base, the v6 target also gets `assertActionPolicyOnRegistry`, like the default policy.
 * otto/mamoru#231: a Start may still activate on v6 per account (`multichain_v6_new`, Operator.activationPolicy): that
 * approval provisions the account's own Safe on Monad and the bridge waits until it runs (#251).
 */
export function assertBootPolicies(policy: PolicyVersion, v6Policy: PolicyVersion | undefined, registry: Registry, mode: { live?: boolean; writes?: boolean } = {}): void {
  if (policy.remoteBuckets?.length) throw new Error(`${policy.policyId} has a bucket on another chain: it is a renewal target only, never the default policy (an activation does not check the owner's sleeve)`)
  for (const p of [policy, ...(v6Policy ? [v6Policy] : [])]) {
    assertPolicyOnRegistry(p, registry)
    assertPauseGateOnRegistry(p, registry)
    if ((mode.live || mode.writes) && p.actionPolicy?.pauseGate && !isDeployed('MamoruPauseGate', registry)) {
      throw new Error(`${p.policyId} names MamoruPauseGate ${p.actionPolicy.pauseGate}, which the ${registry.chain} registry has not pinned: a signing operator never offers it (unset MAMORU_PAUSE_GATE_ADDRESS or pin the gate)`)
    }
    if (mode.writes) assertActionPolicyOnRegistry(p, registry)
  }
}

/**
 * otto/mamoru#61: whether this operator writes to a chain other than Base. MAMORU_CHAIN_WRITES (default unset: no)
 * names the chain ids it is opted into; it applies only when the RPC answers that very chain id and the registry read
 * is that chain's (never a lab fork id of it). A flag that names another chain than the one the RPC is refuses the boot
 * instead of being ignored, so a stale or wrong value is seen at once. A malformed value refuses the boot too.
 */
export function chainWritesFor(chainId: number, registry: Registry, env: Record<string, string | undefined>): { on: boolean; optIn: readonly number[] } {
  const optIn = chainWritesOptIn(env)
  if (!optIn.length) return { on: false, optIn }
  const on = registry.chainId === chainId && optIn.some((c) => c === chainId)
  if (!on) throw new Error(`MAMORU_CHAIN_WRITES=${env.MAMORU_CHAIN_WRITES} but this operator reads ${registry.chain} (registry chain ${registry.chainId}) on chain ${chainId}`)
  return { on, optIn }
}

/**
 * otto/mamoru#61: what an operator writing off Base must run with: a policy made for that chain (`chain: 'monad'` for
 * Monad mainnet, its names resolving in that chain's registry) and signing on exactly that chain id. Anything else
 * (a Base policy, the fork-only lab policy) is refused at boot.
 */
export function assertWritePolicy(policy: PolicyVersion, registry: Registry, chainId: number): void {
  if (registry.chainId === BASE_CHAIN_ID) return
  if (policy.sourceChainId !== registry.chainId) throw new Error(`${policy.policyId} resolves its names on chain ${policy.sourceChainId ?? BASE_CHAIN_ID}, not ${registry.chain}`)
  assertPolicyChain(policy, chainId)
}

/**
 * otto/mamoru#285: the Ethereum and Monad proxies give each provider this long, and their clients wait this long in all:
 * a hung provider leaves time for the next one (two passes over the upstream and a trusted provider fit).
 */
const SIDE_PROVIDER_TIMEOUT_MS = 8_000
const SIDE_CLIENT_TIMEOUT_MS = 60_000
/**
 * otto/mamoru#652: the proxy that only the watch of the accounts' Safes on Ethereum reads through: the l1 provider, then the trusted ones,
 * and the public ones once none of those answers, so that one account out of its quota does not leave the watch blind. A proxy of its
 * own: what a public node says never reaches a cache that a move from Ethereum reads, and nothing is signed or sent on it. Its name is
 * that of the other one, for they are the same providers: each has one name and one state of its quota.
 */
export function ethereumWatchProxy(o: { upstream: string; trusted: readonly string[]; fallbacks: readonly string[] } & Pick<RpcProxyOptions, 'fetch' | 'metrics' | 'quota' | 'shadow'>): ReturnType<typeof startRpcProxy> {
  const { upstream, trusted, fallbacks, ...rest } = o
  return startRpcProxy(upstream, {
    trusted: [...trusted, ...fallbacks],
    fallbacks: [],
    spare: fallbacks,
    logRanges: {},
    chunkLogs: false,
    providerTimeoutMs: SIDE_PROVIDER_TIMEOUT_MS,
    headLag: 0n,
    idleTimeoutSec: SIDE_IDLE_TIMEOUT_SEC,
    chainId: ETHEREUM_CHAIN_ID,
    name: 'l1',
    ...rest,
  })
}

/**
 * What BridgeOut and the operator ask each other about an account's owners, on Base only: elsewhere the operator's own chain
 * is not the home, and the home's address read there would answer the owners the account was created with. Unset, BridgeOut
 * takes the home as not read and refuses where it decides (spec 018 RC-40, RC-41).
 */
export function wireHomeAndEthereum(bo: Pick<BridgeOut, 'backupPort' | 'approverOf' | 'homeOwnersNow'>, operator: Pick<Operator, 'siblingBackup' | 'approverOf' | 'homeOwnersNow'>, chainId: number): void {
  if (chainId !== BASE_CHAIN_ID) return
  // otto/mamoru#508: the add of a backup owner follows the home to the account's Safe on Ethereum, through BridgeOut.
  operator.siblingBackup = bo.backupPort()
  // otto/mamoru#613: the passkey that approves on Ethereum is the one the request names, under the same flag as on Base.
  bo.approverOf = (ctx) => operator.approverOf(ctx)
  bo.homeOwnersNow = (ctx) => operator.homeOwnersNow(ctx)
}

/**
 * Spec 018 RC-30: who tells this operator how a recovery stands on the network that the other one sends on. Monad, on the operator of Base: by
 * its own provider there and two independent ones, because the home is finalized on that word. Base, on the one of Monad: by the one provider it
 * has there. Anyone can finalize a request whose time is over, so on that word hangs only which of the two goes first.
 */
export function recoveryReadersFor(o: { chainId: number; monad?: { client: PublicClient | null; upstream?: string; trusted: readonly string[] }; home?: PublicClient; operators?: string; setting?: string }): { readers: NonNullable<OperatorConfig['recoveryReaders']>; problem: string | null } {
  if (o.chainId !== BASE_CHAIN_ID) return o.home ? { readers: { [BASE_CHAIN_ID]: { client: o.home, witnesses: 'none' } }, problem: null } : { readers: {}, problem: 'no recovery of an account with a Safe here starts: its home on Base is not read (MAMORU_HOME_RPC_URL)' }
  if (!o.monad?.client || !o.monad.upstream) return { readers: {}, problem: 'no recovery of an account with a Safe on Monad starts: Monad is not read here (MAMORU_MONAD_RPC_URL)' }
  try {
    const { witnesses, problem } = recoveryWitnesses({ upstream: o.monad.upstream, trusted: o.monad.trusted, operators: o.operators, setting: o.setting, forked: isLoopback(o.monad.upstream) })
    return { readers: { [BRIDGE_MONAD_CHAIN_ID]: { client: o.monad.client, witnesses } }, problem: problem && `on Monad, ${problem.replace('MAMORU_RPC_TRUSTED', 'the trusted RPCs of Monad')}` }
  } catch (e) {
    // It stops no recovery but those of an account with a Safe there, and nothing else that this operator does. Whoever asks for one is refused for this.
    const why = e instanceof Error ? e.message : String(e)
    return { readers: { [BRIDGE_MONAD_CHAIN_ID]: { client: o.monad.client, witnesses: [], problem: why } }, problem: `on Monad, recoveries cannot finish: ${why}` }
  }
}

/** What a recovery of every Safe lacks, told to ops at boot: by the live operator, and only once it offers such a recovery (`every`, its own switch). Before that nothing needs it. */
export const recoveryLacks = (problem: string | null, o: { live: boolean; shadow: boolean; every: boolean }): string | null => (o.every && o.live && !o.shadow ? problem : null)

/** Every URL of a provider that a recovery is confirmed by, or that says how it stands: what one of them answers can end in the log. */
export const recoveryUrls = (env: Record<string, string | undefined>): string[] => ['MAMORU_MONAD_RPC_URL', 'MAMORU_MONAD_RPC_TRUSTED', 'MAMORU_L1_RPC_URL', 'MAMORU_L1_RPC_TRUSTED', 'MAMORU_HOME_RPC_URL'].flatMap((name) => urlsFromEnv(name, '', env))

/**
 * otto/mamoru#613 (spec 018 RC-33): who tells the app Worker that a recovery finished: the live operator alone. A shadow, a
 * lab operator that is not live, or a live one on a fork (a loopback upstream) can hold a copy of the live state, and what
 * its chain says is not true of the real accounts: on a fork only a Worker that is itself local is told.
 */
export function recoveryTellerFor(o: { settingsUrl?: string; secret: string; live: boolean; shadow: boolean; forked: boolean }): Pick<OperatorConfig, 'tellRecovery'> {
  if (!o.settingsUrl || !o.live || o.shadow || (o.forked && !isLoopback(o.settingsUrl))) return {}
  return { tellRecovery: recoveryTeller({ url: o.settingsUrl, secret: o.secret }) }
}

/** Their loopback servers keep a connection open while its failover runs (a little over the client's budget). */
const SIDE_IDLE_TIMEOUT_SEC = 70

/** otto/mamoru#523: throws unless every relayer of a shadow carries SHADOW_REFUSAL (the boot then exits non-zero). */
export function assertShadowRelayers(relayers: readonly Pick<Relayer, 'refusal'>[]): void {
  const open = relayers.filter((r) => r.refusal !== SHADOW_REFUSAL).length
  if (open) throw new Error(`refusing to boot a shadow operator: ${open} of ${relayers.length} relayer(s) without the shadow refusal`)
}

/** Starts the operator: relayer key, state, loopback bundler, HTTP server, and the engine loops that were active. */
export async function bootOperator(o: BootOptions) {
  // otto/mamoru#523: a shadow refuses to start on a live state dir (or a link into one), a live port or a public
  // address, before it reads or opens anything.
  if (o.shadow) {
    const why = shadowBootRefusal({ stateDir: o.stateDir, port: o.port ?? 8787, hostname: o.hostname ?? '127.0.0.1', liveStateDirs: liveStateDirs(process.env), explicitStateDir: process.env.MAMORU_OPERATOR_STATE_DIR, shadowRoot: shadowStateRoot(), env: process.env })
    if (why) throw new Error(`refusing to boot a shadow operator: ${why}`)
    const follows = liveStateFileOf(process.env, o.stateDir)
    if (Array.isArray(follows)) throw new Error(`refusing to boot a shadow operator: ${follows[0]}`)
    console.log(`[shadow] MAMORU_OPERATOR_SHADOW=1: decides only; relayers, bundler client and RPC proxies refuse every send; state ${o.stateDir}`)
  }
  const bootedAt = Date.now()
  // otto/mamoru#601: env knobs are refused here, before anything starts, not when the watch is scheduled.
  const recoveryWatchMs = parseRecoveryWatchMs(process.env.MAMORU_RECOVERY_WATCH_MS)
  const principalScan = parsePrincipalScan(process.env.MAMORU_PRINCIPAL_SCAN)
  const gitSha = await gitShaOnce(process.cwd())
  const rpcMetrics = new RpcMetrics(o.stateDir)
  // otto/mamoru#418: one book of providers out of quota for every proxy of this operator, kept across restarts.
  const quota = new QuotaBook(o.stateDir)
  // Every RPC call of the operator, engine and bundler goes through the loopback proxy (getLogs splitting, no keyed URL in errors).
  // otto/mamoru#261: the proxy knows its chain before it starts, so its public fallbacks are that chain's and every
  // provider proves the chain before its first use. Asked of the RPCs the operator trusts, never of a public one;
  // those that answered here are proven already.
  // otto/mamoru#601: one trusted list for the chain proof, the proxy and the quorum's labels: the boot option, not a second read of the env.
  // Every caller fills `trustedRpc` (main.ts from the env); one that does not still gets the env's list, never none.
  const trustedRpc = o.trustedRpc ?? process.env.MAMORU_RPC_TRUSTED
  const trustedUrls = trustedFromEnv({ MAMORU_RPC_TRUSTED: trustedRpc })
  const chain = await proveChain([o.rpcUrl, ...trustedUrls])
  if (!chain) throw new Error('neither BASE_RPC_URL (RPC_URL) nor MAMORU_RPC_TRUSTED answered eth_chainId')
  // otto/mamoru#367, #388: the 10-block keyed fallback serves no log range that takes it more than 4 requests, on any
  // chain. On Base an archive range fell through to it after the upstream (QuickNode since 2 Nov) failed: 8,172 chunks
  // and about 617k Alchemy CU in one hour on 11 Nov, against a 40k budget, and still no answer.
  // otto/mamoru#500: the chain tail of this operator's chain (MAMORU_CHAIN_TAIL, default off), its HyperRPC requests
  // counted as the `tail` component's, its cursor and selections kept in the state dir across restarts.
  // Its source (HyperSync by default, HyperRPC with its own token) is the label its requests are counted under; on
  // HyperSync it has its own share of the token's minute, and a 429 pauses the proxy's and the backfill's share too.
  const chainTail = chainTailFromEnv(chain.chainId, join(o.stateDir, `chain-tail-${chain.chainId}.json`), {
    onRequest: (label, method, calls) => safeMetrics(() => {
      for (let i = 0; i < calls; i++) rpcMetrics.recordRequest(label, method, false, Date.now(), 'tail', label)
    }),
    onError: (label, method, kind) => safeMetrics(() => rpcMetrics.recordError(label, method, kind === 'rate' ? 'rateCapacity' : kind === 'timeout' ? 'timeout' : 'other')),
    alsoPause: sharedLimiter(),
    journalPath: join(o.stateDir, `chain-journal-${chain.chainId}.sqlite`),
  })
  // otto/mamoru#590: MAMORU_RPC_ROUTERS (a Lasso RPC on the Monad unit) goes to this proxy only, after every other
  // provider; each router proves this chain before its first use. Unset (Base): none.
  // otto/mamoru#608: on Base, no provider with a quota (the upstream included) spends more than MAMORU_HISTORY_CAP requests
  // an hour on the history ranges of a capped purpose (history-cap.ts: the principal scan); past it the read is refused,
  // never answered empty. Off on any other chain (the Monad unit boots here too).
  const proxy = startRpcProxy(o.rpcUrl, { trusted: trustedUrls, metrics: rpcMetrics, quota, readCache: true, chainId: chain.chainId, proven: chain.proven, keyedLogMaxRequests: 4n, historyCap: historyCapFor(chain.chainId), chainTail, routers: routersFromEnv(), ...(o.shadow ? { shadow: true } : {}) })
  // The flow-cover backfill reads its finalized history from HyperSync as the proxy reads wide log ranges: same token,
  // same per-process minute budget, never against a loopback upstream (a fork).
  const forked = isLoopback(o.rpcUrl)
  // otto/mamoru#613: who confirms that a recovery is final, told apart from the provider behind the proxy: from here on
  // `o.rpcUrl` is the proxy.
  const confirm = recoveryWitnesses({ upstream: o.rpcUrl, trusted: trustedUrls, operators: process.env.MAMORU_RPC_OPERATORS, setting: process.env.MAMORU_RECOVERY_WITNESSES, forked })
  // And who is asked what waits at a nonce of the relayer: every provider a send may have gone to, the public ones too.
  const relayerPeers = noncePeers([o.rpcUrl, ...trustedUrls, ...fallbacksFromEnv(process.env, chain.chainId)], forked)
  const backfillHyper = forked ? null : hypersyncFromEnv(chain.chainId)
  const wideReader = (snapshotClient: { getBlock(args: { blockTag: 'finalized' }): Promise<{ number: bigint | null }> }): Pick<CoverSource, 'readWide' | 'finalized' | 'wideDead'> | undefined =>
    backfillHyper
      ? {
          wideDead: () => hypersyncDead(backfillHyper.token),
          readWide: hypersyncTransfers(backfillHyper, (page) => safeMetrics(() => rpcMetrics.recordRequest(HYPERSYNC_LABEL, 'eth_getLogs', page > 0, Date.now(), 'snapshot', HYPERSYNC_LABEL))),
          finalized: async () => {
            const n = (await snapshotClient.getBlock({ blockTag: 'finalized' })).number
            if (n === null) throw new Error('no finalized block')
            return n
          },
        }
      : undefined
  // One path per component, for the counters only: the proxy serves them all the same way.
  const via = (component: string) => `${proxy.url}c/${component}`
  o = { ...o, rpcUrl: via('engine') }
  // otto/mamoru#456: the operator's client is shared by its loops; each request goes to the path of the loop it was made in
  // (rpc-scope.ts `scoped`), `operator` outside any, so /metrics names the loop that spends.
  const client = createPublicClient({ transport: scopedHttp((c: Component) => via(c), 'operator', { batch: true, timeout: 60_000 }) })
  const watchClient = createPublicClient({ transport: http(via('watcher'), { batch: true, timeout: 60_000 }) })
  const chainId = await client.getChainId()
  const readRegistry = operatorRegistry(chainId, process.env)
  assertBaseOnlyFeatures(readRegistry, process.env, o, chainId)
  // otto/mamoru#61: writing off Base is an explicit opt-in (MAMORU_CHAIN_WRITES), and only on a registry verified
  // against the chain itself (writeRegistry). Without it, nothing below changes for any chain.
  // Writes off Base need BOTH the opt-in and MAMORU_LIVE=1 (review of #116, P1-1): the flag alone, without live, leaves
  // the operator read only exactly as without it (no write registry, relayer refusal, no bundler, no Monad policy).
  // otto/mamoru#523 (review of #482): a shadow runs with MAMORU_LIVE=0 and no opt-in, and decides as the live operator
  // would from the switches it names apart (shadow.ts shadowSwitches); everything it would send is refused.
  const switches = o.shadow ? shadowSwitches(process.env) : { MAMORU_LIVE: process.env.MAMORU_LIVE, MAMORU_CHAIN_WRITES: process.env.MAMORU_CHAIN_WRITES }
  const flagged = chainWritesFor(chainId, readRegistry, { ...process.env, ...switches })
  const writes = { ...flagged, on: flagged.on && switches.MAMORU_LIVE === '1' }
  const registry = writes.on ? await writeRegistry(client, readRegistry) : readRegistry
  // Live (owner transactions and engine loops) needs Base itself: chain id 8453, hence the Base registry; or the chain
  // this operator was opted into writing to (otto/mamoru#61), on its own chain id, MAMORU_LIVE=1 included in writes.on.
  const live = (chainId === BASE_CHAIN_ID && switches.MAMORU_LIVE === '1') || writes.on
  const named = resolveNamedPolicy(o.policyId ?? 'conservador-live-v2', process.env, { chainWrites: writes.on })
  if (!named) throw new Error(`unknown policy ${o.policyId}`)
  // Test-only (MAMORU_TEST_OVERRIDES=1): the fork E2E may shorten the re-range cooldown.
  const policy = withTestOverrides(named, process.env)
  let v6Policy = resolveV6Policy(policy.chain, process.env)
  // otto/mamoru#251: the gate must read V3's pause on chain; otherwise v6 is not offered (said loudly, never silently).
  if (v6Policy && live) {
    try {
      await assertV6Gate(client, v6Policy)
    } catch (e) {
      logErr('[alert]', `${(e as Error).message}`)
      v6Policy = undefined
    }
  }
  assertBootPolicies(policy, v6Policy, registry, { live, writes: writes.on })
  // otto/mamoru#210: v7 runs on v6's contracts, so it is offered only where v6 is (its gate checked above), behind
  // `vaults_v7`. It also gets the same boot checks. An account already on v7 resolves through resolveNamedPolicy.
  const v7Policy = v6Policy ? resolveV7Policy(policy.chain, process.env) : undefined
  if (v7Policy) assertBootPolicies(policy, v7Policy, registry, { live, writes: writes.on })
  // otto/mamoru#428: v8 is offered where v7 is (same contracts), behind `base_v8`.
  const v8Policy = v6Policy ? resolveV8Policy(policy.chain, process.env) : undefined
  if (v8Policy) assertBootPolicies(policy, v8Policy, registry, { live, writes: writes.on })
  // otto/mamoru#618: v9 where v8 is (same contracts).
  const v9Policy = v8Policy ? resolveV9Policy(policy.chain, process.env) : undefined
  if (v9Policy) assertBootPolicies(policy, v9Policy, registry, { live, writes: writes.on })
  if (writes.on) assertWritePolicy(policy, registry, chainId)
  const store = new StateStore(o.stateDir)
  // otto/mamoru#523 (boot v3): a shadow takes the live state file again every SHADOW_FOLLOW_MS, so it decides on what
  // the live operator has done since the copy (shadow.ts LiveStateFollower). Read only. One take now: a shadow that
  // cannot read the live state refuses to boot. The ticks start once boot is done, just before the engines resume.
  const shadowFollow = o.shadow ? new LiveStateFollower(store, liveStateFileOf(process.env, o.stateDir) as string) : null
  if (shadowFollow && !shadowFollow.tick()) throw new Error(`refusing to boot a shadow operator: cannot read the live state ${shadowFollow.liveFile}: ${shadowFollow.stats.lastError}`)
  // otto/mamoru#433: the vault growth fee starts counting here, once, on a live boot only; flows dated before are never charged.
  stampVaultFeeFrom(store, live)
  // Review round 2: an account already moved to the on-chain action policy needs that policy to resolve after a
  // restart (funding, engine, renewals and Stop all read it). Refused at boot, with the accounts named, rather than
  // failing on each of them later while their Safes hold positions.
  assertV4Resolvable(Object.values(store.state.accounts), process.env)
  // The relayer's own reads (gas estimate, nonce, the wait for a receipt) are counted as the relayer's, like its sends.
  const relayerClient = createPublicClient({ transport: http(via('relayer'), { batch: true, timeout: 60_000 }) })
  // otto/mamoru#523: a shadow's key is made here (boot refused a state dir that had one) and never funded. Its engines ask
  // whether the live relayer could pay a bundle (RELAYER_NATIVE_LOW), so it reads the live relayer's balance, by address.
  const relayerKey = loadOrCreateKey(join(o.stateDir, 'relayer.key'), generatePrivateKey)
  const relayerReadAddress = o.shadow && process.env.MAMORU_SHADOW_RELAYER_ADDRESS && isAddress(process.env.MAMORU_SHADOW_RELAYER_ADDRESS) ? getAddress(process.env.MAMORU_SHADOW_RELAYER_ADDRESS) : undefined
  // otto/mamoru#63: off Base the relayer refuses every send and no loopback bundler starts (fail closed), unless this
  // operator was opted into writing to that chain (otto/mamoru#61): then the bundler names its EntryPoint and, on a
  // chain that charges the gas limit, sizes each handleOps from its own estimate.
  const refusal = writeRefusal(registry, writes.on ? { chainId, optIn: writes.optIn } : undefined)
  // otto/mamoru#523: every relayer of a shadow carries SHADOW_REFUSAL, checked once they all exist (below).
  const relayers: Relayer[] = []
  const relayer = new Relayer(relayerKey, relayerClient, via('relayer'), chainId, o.shadow ? SHADOW_REFUSAL : refusal, relayerPeers)
  relayers.push(relayer)
  // otto/mamoru#215: the bridge leg of v6 accounts (Base operator only, assertBaseOnlyFeatures). The mints on Monad are
  // sent by this same relayer key in its own nonce space there (as on Ethereum for bridge-out): not the Monad
  // operator's relayer, which is another key in another process. Fund its address with MON for the mints.
  let bridgeMonad: MonadBridge | null = null
  // otto/mamoru#401: the depth of a Monad pool as MamoruActionPolicyV3 reads it, to size a new remote Safe's cap.
  let remoteDepth: OperatorConfig['remoteDepth']
  // otto/mamoru#285: the Monad leg goes through its own proxy, like Base: MAMORU_MONAD_RPC_URL and any
  // MAMORU_MONAD_RPC_TRUSTED for reads, public RPCs only for sends and log witnesses. Never one RPC alone.
  let monadProxy: ReturnType<typeof startRpcProxy> | null = null
  let monadClient: PublicClient | null = null
  if (o.monadRpcUrl) {
    // A configured RPC on another chain is a misconfiguration and refuses the boot; one that is down is not.
    if ((await wrongChainCount([o.monadRpcUrl, ...urlsFromEnv('MAMORU_MONAD_RPC_TRUSTED', '')], BRIDGE_MONAD_CHAIN_ID)) > 0)
      throw new Error('MAMORU_MONAD_RPC_URL or MAMORU_MONAD_RPC_TRUSTED names an RPC that is not on Monad')
    monadProxy = startRpcProxy(o.monadRpcUrl, {
      trusted: urlsFromEnv('MAMORU_MONAD_RPC_TRUSTED', ''),
      fallbacks: urlsFromEnv('MAMORU_MONAD_RPC_FALLBACKS', MONAD_PUBLIC_FALLBACKS),
      logRanges: {},
      chunkLogs: false,
      trustedLogsOnly: true,
      providerTimeoutMs: SIDE_PROVIDER_TIMEOUT_MS,
      headLag: 0n,
      idleTimeoutSec: SIDE_IDLE_TIMEOUT_SEC,
      chainId: BRIDGE_MONAD_CHAIN_ID,
      quota,
      name: 'monad',
      readCache: true,
      ...(o.shadow ? { shadow: true } : {}),
    })
    const monadUrl = `${monadProxy.url}c/bridge-monad`
    const monad = createPublicClient({ transport: http(monadUrl, { batch: true, timeout: SIDE_CLIENT_TIMEOUT_MS }) })
    monadClient = monad as PublicClient
    // Review of #144: a wrong chain or domain refuses the boot; Monad unreachable does not stop the Base operator: the
    // leg starts without reading or sending anything on Monad until the same check passes.
    let checked = true
    try {
      await checkMonadRpc(monad)
    } catch (e) {
      if (!(e instanceof MonadRpcUnreachable)) throw e
      checked = false
      console.error('[operator] MAMORU_MONAD_RPC_URL unreachable at boot: the bridge leg waits for it (no Monad read, no mint)')
    }
    // Review of #144: mints are writes; only a live Base operator sends them, and its relayer carries the same refusal.
    const mintRefusal = monadMintRefusal({ chainId, live })
    const monadRelayer = mintRefusal === null ? new Relayer(relayerKey, monad, monadUrl, BRIDGE_MONAD_CHAIN_ID, o.shadow ? SHADOW_REFUSAL : mintRefusal) : null
    if (monadRelayer) relayers.push(monadRelayer)
    bridgeMonad = new MonadBridge(o.stateDir, client, monad, monadRelayer, fetch, Date.now, baseRegistry, monadRegistry, checked ? undefined : () => checkMonadRpc(monad))
    remoteDepth = async (cid, pool, band, in1) => {
      if (cid !== BRIDGE_MONAD_CHAIN_ID) throw new Error(`no depth reader for chain ${cid}`)
      const e = entry(pool, monadRegistry)
      return readPoolDepth(monad as never, { name: pool, address: e.address, token0: registryAddress(e.token0!, monadRegistry), token1: registryAddress(e.token1!, monadRegistry) }, band, in1)
    }
    const bm = bridgeMonad
    const bmTick = () => scoped('bridge', () => bm.tick())
    // otto/mamoru#523: the leg's tick mints on Monad and settles burns: a shadow keeps the journal (its engines read it) and never ticks.
    if (!o.shadow) {
      setInterval(() => void bmTick(), 60_000)
      void bmTick()
    }
    console.log(`[operator] bridge leg to Monad on (v6 accounts): ${bm.pendingCount()} burn(s) in flight, ${monadRelayer ? `mints from relayer ${monadRelayer.address} on Monad` : `no mints (${mintRefusal})`}`)
  }
  const bundler = refusal === null ? startLiveBundler(client, relayer, chainId, writes.on ? { registry, gasModel: chainOf(registry.chainId).gasModel } : {}) : null
  const knobs = capAndDepth(o, policy)
  // Said at every start while they are too few: until then no recovery starts or finishes here.
  if (confirm.problem && live && !o.shadow) logErr('[alert]', confirm.problem)
  const trustedParsed = parseTrustedRpc(trustedRpc, { labelOf: proxy.labelOf, routers: routersFromEnv() }).map((t) => ({ ...t, client: createPublicClient({ transport: http(t.url, { timeout: 15_000 }) }) as PublicClient }))
  // otto/mamoru#212: the operators of the other chains, read for the account's total across chains.
  const peerList = parsePeerOperators(o.peerOperators, chainId)
  const peers = peerList.length ? new PeerExposure(peerList, o.secret) : null
  const homeOperator = peerList.find((p) => p.chainId === BASE_CHAIN_ID)
  // otto/mamoru#251: the operators of v6's remote chains provision each account's own Safe there (Base only, v6 offered).
  // otto/mamoru#293: the V4 stack of this chain, only when its registry file pins all four contracts (none of V4 otherwise).
  const oneAuth = oneAuthV4Deployment(registry) ?? undefined
  if (oneAuth) console.log(`[operator] one authorization (V4) pinned: MamoruActionPolicyV4 ${oneAuth.policy}, offered per account by the one_auth_v4 flag`)
  // otto/mamoru#293, Monad side: the home chain read before a design-C Safe's step 1 (its home migrated on Base).
  const homeRpcUrl = process.env.MAMORU_HOME_RPC_URL
  const homeClient = oneAuth && chainId !== BASE_CHAIN_ID && homeRpcUrl ? createPublicClient({ transport: http(homeRpcUrl, { timeout: 15_000 }) }) : undefined
  const recoveryRead = recoveryReadersFor({
    chainId,
    monad: { client: monadClient, upstream: o.monadRpcUrl, trusted: urlsFromEnv('MAMORU_MONAD_RPC_TRUSTED', '') },
    home: homeClient ?? (chainId !== BASE_CHAIN_ID && homeRpcUrl ? createPublicClient({ transport: http(homeRpcUrl, { timeout: 15_000 }) }) : undefined),
    operators: process.env.MAMORU_RPC_OPERATORS,
    setting: process.env.MAMORU_RECOVERY_WITNESSES,
  })
  // otto/mamoru#278: a V4 home's returns from its Safe on Monad, minted here by the relayer (a live, writing operator only).
  const monadV4 = (): { v4: Address; usdc: Address } | null => {
    try {
      return { v4: registryAddress('MamoruActionPolicyV4', monadRegistry), usdc: registryAddress('USDC', monadRegistry) }
    } catch {
      return null
    }
  }
  const returnHome = chainId === BASE_CHAIN_ID && oneAuth && bridgeMonad ? new ReturnHome(o.stateDir, client, refusal === null ? relayer : null, monadV4) : undefined
  const remotePeers = Object.fromEntries(
    chainId === BASE_CHAIN_ID && (v6Policy || oneAuth) ? peerList.filter((p) => (v6Policy?.remoteBuckets ?? []).some((b) => b.chainId === p.chainId) || (oneAuth && p.chainId === 143)).map((p) => [p.chainId, new RemotePeer(p.chainId, p.url, o.secret, o.shadow ? shadowFetch : undefined)]) : [],
  )
  if (v6Policy && chainId === BASE_CHAIN_ID) {
    const missing = (v6Policy.remoteBuckets ?? []).filter((b) => !remotePeers[b.chainId])
    if (missing.length) logErr('[alert]', `v6 is configured but no operator of chain ${missing.map((b) => b.chainId).join(', ')} is in MAMORU_PEER_OPERATORS: no v6 approval can be built`)
  }
  if (peers) {
    console.log(`[operator] cap counted across chains: ${peerList.map((p) => p.chainId).join(', ')} read from their operators`)
    // otto/mamoru#212: a peer that cannot be read stops new placements and Starts here: said loudly at boot (and again
    // in a minute, for a peer restarting at the same time), never silently.
    const checkPeers = () =>
      // otto/mamoru#332: the Monad operator reads with a covered read in the path; its check probes that same shape.
      void peers.check(chainId === BRIDGE_MONAD_CHAIN_ID ? { chainId, safe: `0x${'0'.repeat(40)}`, block: 0n } : undefined).then((rs) => {
        for (const r of rs) if (!r.ok) logErr('[alert]', `peer operator of chain ${r.chainId} ${r.why}: new placements and Starts wait until it answers (MAMORU_PEER_OPERATORS)`)
      })
    checkPeers()
    setTimeout(checkPeers, 60_000).unref?.()
  }
  // otto/mamoru#615: the team's Safe as a guardian. Unset: not offered, and nothing of it runs. A value that cannot be read stops the
  // start. Good only when it is on every network served from here: on Base also on the peers', read by this operator itself.
  const teamSafes = teamSafesFromEnv(process.env)
  for (const why of teamSafesLost(Object.values(store.state.accounts), teamSafes)) logErr('[alert]', why)
  const teamSafe = teamSafes ? new TeamSafeReads(teamSafes, [{ chainId, client, registry }, ...(remotePeers[BRIDGE_MONAD_CHAIN_ID] ? [{ chainId: BRIDGE_MONAD_CHAIN_ID, client: monadClient, registry: monadRegistry }] : [])]) : null
  let teamSafesSaid: string | null = null
  const onTeamSafes = (app: TeamSafeIds | null) => {
    if (teamSafe) return teamSafe.compare(app)
    const why = teamSafesDiffer(null, app)
    if (why && why !== teamSafesSaid) logErr('[alert]', `${why}. An account that has one beside its recovery file would be refused here`)
    teamSafesSaid = why
  }
  let retune = () => {}
  // otto/mamoru#129: reassigned once the snapshot loop exists (it needs `operator`, built below); the settings
  // source is wired to call whatever this holds at the time, on every change it applies, not only the first.
  let syncYieldLedger = (): void => {}
  const settings = o.settingsUrl
    ? new EngineSettingsSource({ url: o.settingsUrl, secret: o.secret, stateDir: o.stateDir, allocation: policy.allocation, override: settingsOverride(knobs, o), onChange: () => { retune(); syncYieldLedger() }, onTeamSafes })
    : null
  // otto/mamoru#617: without the settings URL, what the owners chose still holds, from the file of the last accepted pull.
  const strategies = settings ?? heldStrategies(o.stateDir)
  if (settings && settings.status().override.length) console.log(`[settings] EMERGENCY OVERRIDE from env: ${settings.status().override.join(', ')} win over D1 until removed from the env`)
  // otto/mamoru#245: the stuck deadlines of each account's burns come from its engine settings (bridge.stuckAfterMin).
  if (bridgeMonad && settings) bridgeMonad.stuckAfterOf = (accountKey) => bridgeStuckAfterOf(settings.forAccount(accountKey).settings)
  // otto/mamoru#534: the fleet tick (MAMORU_FLEET_TICK=off|shadow|on, default off), on Base only: Monad and every other
  // chain never get one. Its reads go through the proxy's `fleet` path, counted apart (rpc-usage.json, /metrics).
  const fleetMode = fleetTickModeFromEnv(process.env)
  const fleetTick =
    fleetMode !== 'off' && chainId === BASE_CHAIN_ID
      ? (() => {
          const counted = countingHttp(via('fleet'), { batch: true, timeout: 60_000 })
          return new FleetTick({ mode: fleetMode, chainId, client: createPublicClient({ transport: counted.transport }), periodMs: o.reviewMs ?? 20_000, requestCount: counted.count })
        })()
      : null
  if (fleetMode !== 'off') console.log(fleetTick ? `[fleet] tick ${fleetMode}, every ${Math.round((o.reviewMs ?? 20_000) / 1000)} s` : `[fleet] MAMORU_FLEET_TICK=${fleetMode} ignored: chain ${chainId} is not Base`)
  const operator = new Operator(
    {
      chainId,
      registry,
      ...(writes.on ? { chainWrites: writes.optIn } : {}),
      live,
      rpcUrl: o.rpcUrl,
      bundlerUrl: bundler?.url ?? '',
      policy,
      reviewMs: o.reviewMs ?? 20_000,
      waitBlockMs: o.waitBlockMs ?? 2_100,
      maxWaitBlocks: o.maxWaitBlocks ?? 150,
      ...(o.blockTimeMs !== undefined ? { blockTimeMs: o.blockTimeMs } : {}),
      rpcBudget: rpcBudget(rpcMetrics),
      watchClient,
      // otto/mamoru#501: funding's Safe reads kept while the chain tail watches the Safe (null with MAMORU_CHAIN_TAIL off).
      fundingTail: proxy.chainTail,
      ...knobs,
      trustedClients: trustedParsed.map(({ label, client }) => ({ label, client })),
      recoveryWitnesses: confirm.witnesses,
      recoveryReaders: recoveryRead.readers,
      // Built once from the trusted URLs, here: a function, so no dump of the config carries the tokens.
      trustedScrub: makeScrubber([...trustedParsed.map((t) => t.url), ...recoveryUrls(process.env)]),
      ...(strategies ? { strategies } : {}),
      ...recoveryTellerFor({ settingsUrl: o.settingsUrl, secret: o.secret, live, shadow: !!o.shadow, forked }),
      ...(settings ? { settings, opsFlags: () => settings.flags(), opsScopedFlags: () => settings.scopedFlags(), opsBetaAccounts: () => settings.betaAccounts(), opsSettingsFresh: () => settings.fresh() } : {}),
      ...(teamSafe ? { teamSafe } : {}),
      ...(resolveV4Policy(policy.chain, process.env) ? { v4Policy: resolveV4Policy(policy.chain, process.env) } : {}),
      ...(resolveV5Policy(policy.chain, process.env) ? { v5Policy: resolveV5Policy(policy.chain, process.env) } : {}),
      ...(v6Policy ? { v6Policy } : {}),
      ...(v7Policy ? { v7Policy } : {}),
      ...(v8Policy ? { v8Policy } : {}),
      ...(v9Policy ? { v9Policy } : {}),
      guardReadsState: new GuardReadsState(o.stateDir),
      poolStatsStateFile: join(o.stateDir, 'pool-stats.json'),
      ...(peers ? { peers } : {}),
      ...(bridgeMonad ? { bridgeMonad } : {}),
      ...(remoteDepth ? { remoteDepth } : {}),
      ...(Object.keys(remotePeers).length ? { remotePeers } : {}),
      // otto/mamoru#613 (spec 018 RC-23): who decides of a recovery that has a request here.
      ...(chainId !== BASE_CHAIN_ID && homeOperator ? { askRecoveryDecision: decisionAsker(homeOperator.url, o.secret) } : {}),
      ...(oneAuth ? { oneAuth } : {}),
      ...(homeClient ? { homeClient } : {}),
      ...(returnHome ? { returnHome } : {}),
      ...(o.shadow ? { shadow: true, ...(relayerReadAddress ? { relayerReadAddress } : {}) } : {}),
      ...(shadowFollow ? { shadowFollow } : {}),
      decisionLog: new DecisionLog(o.stateDir),
      // otto/mamoru#523 replay: the live operator only; a shadow's inputs are its own and never replayed.
      ...(o.shadow ? {} : { replayLog: new ReplayLog(o.stateDir) }),
      ...(fleetTick ? { fleetTick } : {}),
    },
    client,
    relayer,
    store,
  )
  const recoveryNeeds = (problem: string | null) => {
    const lacks = recoveryLacks(problem, { live, shadow: !!o.shadow, every: operator.everySafe })
    if (lacks) logErr(`[alert]${namesSetting(lacks)}`, lacks)
  }
  recoveryNeeds(recoveryRead.problem)
  if (chainId === BASE_CHAIN_ID && !o.l1RpcUrl) recoveryNeeds('no recovery of an account starts: Ethereum is not read here (MAMORU_L1_RPC_URL)')
  // otto/mamoru#512: no Safe on another chain for an account whose home holds a recovery guardian (it would hold none).
  for (const peer of Object.values(remotePeers)) peer.guard = (accountKey, ctx, step) => operator.remoteMayStart(accountKey, ctx, step)
  // otto/mamoru#251: an account's own Safe on a remote chain is provisioned when its approval lands, and again every
  // minute until its operator reports it running (a deploy that failed, a peer that was down).
  if (Object.keys(remotePeers).length) setInterval(() => void scoped('remotes', () => operator.tickRemotes()), 60_000).unref?.()
  // otto/mamoru#277: each relayer's native balance is read on this minute tick, at most every 10 min (metrics.ts RELAYER_READ_MS).
  setInterval(() => void scoped('relayers', () => operator.tickRelayers()), 60_000).unref?.()
  // otto/mamoru#624: engine ops signed and never seen landing, of every account; each asked every ENGINE_OP_PENDING_MS.
  setInterval(() => void scoped('operator', async () => operator.tickStranded()), 60_000).unref?.()
  // otto/mamoru#498: a backup owner add sent and not settled yet is read again every minute; the owner-set lock waits on it.
  let backupTick = false
  setInterval(() => {
    if (backupTick) return
    backupTick = true
    void scoped('operator', () => operator.tickBackupInFlight()).finally(() => (backupTick = false))
  }, 60_000).unref?.()
  // otto/mamoru#497: recoveries this operator relayed: finalized after their 7-day wait, released once cancelled.
  // One pass at a time: the operator says so itself when one is still running.
  setInterval(() => void scoped('recovery', () => operator.tickGuardianRecoveries()), 60_000).unref?.()
  // otto/mamoru#512: recovery requests on every Safe this operator holds (relayed by Mamoru or not), for the ops alert and
  // the owner's banner (GET /recoveries). Read only, every account; MAMORU_RECOVERY_WATCH_MS (default five minutes) against a wait of days.
  // otto/mamoru#615: the code and the wait of each recovery module of the registry first, now and on every pass until they are known.
  void scoped('recovery', () => operator.checkRecoveryModules())
  let watchTick = false
  const runWatch = () => {
    if (watchTick) return
    watchTick = true
    void scoped('recovery', () => operator.tickRecoveryWatch()).finally(() => (watchTick = false))
  }
  setTimeout(runWatch, 30_000).unref?.()
  setInterval(runWatch, recoveryWatchMs).unref?.()
  // otto/mamoru#652: the accounts' Safes on Ethereum, on their own: a provider of Ethereum that hangs does not hold the watch of Base.
  let ethereumTick = false
  const runEthereumWatch = () => {
    if (ethereumTick) return
    ethereumTick = true
    void scoped('ethwatch', () => operator.tickRecoveryWatchEthereum()).finally(() => (ethereumTick = false))
  }
  setTimeout(runEthereumWatch, 45_000).unref?.()
  setInterval(runEthereumWatch, recoveryWatchMs).unref?.()
  // otto/mamoru#642: the public nodes that the page asks when somebody recovers an account.
  const pageNodes = pageNodesFor({ home: chainId === BASE_CHAIN_ID, live, shadow: !!o.shadow, forked, settingsUrl: o.settingsUrl }, () => operator.pageSafes())
  if (pageNodes) setInterval(() => void pageNodes.read(), PAGE_NODES_READ_MS).unref?.()
  // otto/mamoru#367: held-position history read between reviews (only engines with a history step: Monad).
  let heldTick = false
  setInterval(() => {
    if (heldTick) return
    heldTick = true
    void scoped('held', () => operator.tickHeldHistory()).finally(() => (heldTick = false))
  }, 60_000).unref?.()
  // otto/mamoru#293: V4 homes register, provision and follow the readiness of their remote every minute.
  if (oneAuth && chainId === BASE_CHAIN_ID) setInterval(() => void scoped('oneauth', () => operator.tickOneAuth()), 60_000).unref?.()
  // otto/mamoru#278: a V4 remote Safe's burn home is settled against the chain every minute.
  if (oneAuth && chainId !== BASE_CHAIN_ID) setInterval(() => void scoped('releases', () => operator.tickReleases()), 60_000).unref?.()
  // otto/mamoru#136 phase 1 + otto/mamoru#129: one read of every served Safe and its pools, with the yield-ledger
  // hold-value baseline always folded in, served on GET /snapshot. Always built when the chain supports it;
  // started and stopped by the `yield_ledger` ops flag (D1, set from /ops), not MAMORU_SNAPSHOT / MAMORU_YIELD_LEDGER
  // env vars. Without MAMORU_SETTINGS_URL there is no pull, so the flag is never learned and the loop stays off.
  let snapshot: SnapshotLoop | null = null
  // The snapshot, yield entries and yield receipts read Base (baseRegistry): started on chain 8453 with the Base registry only.
  // otto/mamoru#523: a shadow builds neither snapshot loop: the yield ledger writes receipts onto the stored ops.
  if (!o.shadow && MULTICALL3 && chainId === BASE_CHAIN_ID && registry.chainId === BASE_CHAIN_ID) {
    const snapshotClient = createPublicClient({ transport: http(via('snapshot'), { batch: true, timeout: 60_000 }) })
    const multicall3 = MULTICALL3
    const budget = rpcBudget(rpcMetrics)
    const read = (): Promise<Snapshot> => readSnapshot(snapshotClient, multicall3, chainId, registry, operator.snapshotTargets())
    const receipts = {
      source: {
        accounts: () => Object.values(store.state.accounts).map((a) => ({ accountKey: a.accountKey, safe: a.ctx.address, ops: a.ops, deposits: a.deposits })),
        save: () => store.save(),
        // otto/mamoru#371: facts taken while the account is in the yield fee's scope are the fee's base.
        feeScope: (accountKey: string) => operator.yieldFeeScope(accountKey),
        principalScan: principalScanOf(store),
      },
      // Same transport as the read: these calls count against the snapshot's RPC budget, not the engines'.
      readReceipt: async (hash: Hex) => {
        const r = await snapshotClient.getTransactionReceipt({ hash }).catch((e: unknown) => {
          if (e instanceof TransactionReceiptNotFoundError) return null
          throw e
        })
        return r ? { logs: r.logs, blockNumber: r.blockNumber } : null
      },
      blockTime: async (blockNumber: bigint) => (await snapshotClient.getBlock({ blockNumber })).timestamp,
      safeBlock: async () => (await snapshotClient.getBlock({ blockTag: 'safe' })).number,
    }
    const ledger = withYieldLedger(o.stateDir, read, receipts)
    if (principalScan === 'on') startPrincipalScan(store, createPublicClient({ transport: http(via('principal'), { batch: true, timeout: 60_000 }) }), registry, () => budget.over(), [relayer.address])
    // spec 013 plan §3.5: the CCTP journals ride on the Base snapshot, so the Worker counts USDC in flight once.
    // otto/mamoru#413: each account's savings figure rides on the same snapshot, from the operator's books at its block.
    // otto/mamoru#438: and what the operator vouches of each account's flows (flow-cover.ts), on the same transport and budget.
    const cover = coverSource(store, operator, transfersTo(snapshotClient), async (blockNumber) => (await snapshotClient.getBlock({ blockNumber })).timestamp, usdcBalanceAt(snapshotClient), codeAt(snapshotClient), registry, () => budget.over(), wideReader(snapshotClient))
    const withJournals = async () => withCover(withBridges(withSavings(await ledger(), (key, read, block) => operator.savingsFigure(key, read, block)), () => bridgeMonad?.burns() ?? [], () => returnHome?.returns() ?? []), cover)
    snapshot = new SnapshotLoop(withJournals, snapshotIntervalMs(process.env.MAMORU_SNAPSHOT_MS), () => budget.over())
  }
  // otto/mamoru#343 phase B: Monad capital is measured for the worked APY like Base's, from the same readSnapshot over the
  // Monad registry. A plain loop: no hold-value baseline, no yield receipts (both are Base-bound). It does not follow the
  // `yield_ledger` flag, and syncYieldLedger never touches this loop (its own variable). With MAMORU_SETTINGS_URL (#385)
  // the Monad operator has engine settings and the scoped `yield_fee` flag, which its fee scope below reads (#391). MAMORU_SNAPSHOT_MONAD=1 turns it on (deploy notes); the app Worker still pulls
  // /snapshot only while its own `yield_ledger` flag is on. Off: /snapshot answers 404 "snapshot off", as before.
  let monadSnapshot: SnapshotLoop | null = null
  const multicall3Monad = chainId === BRIDGE_MONAD_CHAIN_ID && registry.chainId === BRIDGE_MONAD_CHAIN_ID ? multicall3Of(registry) : null
  if (!o.shadow && multicall3Monad && process.env.MAMORU_SNAPSHOT_MONAD === '1') {
    const snapshotClient = createPublicClient({ transport: http(via('snapshot'), { batch: true, timeout: 60_000 }) })
    const budget = rpcBudget(rpcMetrics)
    // otto/mamoru#358: the Monad engine ops' gas and collected fees too (yield-receipts.ts over the Monad registry), so a
    // Monad harvest counts in the yield ledger like a Base one. No hold-value baseline (Base-bound).
    const tried = new Map<string, number>()
    const receipts = {
      source: {
        accounts: () => Object.values(store.state.accounts).map((a) => ({ accountKey: a.accountKey, safe: a.ctx.address, ops: a.ops, deposits: a.deposits })),
        save: () => store.save(),
        // otto/mamoru#391: Monad yield owes the fee too, from facts read from here on (facts read before had no scope and
        // stay uncharged). Only with engine settings: without them no scope is known.
        ...(settings ? { feeScope: (accountKey: string) => operator.yieldFeeScope(accountKey) } : {}),
        principalScan: principalScanOf(store),
      },
      readReceipt: async (hash: Hex) => {
        const r = await snapshotClient.getTransactionReceipt({ hash }).catch((e: unknown) => {
          if (e instanceof TransactionReceiptNotFoundError) return null
          throw e
        })
        return r ? { logs: r.logs, blockNumber: r.blockNumber } : null
      },
      blockTime: async (blockNumber: bigint) => (await snapshotClient.getBlock({ blockNumber })).timestamp,
      safeBlock: async () => (await snapshotClient.getBlock({ blockTag: 'safe' })).number,
    }
    const readMonad = () => readSnapshot(snapshotClient, multicall3Monad, chainId, registry, operator.snapshotTargets())
    const cover = coverSource(store, operator, transfersTo(snapshotClient), async (blockNumber) => (await snapshotClient.getBlock({ blockNumber })).timestamp, usdcBalanceAt(snapshotClient), codeAt(snapshotClient), registry, () => budget.over(), wideReader(snapshotClient))
    monadSnapshot = new SnapshotLoop(
      async () => withCover(await withReceipts(await readMonad(), receipts.source, receipts.readReceipt, receipts.blockTime, receipts.safeBlock, tried, registry), cover),
      MONAD_SNAPSHOT_MS,
      () => budget.over(),
    )
    monadSnapshot.start()
    if (principalScan === 'on') startPrincipalScan(store, createPublicClient({ transport: http(via('principal'), { batch: true, timeout: 60_000 }) }), registry, () => budget.over(), [relayer.address])
    console.log('[snapshot] Monad worked-capital loop on (MAMORU_SNAPSHOT_MONAD=1)')
  }
  let yieldLedgerOn = false
  syncYieldLedger = (): void => {
    if (!snapshot) return
    yieldLedgerOn = syncYieldLedgerFlag(snapshot, settings?.flags().yield_ledger === true, yieldLedgerOn)
  }
  // Moving USDC found on Ethereum to Base (#133): off unless an Ethereum RPC is configured. Same relayer key, its own nonce space on Ethereum.
  // The RPC URL is a credential: env, like BASE_RPC_URL. Whether owners may use it is the /ops flag (engine settings
  // bridgeOut), per account, off by default and without a settings source.
  let bridgeOut: BridgeOut | null = null
  // otto/mamoru#285: Ethereum goes through its own proxy, like Base: MAMORU_L1_RPC_URL and any MAMORU_L1_RPC_TRUSTED
  // (keyed, another provider) for reads and logs, public RPCs only for sends and log witnesses. Unreachable at boot is
  // an alert, not a stop: bridge-out is built all the same, so moves in flight keep counting toward the cap and its
  // minute tick finishes them once Ethereum answers again. A wrong chain still refuses the boot.
  let l1Proxy: ReturnType<typeof startRpcProxy> | null = null
  let l1WatchProxy: ReturnType<typeof startRpcProxy> | null = null
  if (o.l1RpcUrl) {
    // A configured RPC on another chain is a misconfiguration and refuses the boot; one that is down is not.
    const l1Trusted = urlsFromEnv('MAMORU_L1_RPC_TRUSTED', '')
    const l1Fallbacks = urlsFromEnv('MAMORU_L1_RPC_FALLBACKS', L1_PUBLIC_FALLBACKS)
    // Named from the provider's own URL, as for Base above.
    const l1Confirm = recoveryWitnesses({ upstream: o.l1RpcUrl, trusted: l1Trusted, operators: process.env.MAMORU_RPC_OPERATORS, setting: process.env.MAMORU_RECOVERY_WITNESSES, forked: isLoopback(o.l1RpcUrl) })
    if ((await wrongChainCount([o.l1RpcUrl, ...l1Trusted], ETHEREUM_CHAIN_ID)) > 0)
      throw new Error('MAMORU_L1_RPC_URL or MAMORU_L1_RPC_TRUSTED names an RPC that is not on Ethereum Mainnet')
    l1Proxy = startRpcProxy(o.l1RpcUrl, {
      trusted: l1Trusted,
      fallbacks: l1Fallbacks,
      logRanges: {},
      chunkLogs: false,
      trustedLogsOnly: true,
      providerTimeoutMs: SIDE_PROVIDER_TIMEOUT_MS,
      headLag: 0n,
      idleTimeoutSec: SIDE_IDLE_TIMEOUT_SEC,
      chainId: ETHEREUM_CHAIN_ID,
      quota,
      name: 'l1',
      readCache: true,
      ...(o.shadow ? { shadow: true } : {}),
    })
    const l1Url = `${l1Proxy.url}c/bridge-out`
    // Nothing reaches Ethereum before the RPC said it is Ethereum: the check runs before the first request and again
    // until it passes (an RPC down at boot), and a wrong chain answers every request with an error, for good.
    const raw = http(l1Url, { timeout: SIDE_CLIENT_TIMEOUT_MS })({})
    let onChain: 'yes' | 'wrong' | null = null
    const gate = async () => {
      if (onChain === 'yes') return
      if (onChain === null) onChain = Number(await raw.request({ method: 'eth_chainId' })) === ETHEREUM_CHAIN_ID ? 'yes' : 'wrong'
      if (onChain === 'wrong') throw new Error('MAMORU_L1_RPC_URL is not an Ethereum Mainnet RPC (wrong chain)')
    }
    const l1 = createPublicClient({
      transport: custom({ request: async (args: { method: string; params?: unknown }) => (await gate(), raw.request(args as never)) }, { retryCount: 0 }),
    })
    // viem errors quote the request URL, which carries the provider key: only fixed text leaves this block.
    let wei: bigint | null = null
    try {
      await gate()
      wei = await l1.getBalance({ address: relayer.address })
    } catch {
      if (onChain === 'wrong') throw new Error('MAMORU_L1_RPC_URL is not an Ethereum Mainnet RPC (wrong chain)')
      logErr('[alert]', 'MAMORU_L1_RPC_URL and its trusted RPCs are unreachable at boot: moves from Ethereum wait until Ethereum answers and proves its chain')
    }
    if (chainId === BASE_CHAIN_ID) teamSafe?.chains.push({ chainId: ETHEREUM_CHAIN_ID, client: l1 as unknown as PublicClient, registry: registryFor(ETHEREUM_CHAIN_ID) })
    const enabledFor = (accountKey: string) => settings?.forAccount(accountKey).settings.bridgeOut?.enabled === true
    const l1Relayer = new Relayer(relayerKey, l1, l1Url, ETHEREUM_CHAIN_ID, o.shadow ? SHADOW_REFUSAL : null, noncePeers([o.l1RpcUrl, ...l1Trusted, ...l1Fallbacks], isLoopback(o.l1RpcUrl)))
    relayers.push(l1Relayer)
    // #180: with an ERC-20 paymaster the account pays its own gas in USDC. The operator bundles the userOp itself on a
    // second loopback bundler (no ERC-7562 factory-stake rule, so the Safe deploys in initCode): the relayer fronts
    // handleOps within the bridge-out gas guard and the EntryPoint refunds it from the paymaster's deposit.
    const paymaster = paymasterFromEnv(o.l1Paymaster, o.l1PaymasterUrl, ETHEREUM_CHAIN_ID, L1_USDC)
    let guard: ReturnType<BridgeOut['bundlerGuard']> | null = null
    const l1Bundler = paymaster
      ? startLiveBundler(l1, l1Relayer, ETHEREUM_CHAIN_ID, {
          handleOpsGas: L1_HANDLE_OPS_GAS,
          label: 'l1-bundler',
          guard: {
            before: async (k, g) => {
              if (!guard) throw new Error('not ready')
              await guard.before(k, g)
            },
            sending: (k, w, g) => guard!.sending(k, w, g),
            sent: (k, h, n) => guard?.sent(k, h, n),
            after: (k, c, r) => guard?.after(k, c, r),
            failed: (k, signed) => guard?.failed(k, signed),
          },
        })
      : null
    const aa = paymaster && l1Bundler ? { bundler: new L1Bundler(l1Bundler.url, fetch, L1_BUNDLER_TIMEOUT_MS, o.shadow ? SHADOW_REFUSAL : null), paymaster } : null
    // CCTP mints on Base go through the operator's Base client and relayer. The minter and the timer run whatever the
    // paymaster config: after a rollback to the relayer path, burns already made still get minted, and open bundle
    // reservations still settle.
    bridgeOut = new BridgeOut(l1, l1Relayer, o.stateDir, fetch, Date.now, process.env.ACROSS_API_KEY, enabledFor, aa, chainId === BASE_CHAIN_ID ? { client, relayer } : null)
    guard = bridgeOut.bundlerGuard()
    const bo = bridgeOut
    bo.recoveryWitnesses = l1Confirm.witnesses
    recoveryNeeds(l1Confirm.problem && `on Ethereum, ${l1Confirm.problem.replace('MAMORU_RPC_TRUSTED', 'MAMORU_L1_RPC_TRUSTED')}`)
    // otto/mamoru#212: USDC on its way to Base counts toward the account's cap.
    operator.bridgeInFlight = (accountKey) => bo.inFlightUsdc(accountKey)
    // otto/mamoru#309: the sibling's C is the C a V4 home of the account signs on Base.
    bo.siblingCapUsd = (ctx) => operator.siblingCapUsd(ctx)
    // otto/mamoru#507: no sibling after a backup owner on Base; no backup once a sibling row exists.
    // otto/mamoru#508: a sibling set up after a backup owner adds the home's extra owners in the same Safe tx.
    bo.siblingHomeOwners = (ctx) => operator.homeOwnersOnChain(ctx)
    operator.siblingStarted = (accountKey) => bo.siblingStarted(accountKey)
    bo.ownerSetLock = (accountKey) => operator.ownerSetLock(accountKey)
    bo.siblingInScope = (ctx) => operator.siblingInScope(ctx)
    bo.siblingGuardians = (account, at) => operator.siblingGuardians(account, at)
    bo.siblingGuardiansSent = (accountKey, change, nonce) => operator.siblingGuardiansSent(accountKey, change, nonce)
    bo.siblingGuardiansSet = (accountKey, change) => operator.siblingGuardiansSet(accountKey, change)
    wireHomeAndEthereum(bo, operator, chainId)
    if (operator.siblingBackup) {
      l1WatchProxy = ethereumWatchProxy({ upstream: o.l1RpcUrl, trusted: l1Trusted, fallbacks: isLoopback(o.l1RpcUrl) ? [] : l1Fallbacks, metrics: rpcMetrics, quota, ...(o.shadow ? { shadow: true } : {}) })
      const nodes = watchNodes({ url: `${l1WatchProxy.url}c/ethwatch`, providers: watchProviders(o.l1RpcUrl, l1Trusted, l1Fallbacks), labelOf: l1WatchProxy.labelOf, operators: rpcOperators(process.env.MAMORU_RPC_OPERATORS), timeoutMs: SIDE_CLIENT_TIMEOUT_MS })
      const watch = new WatchNodes(nodes)
      operator.watchEthereum(watch, operator.siblingBackup)
      const { none, line } = watchLine(watch, bo.recoveryWitnesses === 'none')
      if (none) logErr('[alert] (MAMORU_RPC_OPERATORS)', line)
      else console.log(`[recovery-watch] ${line}`)
    }
    operator.siblingHoldingsUsdc = (ctx) => bo.siblingHoldingsUsdc(ctx)
    // otto/mamoru#348 (A1): the home's announceReady to its sibling goes from its own session on Base (lane 1), and is read back there.
    if (chainId === BASE_CHAIN_ID && oneAuth) bo.home = { announce: (accountKey, onSigned) => operator.announceSiblingHome(accountKey, onSigned), outcome: (op) => operator.lane1Outcome(op) }
    const boTick = () => scoped('bridge', () => bo.tick())
    // otto/mamoru#523: the tick sends on Ethereum and mints on Base: a shadow keeps the journal (the cap counts what is in flight) and never ticks.
    if (!o.shadow) {
      setInterval(() => void boTick(), 60_000)
      void boTick()
    }
    if (aa) console.log(`[operator] bridge-out uses userOps on Ethereum: gas paid in USDC through the ${paymaster!.name} paymaster, bundled by the operator`)
    if (bo.pendingCctp() > 0) console.log(`[operator] bridge-out: ${bo.pendingCctp()} CCTP move(s) to finish on Base`)
    console.log(`[operator] bridge-out from Ethereum available (on per account from /ops), relayer ${relayer.address} (${wei ?? 'unknown'} wei on Ethereum)`)
  }
  // otto/mamoru#613: what is confirmed by two providers fails for everybody without them, so a deploy looks at this line.
  console.log(`[operator] ${witnessLine([[chainId, confirm.witnesses], ...(chainId === BASE_CHAIN_ID ? [[ETHEREUM_CHAIN_ID, bridgeOut?.recoveryWitnesses ?? null] as const] : [])])}`)
  // otto/mamoru#615: the team's Safe, read now and every quarter of an hour. Nothing runs without one.
  if (teamSafe) {
    void scoped('recovery', () => teamSafe.read())
    setInterval(() => void scoped('recovery', () => teamSafe.read()), TEAM_SAFE_READ_MS).unref?.()
  }
  // otto/mamoru#523: every relayer this boot built refuses in a shadow, checked before anything serves or reviews.
  if (o.shadow) assertShadowRelayers(relayers)
  const server = startServer(operator, { secret: o.secret, hostname: o.hostname ?? '127.0.0.1', ...(o.shadow ? { shadow: true } : {}), port: o.port ?? 8787, rpcMetrics, quota, rpcCache: () => ({ chain: proxy.cacheStats(), monad: monadProxy?.cacheStats() ?? null, l1: l1Proxy?.cacheStats() ?? null }), chainTail: () => proxy.tail(), gitSha, bootedAt, snapshot: snapshot ?? monadSnapshot, bridgeOut, ...(o.httpIdleTimeoutSec !== undefined ? { idleTimeoutSec: o.httpIdleTimeoutSec } : {}) })
  const eth = await client.getBalance({ address: relayer.address })
  console.log(`[operator] chain ${chainId} live=${live} policy ${policy.policyId} relayer ${relayer.address} (${eth} wei) sha ${gitSha} on http://${server.hostname}:${server.port}`)
  // Base keeps its boot line byte for byte; any other chain says whose contracts it reads and the relayer's unit.
  if (registry.chainId !== BASE_CHAIN_ID) console.log(`[operator] reads ${registry.chain} contracts (registry chain ${registry.chainId}, block ${registry.block}); relayer balance in ${chainOf(registry.chainId).native.symbol} wei; ${refusal ?? `writes on ${registry.chain} (MAMORU_CHAIN_WRITES=${process.env.MAMORU_CHAIN_WRITES}, live=${live})`}`)
  retune = () => operator.retuneEngines()
  // The first pull before any engine resumes, so a restart never runs a review or a prepare on stale settings when the
  // endpoint answers (bounded by the pull timeout; on failure the last-known-good or the defaults run, reported).
  await settings?.pull()
  syncYieldLedger()
  let followTimer: ReturnType<typeof setInterval> | null = null
  if (shadowFollow) {
    if (!shadowFollow.tick()) console.log(`[shadow] could not take the live state before the engines resume: ${shadowFollow.stats.lastError}`)
    followTimer = setInterval(() => shadowFollow.tick(), SHADOW_FOLLOW_MS)
    console.log(`[shadow] follows ${shadowFollow.liveFile} every ${SHADOW_FOLLOW_MS / 1000} s (read only)`)
  }
  operator.resume()
  fleetTick?.start()
  settings?.start()
  return {
    operator,
    url: `http://${server.hostname}:${server.port}`,
    stop: () => {
      if (followTimer) clearInterval(followTimer)
      operator.shutdown()
      snapshot?.stop()
      monadSnapshot?.stop()
      settings?.stop()
      server.stop(true)
      bundler?.stop()
      proxy.stop()
      l1Proxy?.stop()
      l1WatchProxy?.stop()
      monadProxy?.stop()
      rpcMetrics.persist()
    },
  }
}
