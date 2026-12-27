import type { Proposal } from './types.ts'

/**
 * otto/mamoru#569, spec 016 OBK-K2: why a candidate was proposed. The same kind and pool can come from different rules (a
 * routine sale of idle volatile and the sale a release asks for are both `enter_swap` in one pool), and the class of a
 * failing candidate, safety or routine, is the rule's, never the kind's (OBK-C1).
 */
export type Origin = 'depeg-exit' | 'release' | 'chain-exit' | 'rerange' | 'merge' | 'drain' | 'harvest' | 'harvest-sale' | 'sweep' | 'idle-sale' | 'entry'

export type BackoffClass = 'safety' | 'routine'

/** OBK-K2: the origins that take money out of a position or a vault, or send it home. Never held (spec 016 (a)). */
export const SAFETY_ORIGINS: ReadonlySet<Origin> = new Set<Origin>(['depeg-exit', 'release', 'chain-exit', 'rerange', 'merge', 'drain'])

export function classOf(origin: Origin): BackoffClass {
  return SAFETY_ORIGINS.has(origin) ? 'safety' : 'routine'
}

/**
 * OBK-K1: `origin|kind|subject`. The subject names what the op acts on: the position (pool and tokenId), the swap's pool
 * and direction, the mint's pool, the vault, or the bridge's chain and remote pool. Never an amount, a fee, a liquidity
 * size, a price or a block: those move every review, and a key that moves never matches its own repeat.
 */
export function candidateKey(p: Proposal, origin: Origin): string {
  return `${origin}|${p.kind}|${subjectOf(p)}`
}

function subjectOf(p: Proposal): string {
  switch (p.kind) {
    case 'harvest':
    case 'rerange':
    case 'reduce':
    case 'increase_liquidity':
      return `${p.pool}#${p.tokenId}`
    case 'enter_swap':
      return `${p.pool}:${p.tokenIn}>${p.tokenOut}`
    case 'enter_mint':
      return p.pool
    case 'vault_deposit':
    case 'vault_redeem':
      return p.vault
    case 'bridge_out':
      return `${p.chainId}:${p.pool}`
  }
}

/** The pool a key's fingerprint watches (OBK-R1): the proposal's pool, or the vault for a vault op. */
export function keyPool(p: Proposal): string {
  return p.kind === 'vault_deposit' || p.kind === 'vault_redeem' ? p.vault : p.pool
}

/**
 * OBK-G: candidate keys that wait out their backoff this review. `decide` steps over each candidate whose key is here and
 * offers the next one; absent or empty, `decide` is what it was (spec 016 I7).
 */
export type Backoff = { blocked: ReadonlySet<string> }
