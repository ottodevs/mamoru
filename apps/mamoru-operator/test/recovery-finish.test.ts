import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test'
import { createPublicClient, custom, decodeFunctionData, encodeFunctionResult, isAddressEqual, toHex, type Hex, type PublicClient } from 'viem'
import type { Address } from '@mamoru/domain'
import type { RecoveryStateMessage } from '@mamoru/account/guardian/recovery'
import { NOT_THERE_AGAIN_MS, READY_AGAIN_MS } from '../src/recovery-attempt.ts'
import { safeAbi } from '@mamoru/registry'
import { RECOVERY_MODULE, socialRecoveryModuleAbi } from '@mamoru/account/guardian'
import type { OperatorConfig } from '../src/operator.ts'
import type { RecoveryRecord } from '../src/guardian-recovery.ts'
import type { AccountState } from '../src/state.ts'
import { safeStands } from '../src/recovery-ready.ts'
import { after, asks, ctx, FILE, goesFinal, HOME, K3, monadCtx, network, other, ownClock, pass, quiet, quietly, realClock, REMOTE, second, stopServers, type Net, type World, WEEK, world } from './recovery-operators.ts'

// otto/mamoru#613 (spec 018 RC-27, RC-30 to RC-32, T5): how a recovery on every Safe of an account ends. Each operator finalizes its own
// Safes, the home first, by what it reads itself of every network.

beforeEach(ownClock)
afterEach(() => (realClock(), stopServers()))

type Opts = Parameters<typeof world>[0]

/** A recovery that waits on every Safe. `told`: what the app was told of it. */
async function waiting(o: Opts = {}, before: (w: World) => void = () => {}) {
  const w = world(o)
  const told: RecoveryStateMessage[] = []
  ;(w.baseOp.op.cfg as { tellRecovery?: OperatorConfig['tellRecovery'] }).tellRecovery = async (m) => void told.push(m)
  before(w)
  const body = await asks(await w.baseOp.op.recoveryTargets(ctx, { guardian: FILE }))
  await quietly(() => w.baseOp.op.startRecovery(ctx, body))
  await pass(w)
  await pass(w)
  return { w, told, body }
}
/** So much later, on the chains and for the operators; the last blocks are final. */
const later = (w: World, seconds: number) => {
  after(seconds * 1000)
  for (const net of [w.base, w.eth, w.monad]) {
    net.n.now += BigInt(seconds)
    net.settle()
  }
}
const waitIsOver = (w: World) => later(w, WEEK + 60)
const progress = (w: World) => w.baseOp.op.recoveryProgress(ctx, { newOwner: K3 })!
const lines = (w: World) => progress(w).targets.map((t) => t.state)
/** Whether an owner of that Safe may be changed now. */
const locked = (w: World, safe: 'home' | 'eth' | 'monad') => {
  const release = safe === 'monad' ? w.monadOp.op.ownerSetLock('k@143') : w.baseOp.op.ownerSetLock('k', safe === 'eth' ? 1 : 8453)
  release?.()
  return !release
}
/** What is not on the operator's own surface. */
type Attempts = { notBefore: Map<string, number>; overWith(acc: AccountState, rec: RecoveryRecord, released?: boolean): () => void; decideHere(acc: AccountState, body: object): Promise<{ has: string }> }
const attempts = (w: World, op: 'base' | 'monad') => (w[`${op}Op`].op as unknown as { recoveryAttempts(): Attempts }).recoveryAttempts()
/** Ops lets go of the home's request before it is recovered: the attempt ends. */
const ends = (w: World) => quietly(async () => attempts(w, 'base').overWith(w.baseOp.acc, w.baseOp.acc.guardianRecovery!, true)())
/** How often a network was read in one pass of one operator. */
const readsOf = (w: World, net: Net, op: 'base' | 'monad' = 'base') => {
  const reads = spyOn(net.client, 'getBlock')
  return async () => {
    reads.mockClear()
    await pass(w, [op])
    return reads.mock.calls.length
  }
}
/** In which of the minutes from now the operator of the home asks the one of Monad. */
const askedIn = async (w: World, minutes: number) => {
  const at: number[] = []
  for (let i = 1; i <= minutes; i++) {
    after(60_000)
    w.line.asked.length = 0
    await pass(w, ['base'])
    if (w.line.asked.length) at.push(i)
  }
  return at
}
const byK3 = { owners: [K3], request: null }
const locks = (w: World) => (['home', 'eth', 'monad'] as const).map((s) => locked(w, s))

describe('how one Safe stands, in a block that is final (RC-30)', () => {
  const T = { chainId: 1, safe: HOME, module: RECOVERY_MODULE, recoveryNonce: '0' }
  const net = (change: Parameters<Net['mine']>[0]) => {
    const n = network(1, HOME)
    n.mine(change)
    n.settle()
    return n
  }
  const mine = { nonce: 1n, request: { newOwners: [K3], executeAfter: 1n } }

  test('its own node, and two providers that are more than those that say otherwise', async () => {
    const n = net(mine)
    type Sees = Parameters<Net['provider']>[0]
    const by = (who: string[], ...sees: (Sees | undefined)[]) =>
      safeStands({ client: n.client, witnesses: sees.map((s, i) => ({ operator: who[i]!, client: n.provider(s) })) }, T, K3).then((s) => s.at, (e: Error) => e.message)
    const asked = (...sees: (Sees | undefined)[]) => by(['p0', 'p1', 'p2', 'p3'], ...sees)
    const no = () => ({ request: null })
    const down = () => ({ down: true })
    expect(await asked(undefined, undefined)).toBe('due')
    expect(await asked(undefined, undefined, no)).toBe('due')
    expect(await asked(undefined, undefined, no, no)).toBe('that it is due is not confirmed by 2 independent providers (p0: due, p1: due, p2: gone, p3: gone)')
    expect(await asked(undefined, down)).toContain('p1: no answer: HTTP 503')
    expect(await asked(no, no)).toContain('that it is due is not confirmed')
    // Two keys of one operator are one, and none when they differ.
    expect(await by(['one', 'one', 'two'], undefined, undefined, down)).toContain('that it is due is not confirmed')
    expect(await by(['one', 'one', 'two'], undefined, no, undefined)).toContain('that it is due is not confirmed')
    expect(await by(['one', 'one', 'two', 'three'], no, undefined, undefined, undefined)).toBe('due')
    // Asked of a block from some moment on, one that has an older one as final says nothing, whoever it is: this operator's own node or a provider.
    const { timestamp } = await n.client.getBlock({ blockTag: 'finalized' })
    const old = new Proxy(n.provider(), { get: (t, k) => (k === 'getBlock' ? async (a: never) => ({ ...(await t.getBlock(a)), timestamp: timestamp - 1n }) : Reflect.get(t, k)) }) as PublicClient
    const since = (client: PublicClient, ...of: PublicClient[]) => safeStands({ client, witnesses: of.map((c, i) => ({ operator: `p${i}`, client: c })) }, T, K3, undefined, Number(timestamp)).then((s) => s.at, (e: Error) => e.message)
    expect([await since(n.client, n.provider(), n.provider()), await since(n.client, n.provider(), old, n.provider())]).toEqual(['due', 'due'])
    expect(await since(n.client, n.provider(), old)).toBe('that it is due is not confirmed by 2 independent providers (p0: due, p1: no answer: the finalized block is from before what is asked)')
    expect(await since(old, n.provider(), n.provider())).toBe('the finalized block is from before what is asked')
  })

  test('every read goes out for that block by its hash, on the chain that has it, whatever the client does with what it is given', async () => {
    const n = net(mine)
    const says = n.client as unknown as { getBlock(a: object): Promise<{ number: bigint; hash: Hex; timestamp: bigint }>; getCode(a: object): Promise<Hex>; readContract(a: object): Promise<never> }
    const abi = [...safeAbi, ...socialRecoveryModuleAbi]
    const asked: [string, unknown][] = []
    const client = createPublicClient({
      transport: custom({
        request: async ({ method, params }: { method: string; params: [never, unknown] }) => {
          if (method === 'eth_getBlockByNumber') {
            const b = await says.getBlock({ blockTag: params[0] })
            return { number: toHex(b.number), hash: b.hash, timestamp: toHex(b.timestamp), transactions: [] }
          }
          asked.push([method, params[1]])
          if (method === 'eth_getCode') return says.getCode({ address: params[0] })
          const { to, data } = params[0] as { to: Address; data: Hex }
          const { functionName, args } = decodeFunctionData({ abi, data })
          return encodeFunctionResult({ abi, functionName, result: await says.readContract({ address: to, functionName, args }) } as never)
        },
      }),
    }) as PublicClient
    expect(await safeStands({ client, witnesses: 'none' }, T, K3)).toEqual({ at: 'due' })
    const { hash } = await says.getBlock({ blockTag: 'finalized' })
    expect(new Set(asked.map(([method]) => method))).toEqual(new Set(['eth_getCode', 'eth_call']))
    for (const [method, block] of asked) expect([method, block]).toEqual([method, { blockHash: hash, requireCanonical: true }])
  })

  test('another request at that nonce or after it is not this one', async () => {
    const at = async (n: Net) => (await safeStands({ client: n.client, witnesses: 'none' }, T, K3)).at
    expect(await at(net(mine))).toBe('due')
    expect(await at(net({ ...mine, nonce: 2n }))).toBe('gone')
    expect(await at(net({ ...mine, request: { newOwners: [other.address as Address], executeAfter: 1n } }))).toBe('gone')
    expect(await at(net({ ...mine, nonce: 0n }))).toBe('not-landed')
  })

  test('whether its nonce is spent, and whether another one waits there, is part of how it stands: two providers have to say that too', async () => {
    const theirs = { newOwners: [other.address as Address], executeAfter: 1n }
    const at = (n: Net, ...sees: (Parameters<Net['provider']>[0] | undefined)[]) =>
      safeStands({ client: n.client, witnesses: sees.length ? sees.map((s, i) => ({ operator: `p${i}`, client: n.provider(s) })) : 'none' }, T, K3).catch((e: Error) => e.message)
    const by = (nonce: bigint, request: typeof theirs | null) => net({ owners: [K3], nonce, request })
    expect(await at(by(0n, null))).toEqual({ at: 'recovered', unspent: true })
    expect(await at(by(1n, null))).toEqual({ at: 'recovered' })
    expect(await at(by(0n, theirs))).toEqual({ at: 'recovered', pending: true })
    expect(await at(by(1n, theirs))).toEqual({ at: 'recovered', pending: true })
    expect(await at(by(2n, theirs))).toEqual({ at: 'recovered', pending: true })
    // Its own request gives it the owners that it has, or that it had: until it is over it is the one that is followed.
    expect(await at(by(1n, mine.request))).toEqual({ at: 'due' })
    expect(await at(by(1n, { ...mine.request, executeAfter: 1n << 40n }))).toEqual({ at: 'waits', executeAfter: 1n << 40n })
    expect(await at(by(2n, mine.request))).toEqual({ at: 'recovered', pending: true })
    const none = () => ({ request: null })
    expect(await at(by(1n, theirs), undefined, undefined, none)).toEqual({ at: 'recovered', pending: true })
    expect(await at(by(1n, theirs), undefined, none)).toBe('that it is recovered, and another one waits is not confirmed by 2 independent providers (p0: recovered, and another one waits, p1: recovered)')
    expect(await at(by(0n, null), undefined, () => ({ nonce: 1n }))).toContain('that it is recovered, its nonce unspent is not confirmed')
    // And of one that is still to land: whether the one before it is over.
    const before = net({ request: theirs })
    expect([await at(before, undefined, undefined, none), await at(net({}))]).toEqual([{ at: 'not-landed', early: true }, { at: 'not-landed' }])
    expect(await at(before, undefined, none)).toContain('that it is not-landed, with one before it is not confirmed')
  })

  test('a block with no hash is no answer, and what a provider says is told in one line, without what is secret in it', async () => {
    const n = net(mine)
    const says = (getBlock: () => Promise<unknown>) => new Proxy(n.provider(), { get: (t, k) => (k === 'getBlock' ? getBlock : Reflect.get(t, k)) })
    const unhashed = says(async () => ({ hash: null, timestamp: 9n }))
    await expect(safeStands({ client: unhashed, witnesses: 'none' }, T, K3)).rejects.toThrow('the finalized block has no hash')
    const broken = says(() => Promise.reject(new Error('refused for key-1\nURL: https://rpc.test/key-1')))
    const witnesses = [n.provider(), broken].map((client, i) => ({ operator: `p${i}`, client }))
    const said = await safeStands({ client: n.client, witnesses }, T, K3, (t) => t.replaceAll('key-1', '***')).then(() => '', (e: Error) => e.message)
    expect(said).toBe('that it is due is not confirmed by 2 independent providers (p0: due, p1: no answer: refused for ***)')
  })
})

describe('who finalizes, and when (RC-30)', () => {
  test('RCS-31: the home first, then the others once that is final; bound when all of them show the new passkey, and only then free', async () => {
    const { w, told } = await waiting()
    expect([w.slots(), w.sent(), progress(w).state]).toEqual([['waiting', 'waiting', 'waiting'], [1, 1, 1], 'waiting'])
    waitIsOver(w)
    await pass(w)
    expect([w.slots(), w.sent()]).toEqual([['done', 'waiting', 'waiting'], [2, 1, 1]])
    // Not final yet: the others wait for it, whatever the head shows.
    await pass(w)
    expect([w.sent(), told, locks(w)]).toEqual([[2, 1, 1], [], [true, true, true]])
    after(NOT_THERE_AGAIN_MS)
    w.base.settle()
    await pass(w)
    expect([w.slots()[0], w.sent(), progress(w).state]).toEqual(['home_ready', [2, 2, 2], 'home_ready'])
    expect([told.map((m) => m.state), locks(w)]).toEqual([['home_ready'], [true, true, true]])
    after(NOT_THERE_AGAIN_MS)
    await goesFinal(w)
    await pass(w)
    expect([w.slots(), w.sent(), progress(w).state, lines(w)]).toEqual([['bound', 'bound', 'bound'], [2, 2, 2], 'bound', ['done', 'done', 'done']])
    expect([told.map((m) => m.state), told.every((m) => isAddressEqual(m.newOwner, K3)), locks(w)]).toEqual([['home_ready', 'bound'], true, [false, false, false]])
    // Nothing is read, asked nor sent for it any more.
    for (const net of [w.base, w.eth, w.monad]) net.n.down = true
    w.line.asked.length = 0
    expect([await pass(w), w.line.asked]).toEqual([[], []])
  })

  test('the home waits for the longest of them, for one that is not there, for one that is not read, and for providers that do not agree', async () => {
    type Sees = Parameters<Net['provider']>[0]
    const cases: [string, Opts | undefined, (w: World) => void, (w: World) => void][] = [
      // Fourteen days there, seven on the others.
      ['waits', {}, (w) => void (w.eth.n.request = { newOwners: [K3], executeAfter: w.eth.n.now + 100_000n }), (w) => later(w, 100_100)],
      ['not there', {}, (w) => void Object.assign(w.monad.n, { nonce: 0n, request: null }), (w) => void Object.assign(w.monad.n, { nonce: 1n, request: { newOwners: [K3], executeAfter: 1n } })],
      ['not read', {}, (w) => void (w.monad.n.down = true), (w) => void (w.monad.n.down = false)],
    ]
    for (const [name, o, stops, goes] of cases) {
      const { w } = await waiting(o)
      waitIsOver(w)
      stops(w)
      w.eth.settle()
      for (let i = 0; i < 3; i++) await pass(w, ['base'])
      expect([name, w.slots()[0], w.sent()[0]]).toEqual([name, 'waiting', 1])
      expect([name, w.baseOp.acc.recoveryAttempt!.ended]).toEqual([name, undefined])
      goes(w)
      after(READY_AGAIN_MS)
      await pass(w, ['base'])
      expect([name, w.sent()[0]]).toEqual([name, 2])
    }
    // Two independent providers of Monad say the same as this operator's own.
    const early: Sees = () => ({ request: { newOwners: [K3], executeAfter: 9_999_999_999n } })
    for (const [name, sees, sent] of [['all', [undefined, undefined], 2], ['one is behind', [undefined, early], 1], ['one does not answer', [undefined, () => ({ down: true })], 1]] as [string, Sees[], number][]) {
      let of: World
      const witnesses = (net: 'base' | 'eth' | 'monad') => (net === 'monad' ? ['one', 'two'].map((operator, i) => ({ operator, client: new Proxy({} as PublicClient, { get: (_, k) => Reflect.get(of.monad.provider(sees[i]), k) }) })) : ('none' as const))
      const { w } = await waiting({ witnesses }, (x) => void (of = x))
      waitIsOver(w)
      await pass(w, ['base'])
      expect([name, w.sent()[0]]).toEqual([name, sent])
    }
  })

  test('one that somebody else finalized first does not stop the home', async () => {
    const { w } = await waiting()
    waitIsOver(w)
    w.eth.mine({ owners: [K3], request: null })
    w.eth.settle()
    await pass(w)
    expect([w.slots(), w.sent()]).toEqual([['done', 'done', 'waiting'], [2, 1, 1]])
  })

  test('one that got the new passkey by hand while its own request waits is followed to the end of that one, on each network, and nobody waits for each other', async () => {
    for (const at of ['base', 'eth', 'monad'] as const)
      for (const end of ['finalized', 'cancelled', 'finalized over others'] as const) {
        const { w } = await waiting()
        const i = ['base', 'eth', 'monad'].indexOf(at)
        w[at].mine({ owners: [K3] })
        for (let n = 0; n < 3; n++) (after(NOT_THERE_AGAIN_MS), await goesFinal(w))
        expect([at, end, w.slots(), w.sent(), progress(w).state, locks(w)]).toEqual([at, end, ['waiting', 'waiting', 'waiting'], [1, 1, 1], 'waiting', [true, true, true]])
        if (end === 'cancelled') w[at].cancel()
        if (end === 'finalized over others') w[at].mine({ owners: [other.address as Address] })
        waitIsOver(w)
        for (let n = 0; n < 6; n++) (after(NOT_THERE_AGAIN_MS), await goesFinal(w))
        expect([at, end, w.slots(), progress(w).state, locks(w)]).toEqual([at, end, ['bound', 'bound', 'bound'], 'bound', [false, false, false]])
        expect([w[at].n.owners, w[at].n.request, w.sent()[i]]).toEqual([[K3], null, end === 'cancelled' ? 1 : 2])
      }
  })

  test('an owner cancels one and puts the new passkey there by hand before anybody looks: that Safe is not behind, the account is whole, and nobody is said to have finalized it', async () => {
    for (const at of ['base', 'eth', 'monad'] as const) {
      const { w } = await waiting()
      const i = ['base', 'eth', 'monad'].indexOf(at)
      w[at].cancel()
      w[at].mine({ owners: [K3] })
      const said = [...(await pass(w)), ...(await pass(w))].filter((l) => l.includes('recovery finalized on'))
      expect([at, said]).toEqual([at, [expect.stringContaining('(by no finalize of ours)')]])
      waitIsOver(w)
      for (let n = 0; n < 6; n++) (after(NOT_THERE_AGAIN_MS), await goesFinal(w))
      expect([at, w.slots(), progress(w).state, lines(w), locks(w)]).toEqual([at, ['bound', 'bound', 'bound'], 'bound', ['done', 'done', 'done'], [false, false, false]])
      expect([w[at].n.owners, w.sent()[i]]).toEqual([[K3], 1])
    }
  })

  test('one that got the new passkey by hand lands after the account ended, and a reorg takes what finalized it: that it waits again is heard, and it is asked of until it is done by a final block', async () => {
    for (const again of [false, true]) {
      const { w } = await waiting({}, (x) => void (x.monad.n.sends = 'lost'))
      w.monad.mine({ owners: [K3] })
      waitIsOver(w)
      for (let n = 0; n < 4; n++) (after(NOT_THERE_AGAIN_MS), await goesFinal(w))
      w.monad.mine({ nonce: 1n, request: { newOwners: [K3], executeAfter: w.monad.n.now + 100n } })
      for (let n = 0; n < 2; n++) (after(READY_AGAIN_MS), await goesFinal(w))
      later(w, WEEK)
      const under = w.monad.n.head
      w.monad.finalize()
      await pass(w, ['monad', 'base'])
      const says = () => [progress(w).state, lines(w)[2], w.baseOp.acc.recoveryAttempt!.peers[0]!.stands!.final]
      expect([again, ...says()]).toEqual([again, 'bound', 'done', undefined])
      if (again) {
        w.baseOp.acc = w.baseOp.state.accounts[w.baseOp.acc.accountKey] = JSON.parse(JSON.stringify(w.baseOp.acc))
        delete (w.baseOp.op as unknown as { attemptsHeld?: unknown }).attemptsHeld
      }
      w.monad.reorg(under)
      w.monad.settle()
      for (let n = 0; n < 2; n++) await pass(w, ['monad', 'base'])
      expect([again, ...says()]).toEqual([again, 'bound', 'waiting', undefined])
      w.monad.finalize()
      for (let n = 0; n < 2; n++) await goesFinal(w)
      expect([again, ...says(), await askedIn(w, 3)]).toEqual([again, 'bound', 'done', true, []])
    }
  })

  test('one that got the new passkey by hand before its request landed does not hold the account: that request is let go, and followed for as long as it can land', async () => {
    for (const at of ['eth', 'monad'] as const)
      for (const left of [true, false]) {
        const { w } = await waiting({}, (x) => void (x[at].n.sends = left ? 'lost' : 'refused'))
        const i = at === 'eth' ? 1 : 2
        const says = () => [progress(w).state, lines(w)[i], locks(w)]
        const free = [false, false, false]
        w[at].mine({ owners: [K3] })
        waitIsOver(w)
        for (let n = 0; n < 4; n++) (after(NOT_THERE_AGAIN_MS), await goesFinal(w))
        // One that never left is not sent any more, and is forgotten. What left can still land, by whoever has it.
        expect([at, left, w.slots()[0], ...says()]).toEqual([at, left, 'bound', 'bound', left ? 'open' : 'done', left ? free.with(i, true) : free])
        if (!left) continue
        // Its operator is asked for it less and less often.
        if (at === 'monad') expect(await askedIn(w, 30)).toEqual([1, 4, 11, 25])
        const sent = w.sent()[i]
        w[at].n.sends = 'mined'
        w[at].mine({ nonce: 1n, request: { newOwners: [K3], executeAfter: w[at].n.now + 100n } })
        for (let n = 0; n < 2; n++) (after(READY_AGAIN_MS), await goesFinal(w))
        expect([at, ...says()]).toEqual([at, 'bound', 'waiting', free.with(i, true)])
        // Its wait over, it is an owner who ends it, and nobody here.
        later(w, WEEK)
        for (let n = 0; n < 2; n++) (after(READY_AGAIN_MS), await goesFinal(w))
        expect([at, ...says(), w.sent()[i]]).toEqual([at, 'bound', 'waiting', free.with(i, true), sent])
        w[at].cancel()
        for (let n = 0; n < 2; n++) (after(READY_AGAIN_MS), await goesFinal(w))
        expect([at, ...says(), await askedIn(w, 3)]).toEqual([at, 'bound', 'done', free, []])
      }
  })

  test('only one that had the owners by hand is asked of once the account ended, and that is known by the last time that its end was looked for', async () => {
    const byHand = (w: World) => [...w.baseOp.acc.recoveryAttempt!.own, ...w.baseOp.acc.recoveryAttempt!.peers].map((t) => t.byHand)
    // Somebody else finalizes on Monad, and its operator sees nothing of it.
    const { w } = await waiting()
    waitIsOver(w)
    w.monad.finalize()
    for (let n = 0; n < 4; n++) (after(NOT_THERE_AGAIN_MS), w.base.settle(), w.eth.settle(), w.monad.settle(), await pass(w, ['base']))
    expect([w.slots()[0], w.baseOp.acc.recoveryAttempt!.peers[0]!.stands?.state, byHand(w), await askedIn(w, 3)]).toEqual(['bound', 'waiting', [undefined, undefined, undefined], []])
    // Nor is one that was finished let go of.
    const its = w.baseOp.acc.recoveryElsewhere![1]!.guardianRecovery
    expect([its?.state, its?.over]).toEqual(['bound', undefined])

    // All of it was read and the account did not end yet: that the home has it still was not known. By then that Safe has others, and its nonce is spent.
    const { w: v } = await waiting({}, (x) => void (x.monad.n.sends = 'lost'))
    v.monad.mine({ owners: [K3] })
    waitIsOver(v)
    const home = (v.baseOp.op as unknown as { guardianRecoveryRelay(): { notOwner(...a: unknown[]): Promise<string | null> } }).guardianRecoveryRelay()
    const [all, real] = [attempts(v, 'base') as unknown as { account(...a: unknown[]): Promise<{ state: string } | null> }, home.notOwner.bind(home)]
    const ended = all.account.bind(all)
    let whole = false
    const spies = [
      spyOn(all, 'account').mockImplementation(async (...a) => {
        const said = await ended(...a)
        whole ||= said?.state === 'bound'
        return said
      }),
      spyOn(home, 'notOwner').mockImplementation(async (...a) => (whole ? 'not read' : real(...a))),
    ]
    for (let n = 0; n < 4; n++) (after(NOT_THERE_AGAIN_MS), await goesFinal(v))
    expect([whole, progress(v).state, byHand(v)]).toEqual([true, 'home_ready', [undefined, undefined, true]])
    for (const s of spies) s.mockRestore()
    v.monad.mine({ owners: [other.address as Address], nonce: 1n })
    for (let n = 0; n < 4; n++) (after(READY_AGAIN_MS), await goesFinal(v))
    expect([v.slots()[0], byHand(v), progress(v).state, lines(v)[2], await askedIn(v, 3)]).toEqual(['split', [undefined, undefined, undefined], 'split', 'left-behind', []])
  })

  test('the attempt ended before one of them left, and its Safe has the owners by hand when somebody finalizes the home: that one is done, with no request of it here', async () => {
    const { w } = await waiting({}, (x) => void (x.eth.n.sends = 'refused'))
    w.monad.cancel()
    for (let n = 0; n < 2; n++) (after(NOT_THERE_AGAIN_MS), await goesFinal(w))
    expect([w.baseOp.acc.recoveryAttempt!.ended !== undefined, w.slots()[1], lines(w)]).toEqual([true, undefined, ['waiting', 'left-behind', 'cancelled']] as never)
    w.eth.mine({ owners: [K3] })
    waitIsOver(w)
    w.base.finalize()
    for (let n = 0; n < 4; n++) (after(NOT_THERE_AGAIN_MS), await goesFinal(w))
    expect([progress(w).state, lines(w), locks(w)]).toEqual(['split', ['done', 'done', 'cancelled'], [false, false, false]])
  })

  test('Monad is finalized when the home has the new passkey, also while a request waits there, its own or another one', async () => {
    for (const newOwners of [[K3], [other.address as Address]]) {
      const { w } = await waiting()
      waitIsOver(w)
      expect(w.base.n.nonce).toBe(1n)
      w.base.mine({ owners: [K3], request: { newOwners, executeAfter: w.base.n.now + 1_000_000n } })
      w.base.settle()
      await pass(w, ['monad'])
      expect([w.sent()[2], w.slots()[2]]).toEqual([2, 'done'])
    }
  })

  test('one that got the new passkey by hand while another request waits there holds the home, and then the end of the account, until nothing waits', async () => {
    /** In which of the minutes from now the operator of the home reads Monad. */
    const readAt = async (w: World, minutes: number) => {
      const reads = spyOn(w.monad.client, 'getBlock')
      const at: number[] = []
      for (let i = 1; i <= minutes; i++) {
        after(60_000)
        reads.mockClear()
        await pass(w, ['base'])
        if (reads.mock.calls.length) at.push(i)
      }
      reads.mockRestore()
      return at
    }
    const byHand = (w: World) => {
      w.monad.mine({ owners: [K3], nonce: w.monad.n.nonce + 1n, request: { newOwners: [other.address as Address], executeAfter: w.monad.n.now + 1_000_000n } })
      w.monad.settle()
    }
    const { w } = await waiting()
    waitIsOver(w)
    byHand(w)
    for (let i = 0; i < 3; i++) (after(NOT_THERE_AGAIN_MS), await pass(w, ['base']))
    expect([w.slots()[0], w.sent()[0]]).toEqual(['waiting', 1])
    // It can be there for days: Monad is read each five minutes for it, and not at each pass.
    expect(await readAt(w, 11)).toEqual([5, 10])
    w.monad.cancel()
    w.monad.settle()
    after(NOT_THERE_AGAIN_MS)
    await pass(w, ['base'])
    expect([w.slots()[0], w.sent()[0]]).toEqual(['done', 2])

    const { w: v } = await waiting()
    waitIsOver(v)
    await pass(v, ['base'])
    byHand(v)
    for (let i = 0; i < 3; i++) (after(NOT_THERE_AGAIN_MS), v.base.settle(), v.eth.settle(), await pass(v, ['base']))
    expect([v.slots().slice(0, 2), locked(v, 'home')]).toEqual([['home_ready', 'recovered'], true])
    expect(await readAt(v, 11)).toEqual([5, 10])
    v.monad.cancel()
    for (let i = 0; i < 3; i++) (after(NOT_THERE_AGAIN_MS), await goesFinal(v))
    expect([v.slots()[0], locked(v, 'home')]).toEqual(['bound', false])
  })

  test('RCS-52: a cancel on Monad whose word is lost: the read of Monad shows it, and the home is not finalized', async () => {
    const { w } = await waiting()
    waitIsOver(w)
    w.monad.cancel()
    w.monad.settle()
    w.line.down = true
    await pass(w)
    expect([w.sent(), w.slots()[0], w.baseOp.acc.recoveryAttempt!.ended]).toEqual([[1, 1, 1], 'waiting', 'its request on Monad is over, by a final block there'])
    for (let i = 0; i < 3; i++) {
      later(w, 3600)
      await pass(w)
    }
    expect(w.sent()).toEqual([1, 1, 1])
  })

  test('Monad is not finalized before the home is recovered in a final block, nor while the home is not read, nor once the attempt ended and no word of it came', async () => {
    const { w } = await waiting()
    waitIsOver(w)
    await pass(w, ['monad'])
    expect(w.sent()[2]).toBe(1)
    // At the head and not final yet.
    w.base.mine({ owners: [K3], request: null })
    after(NOT_THERE_AGAIN_MS)
    await pass(w, ['monad'])
    expect(w.sent()[2]).toBe(1)
    w.base.settle()
    w.base.n.down = true
    after(NOT_THERE_AGAIN_MS)
    await pass(w, ['monad'])
    expect(w.sent()[2]).toBe(1)
    // The home is with others: that is not the recovery.
    w.base.n.down = false
    w.base.mine({ owners: [K3, other.address as Address] })
    w.base.settle()
    after(NOT_THERE_AGAIN_MS)
    await pass(w, ['monad'])
    expect(w.sent()[2]).toBe(1)
    w.base.mine({ owners: [K3] })
    w.base.settle()
    after(NOT_THERE_AGAIN_MS)
    // Nobody answers for the home's operator: the chain is enough.
    w.homeDown.it = true
    await pass(w, ['monad'])
    expect([w.sent()[2], w.slots()[2]]).toEqual([2, 'done'])

    const ended = await waiting()
    waitIsOver(ended.w)
    ended.w.base.mine({ owners: [K3], request: null })
    ended.w.base.settle()
    ended.w.baseOp.acc.recoveryAttempt!.ended = 'an owner cancelled it on Ethereum'
    await pass(ended.w, ['monad'])
    expect([ended.w.sent()[2], !!ended.w.monadOp.acc.guardianRecovery!.over]).toEqual([1, true])
  })

  test('the chains are asked again only when what they said can have changed', async () => {
    const { w } = await waiting()
    waitIsOver(w)
    const reads = spyOn(w.monad.client, 'getBlock')
    const asked = async () => {
      reads.mockClear()
      await pass(w, ['base'])
      return reads.mock.calls.length
    }
    w.monad.mine({ request: { newOwners: [K3], executeAfter: w.monad.n.now + 100_000n } })
    w.monad.settle()
    expect([await asked(), await asked()]).toEqual([1, 0])
    after(READY_AGAIN_MS)
    expect([await asked(), await asked()]).toEqual([1, 0])
    // One that is not there can land at any time.
    w.monad.mine({ nonce: 0n, request: null })
    w.monad.settle()
    after(READY_AGAIN_MS)
    expect([await asked(), await asked()]).toEqual([1, 0])
    after(NOT_THERE_AGAIN_MS)
    expect(await asked()).toBe(1)
    // With one that is not there the home is not finalized whatever another one says: it is not asked each minute for that.
    w.eth.n.down = true
    after(NOT_THERE_AGAIN_MS)
    expect([await asked(), await asked()]).toEqual([1, 0])
    w.eth.n.down = false
    // One that did not answer is asked at the next pass.
    w.monad.n.down = true
    after(NOT_THERE_AGAIN_MS)
    expect([await asked(), await asked()]).toEqual([1, 1])
  })

  test('once the home is final, one that is not read is asked again in a minute, whatever was asked for the finalize just before', async () => {
    const { w } = await waiting({ sibling: false })
    waitIsOver(w)
    await pass(w, ['base'])
    expect(w.sent()[0]).toBe(2)
    w.base.settle()
    w.monad.mine(byK3)
    w.monad.settle()
    w.monad.n.down = true
    await pass(w, ['base'])
    expect(w.slots()[0]).toBe('home_ready')
    w.monad.n.down = false
    after(60_000)
    await pass(w, ['base'])
    expect(w.slots()[0]).toBe('bound')
  })

  test('a wait that ends soon is asked for then, and one that is over by the clock and not in the final block a few minutes later', async () => {
    const { w } = await waiting()
    waitIsOver(w)
    const asked = readsOf(w, w.monad)
    w.monad.mine({ request: { newOwners: [K3], executeAfter: w.monad.n.now + 600n } })
    w.monad.settle()
    expect([await asked(), await asked()]).toEqual([1, 0])
    after(NOT_THERE_AGAIN_MS)
    expect(await asked()).toBe(0)
    after(NOT_THERE_AGAIN_MS)
    // The final block is from before the end of the wait.
    expect([await asked(), await asked(), w.sent()[0]]).toEqual([1, 0, 1])
    after(NOT_THERE_AGAIN_MS)
    w.monad.n.finalAt += 1_000n
    expect([await asked(), w.sent()[0]]).toEqual([1, 2])
  })

  test('the operator of Monad finalizes nothing of an attempt that its home dropped, and goes on by the chain of the home when that one knows nothing of it', async () => {
    for (const [word, sent, closed] of [['drop', 1, true], ['end', 1, true], ['unknown', 2, false], ['send', 2, false]] as const) {
      const { w } = await waiting({ sibling: false })
      waitIsOver(w)
      w.base.mine(byK3)
      w.base.settle()
      w.homeDown.says = word
      await pass(w, ['monad'])
      expect([word, w.sent()[2], !!w.monadOp.acc.guardianRecovery!.over]).toEqual([word, sent, closed])
      // Nor is its operator asked again, once it is closed.
      w.homeDown.asked.length = 0
      after(NOT_THERE_AGAIN_MS)
      await pass(w, ['monad'])
      if (closed) expect([word, w.sent()[2], w.homeDown.asked]).toEqual([word, sent, []])
    }
  })

  test('nor before its home decided, nor once it is over, freed or another one while the home is read; and what was found is not kept then', async () => {
    const may = (w: World) => (attempts(w, 'monad') as unknown as { hereMay(acc: AccountState, rec: RecoveryRecord): Promise<boolean> }).hereMay(w.monadOp.acc, w.monadOp.acc.guardianRecovery!)
    const ready = async () => {
      const { w } = await waiting({ sibling: false })
      waitIsOver(w)
      w.base.mine(byK3)
      w.base.settle()
      return w
    }
    const w = await ready()
    w.homeDown.says = 'staging'
    const read = spyOn(w.base.client, 'getBlock')
    expect([await may(w), read.mock.calls.length]).toEqual([false, 0])
    w.homeDown.says = 'send'
    expect([await may(w), read.mock.calls.length]).toEqual([true, 1])
    // Over while its home's operator is asked: Base is not read for it.
    const late = await ready()
    const reads = spyOn(late.base.client, 'getBlock')
    Object.defineProperty(late.homeDown, 'says', { get: () => ((late.monadOp.acc.guardianRecovery!.over = 'now'), 'send') })
    expect([await may(late), reads.mock.calls.length]).toEqual([false, 0])
    for (const change of [(x: World) => void (x.monadOp.acc.guardianRecovery!.over = 'now'), (x: World) => void (x.monadOp.acc.guardianRecovery!.free = true), (x: World) => void (x.monadOp.acc.guardianRecovery = { ...x.monadOp.acc.guardianRecovery! }), (x: World) => void delete x.monadOp.acc.guardianRecovery]) {
      const v = await ready()
      const getBlock = v.base.client.getBlock.bind(v.base.client)
      spyOn(v.base.client, 'getBlock').mockImplementation((async (a: never) => (change(v), getBlock(a))) as never)
      expect([change.toString(), await may(v), attempts(v, 'monad').notBefore.size]).toEqual([change.toString(), false, 0])
    }
  })

  test('on the operator of Monad nothing is kept of when to ask for one that its chain, ops or its home ended', async () => {
    for (const by of ['its chain', 'ops', 'end', 'free'] as const) {
      const { w } = await waiting({ sibling: false })
      waitIsOver(w)
      await pass(w, ['monad'])
      expect([by, attempts(w, 'monad').notBefore.size]).toEqual([by, 1])
      if (by === 'end' || by === 'free') {
        await quietly(() => attempts(w, 'monad').decideHere(w.monadOp.acc, { attempt: w.monadOp.acc.guardianRecovery!.challenge, decision: by }))
        expect([by, !!w.monadOp.acc.guardianRecovery?.over, attempts(w, 'monad').notBefore.size]).toEqual([by, true, 0])
        continue
      }
      w.monad.cancel()
      if (by === 'ops') await quietly(() => w.monadOp.op.releaseGuardianRecovery('k@143', 'the person asked by mail', false))
      else for (let i = 0; i < 2; i++) (w.monad.settle(), await pass(w, ['monad']))
      expect([by, w.monadOp.acc.guardianRecovery, attempts(w, 'monad').notBefore.size]).toEqual([by, undefined, 0])
    }
  })

  test('a finalize that is refused, or that the flag holds, does not have the other networks read each minute', async () => {
    const { w } = await waiting({ sibling: false })
    waitIsOver(w)
    w.base.n.sends = 'refused'
    const asked = readsOf(w, w.monad)
    expect([await asked(), await asked(), await asked()]).toEqual([1, 0, 0])
    after(NOT_THERE_AGAIN_MS)
    w.base.n.sends = 'mined'
    expect([await asked(), w.sent()[0]]).toEqual([1, 2])

    const { w: v } = await waiting({ sibling: false })
    waitIsOver(v)
    v.base.mine(byK3)
    v.base.settle()
    v.monad.n.sends = 'refused'
    const home = readsOf(v, v.base, 'monad')
    expect([await home(), await home()]).toEqual([1, 0])
    after(NOT_THERE_AGAIN_MS)
    v.monad.n.sends = 'mined'
    expect([await home(), v.sent()[2]]).toEqual([1, 2])
  })

  test('nor is it finalized once the attempt ended, also while the others are read, nor where a network has nobody that reads it', async () => {
    const ended = await waiting()
    waitIsOver(ended.w)
    // Its record does not say so yet. Nor are the others asked how they are.
    ended.w.baseOp.acc.recoveryAttempt!.ended = 'an owner cancelled'
    const reads = readsOf(ended.w, ended.w.monad)
    expect([await reads(), ended.w.sent()[0]]).toEqual([0, 1])

    const during = await waiting()
    waitIsOver(during.w)
    const read = during.w.monad.client.getBlock.bind(during.w.monad.client)
    spyOn(during.w.monad.client, 'getBlock').mockImplementation((async (a: never) => ((during.w.baseOp.acc.recoveryAttempt!.ended = 'an owner cancelled'), read(a))) as never)
    await pass(during.w, ['base'])
    expect(during.w.sent()[0]).toBe(1)

    const { w } = await waiting()
    waitIsOver(w)
    delete (w.baseOp.op.cfg as { recoveryReaders?: unknown }).recoveryReaders
    const err = spyOn(console, 'error').mockImplementation(() => {})
    await w.baseOp.op.tickGuardianRecoveries()
    const said = err.mock.calls.map((c) => c.join(' ')).join('\n')
    err.mockRestore()
    expect(said).toContain('Monad: how its recovery stands is not known, asked again in a minute: that network is not read here')
    expect(w.sent()[0]).toBe(1)
  })

  test('what the one provider of the home says is told without its key', async () => {
    const { w } = await waiting({ sibling: false })
    waitIsOver(w)
    ;(w.monadOp.op.cfg as { trustedScrub?: (t: string) => string }).trustedScrub = (t) => t.replaceAll('k-1', '***')
    spyOn(w.base.client, 'getBlock').mockImplementation((async () => Promise.reject(new Error('no k-1 here'))) as never)
    const err = spyOn(console, 'error').mockImplementation(() => {})
    await w.monadOp.op.tickGuardianRecoveries()
    const said = err.mock.calls.map((c) => c.join(' ')).join('\n')
    err.mockRestore()
    expect([said.includes('Base: how its recovery stands is not known, asked again in a minute: no *** here'), said.includes('k-1')]).toEqual([true, false])
  })

  test('two providers of Ethereum have to say it too, and what one of them says is told without its key', async () => {
    type Sees = Parameters<Net['provider']>[0]
    const early: Sees = () => ({ request: { newOwners: [K3], executeAfter: 9_999_999_999n } })
    for (const [name, sees, sent] of [['all', [undefined, undefined], 2], ['one is behind', [undefined, early], 1]] as [string, Sees[], number][]) {
      let of: World
      const witnesses = (net: 'base' | 'eth' | 'monad') => (net === 'eth' ? ['one', 'two'].map((operator, i) => ({ operator, client: new Proxy({} as PublicClient, { get: (_, k) => Reflect.get(of.eth.provider(sees[i]), k) }) })) : ('none' as const))
      const { w } = await waiting({ witnesses }, (x) => void (of = x))
      waitIsOver(w)
      await pass(w, ['base'])
      expect([name, w.sent()[0]]).toEqual([name, sent])
      if (sent === 2) continue
      const key = 'a1b2c3d4e5f60718293a4b5c6d7e8f90'
      ;(w.baseOp.op.cfg as { trustedScrub?: (t: string) => string }).trustedScrub = (t) => t.replaceAll('k-1', '***')
      of!.eth.provider = () => ({ getBlock: () => Promise.reject(new Error(`no k-1 at https://rpc.test/${key}`)) }) as never
      const err = spyOn(console, 'error').mockImplementation(() => {})
      await w.baseOp.op.tickGuardianRecoveries()
      const said = err.mock.calls.map((c) => c.join(' ')).join('\n')
      err.mockRestore()
      expect(said).toContain('one: no answer: no ***')
      expect([said.includes(key), said.includes('k-1')]).toEqual([false, false])
      // Before what it said is cut: half a key is one that nothing finds.
      of!.eth.provider = () => ({ getBlock: () => Promise.reject(new Error(`${'x '.repeat(58)}abcd-efgh`)) }) as never
      ;(w.baseOp.op.cfg as { trustedScrub?: (t: string) => string }).trustedScrub = (t) => t.replaceAll('abcd-efgh', '***')
      const cut = spyOn(console, 'error').mockImplementation(() => {})
      await w.baseOp.op.tickGuardianRecoveries()
      const half = cut.mock.calls.map((c) => c.join(' ')).join('\n')
      cut.mockRestore()
      expect([half.includes('one: no answer: x x'), half.includes('abcd')]).toEqual([true, false])
    }
  })

  test('the operator of Monad asks the home every few minutes, at each pass while it is not read, and not at all once it is told', async () => {
    const { w } = await waiting({ sibling: false })
    waitIsOver(w)
    const asked = readsOf(w, w.base, 'monad')
    expect([await asked(), await asked()]).toEqual([1, 0])
    after(NOT_THERE_AGAIN_MS)
    expect([await asked(), await asked()]).toEqual([1, 0])
    after(NOT_THERE_AGAIN_MS)
    w.base.n.down = true
    expect([await asked(), await asked()]).toEqual([1, 1])
    w.base.n.down = false
    // The home's operator says it, and its word did not arrive.
    w.base.mine(byK3)
    w.base.settle()
    for (const [word, change] of [['free', (x: World) => void (x.baseOp.acc.guardianRecovery!.state = 'bound')], ['end', (x: World) => void (x.baseOp.acc.recoveryAttempt!.ended = 'an owner cancelled')]] as const) {
      const one = word === 'free' ? w : (await waiting({ sibling: false })).w
      if (word === 'end') waitIsOver(one)
      one.line.down = true
      change(one)
      const reads = readsOf(one, one.base, 'monad')
      const rec = one.monadOp.acc.guardianRecovery!
      expect([word, await reads(), one.sent()[2], !!rec.free, !!rec.over]).toEqual([word, 0, 1, word === 'free', true])
    }
  })

  test('RCS-43: a network that does not take its finalize is tried again, while the home is ready and owner changes stay locked', async () => {
    const { w } = await waiting()
    waitIsOver(w)
    w.eth.n.sends = 'refused'
    await pass(w)
    await goesFinal(w)
    after(NOT_THERE_AGAIN_MS)
    await goesFinal(w)
    after(NOT_THERE_AGAIN_MS)
    await goesFinal(w)
    expect([w.slots(), w.sent(), progress(w).state, lines(w)]).toEqual([['home_ready', 'waiting', 'recovered'], [2, 1, 2], 'home_ready', ['done', 'waiting', 'done']])
    expect(locks(w)).toEqual([true, true, true])
    w.eth.n.sends = 'mined'
    await pass(w)
    after(NOT_THERE_AGAIN_MS)
    await goesFinal(w)
    await pass(w)
    expect([w.slots(), locks(w)]).toEqual([['bound', 'bound', 'bound'], [false, false, false]])
  })

  test('with the flag off nothing is finalized, on any of them (RC-50)', async () => {
    const { w } = await waiting()
    waitIsOver(w)
    w.flags.base = w.flags.monad = false
    await pass(w)
    w.base.mine({ owners: [K3], request: null })
    await goesFinal(w)
    after(NOT_THERE_AGAIN_MS)
    await goesFinal(w)
    expect([w.sent(), w.slots()]).toEqual([[1, 1, 1], ['home_ready', 'waiting', 'waiting']])
  })
})

describe('the ones that stay behind (RC-27, RC-31, RC-32)', () => {
  test('RCS-53: a cancel on Ethereum once the home is recovered: Monad is finalized all the same, and the account is split and free', async () => {
    const { w, told } = await waiting()
    waitIsOver(w)
    w.eth.n.sends = 'refused'
    await pass(w)
    w.eth.cancel()
    await goesFinal(w)
    for (let i = 0; i < 3; i++) {
      after(NOT_THERE_AGAIN_MS)
      await goesFinal(w)
    }
    expect([w.slots(), w.sent()]).toEqual([['split', undefined, 'bound'], [2, 1, 2]])
    expect([progress(w).state, lines(w), locks(w)]).toEqual(['split', ['done', 'cancelled', 'done'], [false, false, false]])
    // The new passkey signs in from home ready on: a split says nothing more to the app, and is not told.
    expect(told.map((m) => m.state)).toEqual(['home_ready'])
  })

  test('a Safe that was left out: split as soon as the others are done, and it is named', async () => {
    const { w } = await waiting({}, (x) => void (x.eth.n.guardians = []))
    expect([w.slots(), progress(w).leftOut]).toEqual([['waiting', undefined, 'waiting'], [{ chainId: 1, safe: HOME }]])
    waitIsOver(w)
    await pass(w)
    for (let i = 0; i < 3; i++) {
      after(NOT_THERE_AGAIN_MS)
      await goesFinal(w)
    }
    expect([w.slots(), progress(w).state, locks(w)]).toEqual([['split', undefined, 'bound'], 'split', [false, false, false]])
  })

  test('RCS-40, RCS-41: the owner cancels on the home: nothing is finalized, only the ones that still wait stay locked; one that somebody finalizes is not a recovered account', async () => {
    const { w, told } = await waiting()
    w.base.cancel()
    await goesFinal(w)
    await goesFinal(w)
    expect([progress(w).state, lines(w)]).toEqual(['ended', ['cancelled', 'waiting', 'waiting']])
    expect(locks(w)).toEqual([false, true, true])
    waitIsOver(w)
    for (let i = 0; i < 3; i++) {
      after(NOT_THERE_AGAIN_MS)
      await goesFinal(w)
    }
    expect(w.sent()).toEqual([1, 1, 1])
    w.eth.mine({ owners: [K3], request: null })
    const said = [...(await goesFinal(w)), ...(await goesFinal(w))].join('\n')
    expect([progress(w).state, lines(w), told]).toEqual(['ended', ['cancelled', 'done', 'waiting'], []])
    expect(said).toContain('chain 1')
    // The owner cancels the last one too.
    w.monad.cancel()
    await goesFinal(w)
    await goesFinal(w)
    expect([lines(w)[2], locked(w, 'monad')]).toEqual(['cancelled', false])
  })

  test('RCS-58: the file is taken off Monad before its request left: the attempt ends and only the home is locked; whoever finalizes that one, the home is ready and the account split', async () => {
    const { w, told } = await waiting({ sibling: false }, (x) => void (x.monad.n.sends = 'refused'))
    expect(w.slots()).toEqual(['waiting', undefined, 'sending'])
    w.monad.mine({ guardians: [] })
    await goesFinal(w)
    await goesFinal(w)
    expect([progress(w).state, lines(w), locks(w)]).toEqual(['ended', ['waiting', 'left-behind'], [true, true, false]])
    waitIsOver(w)
    await goesFinal(w)
    expect(w.sent()).toEqual([1, 0, 0])
    w.base.mine({ owners: [K3], request: null })
    await goesFinal(w)
    await goesFinal(w)
    expect([progress(w).state, lines(w), told.at(-1)?.state, locks(w)]).toEqual(['split', ['done', 'left-behind'], 'home_ready', [false, false, false]])
  })

  test('while the others are not finished they are asked for again when that can have changed, and the first time at once', async () => {
    const { w } = await waiting({ sibling: false })
    waitIsOver(w)
    const asked = readsOf(w, w.monad)
    w.monad.mine({ request: { newOwners: [K3], executeAfter: w.monad.n.now + 100_000n } })
    w.monad.settle()
    expect([await asked(), await asked()]).toEqual([1, 0])
    // Somebody finalized both, an hour before the next look.
    w.base.mine(byK3)
    w.monad.mine(byK3)
    for (const net of [w.base, w.monad]) net.settle()
    await pass(w, ['base'])
    await pass(w, ['base'])
    expect(w.slots()[0]).toBe('bound')

    const { w: v } = await waiting({ sibling: false })
    waitIsOver(v)
    v.monad.mine({ request: { newOwners: [K3], executeAfter: v.monad.n.now + 100_000n } })
    v.base.mine(byK3)
    for (const net of [v.base, v.monad]) net.settle()
    const alerts = [...(await pass(v, ['base'])), ...(await pass(v, ['base']))].join('\n')
    expect(v.slots()[0]).toBe('home_ready')
    expect(alerts).toContain('home ready, not complete: not finished on Monad')
    const again = readsOf(v, v.monad)
    expect(await again()).toBe(0)
    after(READY_AGAIN_MS)
    expect([await again(), await again()]).toEqual([1, 0])
  })

  test('split by what its chain says when no word of it came, and by what can never land any more', async () => {
    const { w } = await waiting({ sibling: false })
    waitIsOver(w)
    await pass(w, ['base'])
    w.monad.cancel()
    for (const net of [w.base, w.monad]) net.settle()
    w.line.down = true
    after(NOT_THERE_AGAIN_MS)
    for (let i = 0; i < 2; i++) await pass(w, ['base'])
    expect([w.slots()[0], w.baseOp.acc.recoveryAttempt!.ended]).toEqual(['split', undefined])

    // On Ethereum it never landed, and the file is taken off there once the home is recovered.
    const { w: v } = await waiting({}, (x) => void (x.eth.n.sends = 'refused'))
    waitIsOver(v)
    v.base.mine(byK3)
    v.monad.mine(byK3)
    for (let i = 0; i < 2; i++) await goesFinal(v)
    expect([v.slots(), locks(v)]).toEqual([['home_ready', 'sending', 'recovered'], [true, true, true]])
    v.eth.mine({ guardians: [] })
    for (let i = 0; i < 2; i++) {
      after(NOT_THERE_AGAIN_MS)
      await goesFinal(v)
    }
    expect([v.slots()[0], v.slots()[2], v.baseOp.acc.recoveryAttempt!.ended]).toEqual(['split', 'bound', undefined])
  })

  test('one that ended, with the home finalized by somebody else: home ready until the others are read, and told so', async () => {
    const { w } = await waiting({ sibling: false })
    await ends(w)
    waitIsOver(w)
    w.base.mine(byK3)
    w.monad.n.down = true
    for (let i = 0; i < 2; i++) await goesFinal(w)
    expect([w.slots()[0], progress(w).state]).toEqual(['home_ready', 'home_ready'])
    w.monad.n.down = false
    after(NOT_THERE_AGAIN_MS)
    await goesFinal(w)
    expect([w.slots()[0], progress(w).state]).toEqual(['split', 'split'])
  })

  test('one that was dropped, with the home\'s request sent by whoever has the file: split when somebody finalizes it, bound when that is done everywhere', async () => {
    for (const all of [false, true]) {
      const w = world()
      const told: RecoveryStateMessage[] = []
      ;(w.baseOp.op.cfg as { tellRecovery?: OperatorConfig['tellRecovery'] }).tellRecovery = async (m) => void told.push(m)
      const body = await asks(await w.baseOp.op.recoveryTargets(ctx, { guardian: FILE }))
      // Monad has its request and its answer is lost: nothing is sent anywhere.
      w.line.lost.add('recovery-stage')
      await expect(quietly(() => w.baseOp.op.startRecovery(ctx, body))).rejects.toThrow('Monad did not answer')
      w.line.lost.clear()
      expect([progress(w).state, w.sent()]).toEqual(['dropped', [0, 0, 0]])
      const landed = () => ({ nonce: 1n, request: { newOwners: [K3], executeAfter: w.base.n.now + BigInt(WEEK) } })
      for (const net of all ? [w.base, w.eth, w.monad] : [w.base]) net.mine(landed())
      for (let i = 0; i < 2; i++) await goesFinal(w)
      // The others can land no more once their nonce is used, or it is final that they never did.
      expect([all, progress(w).state, lines(w), w.slots()[0]]).toEqual([all, 'dropped', all ? ['waiting', 'waiting', 'waiting'] : ['waiting', 'left-behind', 'left-behind'], 'waiting'])
      // Monad is asked for as long as it can say something new.
      w.line.asked.length = 0
      await pass(w, ['base'])
      expect([all, w.line.asked]).toEqual([all, all ? ['recovery-stands'] : []])
      waitIsOver(w)
      for (let i = 0; i < 2; i++) await goesFinal(w)
      // Mamoru finalizes nothing of it.
      expect(w.sent()).toEqual([0, 0, 0])
      if (all) {
        // Done there is the last thing that its operator can say of it, also with the home still waiting.
        w.monad.mine(byK3)
        for (let i = 0; i < 2; i++) await goesFinal(w)
        w.line.asked.length = 0
        await pass(w, ['base'])
        expect([lines(w), w.line.asked]).toEqual([['waiting', 'waiting', 'done'], []])
      }
      for (const net of all ? [w.base, w.eth] : [w.base]) net.mine(byK3)
      for (let i = 0; i < 3; i++) await goesFinal(w)
      const state = all ? 'bound' : 'split'
      expect([all, w.slots()[0], progress(w).state, locks(w)]).toEqual([all, state, state, [false, false, false]])
      expect(told.map((m) => m.state)).toEqual([all ? 'bound' : 'home_ready'])
      // The other operator lets go of what it follows there with the same word.
      if (all) expect(w.slots()).toEqual(['bound', 'bound', 'bound'])
    }
  })

  test('one that ended before Monad sent its request, and whoever has the file sends it later: it shows as waiting there, and it is followed until it is over', async () => {
    for (const later of ['before it is final that nobody sent it', 'after'] as const) {
      const w = world({ sibling: false })
      w.monad.n.sends = 'refused'
      const body = await asks(await w.baseOp.op.recoveryTargets(ctx, { guardian: FILE }))
      await quietly(async () => (await w.baseOp.op.startRecovery(ctx, body), await quiet(w)))
      expect([w.sent(), w.monadOp.acc.guardianRecovery!.state]).toEqual([[1, 0, 0], 'sending'])
      // An owner's cancel somewhere else ends it.
      w.base.cancel()
      w.base.settle()
      for (let i = 0; i < 3; i++) await pass(w, ['base'])
      expect([later, w.baseOp.acc.recoveryAttempt!.ended !== undefined, lines(w)[1], w.baseOp.acc.recoveryAttempt!.peers[0]!.stands]).toEqual([later, true, 'left-behind', { chainId: 143, safe: REMOTE, state: 'left-behind', executeAfter: null, waitSeconds: WEEK, over: true, kept: true }])
      expect('kept' in progress(w).targets[1]!).toBe(false)
      if (later === 'after') for (let i = 0; i < 3; i++) await goesFinal(w)
      w.monad.mine({ nonce: 1n, request: { newOwners: [K3], executeAfter: w.monad.n.now + BigInt(WEEK) } })
      await pass(w)
      after(READY_AGAIN_MS)
      await pass(w, ['base'])
      // Once nothing is kept of it, its operator says that it has nothing, and is not asked again: the watch is who sees that one.
      expect([later, lines(w)[1], w.baseOp.acc.recoveryAttempt!.peers[0]!.stands!.kept]).toEqual([later, later === 'after' ? 'left-behind' : 'waiting', undefined])
      w.line.asked.length = 0
      await pass(w, ['base'])
      expect([later, w.line.asked]).toEqual([later, later === 'after' ? [] : ['recovery-stands']])
      if (later === 'after') continue
      w.monad.cancel()
      for (let i = 0; i < 2; i++) await goesFinal(w)
      w.line.asked.length = 0
      await pass(w, ['base'])
      expect([lines(w)[1], w.line.asked]).toEqual(['cancelled', []])
    }
  })

  test('a Safe on Ethereum that the attempt says nothing of: not bound before it is asked for, and never with one there that others hold', async () => {
    const { w } = await waiting({ sibling: false })
    waitIsOver(w)
    await pass(w)
    w.eth.n.down = true
    for (let i = 0; i < 3; i++) {
      after(NOT_THERE_AGAIN_MS)
      await goesFinal(w)
    }
    expect([w.slots()[0], progress(w).state, locked(w, 'home')]).toEqual(['home_ready', 'home_ready', true])
    w.eth.n.down = false
    // In a minute, and not in the few that they are given when there is nothing to read again.
    after(60_000)
    await goesFinal(w)
    expect([w.slots()[0], locked(w, 'home')]).toEqual(['bound', false])

    const { w: v } = await waiting({ sibling: false }, (x) => void (x.eth.n.code = true))
    waitIsOver(v)
    await pass(v)
    const said: string[] = []
    for (let i = 0; i < 3; i++) {
      after(NOT_THERE_AGAIN_MS)
      for (const net of [v.base, v.eth, v.monad]) net.settle()
      said.push(...(await pass(v)))
    }
    expect([v.slots(), progress(v).state, locks(v)]).toEqual([['split', undefined, 'bound'], 'split', [false, false, false]])
    expect(said.join('\n')).toContain('finished on part of its networks, the account has another Safe, on Ethereum')

    // With the new passkey as its one owner it is recovered too.
    const { w: u } = await waiting({ sibling: false }, (x) => void Object.assign(x.eth.n, { code: true, owners: [K3] }))
    waitIsOver(u)
    await pass(u)
    for (let i = 0; i < 3; i++) {
      after(NOT_THERE_AGAIN_MS)
      await goesFinal(u)
    }
    expect(u.slots()[0]).toBe('bound')

    // One that it does name is not asked for apart: left out, it is what splits the account.
    const { w: t } = await waiting({}, (x) => void (x.eth.n.guardians = []))
    const asked = spyOn(t.baseOp.op as unknown as { onEthereum: () => Promise<string> }, 'onEthereum')
    waitIsOver(t)
    await pass(t)
    for (let i = 0; i < 3; i++) {
      after(NOT_THERE_AGAIN_MS)
      await goesFinal(t)
    }
    expect([t.slots()[0], asked.mock.calls.length]).toEqual(['split', 0])
  })

  test('the Safe on Ethereum is let go with the home, and not before', async () => {
    // Somebody finalizes it: before the home is ready, and while it is.
    for (const first of [true, false]) {
      const { w } = await waiting({}, (x) => void (x.monad.n.sends = 'mined'))
      waitIsOver(w)
      w.monad.n.sends = 'refused'
      w.eth.n.sends = 'refused'
      if (first) w.eth.mine(byK3)
      w.base.mine(byK3)
      for (let i = 0; i < 2; i++) await goesFinal(w)
      if (!first) w.eth.mine(byK3)
      for (let i = 0; i < 2; i++) await goesFinal(w)
      expect([first, w.slots(), locks(w)]).toEqual([first, ['home_ready', 'recovered', 'waiting'], [true, true, true]])
      expect(w.baseOp.acc.recoveryAttempt!.peers[0]!.told).toBe(true)
      // Ops lets go of it: the recovery is not over for that.
      attempts(w, 'base').overWith(w.baseOp.acc, w.baseOp.acc.recoveryElsewhere![1]!.guardianRecovery!, true)()
      expect(w.baseOp.acc.recoveryAttempt!.ended).toBeUndefined()
    }
    // The home is split already: the one that still waited there holds nothing once it is recovered.
    const { w } = await waiting({ monad: false })
    await ends(w)
    waitIsOver(w)
    w.base.mine(byK3)
    for (let i = 0; i < 2; i++) await goesFinal(w)
    expect([w.slots(), locks(w).slice(0, 2)]).toEqual([['split', 'waiting', undefined], [false, true]])
    // An owner added there would be another change of that Safe: it is held, the home's is not.
    const add = (chainId?: number) => quietly(() => w.baseOp.op.prepareBackupOwner(ctx, { backup: other.address, ...(chainId ? { chainId } : {}) } as never)).then(() => 'OK', (e: { code?: string }) => e.code)
    expect([await add(1), (await add()) === 'BACKUP_BUSY']).toEqual(['BACKUP_BUSY', false])
    w.eth.mine(byK3)
    for (let i = 0; i < 2; i++) await goesFinal(w)
    expect([w.slots()[1], locked(w, 'eth')]).toEqual(['bound', false])
  })

  test('the word that the account is free closes what waits on Monad, once, and the app is told by the operator of the home alone', async () => {
    for (const over of [undefined, '2026-01-01T00:00:00.000Z']) {
      const { w } = await waiting({ sibling: false })
      const { acc, disk } = w.monadOp
      if (over) acc.guardianRecovery!.over = over
      const say = () => attempts(w, 'monad').decideHere(acc, { attempt: acc.guardianRecovery!.challenge, decision: 'free' })
      expect((await say()).has).toBe('has-it')
      expect([acc.guardianRecovery!.free, over ? acc.guardianRecovery!.over : !!acc.guardianRecovery!.over]).toEqual([true, over ?? true])
      const saves = disk.saves
      expect([(await say()).has, disk.saves]).toEqual(['has-it', saves])
    }
    const { w } = await waiting({ sibling: false })
    const told: unknown[] = []
    ;(w.monadOp.op.cfg as { tellRecovery?: OperatorConfig['tellRecovery'] }).tellRecovery = async (m) => void told.push(m)
    Object.assign(w.monadOp.acc.guardianRecovery!, { state: 'bound', finalBlock: 1 })
    await pass(w, ['monad'])
    expect(told).toEqual([])
  })

  test('the operator of Monad is asked how its request is until that cannot change, and not before it was told', async () => {
    const { w } = await waiting({ sibling: false })
    const peer = w.baseOp.acc.recoveryAttempt!.peers[0]!
    const asked = async () => {
      w.line.asked.length = 0
      await pass(w, ['base'])
      return w.line.asked
    }
    expect(await asked()).toEqual(['recovery-stands'])
    delete peer.told
    w.line.lost.add('recovery-decide')
    expect(await asked()).toEqual(['recovery-decide'])
    w.line.lost.clear()
    expect(await asked()).toEqual(['recovery-decide', 'recovery-stands'])
    // One that is done can still be undone by a reorg, until that is final, whatever became of the attempt.
    const { final: _, ...stands } = peer.stands!
    const a = w.baseOp.acc.recoveryAttempt!
    for (const over of [{ ended: 'an owner cancelled' }, { decision: 'drop' as const }])
      for (const [state, final, more] of [['waiting', false, ['recovery-stands']], ['done', false, ['recovery-stands']], ['done', true, []], ['cancelled', false, []], ['taken', false, []], ['left-behind', false, []]] as const) {
        Object.assign(a, { ended: undefined, decision: 'send' }, over)
        peer.stands = { ...stands, state, ...(final && { final }) }
        expect([over, state, final, await asked()]).toEqual([over, state, final, [...more]] as never)
      }
    a.decision = 'send'
    delete a.ended
    peer.stands = { ...peer.stands!, state: 'done' }
    expect(await asked()).toEqual(['recovery-stands'])
  })

  test('while another network is not read the home stays ready, with its lock', async () => {
    const { w } = await waiting({ sibling: false })
    waitIsOver(w)
    await pass(w)
    w.monad.n.down = true
    for (let i = 0; i < 2; i++) await goesFinal(w)
    expect([w.slots()[0], progress(w).state, locked(w, 'home')]).toEqual(['home_ready', 'home_ready', true])
    w.monad.n.down = false
    for (let i = 0; i < 3; i++) {
      after(NOT_THERE_AGAIN_MS)
      await goesFinal(w)
    }
    expect(w.slots()).toEqual(['bound', undefined, 'bound'])
  })

  test('one that still waits when the account is split, finalized by somebody afterwards, holds nothing once that is final', async () => {
    const { w } = await waiting({ sibling: false })
    // Ended, and then the home was finalized by somebody else.
    await quietly(async () => (w.baseOp.acc.recoveryAttempt!.ended = 'an owner cancelled'))
    delete w.baseOp.acc.recoveryAttempt!.peers[0]!.told
    w.baseOp.acc.guardianRecovery!.over = new Date().toISOString()
    waitIsOver(w)
    w.base.mine({ owners: [K3], request: null })
    for (let i = 0; i < 3; i++) await goesFinal(w)
    expect([w.slots(), locks(w), w.sent()]).toEqual([['split', undefined, 'waiting'], [false, false, true], [1, 0, 1]])
    w.monad.mine({ owners: [K3], request: null })
    for (let i = 0; i < 2; i++) await goesFinal(w)
    expect([w.slots()[2], locked(w, 'monad')]).toEqual(['bound', false])
  })

  test('the word that the account is bound is lost: it is told again, and Monad stays locked until it has it', async () => {
    const { w } = await waiting({ sibling: false })
    waitIsOver(w)
    await pass(w)
    after(NOT_THERE_AGAIN_MS)
    await goesFinal(w)
    after(NOT_THERE_AGAIN_MS)
    w.line.down = true
    await goesFinal(w)
    await pass(w)
    expect([w.slots(), locks(w)]).toEqual([['bound', undefined, 'recovered'], [false, false, true]])
    w.line.down = false
    await pass(w)
    expect([w.slots()[2], locked(w, 'monad'), w.baseOp.acc.recoveryAttempt!.peers[0]!.told]).toEqual(['bound', false, true])
  })

  test('when the chains are asked again is kept while the attempt goes on, and not after it', async () => {
    const kept = (w: World) => (['base', 'monad'] as const).map((op) => attempts(w, op).notBefore.size)
    const until = async (w: World) => {
      waitIsOver(w)
      w.monad.n.sends = 'refused'
      await pass(w)
      await goesFinal(w)
      expect(kept(w)).toEqual([1, 1])
    }
    const { w } = await waiting({ sibling: false })
    await until(w)
    w.monad.mine(byK3)
    for (let i = 0; i < 3; i++) {
      after(NOT_THERE_AGAIN_MS)
      await goesFinal(w)
    }
    expect([w.slots(), kept(w)]).toEqual([['bound', undefined, 'bound'], [0, 0]])

    // Left behind there, by the word that the account is split.
    const { w: v } = await waiting({ sibling: false })
    await until(v)
    v.baseOp.acc.guardianRecovery!.state = 'split'
    v.baseOp.acc.recoveryAttempt!.peers[0]!.told = undefined
    await pass(v)
    expect([v.monadOp.acc.guardianRecovery!.free, kept(v)[1]]).toEqual([true, 0])

    // An end before the home is recovered: the owner cancels while they are asked.
    const { w: u } = await waiting({ sibling: false })
    waitIsOver(u)
    u.monad.mine({ request: { newOwners: [K3], executeAfter: u.monad.n.now + 100_000n } })
    u.monad.settle()
    await pass(u, ['base'])
    expect(kept(u)[0]).toBe(1)
    u.base.cancel()
    await goesFinal(u)
    await goesFinal(u)
    expect([progress(u).state, kept(u)[0]]).toEqual(['ended', 0])
  })

  test('a new recovery can start once the account is split, on every Safe', async () => {
    const { w } = await waiting({}, (x) => void (x.eth.n.guardians = []))
    waitIsOver(w)
    await pass(w)
    for (let i = 0; i < 3; i++) {
      after(NOT_THERE_AGAIN_MS)
      await goesFinal(w)
    }
    w.eth.n.guardians = [FILE]
    const again = await quietly(async () => w.baseOp.op.startRecovery(ctx, await asks(await w.baseOp.op.recoveryTargets(ctx, { guardian: FILE }), { passkey: second })))
    expect(again.progress.targets.length).toBe(3)
    expect([w.baseOp.acc.guardianRecoveryDone?.state, w.monadOp.acc.guardianRecoveryDone?.state]).toEqual(['split', 'bound'])
  })
})

describe('a Safe on Monad that follows the owners of the home (RC-35)', () => {
  const V4 = { remote: { address: `0x${'9'.repeat(40)}`, domain: 15, sessionKey: `0x${'11'.repeat(20)}`, ready: true } } as never

  test('RCS-32: it is no target, and the account is bound without waiting for it', async () => {
    const { w } = await waiting({ sibling: false, monad: false }, (x) => void (x.baseOp.acc.oneAuth = V4))
    expect(w.baseOp.acc.recoveryAttempt!.peers).toEqual([])
    waitIsOver(w)
    await pass(w)
    await goesFinal(w)
    await pass(w)
    expect([w.slots()[0], locked(w, 'home')]).toEqual(['bound', false])
  })

  test('its money moves to the new owner while the recovery of another network still holds the owner changes, and only then', async () => {
    const { w } = await waiting({ monad: false }, (x) => void (x.baseOp.acc.oneAuth = V4))
    const moves = () => {
      const release = (w.baseOp.op as unknown as { holdAfterRecovery(acc: unknown): (() => void) | null }).holdAfterRecovery(w.baseOp.acc)
      const other = release && w.baseOp.op.ownerSetLock('k')
      release?.()
      return [!!release, other]
    }
    expect(moves()).toEqual([false, null])
    waitIsOver(w)
    w.eth.n.sends = 'refused'
    await pass(w)
    await goesFinal(w)
    expect([w.slots()[0], locked(w, 'home'), moves()]).toEqual(['home_ready', true, [true, null]])
    // Of a recovery of the home alone, as they all are until every Safe is recovered: it waits until the account is bound.
    const cfg = w.baseOp.op.cfg as { recoversEverySafe?: boolean }
    cfg.recoversEverySafe = false
    expect(moves()).toEqual([false, null])
    cfg.recoversEverySafe = true
    // The step that moves it takes that hold, and nothing else in the way.
    const step = () => (w.baseOp.op as unknown as { ownerMoveStep(...a: unknown[]): Promise<void> }).ownerMoveStep(w.baseOp.acc, [K3], { remote: `0x${'0'.repeat(40)}` }, {}, 0n).catch(() => {})
    ;(w.baseOp.op.cfg as { oneAuth?: unknown }).oneAuth = {}
    await quietly(step)
    expect((w.baseOp.acc.oneAuth as { ownerMove?: { owners: Address[] } }).ownerMove?.owners).toEqual([K3])
    for (const change of ['backupInFlight', 'siblingBackupInFlight'] as const) {
      Object.assign(w.baseOp.acc, { [change]: { at: new Date().toISOString() } })
      expect([change, moves()]).toEqual([change, [false, null]])
      delete w.baseOp.acc[change]
    }
  })
})

describe('what the operators need for it', () => {
  test('a Safe on Ethereum has to be read by two providers too: without them nothing starts, and an account with none there does not need them', async () => {
    const one = { operator: 'one', client: {} as PublicClient }
    const err = spyOn(console, 'error').mockImplementation(() => {})
    const asked = (w: World) => w.baseOp.op.recoveryTargets(ctx, { guardian: FILE }).then(() => 'OK', (e: { code: string }) => e.code)
    const few = (net: 'base' | 'eth' | 'monad') => (net === 'eth' ? [one] : ('none' as const))
    try {
      expect(await asked(world({ witnesses: few }))).toBe('RECOVERY_NOT_OFFERED')
      expect(err.mock.calls.map((c) => c.join(' ')).join()).toMatch(/refused: chain 1: .*1 of 2.*see the trusted RPCs of that chain/)
      expect(await asked(world({ witnesses: few, sibling: false }))).toBe('OK')
      err.mockClear()
      expect(await asked(world({ witnesses: (net) => (net === 'monad' ? [one] : 'none') }))).toBe('RECOVERY_NOT_OFFERED')
      expect(err.mock.calls.map((c) => c.join(' ')).join()).toMatch(/refused: chain 143: .*1 of 2/)
    } finally {
      err.mockRestore()
    }
  })

  test('a recovery of an account with a Safe on Monad does not start where one of them does not read the other network', async () => {
    const asked = (w: World) => quietly(() => w.baseOp.op.recoveryTargets(ctx, { guardian: FILE })).then(() => 'OK', (e: { code: string }) => e.code)
    expect(await asked(world())).toBe('OK')
    expect(await asked(world({ unread: 'monad' }))).toBe('RECOVERY_NOT_OFFERED')
    // The one of Monad says so when it is asked for its Safe: the list is not given.
    expect(await asked(world({ unread: 'base' }))).toBe('RECOVERY_READ_UNAVAILABLE')
    // Of an account with nothing on Monad it is not needed.
    expect(await asked(world({ unread: 'monad', monad: false }))).toBe('OK')
    const one = { operator: 'one', client: {} as PublicClient }
    expect(await asked(world({ witnesses: (net) => (net === 'monad' ? [one] : 'none') }))).toBe('RECOVERY_NOT_OFFERED')
    expect(await quietly(() => world({ unread: 'base' }).monadOp.op.recoverySafeHere(monadCtx, { guardian: FILE })).then(() => 'OK', (e: { code: string }) => e.code)).toBe('RECOVERY_NOT_OFFERED')
  })
})
