// otto/mamoru#501: funding's Safe read, kept while the chain tail sees nothing of the Safe move.
//
// The tail (chain-tail.ts) reads, near the head, the selections it is given. For each Safe funding shows, it is given
// three: every log the Safe itself emits (an execution of the owner or of a module, ETH received, its setup when it is
// deployed), and every Transfer to or from the Safe of a contract whose balance funding reads (the pools' tokens, the
// USDC vaults' shares, the position NFTs). Any log of those, or any log the tail reads that names the Safe in a topic,
// says the account moved: its funding read is dropped. A reorg drops every one.
//
// A read is kept up to FUNDING_TAIL_MS only while the tail watches all three selections from the read's block on
// (ChainTail.watching) and nothing the tail told of the Safe is newer than that block (a provider behind the tail).
// Otherwise the operator's shorter ages apply, as without the tail.
import { address, entry, type Registry } from '@mamoru/registry'
import type { ChainTail, TailEvent } from './chain-tail.ts'
import { usdcPools, usdcVaults } from './chain.ts'
import type { RpcLog, Selection } from './hypersync.ts'

/** How old funding's Safe read may be while the tail watches the Safe. */
export const FUNDING_TAIL_MS = 5 * 60_000

export const TRANSFER_TOPIC = '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef'

export type TailWatch = Pick<ChainTail, 'learn' | 'watching' | 'onLogs'>

/** The contracts whose balance of a Safe funding reads (chain.ts readSafe): the pools' tokens, the USDC vaults, the position NFTs. */
export function fundingTokens(registry: Registry): string[] {
  const names = new Set<string>(['NonfungiblePositionManager', ...usdcVaults(registry)])
  for (const p of usdcPools(registry)) {
    const e = entry(p, registry)
    if (e.token0) names.add(e.token0)
    if (e.token1) names.add(e.token1)
  }
  return [...new Set([...names].map((n) => address(n, registry).toLowerCase()))].sort()
}

const topicOf = (a: string) => `0x${a.slice(2).toLowerCase().padStart(64, '0')}`
const ADDRESS_TOPIC = /^0x0{24}([0-9a-f]{40})$/

/** The three selections that see `safe` move (see the head of this file). */
export function safeSelections(safe: string, tokens: readonly string[]): Selection[] {
  const s = safe.toLowerCase()
  return [
    { address: [s], topics: [] },
    { address: [...tokens], topics: [[TRANSFER_TOPIC], [topicOf(s)]] },
    { address: [...tokens], topics: [[TRANSFER_TOPIC], [], [topicOf(s)]] },
  ]
}

/** Every address `log` names: its emitter, and each indexed topic that is an address word. */
export function addressesOf(log: RpcLog): string[] {
  const out = [log.address.toLowerCase()]
  for (const t of log.topics.slice(1)) {
    const m = ADDRESS_TOPIC.exec(t.toLowerCase())
    if (m) out.push(`0x${m[1]}`)
  }
  return out
}

/**
 * The Safes funding shows, as the tail sees them. `moved(accountKey)` is called for each account a log names (or every
 * account, on a reorg); the operator drops its funding read then.
 */
export class FundingTailWatch {
  /** Safe (lowercase) to the accounts whose funding read it. Bounded by the Safes the operator serves. */
  private readonly safes = new Map<string, Set<string>>()
  /** Safe (lowercase) to the newest block of a log the tail told of it. */
  private readonly lastAt = new Map<string, bigint>()
  private readonly stop: () => void

  constructor(
    private readonly tail: TailWatch,
    private readonly tokens: readonly string[],
    private readonly moved: (accountKey: string) => void,
  ) {
    this.stop = tail.onLogs((e) => this.onEvent(e))
  }

  /** Asks the tail to read `safe` from `block` (a funding read's block) on, for `accountKey`; again on every read, so it stays asked. */
  watch(accountKey: string, safe: string, block: bigint): void {
    const s = safe.toLowerCase()
    let keys = this.safes.get(s)
    if (!keys) this.safes.set(s, (keys = new Set()))
    keys.add(accountKey)
    for (const sel of safeSelections(s, this.tokens)) this.tail.learn(sel, block)
  }

  /** Whether a read of `safe` at `block` may be kept up to FUNDING_TAIL_MS (see the head of this file). */
  covers(safe: string, block: bigint): boolean {
    const s = safe.toLowerCase()
    if (!this.safes.has(s)) return false
    const last = this.lastAt.get(s)
    if (last !== undefined && last > block) return false
    return safeSelections(s, this.tokens).every((sel) => this.tail.watching(sel, block))
  }

  close(): void {
    this.stop()
  }

  private onEvent(e: TailEvent): void {
    if (e.reorg) {
      for (const keys of this.safes.values()) for (const k of keys) this.moved(k)
      return
    }
    const touched = new Set<string>()
    for (const l of e.logs) {
      const b = BigInt(l.blockNumber)
      for (const a of addressesOf(l)) {
        const keys = this.safes.get(a)
        if (!keys) continue
        const prev = this.lastAt.get(a)
        if (prev === undefined || prev < b) this.lastAt.set(a, b)
        for (const k of keys) touched.add(k)
      }
    }
    for (const k of touched) this.moved(k)
  }
}
