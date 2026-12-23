import type { PolicyVersion } from './types.ts'

/**
 * otto/mamoru#617 (spec 019 ST-02): whether `100% vault` means anything under this policy: its Stable bucket is held in
 * vaults (v7, v8). With Stable in a pool (up to v6) the same weights would put the whole account in that pool, so the
 * choice is not offered there and the engine does not apply it.
 */
export function strategyCovers(p: Pick<PolicyVersion, 'buckets'>): boolean {
  return p.buckets.some((b) => b.id === 'stables' && b.pools.length === 0 && (b.vaults?.length ?? 0) > 0)
}
