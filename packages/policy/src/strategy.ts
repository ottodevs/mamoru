import type { PolicyVersion } from './types.ts'

/**
 * otto/mamoru#617 (spec 019 ST-02): whether `100% vault` means anything under this policy: its Stable bucket is held in
 * vaults (v7, v8). With Stable in a pool (up to v6) the same weights would put the whole account in that pool, so the
 * choice is not offered there and the engine does not apply it.
 */
export function strategyCovers(p: Pick<PolicyVersion, 'buckets'>): boolean {
  return p.buckets.some((b) => b.id === 'stables' && b.pools.length === 0 && (b.vaults?.length ?? 0) > 0)
}

/** What an owner chose, as the operator holds it. Any other name than `vault` or `policy` is one this code cannot run. */
export type StrategyChoice = { strategy: string; policyId: string | null }

/**
 * otto/mamoru#617 (spec 019 ST-06, ST-07): the policy the engine decides with under what the owner chose, applied after
 * every setting, so none of them raises the account above it. No choice (null): `p` itself. A choice that is not known,
 * or that `p` cannot run, leaves the account buying nothing.
 */
export function withStrategy(p: PolicyVersion, choice: StrategyChoice | 'unknown' | null): PolicyVersion {
  if (choice === null) return p
  // SP-04: under `vault` there is nothing to stop, and what a choice nobody can read wants is not known: neither has a stop.
  const { stop: _none, ...rest } = p
  if (choice !== 'unknown') {
    if (choice.strategy === 'vault' && strategyCovers(p)) return { ...rest, strategy: 'vault' }
    if (choice.strategy === 'policy' && choice.policyId === p.policyId) return p
  }
  return { ...rest, strategy: 'unknown' }
}
