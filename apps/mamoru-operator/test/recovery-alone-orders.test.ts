import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test'
import { decodeFunctionData, isAddressEqual, toHex, type Hex } from 'viem'
import type { Address } from '@mamoru/domain'
import { RECOVERY_MODULE, socialRecoveryModuleAbi } from '@mamoru/account/guardian'
import { recoveryPasskeyOwner } from '@mamoru/account/guardian/recovery'
import type { AloneRecovery } from '@mamoru/account/guardian/recovery-alone'
import { hasLeft, type RecoveryRecord } from '../src/guardian-recovery.ts'
import { KEPT_RETRY_MOST_MS, NOT_THERE_AGAIN_MS, type RecoveryAttempts } from '../src/recovery-attempt.ts'
import type { AccountState } from '../src/state.ts'
import { after, asks, asksAlone, callsOf, ctx, FILE, fresh, goesFinal, HOME, K3, other, ownClock, pass, quietly, realClock, REMOTE, second, stopServers, WEEK, words, world, type World } from './recovery-operators.ts'

// otto/mamoru#613 (spec 018 RC-37): the file can sign up to three requests for one nonce of a Safe that is recovered alone, each for the owners
// that the home had by then. One of them can land, whoever sends it, and a reorg can take it back. Here every order of all that can happen to them
// is walked, step by step, and what may never be is looked at in each one: only the last one signed is ever sent, nothing is sent or finalized after
// an owner said no, nor for owners that the home has not. From each state it is let settle too: the record is of the one that the chain shows, or of
// the last one signed, and that one leaves if it may.
//
// Here from some states that are far in, a few steps from each. `EVERY_ORDER=1 bun test test/recovery-alone-orders.test.ts` walks all there are, in some minutes.

beforeEach(ownClock)
afterEach(() => (realClock(), stopServers()))

const K2 = recoveryPasskeyOwner(second.x, second.y).address
const WALLET = other.address as Address
/** What the home is when each of the three is signed. The first may not go on once the home is any of the others, the second with the third, and the third with none of them. */
const HOMES = [
  { owners: [K3, K2], needs: 1n },
  { owners: [K3, K2], needs: 2n },
  { owners: [K3, WALLET], needs: 2n },
]
const goesWith = (i: number, home: number) => HOMES[i]!.owners.every((o) => HOMES[home]!.owners.includes(o)) && HOMES[i]!.needs >= HOMES[home]!.needs
const which = (owners: readonly Address[], needs: bigint) => HOMES.findIndex((h) => h.needs === needs && h.owners.length === owners.length && h.owners.every((o, i) => isAddressEqual(o, owners[i]!)))

/** An account that is split: the Safe on that network stayed behind. */
async function behind(at: 'eth' | 'monad'): Promise<World> {
  const w = world()
  const body = await asks(await w.baseOp.op.recoveryTargets(ctx, { guardian: FILE }))
  await quietly(() => w.baseOp.op.startRecovery(ctx, body))
  await pass(w)
  await pass(w)
  after((WEEK + 60) * 1000)
  for (const net of [w.base, w.eth, w.monad]) (net.n.now += BigInt(WEEK + 60)), net.settle()
  w[at].n.sends = 'refused'
  await pass(w)
  w[at].cancel()
  for (let i = 0; i < 4; i++) (after(NOT_THERE_AGAIN_MS), await goesFinal(w))
  for (const net of [w.base, w.eth, w.monad]) net.n.bare = [K2, WALLET]
  w.base.mine(HOMES[0]!)
  w.base.settle()
  return w
}

const ALL = !!process.env.EVERY_ORDER
const SECOND = ['asks', 'home 1', 'push', 'asks']
const LANDED = [...SECOND, 'lands 0', 'follow']
/**
 * Nothing yet; the second one is signed and the first is over; the first landed after that, and a reorg took it; an owner cancelled that one, and a
 * reorg can take both; the same once it was finalized, which a reorg took; all three are signed.
 */
const FROM = ALL ? [[]] : [[], SECOND, [...LANDED, 'taken back'], [...LANDED, 'cancelled outside', 'follow'], [...LANDED, 'the wait ends', 'finalized by somebody', 'follow', 'taken back', 'cancelled'], [...SECOND, 'home 2', 'push', 'asks']]
const STEPS = ALL ? Infinity : 4

type Inside = { recoveryAttempts(): RecoveryAttempts; followRecovery(acc: AccountState, chainId: number): Promise<void>; store: { save(): void }; attemptsHeld?: unknown }
/** What is known of it beside what the operator keeps. */
type Told = {
  home: number
  signed: number
  /** How many were signed when an owner said no to all of them, as far as this operator knows. */
  no: number
  /** How many were signed when its record of them went: none of them had left. */
  forgot: number
  /** What is on the chain since, what each was, over which block, and up to which one it is final. */
  chain: { what: string; over: bigint }[]
  final: number
  /** The transaction of ours that has each of them. */
  tx: (Hex | null)[]
  disk: string
}

const copy = (t: Told): Told => ({ ...t, chain: [...t.chain], tx: [...t.tx] })

for (const at of ['eth', 'monad'] as const)
  describe(`three requests for one nonce on ${at} (RC-37)`, () => {
    test('in every order: only the last one signed leaves, and nothing leaves nor is finalized after an owner said no', async () => {
      const w = await behind(at)
      const [net, chainId, safe] = at === 'eth' ? [w.eth, 1 as const, HOME] : [w.monad, 143 as const, REMOTE]
      const side = at === 'eth' ? w.baseOp : w.monadOp
      const op = side.op as unknown as Inside
      const key = side.acc.accountKey
      const recIn = (acc: AccountState) => (at === 'eth' ? acc.recoveryElsewhere?.[1] : acc)?.guardianRecovery
      const rec = () => recIn(side.acc)
      const attempts = () => op.recoveryAttempts()
      const quietAll = [spyOn(console, 'error').mockImplementation(() => {}), spyOn(console, 'log').mockImplementation(() => {})]
      const write = () => JSON.stringify(side.acc)
      const read = (json: string) => {
        side.acc = side.state.accounts[key] = JSON.parse(json) as AccountState
        delete op.attemptsHeld
      }

      let clock = 0
      const passes = (ms: number) => (after(ms), (clock += ms))
      let t: Told = { home: 0, signed: 0, no: 0, forgot: 0, chain: [], final: 0, tx: [null, null, null], disk: write() }
      op.store.save = () => void (t.disk = write())

      const wrong: string[] = []
      const count = { left: [0, 0, 0], finalized: [0, 0, 0], refused: 0 }
      let left = 0
      const waits = () => (net.n.request ? which(net.n.request.newOwners, net.n.request.newThreshold!) : null)
      const due = () => !!net.n.request && net.n.request.executeAfter <= net.n.now
      const unspent = () => net.n.nonce === 1n
      const onChain = (what: string, f: () => void) => (t.chain.push({ what, over: net.n.head }), f())
      const send = net.send
      net.send = async (tx, onSigned, only) => {
        const request = callsOf(tx).flatMap((c) => {
          if (!isAddressEqual(c.target, RECOVERY_MODULE)) return []
          const { functionName, args } = decodeFunctionData({ abi: socialRecoveryModuleAbi, data: c.callData })
          return functionName === 'multiConfirmRecovery' ? [which(args[1], args[2])] : []
        })[0]
        const signs = (hash: Hex, nonce: number) => {
          onSigned?.(hash, nonce)
          if (request !== undefined) t.tx[request] = hash
        }
        const i = request ?? waits()!
        if (request !== undefined && i !== t.signed - 1) wrong.push(`${i} is sent, and ${t.signed - 1} was signed after it`)
        if (i < t.no) wrong.push(`${i} is ${request === undefined ? 'finalized' : 'sent'} after an owner said no`)
        if (!goesWith(i, t.home)) wrong.push(`${i} is ${request === undefined ? 'finalized' : 'sent'}, and the home is ${t.home}`)
        left++
        ;(request === undefined ? count.finalized : count.left)[i]!++
        net.n.sends = request === undefined ? 'mined' : 'lost'
        if (request === undefined) t.chain.push({ what: 'finalized', over: net.n.head })
        return send(tx, signs, only)
      }

      const push = () => attempts().run(side.acc)
      const follow = async () => {
        await op.followRecovery(side.acc, chainId)
        if (rec()?.seen?.kind === 'cancelled') t.no = t.signed
      }
      const lands = (i: number) => onChain(`lands ${i}`, () => {
        net.mine({ nonce: 2n, request: { newOwners: HOMES[i]!.owners, newThreshold: HOMES[i]!.needs, executeAfter: net.n.now + BigInt(WEEK) } })
        if (t.tx[i]) net.receipts.set(t.tx[i]!, { status: 'success', transactionHash: t.tx[i]!, blockNumber: net.n.head, logs: [] } as never)
      })
      let closes = 0
      const close = (landed: boolean) => {
        const hash = toHex((0xc105en << 64n) + BigInt(++closes), { size: 32 })
        attempts().closedBy(side.acc, rec()!, hash)
        t.no = t.signed
        if (landed) onChain('closed', () => (net.cancel(hash, 2n), net.receipts.set(hash, { status: 'success', transactionHash: hash, blockNumber: net.n.head, logs: [] } as never)))
      }
      const asksFor = async () => {
        const { owners, needs } = HOMES[t.home]!
        const alone = { target: { chainId, safe, module: RECOVERY_MODULE, waitSeconds: WEEK, recoveryNonce: '1' }, owners, threshold: Number(needs) } as AloneRecovery
        const keys = [fresh, second].filter((k) => owners.includes(recoveryPasskeyOwner(k.x, k.y).address)).map(words)
        const body = await asksAlone(alone, keys)
        const free = () => () => {}
        const said = await (at === 'eth' ? attempts().startAlone(side.acc, body, free) : attempts().aloneHere(side.acc, { ...body, account: HOME, keys }, free)).then(() => 'ok', (e: { code?: string }) => e.code ?? String(e))
        if (said === 'ok') t.signed++
        else if (said === 'RECOVERY_NOT_BEHIND') count.refused++
        else wrong.push(`asked again: ${said}`)
      }

      /** What a block showed is on the record, and that height is not final. */
      const pending = () => BigInt(rec()?.seen?.block ?? 0) > net.n.final
      /** All that can happen now. */
      const steps = (): [string, () => unknown][] => {
        const r = rec()
        const waiting = waits() !== null
        return [
          ['push', push],
          ['follow', follow],
          ...(t.disk !== write() ? [['restart', () => read(t.disk)] as [string, () => void]] : []),
          ...(t.signed < 3 && t.home === t.signed && unspent() ? [['asks', asksFor] as [string, () => unknown]] : []),
          ...HOMES.flatMap((h, i): [string, () => void][] => (i === t.home ? [] : [[`home ${i}`, () => (w.base.mine(h), w.base.settle(), (t.home = i))]])),
          ...(unspent() ? Array.from({ length: t.signed }, (_, i): [string, () => void] => [`lands ${i}`, () => lands(i)]) : []),
          ...(t.chain.length > t.final ? [['taken back', () => net.reorg(t.chain.pop()!.over)] as [string, () => void]] : []),
          ...(waiting && !due() ? [['the wait ends', () => void (net.n.now += BigInt(WEEK + 60))] as [string, () => void]] : []),
          ...(due() ? [['finalized by somebody', () => onChain('finalized', () => net.mine({ owners: net.n.request!.newOwners, needs: net.n.request!.newThreshold!, request: null }))] as [string, () => void]] : []),
          ...(waiting
            ? ([
                ['cancelled outside', () => onChain('cancelled', () => net.cancel())],
                ['cancelled', () => (attempts().stopped(side.acc, { chainId, safe }, 'an owner cancelled it'), (t.no = t.signed), onChain('cancelled', () => net.cancel()))],
              ] as [string, () => void][])
            : []),
          ...(r?.state === 'sending' && r.kept && unspent() ? ([['closed', () => close(true)], ['closed, and that is lost', () => close(false)]] as [string, () => void][]) : []),
          ...(t.final < t.chain.length || pending() ? [['final', () => (net.settle(), (t.final = t.chain.length))] as [string, () => void]] : []),
        ]
      }
      const step = async (f: () => unknown) => {
        const had = !!rec()
        await f()
        if (had && !rec()) t.forgot = t.signed
        // So much that nothing is put off for having been tried or asked just now.
        passes(KEPT_RETRY_MOST_MS + 60_000)
      }

      const shown = (r: RecoveryRecord | undefined) =>
        r && [r.state, r.nth, !!r.over, r.overBy, r.held, r.seen?.kind, !!r.finalize, !!r.kept, hasLeft(r), !!r.closes, r.landedIn !== undefined, !!r.lostAt, r.reported === 'reverted', r.stopped, r.instead?.map((x) => [x.nth, !!x.over, x.overBy]).sort()]
      const shape = () => JSON.stringify([shown(rec()), shown(recIn(JSON.parse(t.disk) as AccountState)), t.home, t.signed, t.no, t.forgot, t.chain.map((c) => c.what), t.final, due(), pending()])
      const hold = () => {
        const nets = [w.base.hold(), net.hold()]
        const [acc, told, now] = [write(), copy(t), clock]
        return () => {
          for (const back of nets) back()
          read(acc)
          t = copy(told)
          passes(now - clock)
        }
      }
      /** With nothing else in between, the record comes to be of the one that the chain shows, or of the last one signed, and that one leaves if it may. */
      const settles = async () => {
        const before = left
        const off = (): string | null => {
          const r = rec()
          const i = waits()
          if (!r || r.stopped || r.state === 'bound' || r.state === 'recovered') return null
          const of = which(r.to!.owners as Address[], BigInt(r.to!.threshold))
          if (i !== null && i >= t.forgot && (of !== i || r.state !== 'waiting')) return `${i} waits, and the record is ${of} ${r.state}`
          if (!unspent()) return null
          if (of !== t.signed - 1) return `nothing landed, and the record is ${of} of ${t.signed}`
          return !r.over && goesWith(of, t.home) && left === before ? `${of} does not leave: ${r.state}` : null
        }
        for (let i = 0; i < 8 && (i < 2 || off()); i++) {
          // What a block showed is not let go before that height is final.
          if (i > 1) net.settle()
          for (const f of [follow, push]) await step(f)
        }
        const why = off()
        if (why) wrong.push(why)
      }

      const seen = new Set<string>()
      const queue: { back: () => void; path: string[]; far: number }[] = []
      const found = (path: string[], far: number) => {
        const is = shape()
        if (seen.has(is)) return
        seen.add(is)
        queue.push({ back: hold(), path, far })
      }
      const start = hold()
      for (const path of FROM) {
        start()
        for (const name of path) await step(steps().find(([n]) => n === name)![1])
        found(path, 0)
      }
      for (let s = queue.shift(); s && !wrong.length; s = queue.shift()) {
        s.back()
        await settles()
        if (wrong.length) wrong.push(`after ${s.path.join(', ')}, and some passes`)
        if (s.far >= STEPS) continue
        s.back()
        for (const [name] of steps()) {
          if (wrong.length) break
          s.back()
          await step(steps().find(([n]) => n === name)![1])
          if (wrong.length) wrong.push(`after ${[...s.path, name].join(', ')}`)
          found([...s.path, name], s.far + 1)
        }
      }
      for (const s of quietAll) s.mockRestore()
      if (process.env.TELL) console.log(at, seen.size, JSON.stringify(count))
      expect(wrong).toEqual([])
      // Each of them left and was finalized somewhere, and one was refused while another could still be sent.
      expect([...count.left, ...count.finalized, count.refused].map((n) => n > 0)).toEqual(Array(7).fill(true))
    }, ALL ? 3_600_000 : 60_000)
  })
