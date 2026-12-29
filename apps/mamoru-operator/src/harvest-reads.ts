// otto/mamoru#626: what a harvest or its sale brought, read for the reviews that follow it. The ledger (yield-receipts.ts)
// reads the same receipt at `safe`, in the snapshot loop: 16 minutes later as a median, and not at all while that loop is
// off. Until then a review took the fees for ordinary money. Kept in memory: the ledger's facts, the fee and the app's
// figure come from the stored ones alone.
//
// What cannot be read is unknown, never nothing: the review places nothing (Observation.harvestUnread) for as long as it
// takes. Each op it waits for says why, once, and one it has waited an hour for is an alert.
import { sessionNonceKey } from '@mamoru/account/sessions'
import { address, entryPointV07Abi, type Registry } from '@mamoru/registry'
import { thrownSummary } from '@mamoru/scenarios/driver/engine.ts'
import { TransactionReceiptNotFoundError, type Address, type Hex, type PublicClient } from 'viem'
import { withTimeout } from './bridge-monad.ts'
import { bookOps, bringsHarvest, harvestKey, unreadHarvests } from './harvested.ts'
import { logErr } from './metrics.ts'
import type { AccountState, StoredOp } from './state.ts'
import { FACTS_PER_TICK, factsOfReceipt, receiptRefusal, type OpFacts } from './yield-receipts.ts'

/** All the reads of one review end here: what has not answered is unread, and an exit does not wait for it. */
export const HARVEST_READ_MS = 5_000
/** A receipt that is not found is asked for again after this, then after twice that, up to HARVEST_SETTLED_MS. */
export const HARVEST_RETRY_MS = 5_000
/** What a block younger than this says is read again at each review: another block can still take its place. */
export const HARVEST_SETTLED_MS = 600_000
export const HARVEST_ALERT_MS = 3_600_000

const REFUSED = {
  'not found': 'its receipt is not found',
  later: 'its receipt is of a block past this review',
  'other transaction': 'its receipt is of another transaction',
  'no event': 'its receipt does not have the op',
} as const

type Kept = {
  /** By op (harvestKey): what was read of it, why it was refused and when to ask again, the pass that last tried, and its read under way. */
  early: Map<string, { facts: OpFacts; settled: boolean }>
  refused: Map<string, { why: string; until: number; wait: number }>
  tried: Map<string, number>
  reading: Map<string, Promise<void>>
  /** By row: the reason last logged. */
  said: Map<string, string>
  /** Rows with no outcome yet that may have landed, and why that is not known. */
  out: Map<string, string>
}
type ReadChain = Pick<PublicClient, 'getBlock' | 'getTransactionReceipt' | 'readContract'>

export class HarvestReads {
  private readonly kept = new Map<string, Kept>()
  private pass = 0

  /** `lane`: the nonce lane the engines sign on. `save`: stores what `read` wrote on the rows. */
  constructor(private readonly client: ReadChain, private readonly registry: Registry, private readonly lane: number, private readonly save: () => void, private readonly limitMs = HARVEST_READ_MS) {}

  /** The account's ops as the review that just read them counts them. */
  books(acc: AccountState, atBlock: number): StoredOp[] {
    const kept = this.kept.get(acc.accountKey)
    return bookOps(landed(acc.ops, kept?.out), atBlock, (o) => kept?.early.get(harvestKey(o))?.facts)
  }

  /** The same with the facts the ledger stored alone. */
  ledger(acc: AccountState, atBlock: number): StoredOp[] {
    return bookOps(landed(acc.ops, this.kept.get(acc.accountKey)?.out), atBlock)
  }

  /** An account that is not reviewed any more. */
  forget(accountKey: string): void {
    this.kept.delete(accountKey)
  }

  /**
   * Reads the receipts of the harvests up to `atBlock` that the ledger has not stored, FACTS_PER_TICK a review at most, the
   * one tried longest ago first. True while what any of them brought is not known.
   */
  async read(acc: AccountState, atBlock: number): Promise<boolean> {
    const end = Date.now() + this.limitMs
    const kept: Kept = this.kept.get(acc.accountKey) ?? { early: new Map(), refused: new Map(), tried: new Map(), reading: new Map(), said: new Map(), out: new Map() }
    this.kept.set(acc.accountKey, kept)
    kept.out = await this.outcomeless(acc, atBlock, end)
    const due = new Map(unreadHarvests(bookOps(landed(acc.ops, kept.out), atBlock), atBlock).map((o) => [harvestKey(o), o]))
    for (const m of [kept.early, kept.refused, kept.tried]) for (const k of m.keys()) if (!due.has(k)) m.delete(k)

    this.pass++
    const why = new Map<string, string>()
    const times = new Map<bigint, Promise<bigint>>()
    const turn = [...due]
      .filter(([k, o]) => o.txHash && o.userOpHash && !kept.early.get(k)?.settled && !(Date.now() < (kept.refused.get(k)?.until ?? 0)))
      .sort(([a], [b]) => (kept.tried.get(a) ?? 0) - (kept.tried.get(b) ?? 0))
      .slice(0, FACTS_PER_TICK)
    const reads = turn.map(([key, o]) => {
      kept.tried.set(key, this.pass)
      why.set(key, `no answer in the ${this.limitMs} ms of a review`)
      // One request of an op at a time: what an older one brings late never takes the place of a newer one's.
      const reading = kept.reading.get(key) ?? this.receipt(acc.ctx.address as Address, key, o, kept, times).finally(() => kept.reading.delete(key))
      kept.reading.set(key, reading)
      return reading.then(() => void why.delete(key), (e: unknown) => void why.set(key, `its receipt was not read: ${thrownSummary(e)}`))
    })
    // One that answers late is there for the next review.
    if (reads.length) await withTimeout(Promise.all(reads), Math.max(0, end - Date.now())).catch(() => {})

    const waits = new Map<string, string>()
    for (const o of unreadHarvests(this.books(acc, atBlock), atBlock)) {
      const key = harvestKey(o)
      if (o.txHash && o.userOpHash) waits.set(o.opId, why.get(key) ?? (kept.early.has(key) ? REFUSED.later : kept.refused.get(key)?.why) ?? `${FACTS_PER_TICK} others are read first`)
      else waits.set(o.opId, kept.out.get(o.opId) ?? (o.txHash ? 'its row has no userOp' : 'its row has no transaction'))
    }
    this.tell(acc, kept, waits)
    return waits.size > 0
  }

  /** Reads one receipt and keeps what it says of `o`, whatever the block: whether it is in a review's balances is asked of the facts (bookOps). */
  private async receipt(safe: Address, key: string, o: StoredOp, kept: Kept, times: Map<bigint, Promise<bigint>>): Promise<void> {
    const r = await this.client.getTransactionReceipt({ hash: o.txHash as Hex }).catch((e: unknown) => {
      if (e instanceof TransactionReceiptNotFoundError) return null
      throw e
    })
    const no = r ? receiptRefusal(o, r, safe, r.blockNumber, this.registry) : 'not found'
    if (!r || no === 'not found' || no === 'other transaction') {
      const wait = Math.min((kept.refused.get(key)?.wait || HARVEST_RETRY_MS / 2) * 2, HARVEST_SETTLED_MS)
      kept.refused.set(key, { why: REFUSED[no || 'not found'], until: Date.now() + wait, wait })
      kept.early.delete(key)
      return
    }
    const time = times.get(r.blockNumber) ?? this.client.getBlock({ blockNumber: r.blockNumber }).then((b) => b.timestamp)
    times.set(r.blockNumber, time)
    const at = await time
    const settled = Date.now() - Number(at) * 1_000 >= HARVEST_SETTLED_MS
    if (no) {
      // Of a settled block it is the last word.
      kept.refused.set(key, { why: REFUSED[no], until: settled ? Infinity : 0, wait: 0 })
      kept.early.delete(key)
      return
    }
    kept.refused.delete(key)
    kept.early.set(key, { facts: factsOfReceipt(o, r, safe, at, this.registry), settled })
  }

  /**
   * The harvests signed by an engine that stopped before it knew their outcome, by row: the row says so once their block is
   * safe, with the fees on the Safe since long before. One whose nonce is unspent at `atBlock` is not in these balances, nor
   * one whose nonce another op with a block has.
   */
  private async outcomeless(acc: AccountState, atBlock: number, end: number): Promise<Map<string, string>> {
    const out = new Map<string, string>()
    const carried = acc.carried ?? []
    const rows: StoredOp[] = []
    for (const o of acc.ops) {
      if (!bringsHarvest(o) || !(o.state === 'submitted' || (o.state === 'failed' && o.block === undefined && carried.some((c) => c.storedId === o.opId)))) continue
      if (o.block === undefined) rows.push(o)
      else out.set(o.opId, 'its row does not say yet how it ended')
    }
    if (!rows.length) return out
    const engineLane = sessionNonceKey(this.lane, address('SmartSession', this.registry))
    const full = (o: StoredOp) => [o.nonce, ...(o.nonces ?? [])].flatMap((seq) => (seq === undefined ? [] : [((o.nonceKey === undefined ? engineLane : BigInt(o.nonceKey)) << 64n) | BigInt(seq)]))
    const taken = new Set(acc.ops.filter((o) => o.opId.startsWith('eng-') && o.block !== undefined).flatMap(full))
    const counts = new Map<bigint, Promise<bigint>>()
    const countOf = (lane: bigint) => {
      const n = counts.get(lane) ?? withTimeout(this.client.readContract({ address: address('EntryPointV07', this.registry), abi: entryPointV07Abi, functionName: 'getNonce', args: [acc.ctx.address as Address, lane], blockNumber: BigInt(atBlock) }) as Promise<bigint>, Math.max(0, end - Date.now()))
      counts.set(lane, n)
      return n
    }
    await Promise.all(rows.map(async (o) => {
      // Every copy that was signed: any of them can be the one that landed.
      const signed = [...full(o), ...carried.flatMap((c) => (c.storedId !== o.opId || c.nonce === undefined ? [] : [c.nonce]))]
      if (!signed.length) return void out.set(o.opId, 'its row has no outcome and no nonce')
      try {
        const spent = await Promise.all(signed.filter((n) => !taken.has(n)).map(async (n) => (await countOf(n >> 64n)) > n))
        if (spent.includes(true)) out.set(o.opId, 'its nonce is spent and its row does not say yet by what')
      } catch (e) {
        out.set(o.opId, `whether it landed was not read: ${thrownSummary(e)}`)
      }
    }))
    return out
  }

  /** Says why of each op waited for, once per reason. When the wait began stays on the row, so a restart does not put its alert off. */
  private tell(acc: AccountState, kept: Kept, waits: ReadonlyMap<string, string>): void {
    let changed = false
    const old: string[] = []
    for (const id of kept.said.keys()) if (!waits.has(id)) kept.said.delete(id)
    for (const row of acc.ops) {
      const why = waits.get(row.opId)
      if (why === undefined) {
        if (row.harvestUnread) {
          delete row.harvestUnread
          changed = true
        }
        continue
      }
      const kind = why.replace(/0x[0-9a-f]+|\d+/gi, '#')
      if (kept.said.get(row.opId) !== kind) logErr(`[engine ${acc.accountKey}]`, `${row.opId}: what this harvest brought is not known, nothing is placed until it is: ${why}`)
      kept.said.set(row.opId, kind)
      if (!row.harvestUnread) {
        row.harvestUnread = { since: Date.now() }
        changed = true
      }
      if (!row.harvestUnread.told && Date.now() - row.harvestUnread.since >= HARVEST_ALERT_MS) {
        row.harvestUnread.told = true
        changed = true
        old.push(`${row.opId} (${why})`)
      }
    }
    if (old.length) logErr('[alert]', `${acc.accountKey.slice(0, 8)} places nothing: what ${old.length === 1 ? 'a harvest' : `${old.length} harvests`} brought is not known after ${HARVEST_ALERT_MS / 60_000} min: ${old.join('; ')}`)
    if (changed) this.save()
  }
}

/** The ops with those of `out` as confirmed ones: the books then take a sale of a harvest off, and add nothing for it. */
function landed(ops: readonly StoredOp[], out: ReadonlyMap<string, string> | undefined): readonly StoredOp[] {
  return out?.size ? ops.map((o) => (out.has(o.opId) ? { ...o, state: 'confirmed' as const } : o)) : ops
}
