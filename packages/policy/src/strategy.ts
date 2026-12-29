import type { PolicyVersion, Stop } from './types.ts'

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
  if (choice !== 'unknown') {
    // SP-04: under `vault` there is nothing to stop. Without the rule, the policy is the one of an account that has none.
    if (choice.strategy === 'vault' && strategyCovers(p)) {
      const { stop: _none, ...rest } = p
      return { ...rest, strategy: 'vault' }
    }
    if (choice.strategy === 'policy' && choice.policyId === p.policyId) return p
  }
  return { ...p, strategy: 'unknown' }
}

/**
 * otto/mamoru#553 (spec 021 SP-01): whether a strategy may have the automatic stop. `refused`: never, whatever a setting
 * says. `admitted`: it has none of its own and the engine setting `stop` may give it one. A `Stop`: it has that one, unless
 * the setting says another or none.
 */
export type StopDeclaration = 'refused' | 'admitted' | Stop

/**
 * SP-01: the one place that says it, by strategy: the owner's `100% vault`, and the id of every policy an account can run.
 * One that is not here is refused, so a new strategy has a stop only once somebody wrote down that it may.
 */
export const STRATEGY_STOP: Readonly<Record<string, StopDeclaration>> = {
  // Nothing in the pools to take out.
  vault: 'refused',
  // The pools policies on one chain with a Stable bucket. v8 is the one accounts run today.
  'conservador-live-v2': 'admitted',
  'conservador-live-v4': 'admitted',
  'conservador-live-v5': 'admitted',
  'conservador-live-v8': 'admitted',
  // `70 / 30`: no setting sells the held bitcoin (spec 020 HB-06).
  'conservador-live-v9': 'refused',
  // Their Monad bucket would keep its weight under a stop, so the floor would not be one.
  'conservador-live-v6': 'refused',
  'conservador-live-v7': 'refused',
  'one-auth-v4': 'refused',
  // No target weights to lower, or no Stable bucket to go to.
  'conservador-v1': 'refused',
  'conservador-live-v1': 'refused',
  'live-wmon-usdc-monad-v6': 'refused',
  'one-auth-v4-remote': 'refused',
}

/** SP-01: what the table says of the strategy `p` runs. The fork twin of a live policy is that policy. */
export function stopDeclarationOf(p: Pick<PolicyVersion, 'policyId' | 'strategy'>, table: Readonly<Record<string, StopDeclaration>> = STRATEGY_STOP): StopDeclaration {
  for (const id of p.strategy === 'vault' ? ['vault'] : [p.policyId, p.policyId.replace('-lab-', '-live-')]) if (Object.hasOwn(table, id)) return table[id]!
  return 'refused'
}

/**
 * SP-02, SP-03: the stop `p` runs, or null: the only function that decides it. The table says whether there may be one, and
 * nothing turns on what it refuses. Where there may be, the setting says which: its numbers, or none for `null`; without a
 * setting, the strategy's own.
 */
export function stopOf(p: Pick<PolicyVersion, 'policyId' | 'strategy'>, setting: Stop | null | undefined, table: Readonly<Record<string, StopDeclaration>> = STRATEGY_STOP): Stop | null {
  const declared = stopDeclarationOf(p, table)
  if (declared === 'refused') return null
  if (setting !== undefined) return setting
  return declared === 'admitted' ? null : declared
}
