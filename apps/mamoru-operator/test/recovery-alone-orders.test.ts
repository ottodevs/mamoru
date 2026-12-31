import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test'
import { decodeFunctionData, isAddressEqual, toHex, type Hex } from 'viem'
import type { Address } from '@mamoru/domain'
import { RECOVERY_MODULE, socialRecoveryModuleAbi } from '@mamoru/account/guardian'
import { recoveryPasskeyOwner } from '@mamoru/account/guardian/recovery'
import type { AloneRecovery } from '@mamoru/account/guardian/recovery-alone'
import { hasLeft, type RecoveryRecord } from '../src/guardian-recovery.ts'
import { KEPT_RETRY_MOST_MS, NOT_THERE_AGAIN_MS, type AloneStage, type RecoveryAttempts } from '../src/recovery-attempt.ts'
import type { AccountState } from '../src/state.ts'
import { asks, asksAlone, callsOf, ctx, FILE, fresh, goesFinal, HOME, K3, other, pass, quietly, realClock, REMOTE, second, stopServers, WEEK, words, world, type World } from './recovery-operators.ts'

// otto/mamoru#613 (spec 018 RC-37): the file can sign up to three requests for one nonce of a Safe that is recovered alone, each for the owners
// that the home had by then. One of them can land, whoever sends it, and a reorg can take it back. Here every order of all that can happen to them
// is walked, step by step, and what may never be is looked at in each one:
// - only the last one signed ever leaves, and nothing leaves or is finalized after an owner said no, nor for owners that the home has not;
// - the file is let sign again when nothing of before can leave any more, and only then; and for the next nonce only over a final block;
// - no request that left is forgotten while it can land, and nothing is said in the log that is not known here.
// From each state it is let settle too: the record is of the one that the chain shows, or of the last one signed, and that one leaves if it may. The
// operator of the home says of a Safe on Monad what its chain shows, and once that is final it asks nobody, reads nothing, and the file can recover
// that Safe again. What is right is worked out from the made-up networks and from what went over the line, not from what the operators keep.
//
// Here from some states that are far in, a few steps from each. `EVERY_ORDER=1 bun test test/recovery-alone-orders.test.ts` goes on from the first one with no
// limit of steps, for hours.

/** Nothing here is as late as the machine makes it. */
let clock = 0
const passes = (ms: number) => void (clock += ms)
beforeEach(() => ((clock = Date.now()), void (Date.now = () => clock)))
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
  passes((WEEK + 60) * 1000)
  for (const net of [w.base, w.eth, w.monad]) (net.n.now += BigInt(WEEK + 60)), net.settle()
  w[at].n.sends = 'refused'
  await pass(w)
  w[at].cancel()
  for (let i = 0; i < 4; i++) (passes(NOT_THERE_AGAIN_MS), await goesFinal(w))
  for (const net of [w.base, w.eth, w.monad]) net.n.bare = [K2, WALLET]
  w.base.mine(HOMES[0]!)
  w.base.settle()
  return w
}

const ALL = !!process.env.EVERY_ORDER
const FAR = {
  eth: {
    second: ['asks', 'home 1', 'push', 'asks'],
    third: ['home 2', 'push', 'asks'],
  },
  // The operator of the home has to hear that one is over before the file signs again.
  monad: {
    second: ['asks', 'home 1', 'push', 'base', 'asks'],
    third: ['home 2', 'push', 'base', 'asks'],
  },
}
/**
 * Nothing yet; the second one is signed and the first is over; the first landed after that, and a reorg took it; an owner cancelled that one, and a
 * reorg can take both; the same once it was finalized, which a reorg took; all three are signed.
 */
const from = (at: 'eth' | 'monad'): string[][] => {
  const { second, third } = FAR[at]
  const landed = [...second, 'lands 0', 'follow']
  const some = [[], second, [...landed, 'taken back'], [...landed, 'cancelled outside', 'follow'], [...landed, 'the wait ends', 'finalized by somebody', 'follow', 'taken back', 'cancelled'], [...second, ...third]]
  // What the operator of the home heard of it while it was on its way, and since; and that it was finalized, when only its landing is final.
  const heard = [...second, 'push', 'base', 'lands 0']
  return ALL ? [[]] : at === 'eth' ? some : [...some, [...second, 'push', 'base', 'those owners by hand', 'lands 1', 'final'], [...heard, 'the wait ends', 'finalized by somebody'], [...heard, 'final', 'the wait ends', 'finalized by somebody', 'follow', 'base']]
}
const STEPS = { eth: ALL ? Infinity : 4, monad: ALL ? Infinity : 3 }

type Inside = { recoveryAttempts(): RecoveryAttempts; followRecovery(acc: AccountState, chainId: number): Promise<void>; store: { save(): void }; attemptsHeld?: unknown }
type Events = { searches: Map<string, { events: unknown[] }>; early: Map<string, object>; left: number; pass: number; begin(): void }
/** What went over the line of one that the file signed: what the operator of the home was told last. Undefined: nothing yet. */
type Heard = { state: string } | null | undefined
/** What is known of it beside what the operators keep. */
type Told = {
  home: number
  signed: number
  /** How many were signed when an owner said no to all of them, as far as its operator can know. */
  no: number
  /** Those that it did not send because the home is another one: it does not take that back. */
  over: boolean[]
  /** How many were signed when its operator let go of them. */
  forgot: number
  /** Those that somebody else may have: sent by us or with a close, or seen on chain. */
  out: boolean[]
  /** What is on the chain since, what each was, over which block, and up to which one it is final. */
  chain: { what: string; over: bigint; /** Its operator looked while that one waited. */ saw?: true }[]
  final: number
  /** Its owners were changed by hand once, taken back or not. */
  hand: boolean
  /** The transaction of ours that has each of them. */
  tx: (Hex | null)[]
  /** Of each, its id and what was heard of it. */
  ids: string[]
  heard: Heard[]
  disk: Record<'base' | 'monad', string>
}
const copy = (t: Told): Told => ({ ...t, over: [...t.over], out: [...t.out], chain: t.chain.map((c) => ({ ...c })), tx: [...t.tx], ids: [...t.ids], heard: [...t.heard], disk: { ...t.disk } })

/** What the operators say of all this. Anything else is something that nobody thought of here, or a failure that was caught on its way. */
const WHY = '(\\S+ is no owner of its home any more|2 owners sign on its home now, and the file signed for 1)'
const SAID = [
  '[alert] recovery by the recovery file seen on chain for WHO CHAIN: new owner ',
  '[alert] recovery finalized on WHO CHAIN: the new passkey ',
  '[alert] recovery of WHO CHAIN alone: (a request from before it landed first and is followed|the one that landed is not there any more, and the last one signed goes on)',
  '[alert] recovery of WHO CHAIN: final block \\d+ shows the owners it was to have, ',
  `[alert] recovery of WHO NET alone is not finalized: ${WHY}`,
  `[alert] recovery of WHO NET alone is not sent( again, and what was sent can still land until an owner closes it)?; the file can ask again for the owners of now: ${WHY}`,
  '[alert] recovery of WHO NET alone: its home has other owners since the file signed ',
  '[alert] recovery of WHO NET alone waits and is not finalized: an owner closed it',
  '[alert] recovery of one Safe alone started by the recovery file on WHO, NET: ',
  '[alert] recovery on WHO CHAIN: a reorg dropped block \\d+, which showed it (cancelled|changed|done): read again from the start',
  '[alert] recovery on WHO CHAIN: (cancelled|changed|done|finalize \\S+ sent) since \\S+, and the block that shows it is not known to be final ',
  '[alert] recovery request for WHO CHAIN: (gone from the chain for 30 min, nonce unspent; account locked, it is sent again|not seen on chain after 30 min)',
  '[alert] recovery request for WHO NET: never landed and is not tried again: something else used the nonce it was signed with',
  "[guardian-recovery] WHO CHAIN: not read, asked again in a minute: (block \\d+, kept until it is final: another block, not final yet|our finalize \\S+: another block, not final yet|our finalize \\S+ is not settled yet: the relayer's nonce \\d+ (is|was) spent in block \\d+)",
  '[guardian-recovery] WHO CHAIN: recovery cancelled on chain: its record goes',
  '[guardian-recovery] WHO NET: (its request is on its way|its attempt ended and nobody sent its request: the Safe is free of it)',
  '[guardian-recovery] WHO recovery cancelled on chain: the account stays locked until block \\d+ is final',
  '[alert] WHO CHAIN: held by others',
  '[alert] WHO CHAIN: no recovery waits, lock released, not bound: the new passkey \\S+ is not the one owner ',
  '[guardian-recovery] WHO no recovery waits and the owners are \\S+, the new passkey \\S+ among others: the account stays locked until block \\d+ is final',
  '[guardian-recovery] WHO: the Safes that stayed behind are recovered too, the recovery is complete',
  '[guardian-recovery] recovery request for WHO NET: it did not leave in \\d+ tries, tried again after \\S+: (something else used the nonce|the answer was lost)',
  '[guardian-recovery] k Monad did not say how its request is: ECONNREFUSED',
  '[guardian-recovery] k Monad: how its recovery stands is not known, asked again in a minute: HTTP 503',
].map((s) => new RegExp(`^${s.replace(/^\[([a-z-]+)\]/, '\\[$1\\]').replace('WHO', 'k(@143)? 0x[0-9a-fA-F]+…[0-9a-fA-F]+').replace('CHAIN', 'chain (1|143)').replace('NET', 'on (Ethereum|Monad)')}`))

for (const at of ['eth', 'monad'] as const)
  describe(`three requests for one nonce on ${at} (RC-37)`, () => {
    test('in every order: only the last one signed leaves, nothing leaves nor is finalized after an owner said no, and what is said of it is what became of it', async () => {
      const w = await behind(at)
      const [net, chainId, safe] = at === 'eth' ? [w.eth, 1 as const, HOME] : [w.monad, 143 as const, REMOTE]
      const sides = { base: w.baseOp, monad: w.monadOp }
      const names = ['base', 'monad'] as const
      const side = at === 'eth' ? sides.base : sides.monad
      const op = side.op as unknown as Inside
      const inside = (n: 'base' | 'monad') => sides[n].op as unknown as Inside
      const recIn = (acc: AccountState) => (at === 'eth' ? acc.recoveryElsewhere?.[1] : acc)?.guardianRecovery
      const rec = () => recIn(side.acc)
      const attempts = () => op.recoveryAttempts()
      const home = () => inside('base').recoveryAttempts()
      const lines: string[] = []
      const quietAll = [spyOn(console, 'error'), spyOn(console, 'log')].map((s) => s.mockImplementation((...a: unknown[]) => void lines.push(a.map(String).join(' '))))
      const write = (n: 'base' | 'monad') => JSON.stringify(sides[n].acc)
      const read = (n: 'base' | 'monad', json: string) => {
        const s = sides[n]
        s.acc = s.state.accounts[s.acc.accountKey] = JSON.parse(json) as AccountState
      }
      /** What only the process has: when each thing is asked again, and what was said already. */
      const memory = (n: 'base' | 'monad') => Object.entries(inside(n).recoveryAttempts()).filter((e): e is [string, Map<string, unknown> | Set<string>] => e[1] instanceof Map || e[1] instanceof Set)
      /** And what it read of the module's events. */
      const events = (op as unknown as { recoveryRelayOf(chainId: number): { events: Events } }).recoveryRelayOf(chainId).events
      const starts = (n: 'base' | 'monad', json: string) => {
        read(n, json)
        delete inside(n).attemptsHeld
        if (sides[n] === side) (events.searches.clear(), events.early.clear())
      }

      let t: Told = { home: 0, signed: 0, no: 0, over: [], forgot: 0, out: [], chain: [], final: 0, hand: false, tx: [null, null, null], ids: [], heard: [], disk: { base: write('base'), monad: write('monad') } }
      for (const n of names) inside(n).store.save = () => void (t.disk[n] = write(n))

      const wrong: string[] = []
      const count = { left: [0, 0, 0], finalized: [0, 0, 0], refused: 0, again: 0 }
      let left = 0
      const waits = () => (net.n.request ? which(net.n.request.newOwners, net.n.request.newThreshold!) : null)
      const due = () => !!net.n.request && net.n.request.executeAfter <= net.n.now
      const unspent = () => net.n.nonce === 1n
      const last = () => t.signed - 1
      const allFinal = () => t.final === t.chain.length
      const byHand = () => t.chain.some((c) => c.what === 'by hand')
      /** By hand it got the owners that this one was signed for: when it waits, it gives them nothing. */
      const hasThem = (i: number) => byHand() && which(net.n.owners, net.n.needs) === i
      const onChain = (what: string, f: () => void) => (t.chain.push({ what, over: net.n.head }), f())
      const send = net.send
      net.send = async (tx, onSigned, only) => {
        const request = callsOf(tx).flatMap((c) => {
          if (!isAddressEqual(c.target, RECOVERY_MODULE)) return []
          const { functionName, args } = decodeFunctionData({ abi: socialRecoveryModuleAbi, data: c.callData })
          return functionName === 'multiConfirmRecovery' ? [which(args[1], args[2])] : []
        })[0]
        const i = request ?? waits()!
        // It leaves once what is asked right before it does not stop it.
        const leaves = (hash: Hex, nonce: number) => {
          onSigned?.(hash, nonce)
          if (request !== undefined) (t.tx[request] = hash), (t.out[request] = true)
          if (request !== undefined && i !== last()) wrong.push(`${i} is sent, and ${last()} was signed after it`)
          if (i < t.no) wrong.push(`${i} is ${request === undefined ? 'finalized' : 'sent'} after an owner said no`)
          if (!goesWith(i, t.home)) wrong.push(`${i} is ${request === undefined ? 'finalized' : 'sent'}, and the home is ${t.home}`)
          left++
          ;(request === undefined ? count.finalized : count.left)[i]!++
          if (request === undefined) t.chain.push({ what: 'finalized', over: net.n.head })
        }
        net.n.sends = request === undefined ? 'mined' : 'lost'
        return send(tx, leaves, only)
      }

      // The operator of the home and the one of Monad, over a line that can fail. What goes over it is a copy.
      const line = { down: false, asked: 0, /** Which read of that chain fails, of those of one pass. */ fails: -1, reads: 0, /** Reads of the home's owners. */ home: 0, /** The last block of that chain, and whether what waits on the Safe was read there. */ head: '0x' as Hex, looks: false }
      const peer = w.baseOp.op.cfg.remotePeers![143]!
      const over = <T>(x: T): T => JSON.parse(JSON.stringify(x)) as T
      peer.recoverySafe = async (_c, guardian) => over(await attempts().safeHere(side.acc, { guardian }))
      peer.recoveryAlone = async (_c, stage) => void (await attempts().aloneHere(side.acc, over(stage) as AloneStage, () => () => {}))
      peer.recoveryStands = async (_c, id) => {
        line.asked++
        if (line.down) throw new Error('ECONNREFUSED')
        const said = attempts().standsHere(side.acc, { attempt: id })
        const i = t.ids.indexOf(id)
        if (i >= 0) t.heard[i] = said && over(said)
        return said && over(said)
      }
      const block = net.client.getBlock.bind(net.client)
      net.client.getBlock = (async (a?: { blockTag?: string }) => {
        if (a?.blockTag === 'finalized' && line.reads++ === line.fails) throw new Error('HTTP 503')
        return block(a as never)
      }) as never
      const ofSafe = net.client.readContract.bind(net.client)
      net.client.readContract = (async (a: { functionName: string; blockHash?: Hex }) => ((line.looks ||= a.functionName === 'getRecoveryRequest' && (!a.blockHash || a.blockHash === line.head)), ofSafe(a as never))) as never
      const ofHome = w.base.client.readContract.bind(w.base.client)
      w.base.client.readContract = (async (a: { functionName: string }) => ((line.home += a.functionName === 'getOwners' ? 1 : 0), ofHome(a as never))) as never

      /** What a block showed is on the record, and that height is not final. */
      const pending = () => BigInt(rec()?.seen?.block ?? 0) > net.n.final
      const push = async () => {
        const looked = line.home
        const before = left
        await attempts().run(side.acc)
        // It looked at the home, to send the last one, and that is for others by now.
        if (line.home > looked && left === before && t.signed && !goesWith(last(), t.home)) t.over[last()] = true
      }
      const follow = async () => {
        const there = t.chain.map((c) => c.what)
        line.head = (await block()).hash!
        line.looks = false
        const waited = waits()
        events.begin()
        await op.followRecovery(side.acc, chainId)
        for (const what of there) if (what.startsWith('lands ')) t.out[Number(what.slice(6))] = true
        // While a block that showed another thing is not final it does not look at the Safe in the last one.
        if (!line.looks) return
        for (const c of t.chain) if (c.what === `lands ${waited}`) c.saw = true
        // An owner cancelled it there. With the owners that it was to have, by hand, how it ended is told by them until that is final.
        if (there.includes('cancelled') && !byHand()) t.no = t.signed
      }
      /** The pass of the operator of the home, for a Safe on Monad: it asks, reads that chain, and says how the account is. */
      const base = (o: { down?: boolean; fails?: number } = {}) => async () => {
        Object.assign(line, { down: !!o.down, fails: o.fails ?? -1, reads: 0 })
        await home().run(sides.base.acc)
        await inside('base').followRecovery(sides.base.acc, 8453)
        Object.assign(line, { down: false, fails: -1 })
      }
      const lands = (i: number) => onChain(`lands ${i}`, () => {
        net.mine({ nonce: 2n, request: { newOwners: HOMES[i]!.owners, newThreshold: HOMES[i]!.needs, executeAfter: net.n.now + BigInt(WEEK) } })
        if (t.tx[i]) net.receipts.set(t.tx[i]!, { status: 'success', transactionHash: t.tx[i]!, blockNumber: net.n.head, logs: [] } as never)
      })
      let closes = 0
      const close = (landed: boolean) => {
        const hash = toHex((0xc105en << 64n) + BigInt(++closes), { size: 32 })
        const r = rec()!
        t.out[which(r.to!.owners as Address[], BigInt(r.to!.threshold))] = true
        attempts().closedBy(side.acc, r, hash)
        t.no = t.signed
        if (landed) onChain('closed', () => (net.cancel(hash, 2n), net.receipts.set(hash, { status: 'success', transactionHash: hash, blockNumber: net.n.head, logs: [] } as never)))
      }
      const keysOf = (owners: readonly Address[]) => [fresh, second].filter((k) => owners.includes(recoveryPasskeyOwner(k.x, k.y).address)).map(words)
      /** One that was signed, and that nothing here closed: it goes on. All the ones before it were closed, or it would not have been signed. */
      const goesOn = () => t.signed > t.forgot && t.no < t.signed && !t.over[last()]
      const HEARD_OVER = ['left-behind', 'cancelled', 'taken', 'open', 'done']
      const asksFor = async () => {
        const { owners, needs } = HOMES[t.home]!
        const alone = { target: { chainId, safe, module: RECOVERY_MODULE, waitSeconds: WEEK, recoveryNonce: '1' }, owners, threshold: Number(needs) } as AloneRecovery
        const body = await asksAlone(alone, keysOf(owners))
        // The operator of the home knows what it heard; the one of that Safe what it did.
        const refused = goesOn() || (at === 'monad' && t.heard.some((h) => h === undefined || (h && !HEARD_OVER.includes(h.state))))
        const said = await home().startAlone(sides.base.acc, body, () => () => {}).then(() => 'ok', (e: { code?: string }) => e.code ?? String(e))
        if (said === 'ok') (t.ids[t.signed] = body.nonce), (t.heard[t.signed++] = undefined)
        else count.refused++
        // What the operator of that Safe refuses, the one of the home tells as a refusal of that Safe.
        if (!['ok', 'RECOVERY_NOT_BEHIND', 'RECOVERY_PENDING', ...(at === 'monad' ? ['RECOVERY_TARGET_REFUSED'] : [])].includes(said)) wrong.push(`asked again: ${said}`)
        else if ((said !== 'ok') !== refused) wrong.push(`asked again: ${said}, and one from before ${refused ? 'goes on' : 'does not go on'}`)
      }
      /** What the file would be let sign now: the nonce, or why not. */
      const next = () => home().alone(sides.base.acc, { guardian: FILE, target: { chainId, safe }, passkeys: keysOf(HOMES[t.home]!.owners) }).then((a) => a.target.recoveryNonce, (e: { code?: string }) => e.code ?? String(e))

      /** All that can happen now. */
      const steps = (): [string, () => unknown][] => {
        const r = rec()
        const waiting = waits() !== null
        const some = <T>(when: boolean, all: [string, () => T][]) => (when ? all : [])
        return [
          ['push', push],
          ['follow', follow],
          ['restart', () => starts(at === 'eth' ? 'base' : 'monad', t.disk[at === 'eth' ? 'base' : 'monad'])],
          ...some(at === 'monad' && t.signed > 0, [
            ['base', base()],
            ['base, no answer', base({ down: true })],
            ...Array.from({ length: t.signed }, (_, i): [string, () => unknown] => [`base, no answer and read ${i} fails`, base({ down: true, fails: i })]),
            ...some(ALL, Array.from({ length: t.signed }, (_, i): [string, () => unknown] => [`base, read ${i} fails`, base({ fails: i })])),
            ['base restarts', () => starts('base', t.disk.base)],
          ]),
          ...some(t.signed < 3 && t.home === t.signed && unspent() && !t.chain.slice(t.final).some((c) => c.what === 'by hand'), [['asks', asksFor]]),
          ...HOMES.flatMap((h, i): [string, () => unknown][] => some(i !== t.home, [[`home ${i}`, () => (w.base.mine(h), w.base.settle(), (t.home = i))]])),
          ...some(unspent(), Array.from({ length: t.signed }, (_, i): [string, () => unknown] => [`lands ${i}`, () => lands(i)])),
          // An ordinary change, to the owners that the first one was signed for.
          ...some(at === 'monad' && t.signed > 1 && which(net.n.owners, net.n.needs) !== 0 && !byHand(), [['those owners by hand', () => ((t.hand = true), onChain('by hand', () => net.mine({ owners: HOMES[0]!.owners, needs: HOMES[0]!.needs })))]]),
          ...some(!allFinal(), [['taken back', () => net.reorg(t.chain.pop()!.over)]]),
          ...some(waiting && !due(), [['the wait ends', () => void (net.n.now += BigInt(WEEK + 60))]]),
          ...some(due(), [['finalized by somebody', () => onChain('finalized', () => net.mine({ owners: net.n.request!.newOwners, needs: net.n.request!.newThreshold!, request: null }))]]),
          ...some<unknown>(waiting, [
            ['cancelled outside', () => onChain('cancelled', () => net.cancel())],
            ['cancelled', () => (attempts().stopped(side.acc, { chainId, safe }, 'an owner cancelled it'), (t.no = t.signed), onChain('cancelled', () => net.cancel()))],
          ]),
          ...some(r?.state === 'sending' && !!r.kept && unspent(), [['closed', () => close(true)], ['closed, and that is lost', () => close(false)]]),
          ...some(!allFinal() || pending(), [['final', () => (net.settle(), (t.final = t.chain.length))]]),
        ]
      }
      /** Its operator follows none of them any more. */
      const letGo = () => !rec() || !!rec()!.stopped
      const step = async (f: () => unknown) => {
        const had = !letGo()
        await f()
        if (had && letGo()) {
          // One that somebody may have can land until its nonce is spent for good.
          const spent = t.chain.slice(0, t.final).some((c) => c.what.startsWith('lands ') || c.what === 'closed')
          for (let i = t.forgot; i < t.signed; i++) if (t.out[i] && !spent) wrong.push(`${i} is let go of, and it can still land`)
          t.forgot = t.signed
        }
        for (const l of lines.splice(0)) if (!SAID.some((x) => x.test(l))) wrong.push(`the log: ${l}`)
        // So much that nothing is put off for having been tried or asked just now.
        passes(KEPT_RETRY_MOST_MS + 60_000)
        for (const x of [w.base, net]) x.n.now += BigInt((KEPT_RETRY_MOST_MS + 60_000) / 1000)
      }

      const shown = (r: RecoveryRecord | undefined) =>
        r && [r.state, r.nth, !!r.over, r.overBy, r.held, r.seen?.kind, !!r.finalize, !!r.kept, hasLeft(r), !!r.closes, r.landedIn !== undefined, !!r.lostAt, r.reported === 'reverted', r.stopped, r.instead?.map((x) => [x.nth, !!x.over, x.overBy]).sort()]
      /** What the operator of the home has of those on Monad. */
      const known = (acc: AccountState) => (at === 'eth' ? null : [acc.guardianRecovery?.state, acc.recoveryAttempt?.alone?.map((s) => [t.ids.indexOf(s.id), s.at, s.stands && [s.stands.state, s.stands.held, s.stands.over, s.stands.kept]])])
      const disk = (n: 'base' | 'monad') => JSON.parse(t.disk[n]) as AccountState
      const later = () => names.map((n) => memory(n).map(([k, all]) => (all instanceof Map ? [k, [...all.values()].filter((v) => typeof v === 'number' && v > clock).length] : [k, all.size])))
      const shape = () =>
        JSON.stringify([shown(rec()), shown(recIn(disk(at === 'eth' ? 'base' : 'monad'))), known(sides.base.acc), known(disk('base')), later(), t.home, t.signed, t.no, t.over, t.forgot, t.out, t.chain.map((c) => [c.what, c.saw]), t.final, t.hand, t.heard.map((h) => h && h.state), due(), pending()])
      const hold = () => {
        const nets = [w.base.hold(), net.hold()]
        const [accs, told, now] = [names.map((n) => [n, write(n)] as const), copy(t), clock]
        const kept = names.map((n) => [n, memory(n).map(([k, all]) => [k, [...all]] as const)] as const)
        const { pass: turn, left: pages } = events
        const [searches, early] = [[...events.searches].map(([k, s]) => [k, { ...s, events: [...s.events] }] as const), [...events.early].map(([k, x]) => [k, { ...x }] as const)]
        return () => {
          Object.assign(events, { pass: turn, left: pages })
          events.searches.clear()
          for (const [k, s] of searches) events.searches.set(k, { ...s, events: [...s.events] })
          events.early.clear()
          for (const [k, x] of early) events.early.set(k, { ...x })
          for (const back of nets) back()
          for (const [n, acc] of accs) read(n, acc)
          for (const [n, maps] of kept) {
            const all = new Map(memory(n))
            for (const [k, had] of maps) {
              const m = all.get(k)!
              m.clear()
              for (const x of had) m instanceof Map ? m.set(...(x as [string, unknown])) : m.add(x as string)
            }
          }
          t = copy(told)
          clock = now
        }
      }
      /** What became of that Safe by its chain, as it is to be said. Null: nothing is known to the operators of what is there. */
      const became = (): string | null => {
        const i = waits()
        if (i !== null) return i >= t.forgot && !hasThem(i) ? 'waiting' : null
        const ends = t.chain.at(-1)?.what
        // It has the owners of the first one, however it got them: that is told as done, or how the last one ended.
        if (hasThem(0)) return null
        if (!unspent()) return ends === 'finalized' ? 'done' : t.chain.some((c) => c.what.startsWith('lands ') && Number(c.what.slice(6)) < t.forgot) && t.forgot === t.signed && !t.out.some(Boolean) ? null : 'cancelled'
        return t.signed === 0 ? 'cancelled' : goesOn() ? 'sending' : null
      }
      const passesAll = async () => {
        for (const f of [follow, push, ...(at === 'monad' && t.signed ? [base()] : [])]) await step(f)
      }
      /** With nothing else in between, the record comes to be of the one that the chain shows, or of the last one signed, and that one leaves if it may. */
      const settles = async () => {
        const before = left
        const off = (): string | null => {
          const r = rec()
          const i = waits()
          const of = r && !r.stopped ? which(r.to!.owners as Address[], BigInt(r.to!.threshold)) : null
          if (i !== null && i >= t.forgot && !hasThem(i) && (of !== i || r!.state !== 'waiting')) return `${i} waits, and the record is ${of} ${r?.state} ${r?.stopped}`
          const [is, tells] = [became(), at === 'monad' && home().progress(sides.base.acc, sides.base.acc.recoveryAttempt!).targets.find((x) => x.chainId === 143)?.state]
          // One that landed and was cancelled before anybody looked, or once its owners came by hand: all that is known is that its nonce is spent.
          // One that was sent, and that nobody sees there, is told as that.
          const other = is === 'cancelled' && (t.hand || t.chain.some((c) => c.what.startsWith('lands ') && !c.saw))
          if (at === 'monad' && is && is !== tells && !(other && tells === 'left-behind') && !(is === 'sending' && tells === 'unsettled')) return `Monad shows ${is}, and Base says ${tells}`
          if (!r || r.stopped || r.state === 'bound' || r.state === 'recovered') return null
          if (!unspent()) return null
          if (of !== last()) return `nothing landed, and the record is ${of} of ${t.signed}`
          return goesOn() && goesWith(of, t.home) && left === before ? `${of} does not leave: ${r.state}` : null
        }
        for (let i = 0; i < 8 && (i < 2 || off()); i++) {
          // What a block showed is not let go before that height is final.
          if (i > 1) net.settle(), (t.final = t.chain.length)
          await passesAll()
        }
        const why = off()
        if (why) return void wrong.push(why)
        if (unspent() || waits() !== null) return
        // It is over, by a final block: nothing more is asked or read for it, and the file can recover that Safe again.
        net.settle()
        t.final = t.chain.length
        // More of them when it has a finalize of ours to be sure of, or read a block that is not there any more.
        for (let i = 0; i < 10 && (i < 3 || (rec() && !rec()!.stopped && rec()!.state !== 'bound' && rec()!.state !== 'recovered')); i++) await passesAll()
        Object.assign(line, { asked: 0, reads: 0 })
        if (at === 'monad') await step(base())
        // None of them recovered it, and it got the owners of one by hand before its operator looked: that one says done, and is asked on.
        if ((line.asked && !hasThem(0)) || line.reads) wrong.push(`it is over, and Base asks ${line.asked} times and reads ${line.reads}`)
        const other = HOMES.findIndex((h, i) => i !== which(net.n.owners, net.n.needs))
        w.base.mine(HOMES[other]!)
        w.base.settle()
        t.home = other
        const lets = await next()
        if (lets === '2') count.again++
        else wrong.push(`it is over, and the file is not let sign for the next one: ${lets}`)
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
      for (const path of from(at)) {
        start()
        for (const name of path) {
          const f = steps().find(([n]) => n === name)
          if (!f) throw new Error(`${name} cannot happen, of ${path.join(', ')}`)
          await step(f[1])
          if (wrong.length) break
        }
        if (wrong.length) wrong.push(`in ${path.join(', ')}`)
        found(path, 0)
      }
      for (let s = queue.shift(); s && !wrong.length; s = queue.shift()) {
        s.back()
        // What landed, or its cancel, can be taken back: nothing is signed on top of it.
        if (!unspent() && t.chain.slice(t.final).some((c) => c.what !== 'by hand') && (await next()) === '2') wrong.push('the file is let sign for the next nonce, over what is not final')
        await settles()
        if (wrong.length) wrong.push(`after ${s.path.join(', ')}, and some passes`)
        if (s.far >= STEPS[at]) continue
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
      // Each of them left and was finalized somewhere, one was refused while another could still be sent, and the file could go on after the end.
      expect([...count.left, ...count.finalized, count.refused, count.again].map((n) => n > 0)).toEqual(Array(8).fill(true))
    }, ALL ? 7_200_000 : 60_000)
  })
