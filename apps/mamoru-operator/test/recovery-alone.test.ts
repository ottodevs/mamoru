import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test'
import { decodeFunctionData, isAddressEqual, parseEventLogs, type Hex, type Log } from 'viem'
import type { AccountContext, Address } from '@mamoru/domain'
import { RECOVERY_MODULE, socialRecoveryModuleAbi } from '@mamoru/account/guardian'
import { recoveryPasskeyOwner, type RecoveryStateMessage } from '@mamoru/account/guardian/recovery'
import type { AloneRecovery } from '@mamoru/account/guardian/recovery-alone'
import { shortAddress } from '../src/metrics.ts'
import type { OperatorConfig } from '../src/operator.ts'
import { LOST_AGAIN_MS, NOT_THERE_AGAIN_MS, READY_AGAIN_MS, type RecoveryAttempts } from '../src/recovery-attempt.ts'
import { contractsAt, homeOwners } from '../src/recovery-ready.ts'
import { RECOVERY_EVENTS } from '../src/recovery-watch.ts'
import { RemotePeer } from '../src/remote-peer.ts'
import { sign } from './owner-world.ts'
import { after, asks, asksAlone, callsOf, ctx, FILE, fresh, goesFinal, HOME, K3, monadCtx, network, other, ownClock, pass, passkey, quiet, quietly, realClock, REMOTE, second, SECRET, stopServers, WEEK, words, world, type Net, type World } from './recovery-operators.ts'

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
const started = async (w: World, at: At) => {
  const body = await signed(w, await asked(w, at))
  const said = await sends(w, body)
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

describe('one Safe recovered alone, operator (RC-37)', () => {
  for (const at of ['eth', 'monad'] as const)
    test(`RCS-53 on ${at}: it gets the owners of the home, after its own wait and with its own lock, and then the account is whole`, async () => {
      const { w, told, first, sent } = await split(at)
      const i = at === 'eth' ? 1 : 2
      w[at].n.bare = [K2]
      const alone = await asked(w, at)
      expect(alone).toEqual({ target: { ...targetOf(at), module: RECOVERY_MODULE, waitSeconds: WEEK, recoveryNonce: '1' }, ...TWO } as never)
      const body = await signed(w, alone)
      const said = await sends(w, body)
      // The answer is the whole recovery, under the attempt that left it behind.
      expect([said.attempt, said.progress.state, said.progress.targets.length, said.progress.leftOut]).toEqual([first, 'split', 3, []])
      await pass(w)
      await pass(w)
      expect([w.sent()[i], lineOf(w, at), progress(w).readyAt]).toEqual([sent[i]! + 1, 'waiting', String(w[at].n.request!.executeAfter)])
      expect(w[at].n.request).toMatchObject({ newOwners: TWO.owners, newThreshold: 1n })
      // Both signers are made with it, whether they are there or not.
      expect(callsOf(w[at].n.txs.at(-1)!).length).toBe(3)
      expect(locks(w)).toEqual([false, at === 'eth', at === 'monad'])
      // The same message again is the same recovery; another one while it runs is none.
      expect([(await sends(w, body)).attempt, await code(asked(w, at)), w.sent()[i]]).toEqual([first, at === 'eth' ? '409 RECOVERY_NOT_BEHIND' : '409 RECOVERY_PENDING', sent[i]! + 1])
      later(w, WEEK + 60)
      await pass(w)
      // The operator of the home hears of Monad's at its next one, and takes its word. Its own it takes from a final block.
      await pass(w, ['base'])
      expect([w.sent()[i], lineOf(w, at), progress(w).state, w[at].n.owners]).toEqual([sent[i]! + 2, 'done', at === 'eth' ? 'split' : 'bound', TWO.owners])
      const alerts = [...(await goesFinal(w)), ...(await goesFinal(w))]
      expect([progress(w).state, progress(w).targets.map((t) => t.state), locks(w), alerts]).toEqual(['bound', ['done', 'done', 'done'], [false, false, false], []])
      // The app knows no split: nothing is told again.
      expect(told.map((m) => m.state)).toEqual(['home_ready', 'home_ready'])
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
    const alone = await asked(w, 'eth')
    expect([alone.owners, alone.threshold]).toEqual([[K2, WALLET, K3], 2])
    await sends(w, await signed(w, alone))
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
      expect(await refused(good)).toEqual(['409 RECOVERY_BUSY', ...nothing])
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
      await started(w, at)
      expect([w[at].n.request!.newOwners, lineOf(w, at)]).toEqual([[K2], 'waiting'])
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
      expect((await asked(w, at)).threshold).toBe(2)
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
      // It is on disk before the pass goes on: a process that ends right there does not come back to one that may leave.
      const { op, disk } = at === 'eth' ? w.baseOp : w.monadOp
      const attempts = (op as unknown as { recoveryAttempts(): RecoveryAttempts }).recoveryAttempts()
      const may = attempts.aloneMay.bind(attempts)
      const stopped: number[] = []
      attempts.aloneMay = async (acc, rec) => {
        const [saves, before] = [disk.saves, rec.over]
        const said = await may(acc, rec)
        if (!before && rec.over) stopped.push(disk.saves - saves)
        return said
      }
      expect((await pass(w)).filter((l) => l.includes('alone is not sent: 2 owners sign'))).toHaveLength(1)
      expect(stopped).toEqual([1])
      await pass(w)
      expect([at, w.sent(), lineOf(w, at), locks(w)[0]]).toEqual([at, sent, 'left-behind', false])
      expect((await asked(w, at)).threshold).toBe(2)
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
    expect(lineOf(w, 'monad')).toBe('left-behind')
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
    const stage = { ...good, account: HOME, keys: [] }
    const refused = async (over: object) => post(there, monadCtx, 'recovery-alone', { ...stage, ...over }).then((r) => `${r.status} ${r.body.code}`)
    expect(await refused({ account: REMOTE })).toBe('400 RECOVERY_PROOF_REFUSED')
    expect(await refused({ account: 'x' })).toBe('400 BAD_REQUEST')
    expect(await refused({ owners: [WALLET] })).toBe('400 RECOVERY_PROOF_REFUSED')
    expect(await refused({ target: { ...stage.target, safe: HOME } })).toBe('409 RECOVERY_PROOF_REFUSED')
    expect(await refused({ keys: ['x'] })).toBe('400 RECOVERY_BAD_PASSKEY')
    // One that will be no owner there: no such transaction is made.
    expect(await refused({ keys: [words(passkey)] })).toBe('503 RECOVERY_READ_UNAVAILABLE')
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

describe('an owner stops one that is recovered alone (RC-26, RC-28)', () => {
  const by = (on: object, k: 'Cancel' | 'Close', w: World) => quietly(async () => {
    const p = await w.baseOp.op[`prepare${k}Recovery`](ctx, on)
    return w.baseOp.op[`submit${k}Recovery`](ctx, { ...on, ...sign(p as never, passkey) })
  })

  for (const at of ['eth', 'monad'] as const)
    test(`on ${at}: cancelled while it waits, closed when it never landed, and the home is as it was`, async () => {
      const { w } = await split(at)
      const on = { chainId: targetOf(at).chainId }
      await started(w, at)
      await by(on, 'Cancel', w)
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
      await by(on, 'Close', w)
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
    expect(await read(undefined, () => ({ owners: [WALLET, K3] }))).toEqual({ owners: [K3, WALLET], threshold: 1, contracts: [K3] })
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
