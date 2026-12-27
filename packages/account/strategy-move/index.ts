// otto/mamoru#618 (spec 020 HB-03, spec 019 ST-03): the owner transaction that puts an account on the policy of `70 / 30`,
// from explicit inputs. The one builder the operator prepares it with and the Worker rebuilds it with before the owner
// signs: the same bytes and hash on any machine.
//
//   removeSession(id) for every session it replaces
//   the registry trust and attestations the account lacks
//   enableSessions with every session of the policy, whole: it is one signature or none
//
// It moves nothing: no token, no position. The sessions, their contracts and their limits come from the policy in this
// repository and from the pinned registry; the input only names what the chain and the account decide.
import { getAddress, hashTypedData, type Hex } from 'viem'
import type { Address, StrategyMoveInput } from '@mamoru/domain'
import { address, entry, type Registry } from '@mamoru/registry'
import { computeCaps, conservadorLabV9, conservadorLiveV9, grantKey, instantiateGrant, retargetToPolicy, V4_GAS_CAPS, v4BudgetCaps, V9_POOLS, withActionPolicy, type PolicyVersion, type SessionGrant } from '@mamoru/policy'
import { activationBatch, ownerSafeTx } from '../live/index.ts'
import { safeTxTypedData, type MultiSendCall } from '../safe/index.ts'
import { revocationCalls, v4DeploymentOf, v4PoliciesFor } from '../sessions/index.ts'
import type { WireSafeTx } from '../one-auth/index.ts'

export type { StrategyMoveInput } from '@mamoru/domain'

const ZERO: Address = '0x0000000000000000000000000000000000000000'

const dec = (s: unknown, what: string): bigint => {
  if (typeof s !== 'string' || !/^[0-9]{1,78}$/.test(s)) throw new Error(`strategy move: ${what} is not a decimal integer`)
  return BigInt(s)
}
const hex = (s: unknown, bytes: number | null, what: string): Hex => {
  if (typeof s !== 'string' || !(bytes === null ? /^0x(?:[0-9a-fA-F]{2})*$/ : new RegExp(`^0x[0-9a-fA-F]{${bytes * 2}}$`)).test(s)) throw new Error(`strategy move: ${what} is not ${bytes ?? 'hex'} bytes`)
  return s as Hex
}
const list = <T>(v: readonly T[], what: string): readonly T[] => {
  if (!Array.isArray(v)) throw new Error(`strategy move: ${what} is not a list`)
  return v
}

/** The policy a move names, on the contracts of the pinned registry. Only the ones that hold a token. */
export function strategyMovePolicy(policyId: string, registry: Registry): PolicyVersion {
  const policy = [conservadorLiveV9, conservadorLabV9].find((p) => p.policyId === policyId)
  if (!policy) throw new Error(`strategy move: ${policyId} is not a policy an owner chooses`)
  return withActionPolicy(policy, address('MamoruActionPolicyV3', registry), [V9_POOLS.stables, V9_POOLS.balance, V9_POOLS.btc], {
    gasPolicy: { address: address('MamoruGasPolicy', registry), caps: V4_GAS_CAPS },
    contractVersion: 3,
  })
}

/** The sessions of a policy, in the order `salts` names them. */
export const strategyMoveKeys = (policy: PolicyVersion): string[] => policy.session.grants.filter((g) => !g.perPosition).map(grantKey)

export type StrategyMove = { calls: MultiSendCall[]; grants: { name: string; grant: SessionGrant; permissionId: Hex; admit?: string[] }[]; safeTx: WireSafeTx; safeTxHash: Hex }

/** The Safe transaction of `input`, the sessions it enables and its hash (the passkey's challenge). Throws on any input the operator would not prepare. */
export function buildStrategyMove(input: StrategyMoveInput, registry: Registry): StrategyMove {
  if (registry.chainId !== input.chainId && registry.chainId !== 8453) throw new Error(`strategy move: registry of chain ${registry.chainId}, input on ${input.chainId}`)
  const safe = getAddress(input.safe)
  const policy = strategyMovePolicy(input.policyId, registry)
  const deployment = v4DeploymentOf(policy)!
  const keys = strategyMoveKeys(policy)
  const cap = dec(input.capUsdc, 'capUsdc')
  const generation = dec(input.generation, 'generation')
  if (cap === 0n || generation === 0n) throw new Error('strategy move: a cap and a generation start at 1')
  if (!Number.isSafeInteger(input.validAfter) || !Number.isSafeInteger(input.validUntil) || input.validAfter <= 0 || input.validUntil <= input.validAfter) throw new Error('strategy move: validity')
  const sessionKey = getAddress(input.sessionKey)
  if (BigInt(sessionKey) === 0n) throw new Error('strategy move: no session key')
  const salts = list(input.salts, 'salts').map((s) => hex(s, 32, 'a salt'))
  if (salts.length !== keys.length || new Set(salts.map((s) => s.toLowerCase())).size !== keys.length) throw new Error('strategy move: one salt for each session, all different')
  const prices = Object.fromEntries(list(input.prices, 'prices').map((p) => [String(p.asset), { num: dec(p.num, 'a price'), den: dec(p.den, 'a price') }]))
  if (Object.values(prices).some((p) => p.num === 0n || p.den === 0n)) throw new Error('strategy move: a price of zero')
  const pools = new Set(policy.buckets.flatMap((b) => b.pools as string[]))
  const admit: Record<string, bigint[]> = {}
  for (const a of list(input.admit, 'admit')) {
    if (!pools.has(a.pool) || entry(a.pool, registry).kind !== 'pool' || admit[a.pool]) throw new Error(`strategy move: ${a.pool} is not one of its pools, once`)
    admit[a.pool] = list(a.tokenIds, 'tokenIds').map((id) => dec(id, 'tokenId'))
  }
  // Only the two contracts of the policy are attested, whatever the input says.
  const own = [deployment.actionPolicy, deployment.gasPolicy].map((a) => a.toLowerCase())
  const modules = (v: readonly string[], what: string) =>
    list(v, what).map((m) => {
      if (!own.includes(String(m).toLowerCase())) throw new Error(`strategy move: ${what} names a contract that is not of the policy`)
      return getAddress(m)
    })
  const revokes = list(input.revokes, 'revokes').map((id) => hex(id, 32, 'a session id'))
  if (new Set(revokes.map((r) => r.toLowerCase())).size !== revokes.length) throw new Error('strategy move: a session revoked twice')
  const caps = computeCaps(policy, cap, prices)
  const grants = keys.map((key, i) => {
    const g = instantiateGrant(policy, key, { account: safe, sessionKey, chainId: input.chainId, salt: salts[i]!, validAfter: input.validAfter, validUntil: input.validUntil, caps, admittedTokenIds: [], capUsdc: cap })
    return g.requiresActionPolicy ? retargetToPolicy(g, deployment.actionPolicy, registry) : g
  })
  const batch = activationBatch({ safe, registry }, grants, revokes, {
    trust: input.trust === true,
    policiesFor: v4PoliciesFor(grants, deployment, generation, v4BudgetCaps(policy, cap), admit, registry),
    attest: modules(input.attest, 'attest'),
    reattest: modules(input.reattest, 'reattest'),
    attestData: hex(input.attestData, null, 'attestData'),
  })
  const calls = [...revocationCalls(revokes, registry), ...batch.calls]
  const nonce = dec(input.safeNonce, 'safeNonce')
  const tx = ownerSafeTx(calls, nonce, registry)
  const first = new Set<string>()
  return {
    calls,
    grants: grants.map((grant, i) => {
      // The first session of a pool carries the positions admitted there (v4PoliciesFor).
      const ids = grant.pool && !first.has(grant.pool) ? (first.add(grant.pool), (admit[grant.pool] ?? []).map(String)) : []
      return { name: keys[i]!, grant, permissionId: batch.permissionIds[i]!, ...(ids.length ? { admit: ids } : {}) }
    }),
    safeTx: { to: tx.to, value: tx.value.toString(), data: tx.data, operation: tx.operation as 0 | 1, safeTxGas: '0', baseGas: '0', gasPrice: '0', gasToken: ZERO, refundReceiver: ZERO, nonce: nonce.toString() },
    safeTxHash: hashTypedData(safeTxTypedData(safe, input.chainId, tx)),
  }
}

const usdc = (v: bigint): string => `${v / 1_000_000n}.${(v % 1_000_000n).toString().padStart(6, '0').slice(0, 2)}`

/** The line of a renewal that ends a pause a guardian set. */
export const PAUSE_ENDS_LINE = 'A guardian key has paused Mamoru on this Safe. This approval ends that pause: approve it only if you know why it was paused'

/** What the owner reads before signing: the lines of `input`, said by the operator and checked by the Worker. */
export function strategyMoveLines(input: StrategyMoveInput, registry: Registry): string[] {
  const policy = strategyMovePolicy(input.policyId, registry)
  const hold = policy.hold!
  const cap = dec(input.capUsdc, 'capUsdc')
  const spec = V9_POOLS.btc
  const budgets = v4BudgetCaps(policy, cap)
  const admitted = input.admit.reduce((n, a) => n + a.tokenIds.length, 0)
  const days = Math.round((input.validUntil - input.validAfter) / 86_400)
  return [
    ...(input.pauseEnds ? [PAUSE_ENDS_LINE] : []),
    `Change the strategy of your Safe ${getAddress(input.safe)} to ${100 - hold.shareBps / 100} / ${hold.shareBps / 100}: ${100 - hold.shareBps / 100}% USDC lent in the vaults, ${hold.shareBps / 100}% bitcoin, held as ${hold.token} on your Safe`,
    `Engine key ${getAddress(input.sessionKey)} may act for ${days} days, within limits sized for deposits up to ${usdc(cap)} USDC (your cap)`,
    `It may buy and sell ${hold.token} only within ${(spec.bandTicks / 100).toFixed(2)}% of the average market price, at most ${usdc(budgets[spec.caps.budgetWindow] ?? 0n)} USDC a day and ${usdc(budgets[spec.caps.budgetTotal] ?? 0n)} USDC in total`,
    'It opens no position in any pool',
    ...(admitted ? [`It closes your ${admitted} open position${admitted === 1 ? '' : 's'}`] : []),
    'The approval it replaces is revoked in the same transaction',
    'Whatever it takes out, buys or sells stays in your Safe, never with anyone else',
  ]
}
