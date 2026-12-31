// otto/mamoru#649 (spec 023 SP-05 to SP-08): an account whose whole history is known, and the automatic stop beside it.
//
// A history is a list of steps in the order they happened: prices, money, trades, receipts that come late, reads that fail, restarts,
// a disk that does not write. The operator's own book sees of it what an operator sees. The truth is one number, the account over its
// high: **only a price moves it**, money that comes or goes does not. The share is worked out from it here again, from the text of the
// spec and not from `stopStep`. What no read can tell (whether a price moved before or after a withdrawal) makes a range of it: from
// the worst order there can have been up to the true one. So the stop may see more of a fall than there was, never less.
//
// Not in it: ranges that are left (their own tests), one pool's wrong price (spec 023, the owners' choice), an engine operation that
// lands after the price moved, and a price that comes back between two reads with a movement in the middle.
import { setSystemTime, spyOn } from 'bun:test'
import { stopPricesOf, stopWorthAt, type Observation } from '@mamoru/decide'
import type { Stop } from '@mamoru/policy'
import type { StoredOp } from '../src/state.ts'
import { BLIND, SENT, STABLES, V8, world } from './stop-world.ts'
import { DAY, WETH } from './hold-world-618.ts'

export type Step =
  /** Both pools, in ticks of the token. */
  | { do: 'price'; ticks: number }
  /** The price that leaves the limit of SP-05 at this many bps. */
  | { do: 'edge'; limit: number }
  /** USDC sent to the Safe, a part of the account. `early`: its log is read one read before its balance. `unseen`: by none. */
  | { do: 'in'; part: number; how: 'seen' | 'early' | 'unseen' }
  /** WETH sent to the Safe. */
  | { do: 'token'; part: number }
  /** Money out, a part of the account, cash first. `sent`: through Mamoru, and its outcome is not read. `other`: another wallet. */
  | { do: 'out'; part: number; how: 'mamoru' | 'sent' | 'other' }
  /** The withdraw screen: `false`, left open; `true`, sent and not run. */
  | { do: 'nothing'; sent: boolean }
  /** `engine`: right after the read, to the share in force (`to`) or a part of the account. `late`: its receipt is not read. `other`: another wallet. `exit`: the engine, while the stop is not read. */
  | { do: 'trade'; who: 'engine' | 'other' | 'exit'; part: number | 'share'; cost: number; late?: true }
  /** An operation of the engine that reverted. */
  | { do: 'reverted' }
  /** A part of the fees put in savings; `late`: until `receipt`, nobody knows they are. */
  | { do: 'harvest'; part: number; late: boolean }
  | { do: 'receipt' }
  | { do: 'interest'; part: number }
  /** All the cash turned into USDT with another wallet, and back. */
  | { do: 'usdt'; back: boolean }
  /** The first TWAP of the pool of USDT, which has no weight. */
  | { do: 'twap' }
  | { do: 'crash' }
  | { do: 'disk'; fails: boolean }
  /** Somebody asks for a new high. */
  | { do: 'rearm' }
  | { do: 'read'; how: 'whole' | 'blind' | 'no-twap' | 'again' | 'behind' | 'throws'; seconds: number }

/** `owed`: fees not collected yet, which the account counts. */
export type History = { reentry: Stop['reentry']; stable: number; weth: number; each: number; owed: number; steps: Step[] }
export type Rule = 'buys at zero' | 'opens by itself' | 'high' | 'share' | 'counts' | 'alert' | 'throws'
export type Failure = { rule: Rule; said: string; step: number }
/**
 * What the reads that agreed looked like. `under`, `over`: how far from the truth, in parts of the high. `kept`, `bought`: at a true share
 * of 0 it kept one, or bought, after an interval in which two movements that nobody told it of hid each other (`hides`): the one thing
 * the rule of zero does not ask, because no read shows it.
 */
export type Seen = { counted: number; zeros: number; locked: number; kept: number; bought: number; gained: number; under: number; over: number }
export const NONE: Seen = { counted: 0, zeros: 0, locked: 0, kept: 0, bought: 0, gained: 0, under: 0, over: 0 }

const [FLOOR, TIMES, WEIGHT, FULL] = [0.85, 2, 0.5, 6000]
const DUST = 0.1
/** Its pool is one tick from 1. */
const USDT = 1 / 1.0001
const slackOf = (value: number) => value / 200 + 0.1
const near = (x: number) => Math.floor(x * 0.95)
const down = (x: number) => x - (x % 500)

/** SP-05: the limit in bps of the volatile weight, with the account at `rho` of its high, of which `gone` of `decayDays` has passed. */
const limitOf = (rho: number, gone: number) => {
  const high = rho >= 1 ? 1 : 1 / rho - (1 / rho - 1) * gone
  return Math.max(0, Math.floor(((1 - FLOOR * high) * TIMES * 10_000) / WEIGHT + 1e-7))
}

/** One way the account can stand by the spec: between `lo` and `hi` of its high, made between two times, and the share in force. */
type State = { lo: number; hi: number; since: [number, number]; share: number; zeros: 0 | 1 | 2; under: boolean }
const START = (now: number): State => ({ lo: 1, hi: 1, since: [now, now], share: FULL, zeros: 0, under: false })
/** `below`, `above`: the price under its 7-day average, and back over it at two reads. */
type Read = { lo: number; hi: number; now: number; reentry: Stop['reentry']; rearm: number | null; below: boolean; above: boolean }

/** Every state the spec allows after a read that counts, from one before it. */
function after(s: State, r: Read): State[] {
  const [lo, hi] = [s.lo * r.lo, s.hi * r.hi]
  // What goes up needs two reads: this one and the one before it.
  const agreed = [Math.min(s.lo, lo), Math.min(s.hi, hi)] as const
  const again: State = { lo: Math.max(1, r.lo), hi: Math.max(1, r.hi), since: [r.now, r.now], share: FULL, zeros: 0, under: false }
  const under = s.under || r.below
  const back = under && r.above
  const span = typeof r.reentry === 'object' ? r.reentry.decayDays * DAY : Infinity
  const old = s.since.map((t) => Math.min(1, (r.now - t) / span)) as [number, number]
  if (r.rearm !== null && s.since[1] < r.rearm) return [again]
  const mayRise = s.zeros !== 2 && agreed[1] >= 1
  const may = mayRise || old[0] >= 1 || back
  // Just at its high, a raw unit decides whether it is a new one.
  const must = old[1] >= 1 || (mayRise && agreed[0] >= 1 + 1e-6) || back
  if (must) return [again]
  const out: State[] = may ? [again] : []
  const limit = [limitOf(lo, Math.min(...old)), limitOf(hi, Math.max(...old))] as const
  const next = [limitOf(agreed[0], Math.min(...old)), limitOf(agreed[1], Math.max(...old))] as const
  const shares = new Set<number>()
  // It goes down once the limit is 1/20 under it, to the step under the limit.
  if (limit[0] < near(s.share)) for (let x = down(limit[0]); x <= Math.min(limit[1], near(s.share) - 1); x += 500) shares.add(x)
  // It goes up once the limit of both reads is 1/20 over a step.
  if (limit[1] >= near(s.share)) for (let x = down(near(next[0])); x <= near(next[1]); x += 500) shares.add(Math.max(s.share, x))
  for (const x of s.zeros === 2 ? [0] : shares) {
    const at = (zeros: 0 | 1 | 2) => out.push({ lo, hi, since: s.since, share: x, zeros, under })
    // SP-08: one read that leaves nothing and a good one after it are not the end.
    if (r.reentry !== 'hand' || x > 0) at(0)
    else if (s.zeros === 2) at(2)
    else {
      if (limit[0] < 500) at(s.zeros === 1 ? 2 : 1)
      if (limit[1] >= 500) at(0)
    }
  }
  return out
}

const same = (a: State, b: State) => a.share === b.share && a.zeros === b.zeros && a.lo === b.lo && a.hi === b.hi && a.since[0] === b.since[0] && a.under === b.under
const unique = (xs: State[]) => xs.filter((x, i) => xs.findIndex((y) => same(x, y)) === i)

type Holds = { vault: number; usdc: number; weth: number; each: number; owed: number; usdt: number; tagged: number }

/** What one unit of each is worth to the operator at tick 0: its pools are a part of a tick off. */
const UNIT = (() => {
  const w = world()
  const of = (x: { weth?: number; each?: number }) => { const obs = w.seen(x); return Number(stopWorthAt(obs, stopPricesOf(obs), V8)) / 1e12 }
  return { weth: of({ weth: 1e6 }), each: of({ each: 1e6 }) }
})()

/** Runs a history. Null: the stop did what the truth asks, within the bounds of SP-06. */
export async function play(h: History, seen: Seen = { ...NONE }, ignore: readonly Rule[] = []): Promise<Failure | null> {
  const said: string[] = []
  const spies = [spyOn(console, 'error').mockImplementation((...a: unknown[]) => void said.push(a.join(' '))), spyOn(console, 'log').mockImplementation(() => {})]
  let stop: Stop = { floorBps: 8500, multiplier: 2, reentry: h.reentry }
  const w = world(stop)
  let now = Number(w.seen({}).block.timestamp)
  let holds: Holds = { vault: h.stable, usdc: 0, weth: h.weth, each: h.each, owed: h.owed, usdt: 0, tagged: 0 }
  let [ticks, usdtPriced] = [0, false]
  /** A position 12,000 ticks each side of where it was put in, over what it was worth there. */
  const wide = (d: number) => {
    const [s, a] = [1.0001 ** (d / 2), 1.0001 ** -6000]
    return (s <= a ? s * s * (1 / a - a) : s >= 1 / a ? 1 / a - a : 2 * s - a - a * s * s) / (2 - 2 * a)
  }
  const volatile = (x: Holds, d: number) => UNIT.weth * x.weth * 1.0001 ** d + UNIT.each * x.each * wide(d)
  const cashOf = (x: Holds) => x.vault + Math.max(0, x.usdc - x.tagged)
  /** `priced`: whether USDT had a price at that moment. */
  const worth = (x: Holds & { priced?: boolean }, d = ticks) => cashOf(x) + x.owed + ((x.priced ?? usdtPriced) ? x.usdt * USDT : 0) + volatile(x, d)

  // The truth of the interval since the last read that counted: what the prices did in the true order, what the account held on the way.
  let gap = { rho: 1, plain: 1, from: ticks, was: worth(holds), held: [{ ...holds, priced: usdtPriced }], seen: 0, ins: 0, outs: 0, turn: 0, known: usdtPriced, paid: 0, bought: 0, sold: 0, cost: 0, engine: false, earned: 0, untold: 0, secret: [] as number[] }
  let states: State[] = []
  let exact: State | null = null
  /** The truth, and what SP-06 takes for a gain in it: money that nobody told, up to the slack, and what a swap cost. */
  let most: State[] = []
  let empty = false
  let average = { tick: 0, from: 0, at: 0, up: 0 }
  let rearm: number | null = null
  let share = FULL
  let last = { block: -1, time: 0, counted: false }
  let [cursor, n] = [0, 0]
  let blur = false
  /** Since a restart there was no review yet: nothing trades. */
  let restarted = false
  const waiting: { row: StoredOp; usdc: number; block: number }[] = []
  /** `at`: in which of `gap.held` it is first; a gift is one that no operation of the account brought. */
  const came: { usdc: number; block: number; tx: string; gift?: true; at?: number }[] = []
  const early = new Map<number, (typeof came)[number]>()
  /** The harvests known to be savings, by their own block. */
  const tags: { block: number; usdc: number }[] = []
  /** The last read that held less than those: what the books had by then is all they will ever have of it. */
  let cut = -1

  const flow = (change: Partial<Holds>) => {
    // At the prices there are and at those of the last read, whichever says more.
    const before = [worth(holds), worth(holds, gap.from)]
    holds = { ...holds, ...change }
    const by = [worth(holds) - before[0]!, worth(holds, gap.from) - before[1]!]
    gap.ins += Math.max(0, ...by)
    gap.outs += Math.max(0, ...by.map((x) => -x))
    gap.held.push({ ...holds, priced: usdtPriced })
  }
  /** The operator writes an operation as it happens, whatever the stop does. */
  const row = (x: Partial<StoredOp>) => {
    const o = { updatedAt: new Date(now * 1000).toISOString(), txHash: `0xab${++n}`, ...x } as StoredOp
    w.acc.ops.push(o)
    write()
    return o
  }
  const write = () => {
    if (!w.disk.fails) (w.o as unknown as { store: { save(): void } }).store.save()
  }
  /** What the row of a swap says it was for, in raw units: `buys` USDC of WETH, or sold when it is under 0. */
  const swap = (buys: number, p: number) => {
    const [usdc, weth] = [String(Math.round(Math.abs(buys) * 1e6)), String(w.seen({ weth: Math.abs(buys) / p }).balances.WETH)]
    return buys > 0 ? { tokenIn: 'USDC', tokenOut: 'WETH', amountIn: usdc, amountOut: weth } : { tokenIn: 'WETH', tokenOut: 'USDC', amountIn: weth, amountOut: usdc }
  }
  const pay = (usdc: number, how: 'seen' | 'early' | 'unseen') => how !== 'unseen' && came.push({ usdc, block: w.block, tx: `0xdd${++n}`, gift: true, at: gap.held.length })
  const fall = (d: number) => {
    // One way in an interval, once something moved in it: what comes back is not seen by any read (SP-06, in the limits).
    if (gap.turn > 0 && gap.held.length > gap.turn && (ticks - gap.from) * d < 0) return
    if (d !== 0 && gap.turn === 0) gap.turn = gap.held.length
    const before = worth(holds)
    ticks = Math.max(-20_000, Math.min(20_000, ticks + d))
    // An account under the dust is an emptied one: what is left of it falls as a part of that.
    const by = 1 + (worth(holds) - before) / Math.max(DUST, before)
    gap.rho *= by
    gap.plain *= by
  }
  const fails = (rule: Rule, step: number, text: string): Failure => ({ rule, step, said: text })

  try {
    let at = 0
    while (at < h.steps.length) {
      // The steps up to the next review, each in its own block of the interval.
      let end = at
      while (end < h.steps.length && h.steps[end]!.do !== 'read') end++
      if (end === h.steps.length) break
      const read = h.steps[end] as Extract<Step, { do: 'read' }>
      const seconds = Math.max(read.how === 'again' && end === at ? 0 : 2 * (end - at + 2), read.how === 'again' && end === at ? 0 : read.seconds)
      const blocks = Math.floor(seconds / 2)
      const start = { block: w.block, time: now }
      let done = 0
      for (let i = at; i < end; i++) {
        const s = h.steps[i]!
        const to = start.block + (i === at ? 1 : Math.floor((blocks * (i - at + 1)) / (end - at + 1)))
        if (to > w.block) w.later(to - w.block, (to - w.block) * 2)
        now = start.time + (w.block - start.block) * 2
        setSystemTime(new Date(now * 1000))
        const value = worth(holds)
        const p = UNIT.weth * 1.0001 ** ticks
        // An operation is written before it is sent, and so is what is read of it.
        if (w.disk.fails && (s.do === 'receipt' || s.do === 'harvest' || s.do === 'reverted' || (s.do === 'out' && s.how !== 'other') || (s.do === 'trade' && s.who !== 'other'))) continue
        if (s.do === 'price') fall(s.ticks)
        if (s.do === 'edge' && exact && value > 0) {
          const want = exact.lo * gap.rho
          const cash = value - volatile(holds, ticks)
          let [a, b] = [-20_000, 20_000]
          while (b - a > 1) {
            const mid = Math.floor((a + b) / 2)
            if (limitOf((want * (cash + volatile(holds, mid))) / value, 0) < s.limit) a = mid
            else b = mid
          }
          if (Math.abs(b) < 19_999) fall(b - ticks)
        }
        if (s.do === 'in') {
          const known = early.get(i)
          const usdc = known?.usdc ?? s.part * Math.max(value, 100)
          if (known) known.at = gap.held.length
          if (s.how === 'unseen') gap.untold++, gap.secret.push(gap.held.length)
          else gap.seen += usdc
          if (!early.has(i)) pay(usdc, s.how === 'early' ? 'seen' : s.how)
          flow({ usdc: holds.usdc + usdc })
        }
        if (s.do === 'token') {
          const usdc = s.part * Math.max(value, 100)
          gap.untold++
          gap.secret.push(gap.held.length)
          flow({ weth: holds.weth + usdc / p })
        }
        if (s.do === 'out') {
          let left = (s.part >= 0.97 ? 1 : s.part) * value
          const amount = left
          const next = { ...holds }
          const take = (most: number) => { const x = Math.min(left, Math.max(0, most)); left -= x; return x }
          next.vault -= take(next.vault)
          // Ten raw units more than the savings stay: with the same to the unit, a rounding decides what the savings books keep.
          next.usdc -= take(next.usdc - next.tagged - 1e-5)
          if (usdtPriced) next.usdt -= take(next.usdt * USDT) / USDT
          next.weth -= take(next.weth * p) / p
          if (next.each > 0) next.each -= take(UNIT.each * next.each * wide(ticks)) / (UNIT.each * wide(ticks))
          next.owed -= take(next.owed)
          if (s.part >= 0.97) Object.assign(next, { vault: 0, usdc: Math.min(next.tagged + 1e-5, next.usdc), weth: 0, each: 0, owed: 0, ...(usdtPriced ? { usdt: 0 } : {}) })
          if (amount > 0) {
            if (s.how !== 'other') row({ opId: `own-${++n}-transfer`, kind: 'transfer', state: 'confirmed', block: w.block, safeNonce: String(n), amountUsdc: String(Math.round(amount * 1e6)), ...(s.how === 'sent' ? { ...SENT, safeNonce: String(1000 + n) } : {}) } as Partial<StoredOp>)
            if (s.how === 'mamoru') gap.paid += amount
            else gap.untold++
            flow(next)
          }
        }
        if (s.do === 'nothing') row({ opId: `own-${++n}-transfer`, kind: 'transfer', safeNonce: String(1000 + n), ...(s.sent ? { ...SENT, safeNonce: String(1000 + n) } : { state: 'proposed' }) } as Partial<StoredOp>)
        if (s.do === 'reverted') row({ opId: `eng-1-1-${++n}-swap`, kind: 'enter', state: 'failed', code: 'EXEC_INNER_REVERT', block: w.block } as Partial<StoredOp>)
        if (s.do === 'trade') {
          // The engine trades on a read that counted, before anything else happens.
          const first = last.counted && done === 0 && gap.held.length === 1 && gap.from === ticks
          const target = s.part === 'share' ? (value * WEIGHT * share) / 10_000 - volatile(holds, ticks) : s.part * value
          const cash = cashOf(holds)
          const buys = Math.max(-holds.weth * p, Math.min(target, cash * 0.99))
          if (Math.abs(buys) > 0.5 && (s.who === 'other' || (!restarted && (s.who === 'engine' ? first : !last.counted && buys < 0)))) {
            const cost = Math.min(Math.abs(buys) * s.cost, Math.max(0, cash - Math.max(0, buys)))
            const out = Math.max(0, buys) + cost
            const next = { ...holds, weth: holds.weth + buys / p, vault: holds.vault - Math.min(holds.vault, out), usdc: holds.usdc - (out - Math.min(holds.vault, out)) + Math.max(0, -buys) }
            if (s.who !== 'other') {
              const o = row({ opId: `eng-1-1-${++n}-swap`, kind: 'enter', ...(s.late ? { state: 'submitted', txHash: undefined } : { state: 'confirmed', block: w.block }), step: 'enter_swap', ...swap(buys, p) } as Partial<StoredOp>)
              gap.bought += Math.max(0, buys) / p
              gap.sold -= Math.min(0, buys) / p
              gap.cost += cost
              gap.engine = true
              if (s.late) gap.untold++, waiting.push({ row: o, usdc: 0, block: w.block })
              // What a sale pays the Safe is a transfer of USDC too.
              if (buys < 0) came.push({ usdc: -buys, block: w.block, tx: o.txHash ?? `0xee${n}` })
              // Until its receipt is read, it is one that somebody sent.
              if (buys < 0 && s.late) (gap.ins -= buys), (gap.outs -= buys)
            } else gap.untold++
            flow(next)
          }
        }
        if (s.do === 'harvest') {
          const usdc = s.part * holds.owed
          if (usdc < 0.01) continue
          const fees = (x: number) => ({ fees: [{ pool: WETH.name, fee0: '0', fee1: String(Math.round(x * 1e6)) }] })
          const o = row({ opId: `eng-1-1-${++n}-harvest`, kind: 'harvest', step: 'harvest', state: 'confirmed', block: w.block, savingsIn: true, ...(s.late ? {} : { facts: fees(usdc) }) } as unknown as Partial<StoredOp>)
          if (s.late) waiting.push({ row: Object.assign(o, { want: fees(usdc) }), usdc, block: w.block })
          else tags.push({ block: w.block, usdc })
          if (s.late) gap.untold++
          gap.engine = true
          flow({ usdc: holds.usdc + usdc, owed: holds.owed - usdc, tagged: holds.tagged + (s.late ? 0 : usdc) })
        }
        if (s.do === 'receipt') {
          for (const { row: o, usdc, block } of waiting.splice(0)) {
            const real = w.acc.ops.find((x) => x.opId === o.opId)!
            if (usdc) Object.assign(real, { facts: (o as unknown as { want: unknown }).want })
            else Object.assign(real, { state: 'confirmed', block })
            // Known to be savings, whether it is still there or not.
            if (usdc) (gap.ins += usdc), gap.untold++
            if (usdc && real.block! > cut) {
              const was = cashOf(holds)
              flow({ tagged: holds.tagged + usdc })
              tags.push({ block: real.block!, usdc })
              // What is not on the Safe any more is taken from the next money that comes: it leaves the account all the same.
              gap.outs += usdc - was + cashOf(holds)
            }
          }
          write()
        }
        if (s.do === 'interest' && value > 0) {
          const gain = s.part * value
          gap.earned += gain
          gap.rho *= (value + gain) / value
          flow(holds.vault > 0 ? { vault: holds.vault + gain } : { owed: holds.owed + gain })
        }
        if (s.do === 'usdt') {
          const x = s.back ? holds.usdt : cashOf(holds) - Math.min(1e-5, holds.usdc - Math.min(holds.tagged, holds.usdc))
          // Out to a token with no price and back in one interval: nothing left the account, and nothing says it did.
          if (x > 0 && !(s.back && !usdtPriced && gap.held[0]!.usdt === 0)) {
            gap.untold++
            // With no price it was in no value: that is money nobody told.
            if (s.back && !usdtPriced) gap.secret.push(gap.held.length)
            flow(s.back ? { usdt: 0, usdc: holds.usdc + x * USDT } : { usdt: holds.usdt + x / USDT, vault: 0, usdc: Math.min(holds.tagged + 1e-5, holds.usdc) })
          }
        }
        // What went out to it in this interval has not left by any price there was: it waits for the next one.
        if (s.do === 'twap' && !usdtPriced && (holds.usdt === 0 || gap.held[0]!.usdt > 0)) {
          usdtPriced = true
          if (holds.usdt > 0) (gap.ins += holds.usdt * USDT), gap.untold++, gap.held.push({ ...holds, priced: true })
        }
        if (s.do === 'crash' && w.disk.file && JSON.parse(w.disk.file).accounts) {
          restarted = true
          const { ops, savingsCuts } = w.acc
          w.crash()
          Object.assign(w.acc, { ops, ...(savingsCuts ? { savingsCuts } : {}) })
        }
        if (s.do === 'disk') w.disk.fails = s.fails
        if (s.do === 'rearm') (stop = { ...stop, rearmAt: now }), w.set(stop, { versionId: ++n, source: 'd1' }), (rearm = now)
        if (s.do !== 'crash' && s.do !== 'disk') done++
      }
      if (start.block + blocks > w.block) w.later(start.block + blocks - w.block, (start.block + blocks - w.block) * 2)
      now = start.time + (w.block - start.block) * 2
      setSystemTime(new Date(now * 1000))

      // The review. The log of a deposit may be of a later block than the balances beside it.
      for (let i = end + 1; i < h.steps.length && h.steps[i]!.do !== 'read'; i++) {
        const s = h.steps[i]!
        if (s.do !== 'in' || s.how !== 'early') continue
        early.set(i, { usdc: s.part * Math.max(worth(holds), 100), block: w.block + 1, tx: `0xdd${++n}`, gift: true })
        came.push(early.get(i)!)
        break
      }
      // An older block than the last one read, from a provider that lags.
      const kept = (w.acc.stop?.book?.last.block ?? -1) as number
      const behind = read.how === 'behind' && kept >= 0 ? w.block - kept + 1 : 0
      if (behind) w.later(-behind, -behind * 2)
      const x = { stable: holds.vault, usdc: holds.usdc, weth: holds.weth, each: holds.each, by: 1.0001 ** ticks }
      const base = w.seen(x)
      const over: Partial<Observation> = {
        positions: [...base.positions, ...(holds.owed > 0.000001 ? [{ tokenId: 9n, pool: WETH.name, tickLower: WETH.tick - 12_000, tickUpper: WETH.tick + 12_000, liquidity: 0n, collectable0: 0n, collectable1: BigInt(Math.round(holds.owed * 1e6)), principalOwed0: 0n, principalOwed1: 0n, managed: true } as Observation['positions'][number]] : [])],
        balances: { ...base.balances, USDT: BigInt(Math.round(holds.usdt * 1e6)) },
        pools: base.pools.map((p) => (p.name === STABLES.name && !usdtPriced ? { ...p, twapTick: null } : p.name === WETH.name && read.how === 'no-twap' ? { ...p, twapTick: null } : p)),
        deposits: came.filter((d) => d.block > cursor).map((d) => ({ token: 'USDC', amount: BigInt(Math.round(d.usdc * 1e6)), block: BigInt(d.block), txHash: d.tx as `0x${string}`, logIndex: 0, safe: true })) as Observation['deposits'],
        ...(read.how === 'blind' ? BLIND : {}),
      }
      const before = kept
      let r: Awaited<ReturnType<typeof w.review>> | null = null
      let thrown = ''
      try {
        if (read.how === 'throws') throw new Error('the node did not answer')
        r = await w.review(x, over)
      } catch (e) {
        thrown = String(e)
        // As the loop of the operator does with a review that failed.
        try {
          ;(w.o as unknown as { stopNotRead(a: unknown, o: null, why: string): null }).stopNotRead(w.acc, null, 'the review failed')
        } catch (e2) {
          if (!w.disk.fails) return fails('throws', end, String(e2))
        }
      }
      if (behind) w.later(behind, behind * 2)
      restarted = false
      if (thrown && read.how !== 'throws' && !w.disk.fails) return fails('throws', end, thrown)
      // A log is read until its block is safe. One that only a read that did not count saw is a deposit nobody told the book of.
      if (r && r.stop !== null) for (const d of came) if (d.gift && d.block > before && d.block <= cursor) (gap.seen -= d.usdc), gap.untold++, gap.secret.push(d.at ?? 0)
      if (r) for (const d of came) if (d.block <= w.block - 150) cursor = Math.max(cursor, d.block)
      // The savings books never hold more than the Safe did, of what they had at the block of this read.
      const since = tags.reduce((t, x) => t + (x.block > w.block - behind ? x.usdc : 0), 0)
      if (read.how !== 'throws' && holds.tagged - since > holds.usdc + 5e-7) (holds.tagged = holds.usdc + since), (cut = w.block - behind)
      at = end + 1

      const value = worth(holds)
      const hidden = Math.round(holds.usdt * 1e6) > 0 && !usdtPriced && value < DUST
      const counted = r !== null && r.stop !== null
      const should = read.how !== 'blind' && read.how !== 'no-twap' && read.how !== 'throws' && w.block - behind > before
      if (counted && !should && !ignore.includes('counts')) return fails('counts', end, `a read that is not whole or not later counted (${read.how})`)
      if (!counted && should && !w.disk.fails && !hidden && !ignore.includes('counts')) return fails('counts', end, `a whole read of a later block did not count: ${w.acc.stop?.unread?.why}`)
      if (!counted) {
        last.counted = false
        // Told: 30 minutes without a read that counts, and at once when the prices take 0.5 % of the account.
        const told = said.some((x) => x.includes('is not protecting this account ('))
        if (last.time > 0 && now - last.time > 1_800 && !told && !ignore.includes('alert')) return fails('alert', end, `${Math.round((now - last.time) / 60)} minutes without a read that counts and nobody was told`)
        const priced = read.how === 'blind' && gap.was > 1 ? worth(gap.held[0]!, ticks) / gap.was : 1
        // A review that failed has no prices.
        if (priced < 0.994 && last.time > 0 && !thrown && !ignore.includes('alert') && !said.some((x) => x.includes('and prices took'))) return fails('alert', end, `the prices took ${((1 - priced) * 100).toFixed(1)}% while it is not read and nobody was told`)
        continue
      }
      if (!r!.value || Math.abs(r!.value - value) > 0.02 + value / 5_000) if (value >= DUST) throw new Error(`the oracle holds ${value} and the operator reads ${r!.value}`)
      last = { block: w.block, time: now, counted: true }
      said.length = 0
      seen.counted++
      share = r!.share!

      // `hand`: out whole at two reads in a row. Only a person or an account that was emptied opens it.
      const start0 = !exact || empty
      const out = !start0 && states.every((x) => x.zeros === 2) && !(rearm !== null && exact!.since[1] < rearm) && (value >= DUST || hidden)
      if (out && share > 0 && !ignore.includes('opens by itself')) return fails('opens by itself', end, `it was at 0 for two reads and is at ${share}, with ${value.toFixed(2)} in the account`)
      if (hidden) continue

      // The average of `ema`: one, since both pools move together.
      const prev = average.up
      const fresh = !exact
      const mean = fresh ? ticks : average.tick + (1 - Math.exp(-(now - average.at) / (3.5 * DAY))) * (ticks - average.tick)
      const from = fresh ? now : average.from
      const known = now - from >= DAY
      const [below, above] = [h.reentry === 'ema' && known && ticks < mean, h.reentry === 'ema' && known && Math.min(ticks, prev) >= mean]
      average = { tick: mean, from, at: now, up: ticks }

      if (start0 || value < DUST) {
        exact = START(now)
        blur = false
        states = [exact]
        most = [exact]
      } else {
        // Every order there can have been. What the prices did to what it held at some moment, over the least there was of the account in
        // a fall and over the most in a rise, is the lower end. The truth is the upper one.
        // Raw units, and one satoshi of a position in cbBTC at each end, at the price there is.
        const unit = h.each > 0 ? 2e-3 * Math.max(1, 1.0001 ** Math.max(ticks, gap.from)) : 4e-6
        const g = gap
        const waysOf = () => g.held.map((x) => (worth(x, g.from) > DUST ? worth(x, ticks) / worth(x, g.from) : 1))
        /**
         * What the prices did as far as the operator can know: what it held at both ends, what the engine bought, what was paid out here
         * and what is known to have come in. `hides`: at some moment they took more of the account than any of that says, which takes a
         * movement that nobody told and another one beside it.
         */
        const at = (x: Holds) => ({ v: volatile(x, g.from), by: volatile(x, ticks) - volatile(x, g.from), calm: cashOf(x) + x.owed + (g.known ? x.usdt * USDT : 0) })
        /** What the engine traded on what it held at the last read: with all it bought, and without all it sold, both in WETH. */
        const swapped = () => {
          const [a, p, q] = [at(g.held[0]!), UNIT.weth * 1.0001 ** g.from, UNIT.weth * 1.0001 ** ticks]
          const by = (weth: number) => ({ v: a.v + weth * p, by: a.by + weth * (q - p), calm: a.calm - weth * p })
          return [by(g.bought), g.sold * p < a.v ? { ...by(-g.sold), ...(q > p ? { by: Math.max(0, by(-g.sold).by) } : {}) } : { v: 0, by: 0, calm: a.calm + a.v }]
        }
        const knownOf = () => {
          const [a, b, [c, d]] = [at(g.held[0]!), at(g.held.at(-1)!), swapped()]
          const x = [a, b, c!, d!].reduce((p, q) => (q.by < p.by ? q : p))
          const left = Math.max(0, b.calm - g.seen)
          const gone = Math.max(0, x.v + x.by - (b.v + b.by))
          const base = x.by < 0 ? Math.max(x.v, Math.min(g.was - g.paid, Math.max(x.v + Math.max(0, Math.min(c!.calm, left - gone)), b.v + left))) : Math.max(g.was + g.seen, b.v + b.calm)
          // A raw unit is nothing to fall.
          const part = base > 1e-5 ? x.by / base : 0
          // Beside an operation of the engine it may be all of what it holds now.
          const whole = b.by < 0 ? b.v + left : b.v + b.calm
          const read = g.engine && whole > 1e-5 ? [part, b.by / whole] : [part]
          const parts = g.held.map((y) => (worth(y, g.from) > DUST ? at(y).by / worth(y, g.from) : 0))
          // It hides only this: in a fall, that the pools held more than any of those, or more than now with money nobody told already in,
          // or that such money came in after it; in a rise, that they held less, or that such money was there before it.
          const [most, fewest] = [Math.max(a.v, b.v, c!.v), Math.min(a.v, b.v, d!.v)]
          const hidden = read.filter((r) => parts.some((y, i) => {
            const { v } = at(g.held[i]!)
            return y < r - 1e-7 && (ticks < g.from ? v > most + 1e-6 || g.secret.some((k) => k > i || v > b.v + 1e-6) : v < fewest - 1e-6 || g.secret.some((k) => k <= i))
          }))
          return { rho: 1 + Math.max(part, ...hidden), hides: hidden.length > 0 }
        }
        const worst = () => {
          // A sale after the prices moved is a movement too, at the prices there were. And what was turned into a token that had no price
          // at the last read is not in it.
          const steps = g.held.slice(1).map((y, i) => worth(y, g.from) - worth(g.held[i]!, g.from))
          const [ins, outs] = [Math.max(g.ins, steps.reduce((t, y) => t + Math.max(0, y), 0)), Math.max(g.outs, steps.reduce((t, y) => t - Math.min(0, y), 0)) + (usdtPriced && !g.known ? holds.usdt * USDT : 0)]
          return Math.min(...waysOf(), ...[...g.held.map((x) => at(x)), ...swapped()].map(({ v, by }) => (Math.abs(by) < 1e-9 ? 1 : 1 + by / (by < 0 ? Math.max(v, g.was - outs) : g.was + ins) - (by < 0 ? unit / Math.max(DUST, v, g.was - outs) : 0))))
        }
        const err = 2e-6 + unit / Math.max(DUST, Math.min(gap.was, value))
        const lo = Math.min(gap.rho, gap.plain, worst()) - err
        // The upper end is the truth. What a swap cost left the account smaller before the fall, and nobody says how much it was. With
        // something that nobody told, up to the slack of it is taken for a gain or for such a cost;
        // and two movements can hide each other: then it is what the operator can work out from what it knows.
        // Beside an operation of the engine it is a slack at the prices of before: it rose with the pools, or makes less of their fall.
        const p = 1.0001 ** (ticks - g.from)
        const grown = g.engine ? Math.max(p, 2 - p) : 1
        const over = ((g.untold > 0 ? slackOf(g.was) * grown : g.engine ? Math.min(g.earned, slackOf(g.was)) * Math.abs(p - 1) : 0) + g.cost) / g.was
        const known = knownOf()
        const hi = Math.max(gap.rho, known.hides ? known.rho : 0) + over + err
        blur ||= known.hides
        const how = { now, reentry: h.reentry, rearm, below, above }
        const one: State = after(exact!, { lo: gap.rho, hi: gap.rho, ...how })[0]!
        exact = one
        if (exact.since[0] === now) blur = false
        most = unique([exact, ...most.flatMap((s) => after(s, { lo: gap.rho, hi: gap.rho + over, ...how }))])
        states = unique(states.flatMap((s) => after(s, { lo, hi, ...how })))
        // Ten cents, and a price that leaves nine: whether it was emptied, a cent decides.
        if (gap.was * lo < DUST && gap.was < 2 * DUST) states.push(START(now))
      }
      empty = value < DUST
      if (rearm !== null && exact.since[0] >= rearm) rearm = null
      gap = { rho: 1, plain: 1, from: ticks, was: value, held: [{ ...holds, priced: usdtPriced }], seen: 0, ins: 0, outs: 0, turn: 0, known: usdtPriced, paid: 0, bought: 0, sold: 0, cost: 0, engine: false, earned: 0, untold: 0, secret: [] as number[] }
      if (empty) continue

      const buys = r!.d.proposal && ((r!.d.proposal.kind === 'enter_swap' && r!.d.proposal.tokenIn === 'USDC' && r!.d.proposal.tokenOut !== 'USDT') || r!.d.proposal.kind === 'vault_redeem')
      if (exact.share === 0) seen.zeros++
      if (exact.zeros === 2) seen.locked++
      if (exact.share === 0 && share > 0 && blur) seen.kept++
      if (exact.share === 0 && buys && blur) seen.bought++
      // Room of its own, and not one that a gain of SP-06 gives.
      const room = most.some((s) => s.share > 0)
      if (exact.share === 0 && buys && !blur && room) seen.gained++
      if (exact.share === 0 && buys && !blur && !room && !ignore.includes('buys at zero')) return fails('buys at zero', end, `the truth is a share of 0 (${(exact.lo * 100).toFixed(2)}% of its high) and it buys at a share of ${share}, high ${w.high.toFixed(2)} for ${value.toFixed(2)}`)
      const rho = Number(w.book.last.value) / Number(w.book.high)
      const shares = [...new Set(states.map((s) => s.share))].sort((a, b) => a - b)
      const fit = states.filter((s) => s.share === share)
      const within = fit.filter((s) => rho >= s.lo - 1e-9 && rho <= s.hi + 1e-9)
      if (!fit.length && ignore.includes('share')) return null
      if (!fit.length) return fails('share', end, `at a share of ${share}, and the truth allows ${shares.join(', ')}: ${(rho * 100).toFixed(4)}% of its high, truly ${(exact.lo * 100).toFixed(4)}%`)
      if (!within.length && ignore.includes('high')) return null
      if (!within.length) return fails('high', end, `at ${(rho * 100).toFixed(4)}% of its high, and the truth is ${(exact.lo * 100).toFixed(4)}%, at least ${(Math.min(...fit.map((s) => s.lo)) * 100).toFixed(4)}%`)
      seen.under = Math.max(seen.under, exact.lo - rho)
      seen.over = Math.max(seen.over, rho - exact.lo)
      states = within
    }
    return null
  } finally {
    for (const s of spies) s.mockRestore()
    setSystemTime()
  }
}

/** Mulberry32: the same seed, the same history. */
export function random(seed: number) {
  let s = (seed * 0x9e3779b1) | 0
  return () => {
    s = (s + 0x6d2b79f5) | 0
    let t = Math.imul(s ^ (s >>> 15), 1 | s)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296
  }
}
const dice = (seed: number) => {
  const rnd = random(seed)
  const pick = <T>(...xs: [number, () => T][]): T => {
    let left = rnd() * xs.reduce((s, [k]) => s + k, 0)
    for (const [k, x] of xs) if ((left -= k) < 0) return x()
    return xs[0]![1]()
  }
  const shuffled = <T>(xs: T[]): T[] => {
    for (let k = xs.length - 1; k > 0; k--) {
      const j = Math.floor(rnd() * (k + 1))
      ;[xs[k], xs[j]] = [xs[j]!, xs[k]!]
    }
    return xs
  }
  return { rnd, pick, shuffled, between: (a: number, b: number) => a + rnd() * (b - a) }
}


export function historyOf(seed: number): History {
  const { rnd, pick, between, shuffled } = dice(seed)
  const reentry = pick<Stop['reentry']>([6, () => 'hand'], [2, () => 'ema'], [2, () => ({ decayDays: 30 })])
  const slow = reentry !== 'hand'
  const part = between(0.1, 0.6)
  const loose = rnd() < 0.6 ? 1 : rnd()
  const steps: Step[] = []
  const price = (): Step =>
    pick<Step>(
      [5, () => ({ do: 'price', ticks: Math.round(between(-150, 150)) })],
      [3, () => ({ do: 'price', ticks: Math.round(between(-1_500, 1_200)) })],
      [2, () => ({ do: 'price', ticks: Math.round(between(-9_000, 6_000)) })],
      // Where the rule turns: at a step, and 1/20 to each side of it.
      [3, () => ({ do: 'edge', limit: Math.max(0, Math.round(500 * Math.floor(between(0, 12)) * pick([1, () => 1], [1, () => 0.95], [1, () => 1 / 0.95]) + between(-30, 30))) })],
      [2, () => ({ do: 'edge', limit: Math.round(between(0, 600)) })],
    )
  const money = (): Step =>
    pick<Step>(
      [4, () => ({ do: 'in', part: pick([3, () => between(0.001, 0.3)], [1, () => between(0.3, 5)]), how: pick([6, () => 'seen' as const], [1, () => 'early' as const], [2, () => 'unseen' as const]) })],
      [1, () => ({ do: 'token', part: between(0.001, 0.2) })],
      [4, () => ({ do: 'out', part: pick([3, () => between(0.001, 0.4)], [2, () => between(0.4, 0.96)], [1, () => 1]), how: pick([3, () => 'mamoru' as const], [1, () => 'sent' as const], [2, () => 'other' as const]) })],
      [1, () => ({ do: 'nothing', sent: rnd() < 0.5 })],
      [1, () => ({ do: 'trade', who: 'other', part: between(-0.3, 0.2), cost: between(0, 0.005) })],
      [2, () => ({ do: 'harvest', part: between(0.1, 1), late: rnd() < 0.5 })],
      [1, () => ({ do: 'interest', part: between(0, 0.001) })],
      [1, () => ({ do: 'usdt', back: rnd() < 0.4 })],
    )
  const reads = Math.floor(between(4, 16))
  steps.push({ do: 'read', how: 'whole', seconds: 60 })
  for (let i = 0; i < reads; i++) {
    if (rnd() < 0.55) steps.push({ do: 'trade', who: 'engine', part: rnd() < 0.7 ? 'share' : between(-0.3, 0.1), cost: between(0, 0.004), ...(rnd() < 0.2 ? { late: true as const } : {}) })
    const body: Step[] = []
    if (rnd() < 0.75) body.push(price())
    while (rnd() < 0.4) body.push(money())
    if (rnd() < 0.25) body.push({ do: 'receipt' })
    if (rnd() < 0.06) body.push({ do: 'twap' })
    if (rnd() < 0.05) body.push({ do: 'reverted' })
    if (rnd() < 0.05) body.push({ do: 'trade', who: 'exit', part: between(-0.3, 0), cost: between(0, 0.004) })
    if (rnd() < 0.08) body.push({ do: 'crash' })
    if (rnd() < 0.05) body.push({ do: 'disk', fails: true })
    if (rnd() < 0.12) body.push({ do: 'disk', fails: false })
    if (rnd() < 0.03) body.push({ do: 'rearm' })
    steps.push(...shuffled(body), {
      do: 'read',
      how: pick([20, () => 'whole' as const], [2, () => 'blind' as const], [1, () => 'no-twap' as const], [1, () => 'again' as const], [1, () => 'behind' as const], [1, () => 'throws' as const]),
      seconds: Math.round(pick([5, () => between(4, 120)], [3, () => between(120, 3_600)], [slow ? 6 : 1, () => between(0.2, slow ? 12 : 2) * DAY])),
    })
  }
  return { reentry, stable: Math.round(1000 * (1 - part)), weth: Math.round(1000 * part * loose), each: Math.round((1000 * part * (1 - loose)) / 2), owed: Math.round(pick([3, () => between(0, 10)], [1, () => between(10, 400)])), steps }
}

/** The shortest history found that still breaks the same rule: steps out, then rounder numbers. */
export async function shortest(h: History, f: Failure, ignore: readonly Rule[] = []): Promise<{ history: History; failure: Failure }> {
  const breaks = async (x: History) => {
    const y = await play(x, undefined, ignore).catch(() => null)
    return y && y.rule === f.rule ? y : null
  }
  let best = { ...h, steps: h.steps.slice(0, f.step + 1) }
  let failure = f
  const attempt = async (x: History) => {
    const y = await breaks(x)
    if (!y) return false
    best = { ...x, steps: x.steps.slice(0, y.step + 1) }
    failure = y
    return true
  }
  for (let size = Math.ceil(best.steps.length / 2); size >= 1; ) {
    let cut = false
    for (let i = 0; i < best.steps.length; i += cut ? 0 : size) {
      cut = await attempt({ ...best, steps: [...best.steps.slice(0, i), ...best.steps.slice(i + size)] })
    }
    if (size === 1 && !cut) break
    size = Math.max(1, Math.floor(size / 2))
    if (size === 1 && best.steps.length <= 1) break
  }
  for (const [k, vs] of [['each', [0]], ['owed', [0, 200]], ['weth', [300]], ['stable', [700]]] as const) for (const v of vs) if (best[k] !== v) await attempt({ ...best, [k]: v })
  for (let i = 0; i < best.steps.length; i++) {
    const s = best.steps[i]!
    const tries: Partial<Record<string, unknown>>[] = []
    if ('ticks' in s) tries.push(...[1_000, 100, 10].map((u) => ({ ticks: Math.round(s.ticks / u) * u })))
    if ('part' in s && typeof s.part === 'number') tries.push(...[1, 10, 100].map((u) => ({ part: Math.round((s.part as number) * u) / u })))
    if ('cost' in s) tries.push({ cost: 0 })
    if ('seconds' in s) tries.push({ seconds: 60 }, { seconds: 1_800 }, { seconds: DAY })
    for (const t of tries) if (await attempt({ ...best, steps: best.steps.map((y, k) => (k === i ? ({ ...y, ...t } as Step) : y)) })) break
  }
  return { history: best, failure }
}

/** One line a step, to paste in a test. */
export const told = (h: History): string => [`${JSON.stringify(h.reentry)} ${h.stable} Stable, ${h.weth} WETH, ${h.each} in each pool, ${h.owed} of fees`, ...h.steps.map((s) => `  ${JSON.stringify(s)}`)].join('\n')

/**
 * The other kind of history: few movements between two reads, and one of them nobody told and as large as what the slack of SP-06 lets
 * through (0.5 %, or what the price makes of a movement to be that). `historyOf` seldom comes near it.
 */
export function closeOf(seed: number): History {
  const { rnd, pick, between, shuffled } = dice(seed)
  const part = between(0.15, 0.6)
  const steps: Step[] = [{ do: 'read', how: 'whole', seconds: 60 }]
  for (let i = Math.floor(between(1, 5)); i >= 0; i--) {
    if (rnd() < 0.5) steps.push({ do: 'trade', who: 'engine', part: rnd() < 0.5 ? 'share' : between(-0.3, 0.2), cost: between(0, 0.004), ...(rnd() < 0.15 ? { late: true as const } : {}) })
    const ticks = Math.round(rnd() < 0.7 ? between(-4_000, -100) : between(100, 3_000))
    const slack = 0.005 * between(0.3, 1.7)
    const moved = Math.min(0.4, slack / Math.abs(1.0001 ** ticks - 1))
    const known = pick<Step[]>(
      [3, () => [{ do: 'harvest', part: between(0.2, 1), late: rnd() < 0.3 }]],
      [2, () => [{ do: 'in', part: between(0.02, 1.5), how: 'seen' }]],
      [2, () => [{ do: 'out', part: between(0.02, 0.9), how: 'mamoru' }]],
      [2, () => []],
    )
    const small = pick<Step[]>(
      [4, () => [{ do: 'trade', who: 'other', part: rnd() < 0.6 ? -moved : moved, cost: between(0, 0.002) }]],
      [2, () => [{ do: 'token', part: rnd() < 0.5 ? moved : slack }]],
      [1, () => [{ do: 'in', part: slack, how: 'unseen' }]],
      [1, () => [{ do: 'out', part: slack, how: 'other' }]],
      [1, () => []],
    )
    steps.push(...shuffled<Step>([...(rnd() < 0.85 ? [{ do: 'price', ticks } as const] : []), ...known, ...small]), { do: 'read', how: rnd() < 0.93 ? 'whole' : 'blind', seconds: 60 })
  }
  return { reentry: 'hand', stable: Math.round(1000 * (1 - part)), weth: Math.round(1000 * part), each: 0, owed: Math.round(rnd() < 0.5 ? between(0, 30) : between(30, 500)), steps }
}
