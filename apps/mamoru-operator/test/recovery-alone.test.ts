import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test'
import { decodeFunctionData, getAddress, isAddressEqual, parseEventLogs, type Hex, type Log } from 'viem'
import type { AccountContext, Address } from '@mamoru/domain'
import { RECOVERY_MODULE, socialRecoveryModuleAbi } from '@mamoru/account/guardian'
import { recoveryPasskeyOwner, type RecoveryStateMessage } from '@mamoru/account/guardian/recovery'
import type { AloneRecovery } from '@mamoru/account/guardian/recovery-alone'
import { shortAddress } from '../src/metrics.ts'
import { carriers, hasLeft, insteadOf, takesPlace, type RecoveryRecord } from '../src/guardian-recovery.ts'
import type { OperatorConfig } from '../src/operator.ts'
import { HOME_AGAIN_MOST_MS, ID_KEPT_MS, KEPT_RETRY_MS, LOST_AGAIN_MS, NOT_THERE_AGAIN_MS, READY_AGAIN_MS, type RecoveryAttempts } from '../src/recovery-attempt.ts'
import { contractsAt, homeOwners } from '../src/recovery-ready.ts'
import { RECOVERY_EVENTS } from '../src/recovery-watch.ts'
import { RemotePeer } from '../src/remote-peer.ts'
import { sign } from './owner-world.ts'
import { after, asks, asksAlone, callsOf, ctx, FILE, fresh, goesFinal, HOME, K3, LONG, monadCtx, network, other, ownClock, pass, passkey, quiet, quietly, realClock, REMOTE, second, SECRET, stopServers, WEEK, words, world, type Net, type World } from './recovery-operators.ts'

// otto/mamoru#613 (spec 018 RC-37, T5): one Safe that a recovery left behind, recovered alone with the file, to the owners that the home
// has now. The two operators over their real routes, on networks that are made up.

beforeEach(ownClock)
afterEach(() => (realClock(), stopServers()))

const K2 = recoveryPasskeyOwner(second.x, second.y).address
const WALLET = other.address as Address
/** Who the left Safe has: the passkey that was lost. */
const SIGNER_WAS = ctx.owners[0] as Address
const TWO = { owners: [K3, K2], threshold: 1 }
type Opts = Parameters<typeof world>[0]
type At = 'eth' | 'monad'
const targetOf = (at: At) => (at === 'eth' ? { chainId: 1, safe: HOME } : { chainId: 143, safe: REMOTE })
const keys = [words(fresh), words(second)]

const later = (w: World, seconds: number) => {
  after(seconds * 1000)
  for (const net of [w.base, w.eth, w.monad]) {
    net.n.now += BigInt(seconds)
    net.settle()
  }
}
const progress = (w: World) => w.baseOp.op.recoveryProgress(ctx, { newOwner: K3 })!
const lineOf = (w: World, at: At) => progress(w).targets.find((t) => t.chainId === targetOf(at).chainId)?.state
const locks = (w: World) => ([['base', 'k', 8453], ['base', 'k', 1], ['monad', 'k@143', undefined]] as const).map(([op, key, on]) => {
  const release = w[`${op}Op`].op.ownerSetLock(key, on)
  release?.()
  return !release
})

/** The account is split: `at` was cancelled there, the rest has the new passkey. Then the home gets a second one. */
async function split(at: At, o: Opts = {}, home: { owners: Address[]; needs?: bigint } = { owners: [K3, K2] }) {
  const w = world(o)
  const told: RecoveryStateMessage[] = []
  ;(w.baseOp.op.cfg as { tellRecovery?: OperatorConfig['tellRecovery'] }).tellRecovery = async (m) => void told.push(m)
  const body = await asks(await w.baseOp.op.recoveryTargets(ctx, { guardian: FILE }))
  await quietly(() => w.baseOp.op.startRecovery(ctx, body))
  await pass(w)
  await pass(w)
  later(w, WEEK + 60)
  w[at].n.sends = 'refused'
  await pass(w)
  w[at].cancel()
  for (let i = 0; i < 4; i++) {
    after(NOT_THERE_AGAIN_MS)
    await goesFinal(w)
  }
  w[at].n.sends = 'mined'
  w.base.mine(home)
  w.base.settle()
  expect([progress(w).state, lineOf(w, at), locks(w)]).toEqual(['split', 'cancelled', [false, false, false]])
  return { w, told, at, first: body.nonce, sent: w.sent() }
}

/** What the browser sends once the file signed it. */
const signed = (_w: World, a: AloneRecovery, over: Parameters<typeof asksAlone>[2] = {}) => asksAlone(a, keys, over)
const asked = (w: World, at: At, over: object = {}) => quietly(() => w.baseOp.op.recoveryAlone(ctx, { guardian: FILE, target: targetOf(at), passkeys: keys, ...over }))
const sends = (w: World, body: object) => quietly(async () => {
  const r = await w.baseOp.op.startRecoveryAlone(ctx, body)
  await quiet(w)
  return r
})
const code = (p: Promise<unknown>) => p.then(() => 'ok', (e: { status?: number; code?: string }) => `${e.status} ${e.code}`)
/** What a step of a test gives: that it is refused is what the test fails on. */
const taken = async <T>(p: Promise<T>): Promise<T> => {
  expect(await p.then(() => 'taken', String)).toBe('taken')
  return p
}
const started = async (w: World, at: At) => {
  const body = await signed(w, await taken(asked(w, at)))
  const said = await taken(sends(w, body))
  await pass(w)
  await pass(w)
  return { body, said }
}
const readsOf = (net: Net, w: World, op: 'base' | 'monad') => {
  const reads = spyOn(net.client, 'getBlock')
  return async () => {
    reads.mockClear()
    await pass(w, [op])
    return reads.mock.calls.length
  }
}

/** Reads of a chain while `f` runs. */
const readsIn = async (net: Net, f: () => Promise<unknown>) => {
  const reads = spyOn(net.client, 'getBlock')
  reads.mockClear()
  await f()
  return reads.mock.calls.length
}
/** A request that left and was lost lands after all: the one of that transaction. */
const lands = (net: Net, tx: { to: Address; data: Hex }) => {
  const { args } = decodeFunctionData({ abi: socialRecoveryModuleAbi, data: callsOf(tx)[0]!.callData }) as unknown as { args: readonly [Address, Address[], bigint] }
  net.mine({ nonce: net.n.nonce + 1n, request: { newOwners: args[1], newThreshold: args[2], executeAfter: net.n.now + BigInt(WEEK) } })
}
/** The two owners of the home, and both of them sign since. */
const bothSign = (w: World) => (w.base.mine({ needs: 2n }), w.base.settle(), after(READY_AGAIN_MS))
const targetIn = (w: World, at: At) => progress(w).targets.find((t) => t.chainId === targetOf(at).chainId)
const monadsPeer = (w: World) => w.baseOp.op.cfg.remotePeers![143]!

const attemptsOf = (op: object) => (op as { recoveryAttempts(): RecoveryAttempts }).recoveryAttempts()
const recOf = (w: World, at: At) => (at === 'eth' ? w.baseOp.acc.recoveryElsewhere![1]! : w.monadOp.acc).guardianRecovery!
/** The first request left and nobody saw it land; both owners of the home sign since, and the file asked again: neither landed. */
async function twice(w: World, at: At) {
  w[at].n.sends = 'lost'
  await started(w, at)
  const old = w[at].n.txs.at(-1)!
  bothSign(w)
  await pass(w)
  await pass(w)
  const { body } = await started(w, at)
  w[at].n.sends = 'mined'
  return { old, now: w[at].n.txs.at(-1)!, body }
}

const by = (on: object, k: 'Cancel' | 'Close', w: World) => quietly(async () => {
  const p = await w.baseOp.op[`prepare${k}Recovery`](ctx, on)
  return w.baseOp.op[`submit${k}Recovery`](ctx, { ...on, ...sign(p as never, passkey) })
})

describe('one Safe recovered alone, operator (RC-37)', () => {
  for (const at of ['eth', 'monad'] as const)
    test(`RCS-53 on ${at}: it gets the owners of the home, after its own wait and with its own lock, and then the account is whole`, async () => {
      const { w, told, first, sent } = await split(at)
      const i = at === 'eth' ? 1 : 2
      w[at].n.bare = [K2]
      const alone = await asked(w, at).catch((e) => e)
      expect(alone).toEqual({ target: { ...targetOf(at), module: RECOVERY_MODULE, waitSeconds: WEEK, recoveryNonce: '1' }, ...TWO } as never)
      const body = await signed(w, alone)
      const said = await taken(sends(w, body))
      // The answer is the whole recovery, under the attempt that left it behind.
      expect([said.attempt, said.progress.state, said.progress.targets.length, said.progress.leftOut]).toEqual([first, 'split', 3, []])
      await pass(w)
      await pass(w)
      expect(w[at].n.request).toMatchObject({ newOwners: TWO.owners, newThreshold: 1n })
      expect([w.sent()[i], lineOf(w, at), progress(w).readyAt]).toEqual([sent[i]! + 1, 'waiting', String(w[at].n.request!.executeAfter)])
      // Both signers are made with it, whether they are there or not.
      expect(callsOf(w[at].n.txs.at(-1)!).length).toBe(3)
      expect(locks(w)).toEqual([false, at === 'eth', at === 'monad'])
      // The same message again is the same recovery; another one while it runs is none.
      expect([await sends(w, body).then((r) => r.attempt, (e) => e), await code(asked(w, at)), w.sent()[i]]).toEqual([first, '409 RECOVERY_NOT_BEHIND', sent[i]! + 1])
      later(w, WEEK + 60)
      await pass(w)
      // The operator of the home hears of Monad's at its next one, and takes both from a final block alone.
      await pass(w, ['base'])
      expect([w.sent()[i], lineOf(w, at), progress(w).state, w[at].n.owners]).toEqual([sent[i]! + 2, 'done', 'split', TWO.owners])
      after(NOT_THERE_AGAIN_MS)
      const alerts = [...(await goesFinal(w)), ...(await goesFinal(w))]
      expect([progress(w).state, progress(w).targets.map((t) => t.state), locks(w), alerts]).toEqual(['bound', ['done', 'done', 'done'], [false, false, false], []])
      // The app knows no split: nothing is told again.
      expect(told.map((m) => m.state)).toEqual(['home_ready'])
      for (const net of [w.base, w.eth, w.monad]) net.n.down = true
      w.line.asked.length = 0
      expect([await pass(w), w.line.asked]).toEqual([[], []])
    })

  test('a threshold of two, a wallet among the owners, and one left out from the start', async () => {
    const w = world()
    w.eth.n.guardians = []
    await quietly(async () => w.baseOp.op.startRecovery(ctx, await asks(await w.baseOp.op.recoveryTargets(ctx, { guardian: FILE }))))
    await pass(w)
    await pass(w)
    expect(await code(asked(w, 'eth'))).toBe('409 RECOVERY_HOME_FIRST')
    later(w, WEEK + 60)
    await pass(w)
    for (let i = 0; i < 4; i++) {
      after(NOT_THERE_AGAIN_MS)
      await goesFinal(w)
    }
    w.base.n.bare = [WALLET]
    w.eth.n.bare = [WALLET]
    w.base.mine({ owners: [K2, WALLET, K3], needs: 2n })
    w.base.settle()
    // Only its owners can change one that does not hold the file.
    expect([progress(w).leftOut, await code(asked(w, 'eth'))]).toEqual([[{ chainId: 1, safe: HOME }], '409 RECOVERY_NOT_GUARDIAN'])
    w.eth.n.guardians = [FILE]
    const alone = await taken(asked(w, 'eth'))
    expect([alone.owners, alone.threshold]).toEqual([[K2, WALLET, K3], 2])
    await taken(sends(w, await signed(w, alone)))
    await pass(w)
    expect([progress(w).leftOut, lineOf(w, 'eth'), callsOf(w.eth.n.txs.at(-1)!).length]).toEqual([[], 'waiting', 3])
    later(w, WEEK + 60)
    await pass(w)
    await goesFinal(w)
    await goesFinal(w)
    expect([w.eth.n.owners, w.eth.n.needs, progress(w).state]).toEqual([[K2, WALLET, K3], 2n, 'bound'])
  })

  test('nothing is signed for: another Safe, one that has them already, one that waits or is not read, and an owner that cannot sign there', async () => {
    const { w } = await split('eth')
    expect(await code(asked(w, 'eth', { target: { chainId: 1, safe: REMOTE } }))).toBe('400 BAD_REQUEST')
    expect(await code(asked(w, 'eth', { guardian: 7 }))).toBe('400 BAD_REQUEST')
    // A passkey that is none is left out of those of the account.
    expect(await code(asked(w, 'eth', { passkeys: ['x', { x: '0x1', y: '0x1' }, ...keys] }))).toBe('ok')
    expect(await code(asked(w, 'eth', { target: { chainId: 143, safe: HOME } }))).toBe('409 RECOVERY_NOT_BEHIND')
    // Monad has the new passkey alone and the home two: it can be asked for as well. With the same owners it cannot.
    expect(await code(asked(w, 'monad'))).toBe('ok')
    w.monad.mine({ owners: [K2, K3] })
    w.monad.settle()
    expect(await code(asked(w, 'monad'))).toBe('409 RECOVERY_NOT_BEHIND')
    // The person is told which one was not read.
    w.monad.n.down = true
    const unread = (await asked(w, 'monad').catch((e) => e)) as { status: number; code: string; message: string }
    expect([unread.status, unread.code, unread.message]).toEqual([503, 'RECOVERY_READ_UNAVAILABLE', expect.stringContaining('on Monad could not be read')])
    // A contract that is nobody's passkey, and has no code there.
    w.eth.n.bare = [K2]
    expect(await code(asked(w, 'eth', { passkeys: [words(fresh), 'x'] }))).toBe('409 RECOVERY_TARGET_REFUSED')
    expect(await code(asked(w, 'eth', { passkeys: undefined }))).toBe('409 RECOVERY_TARGET_REFUSED')
    // Nor is a wallet that is a contract taken for the same one, by its code on Base or there; one that is a key is.
    w.base.mine({ owners: [K3, WALLET] })
    w.base.settle()
    for (const [base, eth, want] of [[[], [], '409 RECOVERY_TARGET_REFUSED'], [[], [WALLET], '409 RECOVERY_TARGET_REFUSED'], [[WALLET], [], '409 RECOVERY_TARGET_REFUSED'], [[WALLET], [WALLET], 'ok']] as [Address[], Address[], string][]) {
      w.base.n.bare = base
      w.eth.n.bare = eth
      expect([base.length, eth.length, await code(asked(w, 'eth'))]).toEqual([base.length, eth.length, want])
    }
    w.eth.n.factory = false
    expect(await code(asked(w, 'eth'))).toBe('409 RECOVERY_TARGET_REFUSED')
    w.eth.n.factory = true
    w.eth.n.guardians = [FILE, WALLET]
    expect(await code(asked(w, 'eth'))).toBe('409 RECOVERY_TARGET_REFUSED')
    w.eth.n.guardians = [FILE]
    w.eth.n.request = { newOwners: [WALLET], executeAfter: 1n }
    expect(await code(asked(w, 'eth'))).toBe('409 RECOVERY_PENDING')
    w.eth.n.request = null
    w.base.n.down = true
    expect(await code(asked(w, 'eth'))).toBe('503 RECOVERY_READ_UNAVAILABLE')
    w.base.n.down = false
    w.flags.base = false
    expect(await code(asked(w, 'eth'))).toBe('409 RECOVERY_NOT_OFFERED')
  })

  for (const at of ['eth', 'monad'] as const)
    test(`what the file signed is checked again on ${at}: by the text, by the request, by the chains of now, and one at a time`, async () => {
      const { w, sent } = await split(at)
      const alone = await asked(w, at)
      const good = await signed(w, alone)
      const swapped = await signed(w, alone, { request: { owners: [WALLET] } })
      const refused = async (body: object) => [await code(sends(w, body)), w.sent(), lineOf(w, at)]
      const nothing = [sent, 'cancelled']
      expect(await refused({ ...good, nonce: undefined })).toEqual(['400 BAD_REQUEST', ...nothing])
      expect(await refused({ ...good, nonce: 'another-one-of-16-letters' })).toEqual(['400 RECOVERY_PROOF_REFUSED', ...nothing])
      expect(await refused(await signed(w, { ...alone, owners: [K3] }))).toEqual(['400 RECOVERY_PROOF_REFUSED', ...nothing])
      expect(await refused(await signed(w, alone, { key: other }))).toEqual(['409 RECOVERY_NOT_GUARDIAN', ...nothing])
      expect(await refused(swapped)).toEqual(['409 RECOVERY_TARGET_REFUSED', ...nothing])
      // The home changed since it was asked: the text is not that one any more.
      w.base.mine({ owners: [K3] })
      w.base.settle()
      expect(await refused(good)).toEqual(['400 RECOVERY_PROOF_REFUSED', ...nothing])
      w.base.mine({ owners: TWO.owners })
      w.base.settle()
      const release = w.baseOp.op.ownerSetLock('k')!
      // It does not wait for the one that has it: one that did would be let through by this.
      const late = setTimeout(release, 500)
      expect(await refused(good)).toEqual(['409 RECOVERY_BUSY', ...nothing])
      clearTimeout(late)
      release()
      for (const set of ['backupInFlight', 'siblingBackupInFlight'] as const) {
        w.baseOp.acc[set] = {} as never
        expect([set, await refused(good)]).toEqual([set, ['409 RECOVERY_BUSY', ...nothing]])
        delete w.baseOp.acc[set]
      }
      after(11 * 60_000)
      expect(await refused(good)).toEqual(['400 RECOVERY_PROOF_REFUSED', ...nothing])
      expect(await code(sends(w, await signed(w, alone)))).toBe('ok')
    })

  test('the home lost one of them since: not finalized, told once a day, and the file can ask again once it was cancelled', async () => {
    for (const at of ['eth', 'monad'] as const) {
      const { w, sent } = await split(at)
      const i = at === 'eth' ? 1 : 2
      await started(w, at)
      w.base.mine({ owners: [K2] })
      later(w, WEEK + 60)
      const first = (await pass(w)).filter((l) => l.includes('is no owner of its home any more'))
      expect([first.length, w.sent()[i], lineOf(w, at)]).toEqual([1, sent[i]! + 1, 'waiting'])
      expect(first[0]).toContain(`alone is not finalized: ${K3.slice(0, 6)}`)
      const reads = readsOf(w.base, w, at === 'eth' ? 'base' : 'monad')
      expect(await reads()).toBe(0)
      after(READY_AGAIN_MS)
      expect([await pass(w), await reads()]).toEqual([[], 0])
      after(LOST_AGAIN_MS)
      expect((await pass(w)).length).toBe(1)
      w[at].cancel()
      await goesFinal(w)
      await goesFinal(w)
      expect([lineOf(w, at), locks(w)]).toEqual(['cancelled', [false, false, false]])
      // Its operator is asked of it no more: nothing of it can change.
      w.line.asked.length = 0
      await pass(w, ['base'])
      expect(w.line.asked).toEqual([])
      expect(await code(asked(w, at))).toBe('ok')
      const { body } = await started(w, at)
      expect([w[at].n.request!.newOwners, lineOf(w, at)]).toEqual([[K2], 'waiting'])
      // The one before it can land no more, and is not kept beside it.
      expect(w.baseOp.acc.recoveryAttempt!.alone!.map((s) => s.id)).toEqual([body.nonce])
    }
  })

  test('as many of them sign as on the home: one with the same owners and fewer that sign is behind, and the home that asks for more since stops it', async () => {
    for (const at of ['eth', 'monad'] as const) {
      const { w, sent } = await split(at)
      const i = at === 'eth' ? 1 : 2
      w[at].mine({ owners: [K2, K3] })
      w[at].settle()
      expect(await code(asked(w, at))).toBe('409 RECOVERY_NOT_BEHIND')
      w.base.mine({ needs: 2n })
      w.base.settle()
      expect((await taken(asked(w, at))).threshold).toBe(2)
      await started(w, at)
      expect([w[at].n.request?.newThreshold, lineOf(w, at)]).toEqual([2n, 'waiting'])
      // Cancelled: the owners are the ones that were to be, and it is not done for that.
      w[at].cancel()
      await goesFinal(w)
      await goesFinal(w)
      expect([at, lineOf(w, at), progress(w).state]).toEqual([at, 'cancelled', 'split'])
      w.base.mine({ needs: 1n })
      w[at].mine({ owners: [SIGNER_WAS] })
      w.base.settle()
      w[at].settle()
      await started(w, at)
      w.base.mine({ needs: 2n })
      later(w, WEEK + 60)
      const said = (await pass(w)).filter((l) => l.includes('alone is not finalized: 2 owners sign on its home now, and the file signed for 1'))
      expect([said.length, w.sent()[i], lineOf(w, at)]).toEqual([1, sent[i]! + 2, 'waiting'])
      // Fewer again: finalized.
      w.base.mine({ needs: 1n })
      later(w, READY_AGAIN_MS / 1000)
      await pass(w)
      await pass(w, ['base'])
      expect([w[at].n.owners, lineOf(w, at)]).toEqual([TWO.owners, 'done'])
    }
  })

  test('it never left and the home changed: it does not leave any more, and the file can ask again at once', async () => {
    for (const at of ['eth', 'monad'] as const) {
      const { w, sent } = await split(at)
      w[at].n.sends = 'refused'
      await started(w, at)
      w.base.mine({ needs: 2n })
      w.base.settle()
      w[at].n.sends = 'mined'
      after(READY_AGAIN_MS)
      // With its home not read it does not leave either.
      w.base.n.down = true
      await pass(w)
      expect([at, w.sent(), lineOf(w, at)]).toEqual([at, sent, 'sending'])
      w.base.n.down = false
      after(KEPT_RETRY_MS)
      // It is on disk before the pass goes on: a process that ends right there does not come back to one that may leave.
      const { op, disk } = at === 'eth' ? w.baseOp : w.monadOp
      const attempts = (op as unknown as { recoveryAttempts(): RecoveryAttempts }).recoveryAttempts()
      const may = attempts.aloneMay.bind(attempts)
      const stopped: number[] = []
      attempts.aloneMay = async (acc, rec, sending) => {
        const [saves, before] = [disk.saves, rec.over]
        const said = await may(acc, rec, sending)
        if (!before && rec.over) stopped.push(disk.saves - saves)
        return said
      }
      expect((await pass(w)).filter((l) => l.includes('alone is not sent; the file can ask again for the owners of now: 2 owners sign'))).toHaveLength(1)
      expect(stopped).toEqual([1])
      await pass(w)
      expect([at, w.sent(), lineOf(w, at), locks(w)[0]]).toEqual([at, sent, 'left-behind', false])
      expect((await taken(asked(w, at))).threshold).toBe(2)
      await started(w, at)
      expect([w[at].n.request?.newThreshold, lineOf(w, at)]).toEqual([2n, 'waiting'])
      // Fewer sign on the home since: that Safe asks for more, and nobody signs there who does not on the home.
      w.base.mine({ needs: 1n })
      later(w, WEEK + 60)
      expect((await pass(w)).filter((l) => l.includes('its home has other owners since the file signed'))).toHaveLength(1)
      await pass(w, ['base'])
      expect([w[at].n.owners, w[at].n.needs, lineOf(w, at)]).toEqual([TWO.owners, 2n, 'done'])
    }
  })

  for (const at of ['eth', 'monad'] as const) {
    test(`on ${at} it was sent, nobody saw it land, and the home changed: it is not sent again, an owner can close it, and the file can ask again`, async () => {
      const { w, sent } = await split(at)
      const i = at === 'eth' ? 1 : 2
      w[at].n.sends = 'lost'
      await started(w, at)
      expect([lineOf(w, at), w.sent()[i], await code(asked(w, at))]).toEqual(['sending', sent[i]! + 1, '409 RECOVERY_NOT_BEHIND'])
      bothSign(w)
      w[at].n.sends = 'mined'
      const said = (await pass(w)).filter((l) => l.includes('alone is not sent again, and what was sent can still land until an owner closes it') && l.includes(': 2 owners sign'))
      expect([said.length, w.sent()[i], lineOf(w, at)]).toEqual([1, sent[i]! + 1, at === 'eth' ? 'open' : 'sending'])
      await pass(w)
      expect([lineOf(w, at), locks(w), await asked(w, at).then((a) => a.threshold, (e) => e.code)]).toEqual(['open', [false, at === 'eth', at === 'monad'], 2])
      // It can land until then: an owner has something to stop.
      w[at].n.signedFor = w[at].n.nonce
      await by({ chainId: targetOf(at).chainId }, 'Close', w)
      await goesFinal(w)
      await goesFinal(w)
      expect([lineOf(w, at), w[at].n.request, await code(asked(w, at))]).toEqual(['cancelled', null, 'ok'])
    })

    test(`on ${at} the file asks again while the first request can still land: whichever does is followed to its end`, async () => {
      for (const first of [true, false]) {
        const { w } = await split(at)
        w[at].n.sends = 'lost'
        await started(w, at)
        const old = w[at].n.txs.at(-1)!
        bothSign(w)
        await pass(w)
        await pass(w)
        const { body } = await started(w, at)
        const now = w[at].n.txs.at(-1)!
        // Of its own the record has the first; of another operator's both are asked for, and one line is shown.
        expect([w.baseOp.acc.recoveryAttempt!.alone!.map((s) => s.to.threshold), progress(w).targets.length]).toEqual([at === 'eth' ? [2] : [1, 2], 3])
        expect([body.threshold, body.target.recoveryNonce, now === old, lineOf(w, at)]).toEqual([2, '1', false, 'sending'])
        const op = at === 'eth' ? w.baseOp : w.monadOp
        const rec = () => (at === 'eth' ? op.acc.recoveryElsewhere![1]! : op.acc).guardianRecovery!
        w[at].n.sends = 'mined'
        lands(w[at], first ? old : now)
        const said = (await pass(w)).filter((l) => l.includes('landed first and is followed from here on'))
        await pass(w)
        await pass(w)
        expect([said.length, rec().to!.threshold, rec().challenge, lineOf(w, at), await code(asked(w, at))]).toEqual([first ? 1 : 0, first ? 1 : 2, body.nonce, 'waiting', '409 RECOVERY_NOT_BEHIND'])
        if (first) {
          // Another block has the other one, and then this one again.
          w[at].mine({ request: { newOwners: TWO.owners, newThreshold: 2n, executeAfter: w[at].n.now + BigInt(WEEK) } })
          await pass(w)
          await pass(w)
          expect([rec().to!.threshold, rec().instead!.length, lineOf(w, at)]).toEqual([2, 1, 'waiting'])
          w[at].mine({ request: { newOwners: TWO.owners, newThreshold: 1n, executeAfter: w[at].n.now + BigInt(WEEK) } })
          await pass(w)
          await pass(w)
          expect([rec().to!.threshold, rec().instead!.length, lineOf(w, at)]).toEqual([1, 1, 'waiting'])
        }
        later(w, WEEK + 60)
        await pass(w)
        if (first) {
          // For the owners of before: not finalized while the home asks for more, and the person is told why.
          await pass(w)
          expect([lineOf(w, at), targetIn(w, at)!.held, w[at].n.owners]).toEqual(['waiting', 'home-changed', [SIGNER_WAS]])
          w.base.mine({ needs: 1n })
          later(w, READY_AGAIN_MS / 1000)
          await pass(w)
          await pass(w)
          expect(targetIn(w, at)!.held).toBeUndefined()
        }
        after(NOT_THERE_AGAIN_MS)
        await goesFinal(w)
        after(READY_AGAIN_MS)
        await goesFinal(w)
        expect([at, first, w[at].n.owners, w[at].n.needs, lineOf(w, at), progress(w).state, locks(w)]).toEqual([at, first, TWO.owners, first ? 1n : 2n, 'done', 'bound', [false, false, false]])
        expect([rec().instead, rec().kept]).toEqual([undefined, undefined])
      }
    })

    test(`on ${at} the one that a new one took the place of lands and is cancelled before anybody looks: nothing waits, and the file can ask again`, async () => {
      const { w } = await split(at)
      w[at].n.sends = 'lost'
      await started(w, at)
      const old = w[at].n.txs.at(-1)!
      bothSign(w)
      await pass(w)
      await pass(w)
      w[at].n.sends = 'refused'
      await started(w, at)
      lands(w[at], old)
      w[at].cancel()
      await goesFinal(w)
      await goesFinal(w)
      expect([w[at].n.owners, locks(w), await code(asked(w, at))]).toEqual([[SIGNER_WAS], [false, false, false], 'ok'])
    })
  }

  test('one of the others landed, and it waits or is recovered already in a final block when somebody looks: it is followed, and nothing is over', async () => {
    for (const at of ['eth', 'monad'] as const)
      for (const finalized of [false, true]) {
        const { w } = await split(at)
        const { old } = await twice(w, at)
        lands(w[at], old)
        if (finalized) w[at].mine({ request: null, owners: TWO.owners, needs: 1n })
        w[at].settle()
        const said = (await pass(w)).filter((l) => l.includes('landed first and is followed from here on'))
        await pass(w)
        await pass(w)
        expect([at, finalized, said.length, recOf(w, at).to!.threshold, lineOf(w, at)]).toEqual([at, finalized, 1, 1, finalized ? 'done' : 'waiting'])
      }
  })

  test('nothing landed: that its owners make themselves those that an earlier one was signed for is not that one', async () => {
    const { w } = await split('eth')
    const { body } = await twice(w, 'eth')
    w.eth.mine({ owners: TWO.owners, needs: 1n })
    const said = (await pass(w)).filter((l) => l.includes('landed first'))
    expect([said, recOf(w, 'eth').to!.threshold, recOf(w, 'eth').challenge]).toEqual([[], 2, body.nonce])
  })

  test('the file signed for the same owners once before: the one of now is followed as itself', async () => {
    const { w } = await split('eth')
    for (const net of [w.base, w.eth]) net.n.bare = [WALLET]
    w.eth.n.sends = 'lost'
    const homeHas = async (owners: Address[]) => {
      w.base.mine({ owners })
      w.base.settle()
      after(READY_AGAIN_MS)
      await pass(w)
      await pass(w)
      return (await started(w, 'eth')).body
    }
    await started(w, 'eth')
    // Each time one is lost that the last one names.
    await homeHas([K2, WALLET])
    const last = await homeHas(TWO.owners)
    expect(recOf(w, 'eth').instead!.map((x) => x.to.owners)).toEqual([[K2, WALLET], TWO.owners])
    w.eth.n.sends = 'mined'
    lands(w.eth, w.eth.n.txs.at(-1)!)
    const said = [...(await pass(w)), ...(await pass(w))].filter((l) => l.includes('landed first'))
    expect([said, recOf(w, 'eth').challenge, recOf(w, 'eth').instead!.length, lineOf(w, 'eth')]).toEqual([[], last.nonce, 2, 'waiting'])
  })

  test('that another one landed first is on disk, or the record is as it was', async () => {
    const { w } = await split('eth')
    const { old } = await twice(w, 'eth')
    lands(w.eth, old)
    w.baseOp.disk.full = true
    await pass(w, ['base'])
    expect(recOf(w, 'eth').to!.threshold).toBe(2)
    w.baseOp.disk.full = false
    await pass(w, ['base'])
    expect(recOf(w, 'eth').to!.threshold).toBe(1)
  })

  test('its record is over, or another one, while its home is read: it does not go on', async () => {
    const { w } = await split('eth')
    w.eth.n.sends = 'refused'
    await started(w, 'eth')
    const [slot, rec] = [w.baseOp.acc.recoveryElsewhere![1]!, recOf(w, 'eth')]
    const may = async (meanwhile: () => void) => {
      const read = spyOn(w.base.client, 'getBlock').mockImplementationOnce(((...x: Parameters<Net['client']['getBlock']>) => (meanwhile(), w.base.client.getBlock(...x))) as never)
      const said = await quietly(() => attemptsOf(w.baseOp.op).aloneMay(w.baseOp.acc, slot.guardianRecovery!, true))
      read.mockRestore()
      return said
    }
    expect(await may(() => {})).toBe(true)
    expect(await may(() => (rec.over = new Date().toISOString()))).toBe(false)
    delete rec.over
    expect(await may(() => (slot.guardianRecovery = { ...rec }))).toBe(false)
  })

  test('it waits for a home that changed, and says so until that is no more', async () => {
    const { w } = await split('eth')
    await started(w, 'eth')
    w.base.mine({ needs: 2n })
    later(w, WEEK + 60)
    await pass(w)
    expect(targetIn(w, 'eth')).toMatchObject({ state: 'waiting', held: 'home-changed' })
    // It may go on, and its transaction does not leave yet.
    w.eth.n.sends = 'refused'
    w.base.mine({ needs: 1n })
    later(w, READY_AGAIN_MS / 1000)
    await pass(w)
    expect([lineOf(w, 'eth'), targetIn(w, 'eth')!.held]).toEqual(['waiting', undefined])
  })

  test('the watch knows the one that Mamoru sent by all of its owners, and no other', async () => {
    const { w } = await split('monad')
    await started(w, 'monad')
    const watched = async () => {
      await quietly(() => w.monadOp.op.tickRecoveryWatch())
      const now = w.monad.n.request!.newOwners[1]
      return w.monadOp.op.recoveriesView().requests.filter((r) => r.newOwners[1] === now).map((r) => r.ours)
    }
    expect(await watched()).toEqual([true])
    // One of the same date for somebody else.
    w.monad.mine({ request: { ...w.monad.n.request!, newOwners: [K3, WALLET] } })
    expect(await watched()).toEqual([false])
  })

  test('its operator says that it is done and no final block does yet, and the home changed again: the file can ask once more', async () => {
    const { w } = await split('monad')
    await started(w, 'monad')
    later(w, WEEK + 60)
    w.monad.n.final = w.monad.n.head
    await pass(w, ['monad'])
    await pass(w, ['base'])
    expect([w.monad.n.owners, lineOf(w, 'monad'), w.baseOp.acc.recoveryAttempt!.alone!.map((s) => s.at)]).toEqual([TWO.owners, 'done', [undefined]])
    w.base.n.bare = w.monad.n.bare = [WALLET]
    w.base.mine({ owners: [K3, WALLET] })
    w.base.settle()
    expect(await code(asked(w, 'monad'))).toBe('ok')
  })

  test('recovered with the home, by a final block: done, whatever its operator says; and behind again since, it is shown by the one that runs', async () => {
    const { w } = await split('eth')
    await started(w, 'eth')
    later(w, WEEK + 60)
    await pass(w)
    after(READY_AGAIN_MS)
    await goesFinal(w)
    await goesFinal(w)
    const [peer] = w.baseOp.acc.recoveryAttempt!.peers
    expect([progress(w).state, peer!.at]).toEqual(['bound', 'recovered'])
    peer!.stands = { ...peer!.stands!, state: 'waiting' }
    expect(lineOf(w, 'monad')).toBe('done')
    w.base.n.bare = w.monad.n.bare = [WALLET]
    w.base.mine({ owners: [K3, WALLET] })
    w.base.settle()
    await started(w, 'monad')
    expect([w.monad.n.request?.newOwners, lineOf(w, 'monad')]).toEqual([[K3, WALLET], 'waiting'])
  })

  test('the account is not whole by a record that another one took the place of meanwhile', async () => {
    const { w } = await split('eth')
    const [acc, rec] = [w.baseOp.acc, w.baseOp.acc.guardianRecovery!]
    const whole = spyOn(attemptsOf(w.baseOp.op), 'whole').mockImplementationOnce(async () => ((acc.guardianRecovery = { ...rec }), true))
    await pass(w, ['base'])
    expect([whole.mock.calls.length > 0, rec.state, acc.guardianRecovery!.state]).toEqual([true, 'split', 'split'])
    whole.mockRestore()
  })

  test('the attempt ended while the operator of Monad did not answer: what it last said of its request stops nothing, once the home is recovered for good', async () => {
    const w = world()
    w.monad.n.sends = 'refused'
    await quietly(async () => w.baseOp.op.startRecovery(ctx, await asks(await w.baseOp.op.recoveryTargets(ctx, { guardian: FILE }))))
    await pass(w)
    await pass(w)
    w.line.down = true
    w.eth.cancel()
    await goesFinal(w)
    // Somebody finalizes the home though the attempt ended.
    w.base.mine({ owners: [K3], request: null })
    for (let i = 0; i < 3; i++) {
      after(NOT_THERE_AGAIN_MS)
      await goesFinal(w)
    }
    // It answers again, and was not asked how its request is yet.
    w.line.down = false
    const [peer] = w.baseOp.acc.recoveryAttempt!.peers
    expect([progress(w).state, peer!.at, peer!.stands!.state, await code(asked(w, 'monad'))]).toEqual(['split', undefined, 'sending', 'ok'])
  })

  test('one alone that a final block says is gone is over, though the operator of Monad says that it sends it', async () => {
    const { w } = await split('monad')
    w.monad.n.sends = 'refused'
    await started(w, 'monad')
    expect([lineOf(w, 'monad'), await code(asked(w, 'monad'))]).toEqual(['sending', '409 RECOVERY_NOT_BEHIND'])
    // Its owner makes what was signed good for nothing, and that operator still says that it sends it.
    w.monad.mine({ nonce: w.monad.n.nonce + 1n })
    w.monad.settle()
    after(READY_AGAIN_MS)
    const peers = monadsPeer(w)
    const real = peers.recoveryStands!.bind(peers)
    peers.recoveryStands = async (c, id) => ({ ...(await real(c, id))!, state: 'sending' }) as never
    await pass(w, ['base'])
    const [alone] = w.baseOp.acc.recoveryAttempt!.alone!
    expect([alone!.at, alone!.stands!.state, await code(asked(w, 'monad'))]).toEqual(['gone', 'sending', 'ok'])
  })

  test('the operator of Monad has nothing of it: asked as long as its text is good; and a new one there is looked at at once', async () => {
    const { w } = await split('monad')
    const peer = monadsPeer(w)
    const real = peer.recoveryAlone!.bind(peer)
    peer.recoveryAlone = async () => Promise.reject(new Error('ECONNRESET'))
    expect(await code(sends(w, await signed(w, await asked(w, 'monad'))))).toBe('502 RECOVERY_UNSETTLED')
    const asksIt = async () => {
      w.line.asked.length = 0
      await pass(w, ['base'])
      return w.line.asked.length
    }
    expect([await asksIt(), await asksIt()]).toEqual([1, 1])
    after(ID_KEPT_MS)
    expect(await asksIt()).toBe(0)
    const reads = () => readsIn(w.monad, () => pass(w, ['base']))
    after(READY_AGAIN_MS)
    expect([await reads(), await reads()]).toEqual([1, 0])
    peer.recoveryAlone = real
    await sends(w, await signed(w, await asked(w, 'monad')))
    // The one before, which can still be on its way, and this one.
    expect(await reads()).toBe(2)
  })

  test('what the operator of Monad says of it ends nothing: only a final block of Monad does', async () => {
    const { w } = await split('monad')
    await started(w, 'monad')
    const peer = monadsPeer(w)
    const real = peer.recoveryStands!.bind(peer)
    const says = (state: string) => void (peer.recoveryStands = async (c, id) => ({ ...(await real(c, id))!, state }) as never)
    says('done')
    after(READY_AGAIN_MS)
    await goesFinal(w)
    await goesFinal(w)
    expect([progress(w).state, w.baseOp.acc.guardianRecovery!.state]).toEqual(['split', 'split'])
    says('left-behind')
    later(w, WEEK + 60)
    await pass(w, ['monad'])
    expect(w.monad.n.owners).toEqual(TWO.owners)
    // An attempt that takes the place of this one while Monad is read: nothing is said of the account by what was read for this one.
    const a = w.baseOp.acc.recoveryAttempt!
    const read = spyOn(w.monad.client, 'getBlock').mockImplementationOnce(((...x: Parameters<Net['client']['getBlock']>) => {
      w.baseOp.acc.recoveryAttempt = { ...a, alone: a.alone!.map((s) => ({ ...s })) }
      return w.monad.client.getBlock(...x)
    }) as never)
    w.monad.settle()
    after(READY_AGAIN_MS)
    await pass(w, ['base'])
    expect([progress(w).state, w.baseOp.acc.recoveryAttempt === a]).toEqual(['split', false])
    read.mockRestore()
    // Not final yet, and then it is.
    w.monad.n.final = w.monad.n.head - 1n
    after(READY_AGAIN_MS)
    await pass(w, ['base'])
    expect(progress(w).state).toBe('split')
    w.monad.settle()
    after(READY_AGAIN_MS)
    await pass(w, ['base'])
    expect([progress(w).state, lineOf(w, 'monad')]).toEqual(['bound', 'done'])
    // What a final block showed is kept, whatever its owners change there after it, and is not read again.
    w.monad.mine({ owners: [WALLET] })
    w.monad.settle()
    after(READY_AGAIN_MS)
    expect([await readsIn(w.monad, () => pass(w, ['base'])), lineOf(w, 'monad')]).toEqual([0, 'done'])
  })

  test('while it waits on Monad the operator of the home reads it at most each hour, and each minute what it could not read', async () => {
    const { w } = await split('monad')
    await started(w, 'monad')
    const reads = () => readsIn(w.monad, () => pass(w, ['base']))
    w.monad.settle()
    after(READY_AGAIN_MS)
    expect([await reads(), await reads()]).toEqual([1, 0])
    after(READY_AGAIN_MS - 1_000)
    expect(await reads()).toBe(0)
    after(1_000)
    w.monad.n.down = true
    expect([(await reads()) > 0, (await reads()) > 0]).toEqual([true, true])
  })

  test('one that never landed on Monad and is over for its operator is read each hour and not each few minutes, and what a final block says of its end is on disk', async () => {
    const { w } = await split('monad')
    w.monad.n.sends = 'refused'
    await started(w, 'monad')
    const reads = () => readsIn(w.monad, () => pass(w, ['base']))
    after(READY_AGAIN_MS)
    expect(await reads()).toBe(1)
    after(NOT_THERE_AGAIN_MS)
    expect(await reads()).toBe(1)
    const peer = monadsPeer(w)
    const real = peer.recoveryStands!.bind(peer)
    peer.recoveryStands = async (c, id) => ({ ...(await real(c, id))!, state: 'left-behind' }) as never
    after(NOT_THERE_AGAIN_MS)
    expect(await reads()).toBe(1)
    after(NOT_THERE_AGAIN_MS)
    expect(await reads()).toBe(0)
    // Its owner makes what was signed good for nothing.
    w.monad.mine({ nonce: w.monad.n.nonce + 1n })
    w.monad.settle()
    after(READY_AGAIN_MS)
    const { disk } = w.baseOp
    const had = disk.saves
    expect([await reads(), disk.saves - had, w.baseOp.acc.recoveryAttempt!.alone!.map((s) => s.at), progress(w).state]).toEqual([1, 1, ['gone'], 'split'])
  })

  test('a second one on Monad is refused before it is handed over, while the first or the attempt still goes there', async () => {
    const { w } = await split('monad')
    const [one, two] = [await signed(w, await asked(w, 'monad')), await signed(w, await asked(w, 'monad'))]
    await sends(w, one)
    w.line.asked.length = 0
    expect([await code(sends(w, two)), w.line.asked]).toEqual(['409 RECOVERY_NOT_BEHIND', []])
    // Of an attempt whose home is recovered for good, while Monad waits.
    const b = world()
    await quietly(async () => b.baseOp.op.startRecovery(ctx, await asks(await b.baseOp.op.recoveryTargets(ctx, { guardian: FILE }))))
    await pass(b)
    await pass(b)
    b.monad.n.sends = 'refused'
    later(b, WEEK + 60)
    await pass(b)
    await goesFinal(b)
    await goesFinal(b)
    b.base.mine({ owners: TWO.owners })
    b.base.settle()
    b.line.asked.length = 0
    expect([progress(b).state, await code(asked(b, 'monad')), b.line.asked]).toEqual(['home_ready', '409 RECOVERY_NOT_BEHIND', []])
  })

  test('the first one gets to the operator of Monad late, and the answer about the second is lost: the one that it has is followed', async () => {
    const { w } = await split('monad')
    const peer = monadsPeer(w)
    const real = peer.recoveryAlone!.bind(peer)
    let late = async (): Promise<unknown> => undefined
    peer.recoveryAlone = async (...a) => ((late = () => real(...a)), Promise.reject(new Error('ECONNRESET')))
    const one = await signed(w, await asked(w, 'monad'))
    expect(await code(sends(w, one))).toBe('502 RECOVERY_UNSETTLED')
    // It has nothing of it: the file can ask again.
    await pass(w)
    const two = await signed(w, await asked(w, 'monad'))
    expect(lineOf(w, 'monad')).toBe('left-behind')
    peer.recoveryAlone = async (...a) => {
      await late()
      return real(...a).then(() => Promise.reject(new Error('ECONNRESET')), () => Promise.reject(new Error('ECONNRESET')))
    }
    expect(await code(sends(w, two))).toBe('502 RECOVERY_UNSETTLED')
    expect(w.baseOp.acc.recoveryAttempt!.alone!.map((s) => s.id)).toEqual([one.nonce, two.nonce])
    await pass(w)
    await pass(w)
    expect([lineOf(w, 'monad'), await code(asked(w, 'monad'))]).toEqual(['waiting', '409 RECOVERY_NOT_BEHIND'])
    later(w, WEEK + 60)
    await pass(w)
    after(READY_AGAIN_MS)
    await goesFinal(w)
    await goesFinal(w)
    expect([progress(w).state, lineOf(w, 'monad')]).toEqual(['bound', 'done'])
    // One that it never had is asked for no longer than its text is good.
    after(ID_KEPT_MS)
    w.line.asked.length = 0
    await pass(w, ['base'])
    expect(w.line.asked).toEqual([])
  })

  test('what another one signed costs no read, also as the same message again', async () => {
    const { w } = await split('eth')
    const good = await signed(w, await asked(w, 'eth'))
    const forged = (await signed(w, { target: good.target, owners: good.owners, threshold: good.threshold }, { key: other, nonce: good.nonce })).proof
    const nets = [w.base, w.eth, w.monad]
    const refused = async (body: object) => {
      let said = ''
      const reads: number[] = []
      for (const net of nets) reads.push(await readsIn(net, async () => void (said = await code(sends(w, body)))))
      return [said, ...reads]
    }
    expect(await refused({ ...good, proof: forged })).toEqual(['400 RECOVERY_PROOF_REFUSED', 0, 0, 0])
    expect(await refused({ ...good, guardian: WALLET })).toEqual(['400 RECOVERY_PROOF_REFUSED', 0, 0, 0])
    expect(await code(sends(w, good))).toBe('ok')
    expect(await refused({ ...good, proof: forged })).toEqual(['400 RECOVERY_PROOF_REFUSED', 0, 0, 0])
    expect(await code(sends(w, good))).toBe('ok')
    // However late it comes.
    after(ID_KEPT_MS)
    expect(await code(sends(w, good))).toBe('ok')
    // Nor is the nonce of the attempt taken for a new one.
    expect(await refused(await signed(w, { target: good.target, owners: good.owners, threshold: good.threshold }, { nonce: w.baseOp.acc.recoveryAttempt!.id }))).toEqual(['409 RECOVERY_STALE', 0, 0, 0])
  })

  test('its home is not read: asked again after longer each time, and at once after an answer', async () => {
    const { w } = await split('eth')
    await started(w, 'eth')
    later(w, WEEK + 60)
    w.base.n.down = true
    const asksHome = async () => (await readsIn(w.base, () => pass(w, ['base']))) > 0
    const every: boolean[] = []
    for (const wait of [0, KEPT_RETRY_MS, KEPT_RETRY_MS, KEPT_RETRY_MS]) {
      after(wait)
      every.push(await asksHome())
    }
    expect(every).toEqual([true, true, false, true])
    for (let i = 0; i < 6; i++) (after(HOME_AGAIN_MOST_MS), expect([i, await asksHome()]).toEqual([i, true]))
    after(HOME_AGAIN_MOST_MS)
    // It is read, and more of them sign: not finalized. Not read again later on, that is the first time in a row.
    w.base.n.down = false
    w.base.mine({ needs: 2n })
    w.base.settle()
    expect([await asksHome(), lineOf(w, 'eth')]).toEqual([true, 'waiting'])
    w.base.n.down = true
    after(READY_AGAIN_MS)
    expect(await asksHome()).toBe(true)
    after(KEPT_RETRY_MS)
    expect(await asksHome()).toBe(true)
    w.base.n.down = false
    w.base.mine({ needs: 1n })
    w.base.settle()
    after(READY_AGAIN_MS)
    await pass(w)
    expect(w.eth.n.owners).toEqual(TWO.owners)
  })

  test('a home that no request can name is refused for good, and as many passkeys as owners are taken', async () => {
    const { w } = await split('eth')
    const some = Array.from({ length: 11 }, (_, i) => getAddress(`0x5a7e${String(i + 1).padStart(36, '0')}`) as Address)
    w.base.mine({ owners: some })
    w.base.settle()
    // Nobody is asked for the code of so many.
    const codes = spyOn(w.base.client, 'getCode')
    const said = (await asked(w, 'eth').catch((e) => e)) as { status: number; code: string; message: string }
    expect(codes.mock.calls.filter(([a]) => some.includes(a.address as Address))).toEqual([])
    codes.mockRestore()
    expect([said.status, said.code, said.message]).toEqual([409, 'RECOVERY_TARGET_REFUSED', expect.stringContaining('has 11 owners')])
    w.base.mine({ owners: [K3, ...some.slice(0, 9)] })
    w.base.n.bare = w.eth.n.bare = some
    w.base.settle()
    expect(await asked(w, 'eth', { passkeys: Array.from({ length: 10 }, () => words(fresh)) }).then((a) => a.owners.length, (e) => e.code)).toBe(10)
    expect(await code(asked(w, 'eth', { passkeys: Array.from({ length: 11 }, () => words(fresh)) }))).toBe('400 BAD_REQUEST')
  })

  test('what the operator of Monad said is on disk, and nothing is written when it says the same', async () => {
    const { w } = await split('monad')
    await sends(w, await signed(w, await asked(w, 'monad')))
    const { disk } = w.baseOp
    const peer = monadsPeer(w)
    const real = peer.recoveryStands!.bind(peer)
    for (const executeAfter of ['1', '2']) {
      peer.recoveryStands = async (c, id) => ({ ...(await real(c, id))!, executeAfter })
      const saves = async () => {
        const had = disk.saves
        await pass(w, ['base'])
        return disk.saves - had
      }
      expect([await saves(), await saves(), targetIn(w, 'monad')!.executeAfter]).toEqual([1, 0, executeAfter])
    }
  })

  test('the home gained one since: finalized all the same, and said', async () => {
    const { w } = await split('eth')
    w.base.n.bare = [WALLET]
    w.eth.n.bare = [WALLET]
    await started(w, 'eth')
    w.base.mine({ owners: [WALLET, ...TWO.owners] })
    w.base.n.down = true
    later(w, WEEK + 60)
    await pass(w)
    expect(lineOf(w, 'eth')).toBe('waiting')
    w.base.n.down = false
    after(KEPT_RETRY_MS)
    // Said once, however often the finalize is tried.
    w.eth.n.sends = 'refused'
    const told = async () => (await pass(w)).filter((l) => l.includes('its home has other owners since the file signed')).length
    expect([await told(), await told()]).toEqual([1, 0])
    // And that it lost one, when that comes after, at once.
    w.base.mine({ owners: [K2] })
    w.base.settle()
    expect((await pass(w)).filter((l) => l.includes('alone is not finalized'))).toHaveLength(1)
    w.base.mine({ owners: [WALLET, ...TWO.owners] })
    w.base.settle()
    after(READY_AGAIN_MS)
    w.eth.n.sends = 'mined'
    await goesFinal(w)
    await goesFinal(w)
    expect([w.eth.n.owners, lineOf(w, 'eth'), progress(w).state, locks(w)]).toEqual([TWO.owners, 'done', 'bound', [false, false, false]])
    // And the file can go on from there.
    expect((await asked(w, 'eth')).owners).toEqual([WALLET, ...TWO.owners])
  })

  test('the operator of Monad took it and its answer was lost: nothing says that it was not sent, and it is followed', async () => {
    const { w, first, sent } = await split('monad')
    const body = await signed(w, await asked(w, 'monad'))
    w.line.lost.add('recovery-alone')
    expect(await code(sends(w, body))).toBe('502 RECOVERY_UNSETTLED')
    w.line.lost.clear()
    await pass(w)
    await pass(w)
    expect([lineOf(w, 'monad'), w.sent()[2]]).toEqual(['waiting', sent[2]! + 1])
    expect((await sends(w, body)).attempt).toBe(first)
    // It never got there: what is behind is as it was, and the file can ask again.
    const b = await split('monad')
    const lost = await signed(b.w, await asked(b.w, 'monad'))
    const peer = b.w.baseOp.op.cfg.remotePeers![143]!
    const real = peer.recoveryAlone!.bind(peer)
    peer.recoveryAlone = async () => Promise.reject(new Error('ECONNREFUSED'))
    expect([await code(sends(b.w, lost)), lineOf(b.w, 'monad')]).toEqual(['502 RECOVERY_UNSETTLED', 'staged'])
    peer.recoveryAlone = real
    await pass(b.w)
    expect([lineOf(b.w, 'monad'), await code(asked(b.w, 'monad'))]).toEqual(['left-behind', 'ok'])
  })

  test('what is not stored is not started, on either operator; and a refusal of the other leaves what there was', async () => {
    const { w, first, sent } = await split('eth')
    const nothing: unknown[] = ['cancelled', undefined, sent, [false, false, false]]
    const now = () => [lineOf(w, 'eth'), w.baseOp.acc.recoveryAttempt!.alone, w.sent(), locks(w)]
    const body = await signed(w, await asked(w, 'eth'))
    w.baseOp.disk.full = true
    await expect(sends(w, body)).rejects.toThrow('ENOSPC')
    expect(now() as unknown[]).toEqual(nothing)
    w.baseOp.disk.full = false
    const there = await signed(w, await asked(w, 'monad'))
    w.monadOp.disk.full = true
    // It does not say that it holds nothing: whoever asks for it again is told so by its record.
    expect([await code(sends(w, there)), w.baseOp.acc.recoveryAttempt!.alone!.length]).toEqual(['502 RECOVERY_UNSETTLED', 1])
    w.monadOp.disk.full = false
    await pass(w)
    // It got the new passkey with the home, and nothing of it changes.
    expect(lineOf(w, 'monad')).toBe('done')
    // It is changing the account just now: a refusal of its own.
    const before = w.baseOp.acc.recoveryAttempt!.alone
    const again = await signed(w, await asked(w, 'monad'))
    const release = w.monadOp.op.ownerSetLock('k@143')!
    expect([await code(sends(w, again)), w.baseOp.acc.recoveryAttempt!.alone, first === w.baseOp.acc.recoveryAttempt!.id]).toEqual(['409 RECOVERY_TARGET_REFUSED', before, true])
    release()
    const b = await split('monad')
    const at = await signed(b.w, await asked(b.w, 'monad'))
    const held = b.w.monadOp.op.ownerSetLock('k@143')!
    expect([await code(sends(b.w, at)), b.w.baseOp.acc.recoveryAttempt!.alone, lineOf(b.w, 'monad')]).toEqual(['409 RECOVERY_TARGET_REFUSED', undefined, 'cancelled'])
    held()
  })

  test('over the routes of the home, and what the operator of Monad is handed is checked there by itself', async () => {
    const { w, first, sent } = await split('monad')
    type Post = { post(c: AccountContext, route: string, body: object): Promise<{ status: number; body: Record<string, unknown> }> }
    const home = new RemotePeer(8453, w.homeUrl, SECRET) as unknown as Post
    const there = w.baseOp.op.cfg.remotePeers![143]! as unknown as Post
    const post = (peer: Post, c: AccountContext, route: string, body: object) => quietly(() => peer.post(c, route, body))
    const said = await post(home, ctx, 'guardian-recovery/alone', { guardian: FILE, target: targetOf('monad'), passkeys: keys })
    expect([said.status, said.body.owners]).toEqual([200, TWO.owners])
    const { passkeys: _passkeys, ...good } = await signed(w, said.body as never)
    const stage = { ...good, account: HOME, keys }
    const refused = async (over: object) => post(there, monadCtx, 'recovery-alone', { ...stage, ...over }).then((r) => `${r.status} ${r.body.code}`)
    expect(await refused({ account: REMOTE })).toBe('409 RECOVERY_PROOF_REFUSED')
    expect(await refused({ account: 'x' })).toBe('400 BAD_REQUEST')
    expect(await refused({ owners: [WALLET], keys: [] })).toBe('400 RECOVERY_PROOF_REFUSED')
    expect(await refused({ target: { ...stage.target, safe: HOME } })).toBe('409 RECOVERY_PROOF_REFUSED')
    expect(await refused({ keys: ['x'] })).toBe('400 RECOVERY_BAD_PASSKEY')
    // One that will be no owner there: no such transaction is made, and it is not a matter of trying again.
    expect(await refused({ keys: [words(passkey)] })).toBe('409 RECOVERY_PROOF_REFUSED')
    // Text and request are for a home that is not the one of this account.
    expect(await refused({ ...(await signed(w, said.body as never, { account: other.address as Address })), account: other.address })).toBe('409 RECOVERY_PROOF_REFUSED')
    // A wallet that is a contract here, whatever the operator of the home asked of this chain.
    const wallets = { ...(said.body as unknown as AloneRecovery), owners: [WALLET] as Address[] }
    expect(await refused({ ...(await signed(w, wallets)), keys: [] })).toBe('409 RECOVERY_TARGET_REFUSED')
    // A new passkey that is not named as one has no code there, and is a contract with it.
    w.monad.n.bare = []
    expect(await refused({ keys: [] })).toBe('409 RECOVERY_TARGET_REFUSED')
    w.monad.n.guardians = [FILE, WALLET]
    expect(await refused({})).toBe('409 RECOVERY_STALE')
    w.monad.n.guardians = [FILE]
    w.monad.n.down = true
    expect(await refused({})).toBe('503 RECOVERY_READ_UNAVAILABLE')
    w.monad.n.down = false
    w.flags.monad = false
    expect(await refused({})).toBe('409 RECOVERY_NOT_OFFERED')
    w.flags.monad = true
    expect([w.sent(), w.monadOp.acc.guardianRecovery?.state === 'sending']).toEqual([sent, false])
    const went = await post(home, ctx, 'guardian-recovery/alone/start', { ...good, passkeys: keys })
    expect([went.status, went.body.attempt]).toEqual([200, first])
    await quiet(w)
    // The same one again, from an operator that did not hear the answer; another one while it runs.
    expect(await refused({})).toBe('200 undefined')
    expect(await refused(await signed(w, said.body as never))).toBe('409 RECOVERY_NOT_BEHIND')
    expect(w.monadOp.acc.guardianRecovery).toMatchObject({ challenge: good.nonce, home: HOME, to: TWO })
  })

  test('one that was made since is still behind; and the Safe got those owners in a block that is not final yet', async () => {
    const { w } = await split('eth', { monad: false })
    w.baseOp.acc.remote = world().baseOp.acc.remote!
    await started(w, 'eth')
    later(w, WEEK + 60)
    await pass(w)
    await goesFinal(w)
    await goesFinal(w)
    expect([w.eth.n.owners, lineOf(w, 'eth'), progress(w).state]).toEqual([TWO.owners, 'done', 'split'])
    const b = await split('eth')
    b.w.eth.mine({ owners: [K2, K3] })
    const body = await signed(b.w, await asked(b.w, 'eth'))
    expect([await code(sends(b.w, body)), b.w.sent()]).toEqual(['409 RECOVERY_TARGET_REFUSED', b.sent])
  })

  test('how it ended is by all of its owners and how many of them sign, for this operator and for the providers', async () => {
    let asks: ReturnType<NonNullable<NonNullable<Opts>['witnesses']>> = 'none'
    const { w } = await split('eth', { witnesses: (net) => (net === 'eth' ? asks : 'none') })
    await started(w, 'eth')
    const rec = w.baseOp.acc.recoveryElsewhere![1]!.guardianRecovery!
    const relay = (w.baseOp.op as unknown as { recoveryRelayOf(c: number): { advance(r: typeof rec, may: boolean): Promise<Record<string, unknown>>; doneSomewhere(r: typeof rec): Promise<{ seen: { kind: string; owners: Address[] } } | null> } }).recoveryRelayOf(1)
    const ends = async (held: { owners: Address[]; needs?: bigint }, nonce?: bigint) => {
      w.eth.mine({ request: null, needs: 1n, ...held, ...(nonce === undefined ? {} : { nonce }) })
      w.eth.settle()
      const step = await quietly(() => relay.advance(rec, false))
      return (step.seen as { kind: string } | undefined)?.kind ?? [step.kind, step.others]
    }
    expect(await ends({ owners: [K3, K2] })).toBe('done')
    expect(await ends({ owners: [K3, K2], needs: 2n })).toBe('changed')
    expect(await ends({ owners: [K2] })).toBe('changed')
    expect(await ends({ owners: [WALLET] })).toBe('taken')
    // With its nonce as it was: any of them is one that is known.
    expect(await ends({ owners: [K2] }, BigInt(rec.recoveryNonce))).toEqual(['unsettled', undefined])
    expect(await ends({ owners: [WALLET] }, BigInt(rec.recoveryNonce))).toEqual(['unsettled', [WALLET]])
    const all = { owners: [K3, K2], nonce: BigInt(rec.recoveryNonce) + 1n, request: null }
    const say = (needs: bigint) => (asks = ['one', 'two'].map((operator) => ({ operator, client: w.eth.provider(() => ({ ...all, needs })) })))
    say(2n)
    expect(await relay.doneSomewhere(rec)).toBeNull()
    say(1n)
    expect((await relay.doneSomewhere(rec))?.seen).toMatchObject({ kind: 'done', owners: TWO.owners })
  })

  test('once an end of it was denied, its own finalize is its end, with all of its owners and how many sign, whoever came since; whether they are owners still is not asked, for nothing is linked by it', async () => {
    let asks: ReturnType<NonNullable<NonNullable<Opts>['witnesses']>> = 'none'
    const { w } = await split('eth', { witnesses: (net) => (net === 'eth' ? asks : 'none') })
    await started(w, 'eth')
    const kept = w.baseOp.acc.recoveryElsewhere![1]!.guardianRecovery!
    later(w, WEEK + 60)
    // Somebody else finalizes it, and an owner is added after.
    const { hash, receipt } = await w.eth.send({ to: RECOVERY_MODULE, data: '0x' })
    w.eth.mine({ owners: [...TWO.owners, WALLET] })
    w.eth.settle()
    const logs = receipt.logs as unknown as Log[]
    for (const l of logs) Object.assign(l, { blockNumber: receipt.blockNumber, blockHash: receipt.blockHash, transactionHash: hash })
    ;(w.eth.client as { getLogs: unknown }).getLogs = async () => parseEventLogs({ abi: RECOVERY_EVENTS, logs })
    // Both have the receipt, and for both nobody of them is an owner any more.
    asks = ['one', 'two'].map((operator) => ({ operator, client: w.eth.provider(() => ({ owners: [WALLET] })) }))
    const relay = (w.baseOp.op as unknown as { recoveryRelayOf(c: number): { advance(r: typeof kept, may: boolean): Promise<{ kind: string; seen?: { kind: string; owners?: string[]; tx?: Hex } }> } }).recoveryRelayOf(1)
    const ends = async (over: Partial<typeof kept>) => {
      const { kind, seen } = await quietly(() => relay.advance({ ...kept, denied: { block: 1, ends: [] }, ...over }, false))
      return seen ? [seen.kind, seen.owners, seen.tx] : kind
    }
    const done = ['done', TWO.owners, hash]
    expect(await ends({})).toEqual(done)
    // The owners that it was to have can be the ones that it had.
    expect(await ends({ ownersBefore: [...TWO.owners, SIGNER_WAS] })).toEqual(done)
    expect(await ends({ to: { ...kept.to!, threshold: 2 } })).toBe('unsaid')
    expect(await ends({ to: { ...kept.to!, owners: [K3] } })).toBe('unsaid')
    // Whoever looks at it is told all the owners that it was to have.
    Object.assign(kept, { denied: { block: 1, ends: [] }, to: { ...kept.to!, threshold: 2 } })
    expect(await pass(w, ['base'])).toEqual([expect.stringContaining(`it was to have ${TWO.owners.map(shortAddress).join(',')}`)])
  })

  test('an answer of the other operator about another request says nothing of this one', async () => {
    const answers = (body: object) => new RemotePeer(143, 'http://127.0.0.1:1', SECRET, async () => Response.json(body)).recoveryAlone(monadCtx, { nonce: 'this' } as never)
    await expect(answers({ attempt: 'another' })).rejects.toThrow('did not say that it has the request')
    await answers({ attempt: 'this' })
  })

  test('a request that the attempt left there and never landed: this one uses its nonce', async () => {
    const w = world()
    w.eth.n.sends = 'refused'
    await quietly(async () => w.baseOp.op.startRecovery(ctx, await asks(await w.baseOp.op.recoveryTargets(ctx, { guardian: FILE }))))
    await pass(w)
    // Somebody finalizes the home though the attempt ended.
    w.monad.cancel()
    await goesFinal(w)
    w.base.mine({ owners: [K3], request: null })
    for (let i = 0; i < 3; i++) {
      after(NOT_THERE_AGAIN_MS)
      await goesFinal(w)
    }
    const before = w.baseOp.acc.recoveryElsewhere?.[1]?.guardianRecovery
    w.eth.n.sends = 'mined'
    expect(progress(w).state).toBe('split')
    const { body } = await started(w, 'eth')
    const rec = w.baseOp.acc.recoveryElsewhere![1]!.guardianRecovery!
    expect([body.target.recoveryNonce, rec.challenge === before?.challenge, rec.state, lineOf(w, 'eth')]).toEqual(['0', false, 'waiting', 'waiting'])
  })
})

describe('the requests that the file signed for one nonce (RC-37)', () => {
  const rec = (over: Partial<RecoveryRecord> = {}) =>
    ({ chainId: 1, safe: HOME, guardian: FILE, owner: K3, ...words(fresh), module: RECOVERY_MODULE, challenge: 'now', requestedAt: '2026-12-31T00:00:00.000Z', recoveryNonce: '1', ownersBefore: [SIGNER_WAS], executeAfter: '0', state: 'sending', kept: '0x5a7e', ...over }) as RecoveryRecord
  const BOTH = { owners: [K3, K2], threshold: 2 }

  test('what a new one takes the place of: the last one and all that it took the place of, as of one Safe alone, for that nonce on that module', () => {
    const now = rec({ to: BOTH, keys })
    const attempt = insteadOf(rec({ txHash: '0x01' }), now)
    expect(attempt).toEqual([{ guardian: FILE, owner: K3, ...words(fresh), to: { owners: [K3], threshold: 1 }, keys: [words(fresh)], ownersBefore: [SIGNER_WAS], requestedAt: '2026-12-31T00:00:00.000Z', kept: '0x5a7e', txHash: '0x01' }])
    expect(insteadOf(rec({ to: TWO, keys, instead: attempt }), now).map((x) => x.to)).toEqual([TWO, { owners: [K3], threshold: 1 }])
    expect([undefined, rec({ recoveryNonce: '0' }), rec({ module: LONG }), rec({ kept: undefined })].map((had) => insteadOf(had, now))).toEqual([[], [], [], []])
  })

  test('one of them landed: the record is that one and nothing of the other, which is kept with the rest', () => {
    const r = rec({ to: BOTH, keys, txHash: '0x02', closes: ['0x03'] })
    r.instead = insteadOf(rec({ to: TWO, keys, txHash: '0x01', instead: insteadOf(rec(), r) }), r)
    expect([hasLeft({ instead: r.instead }), hasLeft({ instead: r.instead.slice(1) }), carriers(r)]).toEqual([true, false, ['0x02', '0x03', '0x01']])
    takesPlace(r, r.instead[0]!)
    expect([r.to, r.txHash, r.closes, r.onChain, r.challenge]).toEqual([TWO, '0x01', undefined, true, 'now'])
    expect(r.instead!.map((x) => [x.to.threshold, x.txHash, x.closes])).toEqual([[2, '0x02', ['0x03']], [1, undefined, undefined]])
    expect(carriers(r)).toEqual(['0x01', '0x02', '0x03'])
  })
})

describe('an owner stops one that is recovered alone (RC-26, RC-28)', () => {
  for (const at of ['eth', 'monad'] as const)
    test(`on ${at}: cancelled while it waits, closed when it never landed, and the home is as it was`, async () => {
      const { w } = await split(at)
      const on = { chainId: targetOf(at).chainId }
      await started(w, at)
      await taken(by(on, 'Cancel', w))
      // Its line says that it is being confirmed. Monad has it final in a second, and its operator says that instead.
      if (at === 'eth') expect(progress(w).targets.flatMap((t) => (t.confirming ? [t.chainId] : []))).toEqual([on.chainId])
      await goesFinal(w)
      await goesFinal(w)
      expect([w[at].n.request, lineOf(w, at), progress(w).state, locks(w)]).toEqual([null, 'cancelled', 'split', [false, false, false]])
      w[at].n.sends = 'refused'
      w.base.mine({ needs: 2n })
      w.base.settle()
      const { body } = await started(w, at)
      expect([w[at].n.request, lineOf(w, at)]).toEqual([null, 'sending'])
      w[at].n.sends = 'mined'
      w[at].n.signedFor = BigInt(body.target.recoveryNonce)
      await taken(by(on, 'Close', w))
      const closed = w[at].n.txs.at(-1)!
      expect(decodeFunctionData({ abi: socialRecoveryModuleAbi, data: callsOf(closed)[0]!.callData })).toMatchObject({ functionName: 'multiConfirmRecovery', args: [targetOf(at).safe, TWO.owners, 2n, [{ signer: FILE, signature: body.signature }], true] })
      await goesFinal(w)
      await goesFinal(w)
      expect([lineOf(w, at), progress(w).state, w[at].n.owners.length, locks(w)]).toEqual(['cancelled', 'split', 1, [false, false, false]])
      expect(await code(asked(w, at))).toBe('ok')
    })
})

describe('the owners of the home (RC-37)', () => {
  test('by its own node and two providers, in a final block, whatever their order', async () => {
    const n = network(8453, HOME)
    n.mine({ owners: [K3, WALLET], needs: 1n })
    n.n.bare = [WALLET]
    const read = (...sees: Parameters<Net['provider']>[0][]) => homeOwners({ client: n.client, witnesses: sees.map((s, i) => ({ operator: `p${i}`, client: n.provider(s) })) }, HOME)
    const old = { final: n.n.final }
    n.settle()
    expect(await taken(read(undefined, () => ({ owners: [WALLET, K3] })))).toEqual({ owners: [K3, WALLET], threshold: 1, contracts: [K3] })
    await expect(read(undefined, () => ({ owners: [K3] }))).rejects.toThrow('is not confirmed by 2 independent providers')
    await expect(read(undefined, () => ({ needs: 2n }))).rejects.toThrow('is not confirmed')
    await expect(read(undefined, () => old)).rejects.toThrow('is not confirmed')
    await expect(read(undefined, () => ({ down: true }))).rejects.toThrow('p1: no answer: HTTP 503')
    n.mine({ owners: [] })
    n.settle()
    await expect(read(undefined, undefined)).rejects.toThrow('not the owners of a Safe')
  })

  test('what is a contract on a network, by the same rule: a wallet that let one act for it is not', async () => {
    const n = network(1, HOME)
    n.n.bare = [WALLET]
    n.settle()
    const code = (of: Address, hex: Hex | undefined) => {
      const client = n.provider()
      return new Proxy(client, { get: (t, k) => (k === 'getCode' ? async (a: { address: Address }) => (isAddressEqual(a.address, of) ? hex : t.getCode(a)) : Reflect.get(t, k)) }) as typeof client
    }
    const read = (client = n.client, ...others: (typeof client)[]) => contractsAt({ client, witnesses: others.length ? others.map((c, i) => ({ operator: `p${i}`, client: c })) : 'none' }, [K3, WALLET])
    expect(await read()).toEqual([K3])
    expect(await read(code(WALLET, `0xef0100${'5a'.repeat(20)}`))).toEqual([K3])
    expect(await read(n.client, n.provider(), n.provider())).toEqual([K3])
    // It is no contract by this node alone.
    await expect(read(n.client, code(WALLET, '0x60'), n.provider())).rejects.toThrow('is not confirmed by 2 independent providers')
  })
})
