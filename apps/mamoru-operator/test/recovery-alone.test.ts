import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test'
import { decodeFunctionData, getAddress, isAddressEqual, parseEventLogs, type Hex, type Log } from 'viem'
import type { AccountContext, Address } from '@mamoru/domain'
import { RECOVERY_MODULE, socialRecoveryModuleAbi } from '@mamoru/account/guardian'
import { recoveryPasskeyOwner, type RecoveryStateMessage } from '@mamoru/account/guardian/recovery'
import type { AloneRecovery } from '@mamoru/account/guardian/recovery-alone'
import { metricsSignature } from '@mamoru/operator-auth'
import { shortAddress } from '../src/metrics.ts'
import { carriers, hasLeft, insteadOf, takesPlace, GuardianRecoveryRelay, type RecoveryRecord } from '../src/guardian-recovery.ts'
import type { OperatorConfig } from '../src/operator.ts'
import type { AccountState } from '../src/state.ts'
import { HOME_AGAIN_MOST_MS, ID_KEPT_MS, KEPT_RETRY_MOST_MS, KEPT_RETRY_MS, LOST_AGAIN_MS, NOT_THERE_AGAIN_MS, READY_AGAIN_MS, RECOVERY_DECISION_PATH, SIGNED_MOST, type RecoveryAttempts } from '../src/recovery-attempt.ts'
import { CONFIRMING_MS, type EndedRecovery } from '../src/recovery-progress.ts'
import { contractsAt, homeOwners } from '../src/recovery-ready.ts'
import { RECOVERY_EVENTS } from '../src/recovery-watch.ts'
import { RemotePeer } from '../src/remote-peer.ts'
import { operatorSignature } from '../src/server.ts'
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
/** The block with it goes: nothing waits there, and its nonce is unspent. */
const goes = (net: Net) => net.mine({ nonce: net.n.nonce - 1n, request: null })
/** The home has other owners, or more of them sign, in a final block. */
const homeHas = (w: World, change: Parameters<Net['mine']>[0]) => (w.base.mine(change), w.base.settle(), after(READY_AGAIN_MS))
const bothSign = (w: World) => homeHas(w, { needs: 2n })
/** How many sign with it, for each request that left since. */
const leftSince = (net: Net, since: number) => net.n.txs.slice(since).map((tx) => (decodeFunctionData({ abi: socialRecoveryModuleAbi, data: callsOf(tx)[0]!.callData }) as unknown as { args: readonly [Address, Address[], bigint] }).args.slice(1, 3))
const targetIn = (w: World, at: At) => progress(w).targets.find((t) => t.chainId === targetOf(at).chainId)
const monadsPeer = (w: World) => w.baseOp.op.cfg.remotePeers![143]!

const attemptsOf = (op: object) => (op as { recoveryAttempts(): RecoveryAttempts }).recoveryAttempts()
const recOf = (w: World, at: At) => (at === 'eth' ? w.baseOp.acc.recoveryElsewhere![1]! : w.monadOp.acc).guardianRecovery!
/** What its disk has, read by a process that starts. */
const restart = (w: World, at: At) => {
  const o = at === 'eth' ? w.baseOp : w.monadOp
  o.acc = o.state.accounts[o.acc.accountKey] = JSON.parse(JSON.stringify(o.acc))
  delete (o.op as unknown as { attemptsHeld?: unknown }).attemptsHeld
}
const lines = (said: string[], of: string) => said.filter((l) => l.includes(of)).length
/** The first request left and nobody saw it land; both owners of the home sign since, or what else changed there, and the file asked again: neither landed. */
async function twice(w: World, at: At, home: Parameters<Net['mine']>[0] = { needs: 2n }) {
  w[at].n.sends = 'lost'
  await started(w, at)
  const old = w[at].n.txs.at(-1)!
  homeHas(w, home)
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
    expect(await code(asked(w, 'eth'))).toBe('409 RECOVERY_OTHER_GUARDIANS')
    // Two modules on, the file not on the one that was read and the other one not read.
    w.eth.n.guardians = [WALLET]
    w.eth.n.modules = [RECOVERY_MODULE, LONG]
    const real = w.eth.client.readContract.bind(w.eth.client)
    const blind = spyOn(w.eth.client, 'readContract').mockImplementation((async (a: { address: Address; functionName: string }) => (a.functionName === 'getGuardians' && a.address === LONG ? Promise.reject(new Error('ECONNRESET')) : real(a as never))) as never)
    expect(await code(asked(w, 'eth'))).toBe('503 RECOVERY_READ_UNAVAILABLE')
    blind.mockRestore()
    w.eth.n.modules = [RECOVERY_MODULE]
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
      // How it ended stays as its operator said it, once Base read by itself that it is over.
      for (let i = 0; i < 2; i++) (after(READY_AGAIN_MS), await goesFinal(w))
      expect([w.baseOp.acc.recoveryAttempt!.alone!.at(-1)!.at, lineOf(w, at)]).toEqual([at === 'monad' ? 'gone' : undefined, 'cancelled'])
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
      after(READY_AGAIN_MS)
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
        // The first is over since its home changed, and the other one is not: it can still be the one that is sent. That one waits and nobody ends it is what is said.
        expect([said.length, rec().to!.threshold, rec().challenge, lineOf(w, at), await code(asked(w, at))]).toEqual([first ? 1 : 0, first ? 1 : 2, body.nonce, 'waiting', first ? '409 RECOVERY_PENDING' : '409 RECOVERY_NOT_BEHIND'])
        if (first) {
          // Another block has the other one, and then this one again.
          w[at].mine({ request: { newOwners: TWO.owners, newThreshold: 2n, executeAfter: w[at].n.now + BigInt(WEEK) } })
          await pass(w)
          await pass(w)
          expect([rec().to!.threshold, rec().instead!.length, lineOf(w, at), rec().held]).toEqual([2, 1, 'waiting', undefined])
          w[at].mine({ request: { newOwners: TWO.owners, newThreshold: 1n, executeAfter: w[at].n.now + BigInt(WEEK) } })
          await pass(w)
          await pass(w)
          expect([rec().to!.threshold, rec().instead!.length, lineOf(w, at), rec().held]).toEqual([1, 1, 'waiting', 'home-changed'])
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
        const until = new Date(Number(w[at].n.request!.executeAfter) * 1000).toISOString()
        if (finalized) w[at].finalize()
        w[at].settle()
        const said = (await pass(w)).filter((l) => l.includes('landed first and is followed from here on') && l.endsWith(finalized ? shortAddress(K2) : ` after ${until}`))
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
    const may = async (meanwhile: () => void, sending = true) => {
      const read = spyOn(w.base.client, 'getBlock').mockImplementationOnce(((...x: Parameters<Net['client']['getBlock']>) => (meanwhile(), w.base.client.getBlock(...x))) as never)
      const said = await quietly(() => attemptsOf(w.baseOp.op).aloneMay(w.baseOp.acc, slot.guardianRecovery!, sending))
      read.mockRestore()
      return said
    }
    expect(await may(() => {})).toBe(true)
    const over = async (sending: boolean, overBy?: 'owner' | 'home') => {
      const said = await may(() => void Object.assign(rec, { over: new Date().toISOString(), overBy }), sending)
      delete rec.over
      delete rec.overBy
      return said
    }
    // One that waits goes on when it was over by its home alone.
    expect([await over(true, 'home'), await over(false, 'home'), await over(false, 'owner'), await over(false)]).toEqual([false, true, false, false])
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

  test('one that waited and was held, and that somebody finalized: until that is final it runs, and does not wait', async () => {
    const { w } = await split('eth')
    await started(w, 'eth')
    await pass(w)
    homeHas(w, { owners: [K3, other.address as Address] })
    after(LOST_AGAIN_MS)
    await pass(w)
    expect([recOf(w, 'eth').held, await code(asked(w, 'eth'))]).toEqual(['home-changed', '409 RECOVERY_PENDING'])
    w.eth.n.now += BigInt(WEEK + 60)
    w.eth.mine({ owners: w.eth.n.request!.newOwners, request: null })
    await pass(w)
    expect([recOf(w, 'eth').state, await code(asked(w, 'eth'))]).toEqual(['done', '409 RECOVERY_NOT_BEHIND'])
  })

  // The only way on for who has no signer left there: nobody can cancel it, and the file alone does not take its place.
  for (const at of ['eth', 'monad'] as const)
    test(`one on hold at ${at}, finished by somebody after its wait: the file recovers that Safe again, with the next nonce and the signers of now`, async () => {
      const { w } = await split(at)
      await started(w, at)
      await pass(w)
      w.base.n.bare = w[at].n.bare = [WALLET]
      await homeHas(w, { owners: [K3, WALLET] })
      after(LOST_AGAIN_MS)
      await pass(w)
      await pass(w)
      expect([recOf(w, at).held, await code(asked(w, at))]).toEqual(['home-changed', '409 RECOVERY_PENDING'])
      later(w, WEEK + 60)
      // Mamoru does not finish it, however long it waits.
      const left = w[at].n.txs.length
      for (let i = 0; i < 3; i++) (after(READY_AGAIN_MS), await pass(w))
      expect([w[at].n.txs.length - left, w[at].n.request !== null]).toEqual([0, true])
      w[at].mine({ owners: w[at].n.request!.newOwners, request: null })
      expect(w[at].n.owners).toEqual(TWO.owners)
      await goesFinal(w)
      await goesFinal(w)
      const { body } = await started(w, at)
      expect([(body as { target: { recoveryNonce: string } }).target.recoveryNonce, w[at].n.request?.newOwners]).toEqual(['2', [K3, WALLET]])
    })

  test('its operator says that it is done and no final block does yet, and the home changed again: the file can ask once more when it is final', async () => {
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
    expect(await code(asked(w, 'monad'))).toBe('503 RECOVERY_READ_UNAVAILABLE')
    w.monad.settle()
    expect(await code(asked(w, 'monad'))).toBe('ok')
  })

  for (const at of ['eth', 'monad'] as const)
    test(`on ${at} the file signs ten for one nonce at the most, by what either operator keeps`, async () => {
      const { w } = await split(at)
      const { body } = await twice(w, at)
      homeHas(w, { owners: [K3], needs: 1n })
      w[at].n.sends = 'lost'
      after(KEPT_RETRY_MOST_MS)
      await pass(w)
      await pass(w)
      const last = recOf(w, at)
      expect([last.overBy, last.instead!.length]).toEqual(['home', 1])
      const [one] = last.instead!
      const keeps = (n: number) => void (last.instead = Array.from({ length: n - 1 }, () => ({ ...one! })))
      const a = w.baseOp.acc.recoveryAttempt!
      const own = a.alone!.at(-1)!
      const said = (n: number) => void (at === 'monad' && (a.alone = Array.from({ length: n }, () => ({ ...own }))))
      const words = () => asked(w, at).then(() => 'ok', (e) => `${e.status} ${e.code} ${e.message}`)
      const full = async () => (await words()).slice(0, 100)
      keeps(SIGNED_MOST)
      said(SIGNED_MOST)
      expect(await full()).toStartWith(`409 RECOVERY_TARGET_REFUSED your account on ${at === 'eth' ? 'Ethereum' : 'Monad'} has 10 recoveries that this file signed`)
      // One with no signer left has nobody to close them.
      expect(await words()).toEndWith('the file can sign again once one does, or once an owner of that account closes them')
      // One of another nonce is not counted, nor of another module.
      const [first] = a.alone!
      if (at === 'monad') {
        for (const other of [{ recoveryNonce: '0' }, { module: LONG }]) {
          a.alone![0] = { ...first!, ...other }
          expect([other, await full()]).toEqual([other, 'ok'])
        }
        // Nor one that its operator holds nothing of: it never came there, or is no more.
        a.alone![0] = { ...first!, stands: null }
        expect(await full()).toBe('ok')
        // The other operator counts what it keeps itself.
        expect(await code(sends(w, await signed(w, await taken(asked(w, at)))))).toBe('409 RECOVERY_TARGET_REFUSED')
      }
      keeps(SIGNED_MOST - 1)
      said(SIGNED_MOST - 1)
      const again = await signed(w, await taken(asked(w, at)))
      expect([await code(sends(w, again)), recOf(w, at).challenge === again.nonce, recOf(w, at).instead!.length, body.nonce !== again.nonce]).toEqual(['ok', true, SIGNED_MOST - 1, true])
    })

  for (const at of ['eth', 'monad'] as const)
    test(`on ${at} somebody else finalizes one that Mamoru holds: ops is told that, and with whom`, async () => {
      for (const why of ['closed', 'its home has other owners since', null] as const) {
        const { w } = await split(at)
        await started(w, at)
        if (why === 'closed') attemptsOf(at === 'eth' ? w.baseOp.op : w.monadOp.op).stopped((at === 'eth' ? w.baseOp : w.monadOp).acc, { ...targetOf(at), module: RECOVERY_MODULE }, 'an owner stopped it')
        else if (why) bothSign(w)
        later(w, LOST_AGAIN_MS / 1000)
        await pass(w)
        expect([why, recOf(w, at).held]).toEqual([why, why === 'closed' ? 'closed' : why ? 'home-changed' : undefined])
        w[at].mine({ request: null, owners: TWO.owners, needs: 1n })
        const said = [...(await pass(w)), ...(await pass(w))]
        const [held, plain] = [said.filter((l) => l.includes('and is done, by no finalize of ours')), said.filter((l) => l.includes('recovery finalized on'))]
        expect([why, held.length, plain.length]).toEqual(why ? [why, 1, 0] : [why, 0, 1])
        if (why) expect([held[0]!.includes(`was on hold (${why}) and`), held[0]!.endsWith(`: its owners are ${TWO.owners.map(shortAddress).join(',')}`)]).toEqual([true, true])
      }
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

  const askedOf = async (w: World) => {
    w.line.asked.length = 0
    await pass(w, ['base'])
    return w.line.asked.length
  }

  // Its operator speaks of the last one, that never landed. The chain says that the Safe has the owners of the other one, and not how it got them.
  for (const [says, more] of [['done', 'final'], ['done', null], ['left-behind', 'kept'], ...(['cancelled', 'taken', 'left-behind', 'sending', 'waiting', 'unsettled', 'open'] as const).map((s) => [s, null] as const)] as const)
    test(`one of the others of its nonce has the owners that are there, by a final block, and of the last one its operator says ${says}${says === 'done' ? `, ${more ? '' : 'not '}by a final block` : more ? ', and that it can still land' : ''}: that is what became of them, and is waited for`, async () => {
      const { w } = await split('monad')
      const { old } = await twice(w, 'monad')
      const peer = monadsPeer(w)
      const real = peer.recoveryStands!.bind(peer)
      const last = recOf(w, 'monad').challenge!
      const ends = more !== 'kept' && ['cancelled', 'taken', 'left-behind'].includes(says)
      let asks = 0
      peer.recoveryStands = async (c, id) => (asks++, id === last ? ({ ...targetOf('monad'), state: says, executeAfter: '1', waitSeconds: WEEK, ...(more ? { [more]: true } : {}) } as never) : real(c, id))
      // What it said of the first one, before the second one took its place, is of the first one.
      const [first] = w.baseOp.acc.recoveryAttempt!.alone!
      first!.stands = { ...targetOf('monad'), state: 'left-behind', executeAfter: null, waitSeconds: WEEK }
      homeHas(w, { needs: 1n })
      lands(w.monad, old)
      await pass(w)
      later(w, WEEK + 60)
      await pass(w)
      for (let i = 0; i < 3; i++) (after(READY_AGAIN_MS), await goesFinal(w))
      const how: unknown[] = more === 'final' ? ['bound', ['recovered', 'gone'], 'done'] : ends ? ['split', ['gone', 'gone'], says] : ['split', [undefined, 'gone'], says]
      expect(w.monad.n.owners).toEqual(TWO.owners)
      expect([progress(w).state, w.baseOp.acc.recoveryAttempt!.alone!.map((s) => s.at), lineOf(w, 'monad')] as unknown[]).toEqual(how)
      expect(asks).toBeGreaterThan(0)
      asks = 0
      after(READY_AGAIN_MS)
      await pass(w, ['base'])
      await pass(w, ['base'])
      expect(asks > 0).toBe(how[0] === 'split' && !ends)
    })

  test('one of the others of its nonce has the owners that are there, by a final block, and nothing was heard of the last one yet: that is waited for', async () => {
    const { w } = await split('monad')
    const { old } = await twice(w, 'monad')
    const peer = monadsPeer(w)
    const real = peer.recoveryStands!.bind(peer)
    const last = recOf(w, 'monad').challenge!
    let silent = true
    peer.recoveryStands = async (c, id) => (silent && id === last ? Promise.reject(new Error('ECONNRESET')) : real(c, id))
    delete w.baseOp.acc.recoveryAttempt!.alone!.at(-1)!.stands
    homeHas(w, { needs: 1n })
    lands(w.monad, old)
    await pass(w)
    later(w, WEEK + 60)
    await pass(w)
    const ends = async () => {
      for (let i = 0; i < 3; i++) (after(READY_AGAIN_MS), await goesFinal(w))
      return [progress(w).state, w.baseOp.acc.recoveryAttempt!.alone!.map((s) => s.at)] as unknown[]
    }
    expect([w.monad.n.owners, await ends()]).toEqual([TWO.owners, ['split', [undefined, 'gone']]])
    silent = false
    expect(await ends()).toEqual(['bound', ['recovered', 'gone']])
  })

  test('an operator that is asked seldom is still one to follow: its time is not up, and that is not that there is nothing left to hear', async () => {
    const { w } = await split('monad')
    await started(w, 'monad')
    await pass(w)
    const real = monadsPeer(w).recoveryStands!.bind(monadsPeer(w))
    monadsPeer(w).recoveryStands = async (c, id) => ({ ...(await real(c, id))!, state: 'left-behind', kept: true }) as never
    after(READY_AGAIN_MS)
    const asks = [await askedOf(w)]
    for (let i = 0; i < 3; i++) (after(KEPT_RETRY_MS), asks.push(await askedOf(w)))
    expect(asks.some((n) => n > 0) && asks.includes(0)).toBe(true)
    while (await askedOf(w)) after(KEPT_RETRY_MS)
    expect([w.baseOp.acc.guardianRecovery?.kept, attemptsOf(w.baseOp.op).wants(w.baseOp.acc)]).toEqual([undefined, true])
    // While it does not answer it is asked as seldom: the times are those of one that says that it is open.
    let calls = 0
    monadsPeer(w).recoveryStands = async () => (calls++, Promise.reject(new Error('down')))
    for (let i = 0; i < 40; i++) (after(KEPT_RETRY_MS), await pass(w, ['base']))
    expect([calls > 0, calls < 6]).toEqual([true, true])
  })

  test('its operator says that it is over by a final block of the states that only one of those gives, and of no other', async () => {
    const { w } = await split('monad')
    await started(w, 'monad')
    const rec = recOf(w, 'monad')
    const final = (['staged', 'sending', 'waiting', 'done', 'recovered', 'home_ready', 'bound', 'split', 'taken'] as const).filter((state) => {
      rec.state = state
      return attemptsOf(w.monadOp.op).standsHere(w.monadOp.acc, { attempt: rec.challenge })!.final
    })
    expect(final).toEqual(['recovered', 'home_ready', 'bound', 'split'])
    // Nowhere else is one found that is done: set aside it is bound or split, and one that ended is cancelled or taken, which is not asked about again.
    const { monadOp: { op, acc } } = w
    const says = () => { const s = attemptsOf(op).standsHere(acc, { attempt: rec.challenge })!; return [s.state, s.final ?? false] }
    delete acc.guardianRecovery
    for (const state of ['bound', 'split'] as const) expect([state, ((acc.guardianRecoveryDone = { ...rec, state }), says())]).toEqual([state, ['done', true]])
    delete acc.guardianRecoveryDone
    // Each way of ending that the type has: one more does not compile.
    const ends: Record<EndedRecovery['how'], string> = { cancelled: 'cancelled', changed: 'taken' }
    for (const [how, state] of Object.entries(ends) as [EndedRecovery['how'], string][]) expect([how, ((acc.guardianRecoveryEnded = { ...rec, chainId: 143, how }), says())]).toEqual([how, [state, false]] as never)
  })

  test('one that its operator knows with another home is not recovered alone, and nothing is signed for it', async () => {
    const { w } = await split('monad')
    spyOn(w.monadOp.op as unknown as { designCHome(c: unknown): Address | null }, 'designCHome').mockReturnValue(other.address as Address)
    expect(await code(asked(w, 'monad'))).toBe('409 RECOVERY_OTHER_HOME')
  })

  test('two were signed for its nonce and its operator holds nothing of them any more: what the chain shows is all there is', async () => {
    const { w } = await split('monad')
    const { old } = await twice(w, 'monad')
    lands(w.monad, old)
    w.monad.finalize()
    w.monad.settle()
    monadsPeer(w).recoveryStands = async () => null
    for (let i = 0; i < 2; i++) (after(READY_AGAIN_MS), await pass(w, ['base']))
    expect([progress(w).state, w.baseOp.acc.recoveryAttempt!.alone!.map((s) => s.at), lineOf(w, 'monad')]).toEqual(['bound', ['recovered', 'gone'], 'done'])
  })

  test('of an account that is whole already the one that landed is another of its nonce: that is read of the last one, and then nobody is asked', async () => {
    const { w } = await split('eth')
    await started(w, 'eth')
    later(w, WEEK + 60)
    await pass(w)
    for (let i = 0; i < 2; i++) (after(READY_AGAIN_MS), await goesFinal(w))
    w.base.n.bare = w.monad.n.bare = [WALLET]
    homeHas(w, { owners: [K3, WALLET] })
    const { old } = await twice(w, 'monad')
    homeHas(w, { needs: 1n })
    lands(w.monad, old)
    await pass(w)
    later(w, WEEK + 60)
    await pass(w)
    for (let i = 0; i < 3; i++) (after(READY_AGAIN_MS), await goesFinal(w))
    after(ID_KEPT_MS)
    // The first one is read too: its operator says done of the last one, and only the chain says which of them it was.
    expect([w.monad.n.owners, progress(w).state, w.baseOp.acc.recoveryAttempt!.alone!.slice(-2).map((s) => s.at), lineOf(w, 'monad')]).toEqual([[K3, WALLET], 'bound', ['recovered', 'gone'], 'done'])
    expect([await askedOf(w), await askedOf(w)]).toEqual([0, 0])
  })

  test('the one that landed is another of its nonce, and a reorg takes what finalized it: that it waits again is heard, and in the end that it is done', async () => {
    const { w } = await split('eth')
    w.base.n.bare = w.monad.n.bare = [WALLET]
    homeHas(w, { owners: [K3, WALLET] })
    const { old } = await twice(w, 'monad')
    homeHas(w, { needs: 1n })
    lands(w.monad, old)
    await goesFinal(w)
    later(w, WEEK + 60)
    const under = w.monad.n.head
    await pass(w)
    await pass(w)
    const ends = () => w.baseOp.acc.recoveryAttempt!.alone!.map((s) => s.at)
    expect([w.monad.n.owners, lineOf(w, 'monad'), ends()]).toEqual([[K3, WALLET], 'done', [undefined, 'gone']])
    w.monad.reorg(under)
    w.monad.n.sends = 'refused'
    w.monad.settle()
    for (let i = 0; i < 3; i++) (after(READY_AGAIN_MS), await pass(w))
    expect([w.monad.n.owners, lineOf(w, 'monad'), ends()]).toEqual([[K3], 'waiting', [undefined, 'gone']])
    w.monad.n.sends = 'mined'
    for (let i = 0; i < 4; i++) (after(READY_AGAIN_MS), await goesFinal(w))
    expect([w.monad.n.owners, lineOf(w, 'monad'), ends(), await askedOf(w)]).toEqual([[K3, WALLET], 'done', ['recovered', 'gone'], 0])
  })

  test('a reorg took what finalized it and an owner cancelled it since: none recovered that Safe, so it stayed behind, whatever its operator said last, and nobody is asked again', async () => {
    const { w } = await split('eth')
    w.base.n.bare = w.monad.n.bare = [WALLET]
    homeHas(w, { owners: [K3, WALLET] })
    await started(w, 'monad')
    await pass(w)
    later(w, WEEK + 60)
    const under = w.monad.n.head
    await pass(w)
    await pass(w)
    expect(lineOf(w, 'monad')).toBe('done')
    w.monad.reorg(under)
    w.monad.cancel()
    w.monad.settle()
    w.line.down = true
    after(READY_AGAIN_MS)
    await pass(w, ['base'])
    const ends = () => w.baseOp.acc.recoveryAttempt!.alone!.map((s) => s.at)
    const says = () => [ends(), w.baseOp.acc.recoveryAttempt!.alone![0]!.stands!.state, lineOf(w, 'monad'), progress(w).state]
    expect(says()).toEqual([['gone'], 'done', 'left-behind', 'split'])
    expect(progress(w).targets.find((x) => x.chainId === 143)).toMatchObject({ state: 'left-behind', executeAfter: null })
    w.line.down = false
    expect(await askedOf(w)).toBe(0)
    for (let i = 0; i < 3; i++) (after(READY_AGAIN_MS), await goesFinal(w))
    expect([says(), await code(asked(w, 'monad'))]).toEqual([[['gone'], 'done', 'left-behind', 'split'], 'ok'])
  })

  for (const at of ['eth', 'monad'] as const)
    test(`on ${at} its owners came by hand and another request that waits used its nonce: it never landed, and that is said once`, async () => {
      const { w } = await split(at)
      w[at].n.sends = 'lost'
      await started(w, at)
      w[at].mine({ owners: TWO.owners, nonce: w[at].n.nonce + 1n, request: { newOwners: [WALLET], executeAfter: w[at].n.now + BigInt(WEEK) } })
      w[at].settle()
      const said: string[] = []
      for (let i = 0; i < 3; i++) (after(KEPT_RETRY_MS * 2), said.push(...(await pass(w))))
      expect([lines(said, 'something else used the nonce it was signed with'), recOf(w, at).stopped, recOf(w, at).kept, lineOf(w, at)]).toEqual([1, 'spent', undefined, 'left-behind'])
    })

  test('its operator holds nothing of two of one nonce: when one is read recovered the other one is over with it, read or not, and the account is whole in that same pass', async () => {
    const { w } = await split('monad')
    const { old } = await twice(w, 'monad')
    lands(w.monad, old)
    w.monad.n.now += BigInt(WEEK + 60)
    w.monad.finalize()
    w.monad.settle()
    after(READY_AGAIN_MS)
    const attempts = attemptsOf(w.baseOp.op) as unknown as { standsOn(acc: AccountState, t: { id?: string }, to: unknown): Promise<unknown> }
    const [real, all] = [attempts.standsOn.bind(attempts), w.baseOp.acc.recoveryAttempt!.alone!]
    const reads = spyOn(attempts, 'standsOn').mockImplementation(async (acc, t, to) => (t.id === all.at(-1)!.id ? null : real(acc, t, to)))
    for (const s of all) s.stands = null
    w.line.down = true
    await pass(w, ['base'])
    reads.mockRestore()
    expect([progress(w).state, all.map((s) => s.at)]).toEqual(['bound', ['recovered', 'gone']])
  })

  test('one that lands late recovers it while its operator does not answer and the other one is not read: that is known once it answers, the other one is over too, and the file recovers that Safe again later', async () => {
    const { w } = await split('monad')
    const { old } = await twice(w, 'monad')
    lands(w.monad, old)
    w.monad.n.now += BigInt(WEEK + 60)
    w.monad.finalize()
    w.monad.settle()
    after(READY_AGAIN_MS)
    const attempts = attemptsOf(w.baseOp.op) as unknown as { standsOn(acc: AccountState, t: { id?: string }, to: unknown): Promise<unknown> }
    const [real, last] = [attempts.standsOn.bind(attempts), recOf(w, 'monad').challenge]
    const reads = spyOn(attempts, 'standsOn').mockImplementation(async (acc, t, to) => (t.id === last ? null : real(acc, t, to)))
    w.line.down = true
    await pass(w, ['base'])
    w.line.down = false
    const ends = () => w.baseOp.acc.recoveryAttempt!.alone!.map((s) => [s.stands?.state, s.at])
    expect([progress(w).state, ends(), lineOf(w, 'monad')]).toEqual(['split', [[undefined, undefined], ['sending', undefined]], 'sending'])
    for (let i = 0; i < 3; i++) (after(READY_AGAIN_MS), await goesFinal(w))
    // The other one is over with it, and was never read.
    expect([progress(w).state, ends(), lineOf(w, 'monad')]).toEqual(['bound', [[undefined, 'recovered'], ['done', 'gone']], 'done'])
    reads.mockRestore()
    // By what the disk has.
    w.baseOp.acc = w.baseOp.state.accounts.k = JSON.parse(JSON.stringify(w.baseOp.acc))
    delete (w.baseOp.op as unknown as { attemptsHeld?: unknown }).attemptsHeld
    w.base.n.bare = w.monad.n.bare = [WALLET]
    homeHas(w, { owners: [K3, WALLET], needs: 1n })
    expect(await code(asked(w, 'monad'))).toBe('ok')
    await started(w, 'monad')
    later(w, WEEK + 60)
    await pass(w)
    for (let i = 0; i < 3; i++) (after(READY_AGAIN_MS), await goesFinal(w))
    expect([w.monad.n.owners, lineOf(w, 'monad'), await askedOf(w)]).toEqual([[K3, WALLET], 'done', 0])
  })

  test('its Safe has the owners of one by hand, and its nonce is unspent: the other one can still land, and is heard to its end', async () => {
    const { w } = await split('monad')
    const { now } = await twice(w, 'monad')
    w.monad.n.sends = 'lost'
    w.monad.mine({ owners: TWO.owners, needs: 1n })
    await goesFinal(w)
    after(READY_AGAIN_MS)
    await goesFinal(w)
    w.monad.n.sends = 'mined'
    const ends = () => w.baseOp.acc.recoveryAttempt!.alone!.map((s) => s.at)
    // The account is not whole while the other one is on its way there.
    expect([ends(), progress(w).state]).toEqual([[undefined, undefined], 'split'])
    lands(w.monad, now)
    await goesFinal(w)
    expect(lineOf(w, 'monad')).toBe('waiting')
    later(w, WEEK + 60)
    await pass(w)
    for (let i = 0; i < 3; i++) (after(READY_AGAIN_MS), await goesFinal(w))
    expect([ends(), lineOf(w, 'monad'), w.monad.n.needs, await askedOf(w)]).toEqual([['gone', 'recovered'], 'done', 2n, 0])
  })

  test('the first of two waits there and is on hold, and the last one is over by what Base read: its operator said it of the last one, and that is told', async () => {
    const { w } = await split('monad')
    const { old } = await twice(w, 'monad')
    lands(w.monad, old)
    later(w, WEEK + 60)
    for (let i = 0; i < 3; i++) (after(READY_AGAIN_MS), await goesFinal(w))
    const says = w.baseOp.acc.recoveryAttempt!.alone!.map((s) => [s.at, s.stands?.state, s.stands?.held])
    expect([says, await code(asked(w, 'monad'))]).toEqual([[[undefined, undefined, undefined], ['gone', 'waiting', 'home-changed']], '409 RECOVERY_PENDING'])
  })

  test('its Safe has the owners by hand and a request for others used its nonce: that is told once, and it is not over', async () => {
    for (const at of ['eth', 'monad'] as const) {
      const { w } = await split(at)
      w[at].n.sends = 'lost'
      await started(w, at)
      w[at].mine({ owners: TWO.owners, needs: 1n, nonce: w[at].n.nonce + 1n, request: { newOwners: [WALLET], executeAfter: w[at].n.now + BigInt(WEEK) } })
      const told = async () => (await pass(w)).filter((l) => l.includes(`a recovery for other owners (${shortAddress(WALLET)}) waits until`)).length
      expect([at, await told(), await told(), recOf(w, at).state, progress(w).state]).toEqual([at, 1, 0, 'sending', 'split'])
    }
  })

  test('its Safe has the owners by hand while its own request waits there: that one is followed to its end, and the account is not whole before', async () => {
    for (const at of ['eth', 'monad'] as const)
      for (const end of ['finalized', 'finalized over others', 'cancelled'] as const) {
        const { w } = await split(at)
        await started(w, at)
        await pass(w)
        w[at].mine({ owners: TWO.owners, needs: 1n })
        for (let i = 0; i < 3; i++) (after(READY_AGAIN_MS), await goesFinal(w))
        expect([at, end, lineOf(w, at), progress(w).state, w[at].n.request !== null]).toEqual([at, end, 'waiting', 'split', true])
        restart(w, 'eth')
        // An owner takes them off again, and the request that waits gives them back.
        if (end === 'finalized over others') w[at].mine({ owners: [SIGNER_WAS] })
        if (end === 'cancelled') w[at].cancel()
        else later(w, WEEK + 60)
        for (let i = 0; i < 3; i++) (after(READY_AGAIN_MS), await goesFinal(w))
        expect([at, end, lineOf(w, at), progress(w).state, w[at].n.owners, w[at].n.request]).toEqual([at, end, 'done', 'bound', TWO.owners, null])
      }
  })

  test('the one request for its Safe was sent and lost, and that Safe gets those owners by hand: the account is not whole while that one can land', async () => {
    for (const end of ['lands', 'closed'] as const) {
      const { w } = await split('monad')
      w.monad.n.sends = 'lost'
      await started(w, 'monad')
      const sent = w.monad.n.txs.at(-1)!
      w.monad.mine({ owners: TWO.owners, needs: 1n })
      for (let i = 0; i < 3; i++) (after(READY_AGAIN_MS), await goesFinal(w))
      const says = () => [end, lineOf(w, 'monad'), progress(w).state, w.baseOp.acc.recoveryAttempt!.alone![0]!.at]
      expect(says()).toEqual([end, 'sending', 'split', undefined])
      if (end === 'lands') {
        w.monad.mine({ owners: [SIGNER_WAS] })
        lands(w.monad, sent)
        for (let i = 0; i < 3; i++) (after(READY_AGAIN_MS), await goesFinal(w))
        expect(says()).toEqual([end, 'waiting', 'split', undefined])
        w.monad.n.sends = 'mined'
        later(w, WEEK + 60)
      } else {
        const hash = `0x${'c1'.repeat(32)}` as Hex
        attemptsOf(w.monadOp.op).closedBy(w.monadOp.acc, recOf(w, 'monad'), hash)
        w.monad.cancel(hash, w.monad.n.nonce + 1n)
      }
      for (let i = 0; i < 3; i++) (after(READY_AGAIN_MS), await goesFinal(w))
      expect([says(), w.monad.n.owners]).toEqual([[end, 'done', 'bound', 'recovered'], TWO.owners])
    }
  })

  test('it is finalized, and an owner cancels one of somebody else there before that is final: the no is to that one, and the account is whole', async () => {
    for (const at of ['eth', 'monad'] as const) {
      const { w } = await split(at)
      await started(w, at)
      later(w, WEEK + 60)
      await pass(w)
      expect([at, recOf(w, at).state, recOf(w, at).over]).toEqual([at, 'done', undefined])
      w[at].mine({ nonce: w[at].n.nonce + 1n, request: { newOwners: [WALLET], executeAfter: w[at].n.now + BigInt(WEEK) } })
      await pass(w)
      const [op, hash] = [at === 'eth' ? w.baseOp : w.monadOp, `0x${'c1'.repeat(32)}` as Hex]
      attemptsOf(op.op).closedBy(op.acc, recOf(w, at), hash)
      w[at].cancel(hash)
      // The no can be to the one that was finalized too, until a block that is final has it: a reorg would put it there again.
      expect([at, recOf(w, at).state, recOf(w, at).overBy]).toEqual([at, 'done', 'owner'])
      await pass(w)
      expect([at, lineOf(w, at), progress(w).state]).toEqual([at, 'done', 'split'])
      for (let i = 0; i < 3; i++) (after(READY_AGAIN_MS), await goesFinal(w))
      expect([at, lineOf(w, at), progress(w).state, w[at].n.owners]).toEqual([at, 'done', 'bound', TWO.owners])
      // And the file can recover it again when its home changes.
      w.base.mine({ owners: [K3], needs: 1n })
      w.base.settle()
      expect([at, lineOf(w, at), await code(asked(w, at))]).toEqual([at, 'done', 'ok'])
    }
  })

  test('its operator let go of one that left: it is asked for it less and less often, every few minutes in the end, and each minute again once it waits there', async () => {
    const { w } = await split('monad')
    w.monad.n.sends = 'lost'
    await started(w, 'monad')
    const sent = w.monad.n.txs.at(-1)!
    bothSign(w)
    await pass(w)
    await pass(w)
    const minutes = async (n: number) => {
      const at: number[] = []
      for (let i = 1; i <= n; i++) {
        after(KEPT_RETRY_MS)
        if ((await askedOf(w)) > 0) at.push(i)
      }
      return at
    }
    expect([lineOf(w, 'monad'), await minutes(60)]).toEqual(['open', [1, 2, 5, 12, 26, 40, 54]])
    lands(w.monad, sent)
    await pass(w, ['monad'])
    after(HOME_AGAIN_MOST_MS)
    await pass(w, ['base'])
    expect([lineOf(w, 'monad'), await minutes(3)]).toEqual(['waiting', [1, 2, 3]])
    // A reorg takes it, and it is on its way again: as at first.
    goes(w.monad)
    await pass(w, ['monad'])
    await pass(w, ['base'])
    expect([lineOf(w, 'monad'), await minutes(12)]).toEqual(['open', [1, 2, 5, 12]])
  })

  test('an owner goes to stop one that is asked for seldom by then: its operator is asked at the next pass, and as often as at first', async () => {
    const { w } = await split('monad')
    w.monad.n.sends = 'lost'
    await started(w, 'monad')
    bothSign(w)
    for (let i = 0; i < 90; i++) (after(KEPT_RETRY_MS), await pass(w))
    const next = async () => {
      const asked: number[] = []
      for (let i = 0; i < 4; i++) (after(KEPT_RETRY_MS), asked.push(await askedOf(w)))
      return asked
    }
    expect([lineOf(w, 'monad'), await next()]).toEqual(['open', [0, 0, 0, 0]])
    await quietly(() => w.baseOp.op.prepareCloseRecovery(ctx, { chainId: 143, safe: REMOTE }).catch(() => {}))
    expect(await next()).toEqual([1, 1, 1, 0])
  })

  test('its operator was told that the account is split, and nothing was heard from it since: that it may still send the one of the attempt holds nothing', async () => {
    const { w } = await split('monad')
    w.base.n.bare = w.monad.n.bare = []
    homeHas(w, { owners: [K3], needs: 1n })
    w.monad.n.sends = 'lost'
    await started(w, 'monad')
    w.monad.mine({ owners: [K3], needs: 1n })
    // As it was when the account ended with no answer: the last that it had said is that it sends it, and that one has the nonce of the one alone.
    const { peers, alone } = w.baseOp.acc.recoveryAttempt!
    const [peer] = peers
    delete peer!.at
    Object.assign(peer!, { recoveryNonce: alone![0]!.recoveryNonce, stands: { ...alone![0]!.stands!, state: 'sending' } })
    alone![0]!.stands = { ...alone![0]!.stands!, state: 'open' }
    w.line.down = true
    w.monad.settle()
    delete peer!.told
    for (let i = 0; i < 2; i++) (after(READY_AGAIN_MS), await pass(w, ['base']))
    expect(progress(w).state).toBe('split')
    peer!.told = true
    for (let i = 0; i < 2; i++) (after(READY_AGAIN_MS), await pass(w, ['base']))
    expect(progress(w).state).toBe('bound')
  })

  for (const at of ['eth', 'monad'] as const)
    test(`a request on ${at} is over, and a later one of somebody else waits there: its record goes with its own end, and does not wait for that one`, async () => {
      for (const end of ['cancelled', 'finalized'] as const) {
        const { w } = await split(at)
        const net = w[at]
        // Its events are read from the time when it was asked for: the clock went ahead of that chain.
        net.n.now += 3600n
        await started(w, at)
        expect(lineOf(w, at)).toBe('waiting')
        if (end === 'cancelled') net.cancel()
        else net.finalize()
        net.mine({ nonce: net.n.nonce + 1n, request: { newOwners: [WALLET], executeAfter: net.n.now + BigInt(WEEK) } })
        net.settle()
        // Its operator says how it ended before the one of the home reads that it is over.
        for (let i = 0; i < 2; i++) await pass(w, ['monad'])
        for (let i = 0; i < 3; i++) (after(READY_AGAIN_MS), await goesFinal(w))
        expect([at, end, lineOf(w, at), locks(w), net.n.request!.newOwners]).toEqual([at, end, end === 'cancelled' ? 'cancelled' : 'done', [false, false, false], [WALLET]])
        // The file cannot ask for it meanwhile.
        expect([end, await code(asked(w, at))]).toEqual([end, '409 RECOVERY_PENDING'])
      }
    })

  test('it had other owners when each one of its nonce was signed: back to those of the first one, it was cancelled, and not taken by somebody', async () => {
    const { w } = await split('monad')
    w.monad.n.now += 3n * 3600n
    w.monad.n.sends = 'lost'
    await started(w, 'monad')
    w.monad.mine({ owners: [K2] })
    w.monad.settle()
    homeHas(w, { owners: [K3], needs: 1n })
    await pass(w)
    await pass(w)
    await started(w, 'monad')
    const now = w.monad.n.txs.at(-1)!
    expect(recOf(w, 'monad').ownersBefore).toEqual([K2])
    lands(w.monad, now)
    w.monad.mine({ owners: [SIGNER_WAS] })
    w.monad.cancel()
    const said = await pass(w, ['monad'])
    w.monad.settle()
    said.push(...(await pass(w, ['monad'])))
    for (let i = 0; i < 3; i++) (after(READY_AGAIN_MS), said.push(...(await goesFinal(w))))
    expect([lineOf(w, 'monad'), locks(w), lines(said, 'held by others')]).toEqual(['cancelled', [false, false, false], 0])
  })

  for (const way of ['the first one, once its owners are others again', 'the second one'])
    for (const end of ['cancelled', 'finalized'] as const)
      test(`its Safe has the owners of the first one by hand, the second is on its way, and then ${way}, lands: nothing of the hand stays, after a restart too, and it is heard until that one is ${end}`, async () => {
        const { w } = await split('monad')
        const { old, now } = await twice(w, 'monad')
        const first = way !== 'the second one'
        w.monad.n.sends = 'lost'
        w.monad.mine({ owners: TWO.owners, needs: 1n })
        for (let i = 0; i < 3; i++) (after(READY_AGAIN_MS), await goesFinal(w))
        const says = () => [w.baseOp.acc.recoveryAttempt!.alone!.map((s) => s.at), lineOf(w, 'monad'), progress(w).state]
        expect(says()).toEqual([[undefined, undefined], 'sending', 'split'])
        restart(w, 'eth')
        if (first) w.monad.mine({ owners: [K3], needs: 1n })
        lands(w.monad, first ? old : now)
        for (let i = 0; i < 3; i++) (after(READY_AGAIN_MS), await goesFinal(w))
        expect([says(), (await askedOf(w)) > 0]).toEqual([[first ? [undefined, 'gone'] : [undefined, undefined], 'waiting', 'split'], true])
        w.monad.n.now += BigInt(WEEK + 60)
        if (end === 'cancelled') w.monad.cancel()
        else w.monad.finalize()
        for (let i = 0; i < 4; i++) (after(READY_AGAIN_MS), await goesFinal(w))
        // Cancelled over the owners that it had before: it stayed behind. So it did over the ones by hand: the home has others since.
        const want = [
          { ends: ['gone', 'gone'], line: 'left-behind', state: 'split' },
          { ends: ['gone', 'gone'], line: 'cancelled', state: 'split' },
          { ends: ['recovered', 'gone'], line: 'done', state: 'bound' },
          { ends: ['gone', 'recovered'], line: 'done', state: 'bound' },
        ][(end === 'cancelled' ? 0 : 2) + (first ? 0 : 1)]!
        const [ends, line, state] = says() as [string[], string, string]
        expect([{ ends, line, state }, await askedOf(w)]).toEqual([want, 0])
        if (end === 'cancelled') expect(await asked(w, 'monad').then((a) => [a.target.recoveryNonce, a.threshold], (e) => e.code)).toEqual([w.monad.n.nonce.toString(), 2])
      })

  test('its Safe has the owners of the first one by hand, and the second lands after the third was signed: it is said to wait, and not as done by the first', async () => {
    const { w } = await split('monad')
    const { now } = await twice(w, 'monad')
    const second = recOf(w, 'monad').challenge
    w.monad.n.sends = 'lost'
    w.base.n.bare = w.monad.n.bare = [WALLET]
    homeHas(w, { needs: 1n, owners: [K3, WALLET] })
    await pass(w)
    await pass(w)
    await started(w, 'monad')
    attemptsOf(w.monadOp.op).stopped(w.monadOp.acc, { ...targetOf('monad'), module: RECOVERY_MODULE }, 'an owner stopped it')
    w.monad.mine({ owners: TWO.owners, needs: 1n })
    w.monad.settle()
    lands(w.monad, now)
    // The final block is from before it landed, and it is the one that is not read.
    const attempts = attemptsOf(w.baseOp.op) as unknown as { standsOn(acc: AccountState, t: { id?: string }, to: unknown): Promise<unknown> }
    const real = attempts.standsOn.bind(attempts)
    const reads = spyOn(attempts, 'standsOn').mockImplementation(async (acc, t, to) => (t.id === second ? null : real(acc, t, to)))
    after(READY_AGAIN_MS)
    await pass(w, ['base'])
    reads.mockRestore()
    const says = () => [w.baseOp.acc.recoveryAttempt!.alone!.map((s) => s.at), lineOf(w, 'monad'), progress(w).state]
    for (let i = 0; i < 3; i++) (after(READY_AGAIN_MS), await goesFinal(w))
    expect(says()).toEqual([[undefined, undefined, 'gone'], 'waiting', 'split'])
    w.monad.cancel()
    for (let i = 0; i < 3; i++) (after(READY_AGAIN_MS), await goesFinal(w))
    expect(says()).toEqual([['gone', 'gone', 'gone'], 'cancelled', 'split'])
  })

  for (const end of ['cancelled', 'finalized'] as const)
    test(`its Safe has the owners of one by hand and the other one waits there: nothing is over until that one is ${end}`, async () => {
      const { w } = await split('monad')
      const { now } = await twice(w, 'monad')
      w.monad.mine({ owners: TWO.owners, needs: 1n })
      lands(w.monad, now)
      for (let i = 0; i < 3; i++) (after(READY_AGAIN_MS), await goesFinal(w))
      const ends = () => w.baseOp.acc.recoveryAttempt!.alone!.map((s) => s.at)
      expect([ends(), lineOf(w, 'monad'), progress(w).state, (await askedOf(w)) > 0]).toEqual([[undefined, undefined], 'waiting', 'split', true])
      // Whatever its operator says, or does not: what its chain shows is not that it is over.
      w.line.down = true
      after(READY_AGAIN_MS)
      await goesFinal(w)
      expect([ends(), progress(w).state, await code(asked(w, 'monad'))]).toEqual([[undefined, undefined], 'split', '409 RECOVERY_NOT_BEHIND'])
      w.line.down = false
      if (end === 'cancelled') w.monad.cancel()
      else (later(w, WEEK + 60), await pass(w))
      for (let i = 0; i < 4; i++) (after(READY_AGAIN_MS), await goesFinal(w))
      expect([ends(), lineOf(w, 'monad'), w.monad.n.needs, progress(w).state, await askedOf(w)]).toEqual(end === 'cancelled' ? [['gone', 'gone'], 'cancelled', 1n, 'split', 0] : [['gone', 'recovered'], 'done', 2n, 'bound', 0])
    })

  for (const late of [false, true])
  test(`its Safe has the owners of one by hand, and the other one was not read then${late ? ' and lands since: the account is not whole while it waits, whatever its operator says' : ': the account is whole once it is'}`, async () => {
    const { w } = await split('monad')
    const { now } = await twice(w, 'monad')
    // Both are over by the home, so that nothing more is heard of them.
    homeHas(w, { owners: [K3, other.address as Address] })
    await goesFinal(w)
    await pass(w)
    w.monad.mine({ owners: TWO.owners, needs: 1n })
    w.monad.settle()
    const attempts = attemptsOf(w.baseOp.op) as unknown as { standsOn(acc: AccountState, t: { id?: string }, to: unknown): Promise<unknown> }
    const [real, last] = [attempts.standsOn.bind(attempts), recOf(w, 'monad').challenge]
    const reads = spyOn(attempts, 'standsOn').mockImplementation(async (acc, t, to) => (t.id === last ? null : real(acc, t, to)))
    after(READY_AGAIN_MS)
    await pass(w, ['base'])
    await pass(w, ['base'])
    reads.mockRestore()
    const ends = () => w.baseOp.acc.recoveryAttempt!.alone!.map((s) => s.at)
    expect([ends(), progress(w).state]).toEqual([[undefined, undefined], 'split'])
    if (!late) {
      // It is read, and has not landed: nothing waits there.
      after(READY_AGAIN_MS)
      await pass(w, ['base'])
      expect([ends(), progress(w).state]).toEqual([[undefined, undefined], 'bound'])
      return
    }
    lands(w.monad, now)
    w.monad.settle()
    w.line.down = true
    for (let i = 0; i < 3; i++) (after(READY_AGAIN_MS), await pass(w, ['base']))
    expect([ends(), progress(w).state]).toEqual([[undefined, undefined], 'split'])
    w.monad.cancel()
    w.monad.settle()
    for (let i = 0; i < 3; i++) (after(READY_AGAIN_MS), await pass(w, ['base']))
    expect([ends(), progress(w).state]).toEqual([[undefined, 'gone'], 'split'])
    w.line.down = false
    for (let i = 0; i < 3; i++) (after(READY_AGAIN_MS), await goesFinal(w))
    expect([ends(), progress(w).state, lineOf(w, 'monad')]).toEqual([['gone', 'gone'], 'split', 'cancelled'])
  })

  test('the attempt is another one by the time its chain answered: nothing is written of it', async () => {
    const { w } = await split('eth')
    w.base.n.bare = w.monad.n.bare = [WALLET]
    homeHas(w, { owners: [K3, WALLET] })
    await started(w, 'monad')
    later(w, WEEK + 60)
    await pass(w)
    await pass(w)
    after(NOT_THERE_AGAIN_MS)
    w.monad.settle()
    const { acc, disk } = w.baseOp
    const attempts = attemptsOf(w.baseOp.op) as unknown as { standsOn(...a: unknown[]): Promise<unknown>; endsThere(acc: AccountState, a: unknown): Promise<void> }
    const real = attempts.standsOn.bind(attempts)
    const was = acc.recoveryAttempt!
    const saves = disk.saves
    const reads = spyOn(attempts, 'standsOn').mockImplementation(async (...a) => {
      const said = await real(...a)
      acc.recoveryAttempt = JSON.parse(JSON.stringify(was))
      return said
    })
    await attempts.endsThere(acc, was)
    const read = reads.mock.calls.length
    reads.mockRestore()
    expect([read, disk.saves - saves, acc.recoveryAttempt!.alone!.at(-1)!.at]).toEqual([1, 0, undefined])
  })

  test('its operator says that it is done and its chain is not read: asked again later each time, in a few minutes once it answers, and what it says in the end is on disk', async () => {
    const { w } = await split('eth')
    w.base.n.bare = w.monad.n.bare = [WALLET]
    homeHas(w, { owners: [K3, WALLET] })
    await started(w, 'monad')
    later(w, WEEK + 60)
    await pass(w)
    await pass(w)
    const { acc, disk } = w.baseOp
    const attempts = attemptsOf(w.baseOp.op) as unknown as { standsOn(...a: unknown[]): Promise<unknown>; endsThere(acc: AccountState, a: unknown): Promise<void>; notBefore: Map<string, number> }
    const id = `${acc.recoveryAttempt!.id} 143`
    const reads = spyOn(attempts, 'standsOn')
    const next = async (said: object | null) => {
      after(READY_AGAIN_MS)
      reads.mockImplementation(async () => said)
      const saves = disk.saves
      await attempts.endsThere(acc, acc.recoveryAttempt)
      return [Math.round((attempts.notBefore.get(id)! - Date.now()) / 60_000), disk.saves - saves]
    }
    const out = [await next(null), await next(null), await next(null), await next({ at: 'due' }), await next(null), await next({ at: 'recovered' })]
    reads.mockRestore()
    expect(out).toEqual([[1, 0], [2, 0], [4, 0], [NOT_THERE_AGAIN_MS / 60_000, 0], [1, 0], [0, 1]])
  })

  test('of an account that is whole already: its end is read once more there, and then nobody is asked', async () => {
    const { w } = await split('eth')
    await started(w, 'eth')
    later(w, WEEK + 60)
    await pass(w)
    for (let i = 0; i < 2; i++) (after(READY_AGAIN_MS), await goesFinal(w))
    expect(progress(w).state).toBe('bound')
    w.base.n.bare = w.monad.n.bare = [WALLET]
    homeHas(w, { owners: [K3, WALLET] })
    await started(w, 'monad')
    later(w, WEEK + 60)
    w.monad.n.final = w.monad.n.head
    await pass(w)
    await pass(w)
    expect([w.monad.n.owners, lineOf(w, 'monad')]).toEqual([[K3, WALLET], 'done'])
    // Not final yet: read again in some minutes, and asked of until then.
    const reads = () => readsIn(w.monad, () => pass(w, ['base']))
    after(NOT_THERE_AGAIN_MS)
    expect([await reads(), await reads(), await askedOf(w)]).toEqual([1, 0, 1])
    after(NOT_THERE_AGAIN_MS)
    await goesFinal(w)
    after(NOT_THERE_AGAIN_MS)
    await pass(w, ['base'])
    expect([w.baseOp.acc.recoveryAttempt!.alone!.at(-1)!.at, await askedOf(w), await reads(), lineOf(w, 'monad')]).toEqual(['recovered', 0, 0, 'done'])
  })

  test('one that is done on Monad is read there, and then nobody is asked, while the one on Ethereum still stays behind', async () => {
    const { w } = await split('eth')
    w.base.n.bare = w.monad.n.bare = [WALLET]
    homeHas(w, { owners: [K3, WALLET] })
    await started(w, 'monad')
    later(w, WEEK + 60)
    await pass(w)
    for (let i = 0; i < 3; i++) (after(READY_AGAIN_MS), await goesFinal(w))
    after(READY_AGAIN_MS)
    expect([progress(w).state, w.baseOp.acc.recoveryAttempt!.alone!.map((s) => s.at), await askedOf(w), await readsIn(w.monad, () => pass(w, ['base']))]).toEqual(['split', ['recovered'], 0, 0])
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

  test('while it waits on Monad the operator of the home reads it at most each hour, and what it could not read after longer each time', async () => {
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
    const every: boolean[] = []
    for (const wait of [0, KEPT_RETRY_MS - 1_000, 1_000, KEPT_RETRY_MS, KEPT_RETRY_MS]) {
      after(wait)
      every.push((await reads()) > 0)
    }
    expect(every).toEqual([true, false, true, false, true])
    for (let i = 0; i < 6; i++) (after(HOME_AGAIN_MOST_MS), expect([i, (await reads()) > 0]).toEqual([i, true]))
    // It is read, and that was the last time in a row.
    w.monad.n.down = false
    after(HOME_AGAIN_MOST_MS)
    expect(await reads()).toBe(1)
    w.monad.n.down = true
    after(READY_AGAIN_MS)
    expect((await reads()) > 0).toBe(true)
    after(KEPT_RETRY_MS)
    expect((await reads()) > 0).toBe(true)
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
    // Done there, and by no final block yet: it is asked again a minute later.
    expect([progress(w).state, lineOf(w, 'monad')]).toEqual(['split', 'done'])
    after(KEPT_RETRY_MS)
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
    const looked = spyOn(GuardianRecoveryRelay.prototype, 'standing')
    const many = (n: number) => asked(w, 'eth', { passkeys: Array.from({ length: n }, () => words(fresh)) }).then((a) => a.owners.length, (e) => e.code)
    expect([await many(10), looked.mock.calls.length]).toEqual([10, 1])
    // Refused before any chain is read.
    expect([await many(11), looked.mock.calls.length]).toEqual(['BAD_REQUEST', 1])
    looked.mockRestore()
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

  test('a Safe that the attempt recovered is asked for again, for the owners that the home has since: the account is not whole while that one waits, though it was recovered once', async () => {
    const { w } = await split('eth')
    await started(w, 'eth')
    await pass(w)
    later(w, WEEK / 2)
    await started(w, 'monad')
    await pass(w)
    await goesFinal(w)
    later(w, WEEK / 2 + 60)
    for (let i = 0; i < 3; i++) (after(READY_AGAIN_MS), await goesFinal(w))
    const says = () => [lineOf(w, 'eth'), lineOf(w, 'monad'), w.baseOp.acc.recoveryAttempt!.peers.find((p) => p.chainId === 143)!.at, progress(w).state]
    expect(says()).toEqual(['done', 'waiting', 'recovered', 'split'])
    later(w, WEEK / 2)
    for (let i = 0; i < 3; i++) (after(READY_AGAIN_MS), await goesFinal(w))
    expect(says()).toEqual(['done', 'done', 'recovered', 'bound'])
  })

  test('the same, and an owner closes it before it lands: it was recovered once, and nothing goes there any more', async () => {
    const { w } = await split('eth')
    await started(w, 'eth')
    w.monad.n.sends = 'lost'
    await started(w, 'monad')
    await pass(w)
    attemptsOf(w.monadOp.op).stopped(w.monadOp.acc, { ...targetOf('monad'), module: RECOVERY_MODULE }, 'an owner stopped it')
    later(w, WEEK + 60)
    for (let i = 0; i < 3; i++) (after(READY_AGAIN_MS), await goesFinal(w))
    const { peers, alone } = w.baseOp.acc.recoveryAttempt!
    expect([lineOf(w, 'eth'), peers.find((p) => p.chainId === 143)!.at, alone!.find((s) => s.chainId === 143)!.at, progress(w).state]).toEqual(['done', 'recovered', undefined, 'bound'])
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
    // A wallet that is a contract here alone, whatever the operator of the home asked of this chain.
    const wallets = { ...(said.body as unknown as AloneRecovery), owners: [WALLET] as Address[] }
    const bare = w.base.n.bare
    w.base.n.bare = [WALLET]
    expect(await refused({ ...(await signed(w, wallets)), keys: [] })).toBe('409 RECOVERY_TARGET_REFUSED')
    w.base.n.bare = bare
    // Nor one that is a contract on Base alone.
    w.monad.n.bare = [WALLET]
    expect(await refused({ ...(await signed(w, wallets)), keys: [] })).toBe('409 RECOVERY_TARGET_REFUSED')
    w.base.n.down = true
    expect(await refused({ ...(await signed(w, wallets)), keys: [] })).toBe('503 RECOVERY_READ_UNAVAILABLE')
    w.base.n.down = false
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
    // That some of them are there is no end by itself: what the module says of it is.
    expect(await ends({ owners: [K3, K2], needs: 2n })).toEqual(['unsaid', undefined])
    expect(await ends({ owners: [K2] })).toEqual(['unsaid', undefined])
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

  test('others held that Safe, and one that it was to have and had before is back after a cancel: for two providers it is cancelled', async () => {
    let asks: ReturnType<NonNullable<NonNullable<Opts>['witnesses']>> = 'none'
    const { w } = await split('eth', { witnesses: (net) => (net === 'eth' ? asks : 'none') })
    await started(w, 'eth')
    const kept = w.baseOp.acc.recoveryElsewhere![1]!.guardianRecovery!
    w.eth.mine({ owners: [K2] })
    w.eth.cancel()
    w.eth.settle()
    asks = ['one', 'two'].map((operator) => ({ operator, client: w.eth.provider(() => ({})) }))
    const relay = (w.baseOp.op as unknown as { recoveryRelayOf(c: number): { advance(r: typeof kept, may: boolean): Promise<{ kind: string; seen?: { kind: string } }> } }).recoveryRelayOf(1)
    const ends = async (ownersBefore: string[]) => {
      const { kind, seen } = await quietly(() => relay.advance({ ...kept, taken: true, finalBlock: 1, ownersBefore }, false))
      return seen?.kind ?? kind
    }
    expect([await ends([SIGNER_WAS, K2]), await ends([SIGNER_WAS])]).toEqual(['cancelled', 'unread'])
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

  test('that it is done by a final block is said as true and as nothing else, and stays between the operators', async () => {
    const line = { ...targetOf('monad'), state: 'done', executeAfter: '1', waitSeconds: WEEK }
    const says = (final: unknown) => new RemotePeer(143, 'http://127.0.0.1:1', SECRET, async () => Response.json({ ...line, final })).recoveryStands(monadCtx, 'this')
    for (const final of [true, false, 'true', 1, null]) expect([final, await says(final).catch(String)]).toEqual([final, { ...line, ...(final === true ? { final } : {}) }] as never)
    const { w } = await split('monad')
    await started(w, 'monad')
    Object.assign(w.baseOp.acc.recoveryAttempt!.alone![0]!, { stands: { ...line, final: true } })
    expect(targetIn(w, 'monad')).toEqual(line as never)
  })

  for (const at of ['eth', 'monad'] as const)
    for (const hand of ['the first one', 'the last one'] as const)
      test(`on ${at} its Safe has the owners of ${hand} by hand, and the other one of its nonce lands and an owner cancels it before anybody looks: it is cancelled, and none of them recovered it`, async () => {
        const { w } = await split(at)
        const { old, now, body } = await twice(w, at)
        w[at].mine({ owners: TWO.owners, needs: hand === 'the first one' ? 1n : 2n })
        lands(w[at], hand === 'the first one' ? now : old)
        w[at].cancel()
        const said = await pass(w)
        for (let i = 0; i < 3; i++) (after(READY_AGAIN_MS), said.push(...(await goesFinal(w))))
        const ended = (at === 'eth' ? w.baseOp.acc.recoveryElsewhere![1]! : w.monadOp.acc).guardianRecoveryEnded
        // Of the last one that was signed, as its record is.
        expect([at, hand, lineOf(w, at), progress(w).state, ended?.challenge === body.nonce, ended?.how, lines(said, 'landed first and is followed')]).toEqual([at, hand, 'cancelled', 'split', true, 'cancelled', 0])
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
    // A record from before there were two modules names none.
    expect([insteadOf(rec({ module: undefined }), now).length, insteadOf(rec(), rec({ module: undefined })).length, insteadOf(rec({ module: undefined }), rec({ module: LONG })).length]).toEqual([1, 1, 0])
  })

  test('one of them landed: the record is that one and nothing of the other, which is kept with the rest', () => {
    const sending = { tries: 4, tryAt: 'later', lostAt: 'then', doneAt: 'then' }
    const r = rec({ to: BOTH, keys, txHash: '0x02', closes: ['0x03'], nth: 2, state: 'waiting', executeAfter: '7', confirming: 'then', held: 'home-changed', ...sending, reported: 'reverted', reverts: { n: 3, last: '0x02' } })
    r.instead = insteadOf(rec({ to: TWO, keys, txHash: '0x01', over: 'before', overBy: 'home', nth: 1, instead: insteadOf(rec(), r) }), r)
    expect([hasLeft({ instead: r.instead }), hasLeft({ instead: r.instead.slice(1) }), carriers(r)]).toEqual([true, false, ['0x02', '0x03', '0x01']])
    const first = r.instead[1]!
    takesPlace(r, { of: r.instead[0]!, landed: { until: 9n, block: 5 } })
    expect(r).toEqual({ ...rec({ to: TWO, keys, txHash: '0x01', over: 'before', overBy: 'home', nth: 1, state: 'waiting', executeAfter: '9', onChain: true, landedIn: 5 }), instead: r.instead } as never)
    expect(r.instead!.map((x) => [x.to.threshold, x.txHash, x.closes, x.over, x.nth])).toEqual([[2, '0x02', ['0x03'], undefined, 2], [1, undefined, undefined, undefined, undefined]])
    expect(carriers(r)).toEqual(['0x01', '0x02', '0x03'])
    // It left the Safe with its owners already; and one that is not there says neither when nor that it was.
    Object.assign(r, sending, { reported: 'stale' })
    takesPlace(r, { of: first, landed: { until: null, block: 8 } })
    expect([r.to!.owners, r.state, r.executeAfter, r.onChain, r.over, r.landedIn]).toEqual([[K3], 'sending', '0', true, undefined, 8])
    expect([r.tries, r.tryAt, r.lostAt, r.doneAt, r.reported]).toEqual([undefined, undefined, undefined, undefined, undefined])
    takesPlace(r, { of: r.instead!.find((x) => x.nth === 2)!, landed: null })
    expect([r.to, r.state, r.executeAfter, r.onChain, r.nth, r.instead!.length, r.landedIn]).toEqual([BOTH, 'sending', '0', undefined, 2, 2, undefined])
    // How often its own transactions reverted is its own, and so is that ops was told: it is not sent again for that. What was said of the others is gone.
    expect([r.reverts, r.reported, r.instead!.map((x) => [x.reverts, x.reported])]).toEqual([{ n: 3, last: '0x02' }, 'reverted', [[undefined, undefined], [undefined, undefined]]])
    // Once it lands, that it reverted before says nothing of it.
    takesPlace(r, { of: r.instead![0]!, landed: { until: 9n, block: 9 } })
    takesPlace(r, { of: r.instead!.find((x) => x.nth === 2)!, landed: { until: 9n, block: 10 } })
    expect([r.nth, r.reverts?.n, r.reported]).toEqual([2, 3, undefined])
  })
})

describe('one of several requests for a nonce lands: each has its own end (RC-37)', () => {
  const FEWER = 'not there any more, and the last one signed goes on'
  for (const at of ['eth', 'monad'] as const) {
    for (const [what, home, to] of [['one owner less', { owners: [K3] }, [[K3], 1n]], ['two that sign', { needs: 2n }, [TWO.owners, 2n]]] as const)
      for (const again of [false, true])
        test(`on ${at} a reorg takes back the first one, and the home has ${what}: the last one signed is what leaves and what is finalized${again ? ', by another process too' : ''}`, async () => {
          const { w } = await split(at)
          const { old, body } = await twice(w, at, home as Parameters<Net['mine']>[0])
          lands(w[at], old)
          await pass(w)
          expect([recOf(w, at).to, recOf(w, at).overBy]).toEqual([TWO, 'home'])
          if (again) restart(w, at)
          goes(w[at])
          const since = w[at].n.txs.length
          expect([lines(await pass(w), FEWER), lines(await pass(w), FEWER), recOf(w, at).over, recOf(w, at).challenge]).toEqual([1, 0, undefined, body.nonce])
          if (again) restart(w, at)
          after(KEPT_RETRY_MS)
          await pass(w)
          await pass(w)
          expect([leftSince(w[at], since), lineOf(w, at), targetIn(w, at)!.held]).toEqual([[to], 'waiting', undefined] as never)
          later(w, WEEK + 60)
          await pass(w)
          await goesFinal(w)
          after(READY_AGAIN_MS)
          await goesFinal(w)
          expect([[w[at].n.owners, w[at].n.needs], lineOf(w, at), progress(w).state, locks(w)]).toEqual([to, 'done', 'bound', [false, false, false]] as never)
        })

    test(`on ${at} the first one lands long after the last try, and the next try comes before anybody reads what waits: nothing is sent for it, nor it when it is gone`, async () => {
      const { w } = await split(at)
      const { old } = await twice(w, at)
      const since = w[at].n.txs.length
      const relay = (w[`${at === 'eth' ? 'base' : 'monad'}Op`].op as unknown as { recoveryRelayOf(c: number): GuardianRecoveryRelay }).recoveryRelayOf(targetOf(at).chainId)
      const tries = spyOn(relay, 'sendKept')
      after(KEPT_RETRY_MOST_MS)
      lands(w[at], old)
      await pass(w)
      expect([tries.mock.calls.length, leftSince(w[at], since), recOf(w, at).to!.threshold, recOf(w, at).state]).toEqual([1, [], 1, 'waiting'])
      after(KEPT_RETRY_MOST_MS)
      await pass(w)
      goes(w[at])
      after(KEPT_RETRY_MOST_MS)
      await pass(w)
      await pass(w)
      await pass(w)
      expect([leftSince(w[at], since), recOf(w, at).to!.threshold, lineOf(w, at)]).toEqual([[[TWO.owners, 2n]], 2, 'waiting'])
    })

    test(`on ${at} its home changed before it landed: held and said from then on, each day, and finalized once the home is again as it was signed for`, async () => {
      const { w } = await split(at)
      w[at].n.sends = 'lost'
      await started(w, at)
      const old = w[at].n.txs.at(-1)!
      bothSign(w)
      await pass(w)
      expect([!!recOf(w, at).over, recOf(w, at).overBy]).toEqual([true, 'home'])
      w[at].n.sends = 'mined'
      lands(w[at], old)
      const NOT = 'alone is not finalized: 2 owners sign on its home now'
      const said = [...(await pass(w)), ...(await pass(w))]
      expect([lines(said, NOT), lineOf(w, at), targetIn(w, at)!.held]).toEqual([1, 'waiting', 'home-changed'])
      later(w, LOST_AGAIN_MS / 1000)
      expect([lines(await pass(w), NOT), lines(await pass(w), NOT)]).toEqual([1, 0])
      later(w, WEEK)
      expect([lines(await pass(w), NOT), w[at].n.owners, targetIn(w, at)!.held]).toEqual([1, [SIGNER_WAS], 'home-changed'])
      homeHas(w, { needs: 1n })
      await pass(w)
      await goesFinal(w)
      after(READY_AGAIN_MS)
      await goesFinal(w)
      expect([w[at].n.owners, lineOf(w, at), progress(w).state]).toEqual([TWO.owners, 'done', 'bound'])
    })

    test(`on ${at} an owner closed the first one, or the last one, and the first lands: never finalized by Mamoru, said each day, and an owner can cancel it`, async () => {
      for (const which of ['first', 'home first', 'last'] as const) {
        const { w } = await split(at)
        const on = { chainId: targetOf(at).chainId }
        const close = async () => {
          w[at].n.sends = 'lost'
          w[at].n.signedFor = w[at].n.nonce
          await by(on, 'Close', w).catch(() => {})
        }
        w[at].n.sends = 'lost'
        await started(w, at)
        const old = w[at].n.txs.at(-1)!
        // It can be over by its home before.
        if (which === 'home first') (bothSign(w), await pass(w))
        if (which !== 'last') await close()
        expect([which, recOf(w, at).overBy]).toEqual([which, which === 'last' ? undefined : 'owner'])
        bothSign(w)
        await pass(w)
        await pass(w)
        await started(w, at)
        if (which === 'last') await close()
        expect([which, recOf(w, at).to!.threshold, recOf(w, at).overBy, recOf(w, at).instead!.map((x) => x.overBy)]).toEqual([which, 2, which === 'last' ? 'owner' : undefined, ['owner']])
        w[at].n.sends = 'mined'
        lands(w[at], old)
        // The home is as the first one was signed for: that is not what keeps it.
        homeHas(w, { needs: 1n })
        const NOT = 'alone waits and is not finalized: an owner closed it'
        const said = [...(await pass(w)), ...(await pass(w)), ...(await pass(w))]
        expect([which, recOf(w, at).to!.threshold, lines(said, NOT), lineOf(w, at), targetIn(w, at)!.held]).toEqual([which, 1, 1, 'waiting', 'closed'])
        later(w, WEEK + 60)
        expect([which, lines(await pass(w), NOT), lines(await pass(w), NOT), w[at].n.owners, targetIn(w, at)!.held]).toEqual([which, 1, 0, [SIGNER_WAS], 'closed'])
        await taken(by(on, 'Cancel', w))
        await pass(w)
        await pass(w, ['base'])
        expect([which, targetIn(w, at)]).toMatchObject([which, { state: 'waiting', confirming: true }])
        expect([which, 'held' in targetIn(w, at)!]).toEqual([which, false])
        await goesFinal(w)
        await goesFinal(w)
        expect([which, w[at].n.request, lineOf(w, at), locks(w)]).toEqual([which, null, 'cancelled', [false, false, false]])
      }
    })

    for (const how of ['Cancel', 'Close'] as const)
      test(`on ${at} an owner closed the first one, the file signed another, and the first lands: ${how === 'Cancel' ? 'its cancel' : 'the close that an owner signs once a reorg took it'} is of the other too, which is never sent`, async () => {
        for (const home of [false, true]) {
          const { w } = await split(at)
          const on = { chainId: targetOf(at).chainId }
          w[at].n.sends = 'lost'
          await started(w, at)
          const [old, nonce] = [w[at].n.txs.at(-1)!, w[at].n.nonce]
          w[at].n.signedFor = nonce
          await by(on, 'Close', w).catch(() => {})
          const { over } = recOf(w, at)
          bothSign(w)
          // The home's operator hears of it.
          await pass(w)
          await pass(w)
          const { body } = await started(w, at)
          // It is over itself by now, or not, when the first one lands.
          if (home) (homeHas(w, { needs: 3n }), after(KEPT_RETRY_MOST_MS), await pass(w))
          w[at].n.sends = 'mined'
          const had = { nonce, request: null, owners: w[at].n.owners, needs: w[at].n.needs }
          lands(w[at], old)
          // Only one that does not wait there can be closed: somebody finalized it, and that is gone too.
          if (how === 'Close') w[at].finalize()
          await pass(w)
          const ends = () => [recOf(w, at).to!.threshold, recOf(w, at).overBy, recOf(w, at).instead!.map((x) => [x.to.threshold, x.overBy])]
          expect([home, over !== undefined, ends()]).toEqual([home, true, [1, 'owner', [[2, home ? 'home' : undefined]]]])
          if (how === 'Close') (w[at].mine(had), (w[at].n.sends = 'lost'))
          expect([home, await by(on, how, w).then(() => 'mined', (e) => (String(e).includes('is not confirmed yet') ? 'lost' : String(e)))]).toEqual([home, how === 'Close' ? 'lost' : 'mined'])
          w[at].n.sends = 'mined'
          // What was over keeps when it was.
          expect([home, ends(), recOf(w, at).over]).toEqual([home, [1, 'owner', [[2, 'owner']]], over])
          w[at].mine(had)
          homeHas(w, { needs: 2n })
          const since = w[at].n.txs.length
          for (let i = 0; i < 4; i++) (after(KEPT_RETRY_MOST_MS), await pass(w))
          expect([home, leftSince(w[at], since), recOf(w, at).challenge, recOf(w, at).overBy, lineOf(w, at)]).toEqual([home, [], body.nonce, 'owner', 'open'])
        }
      })

    for (const done of [false, true])
      test(`on ${at} an owner cancels the first one ${done ? 'when a reorg took what finalized it, which nobody saw yet' : 'outside Mamoru'}, and a reorg takes both before that is final: nothing is sent after that no`, async () => {
        const { w } = await split(at)
        const { old, body } = await twice(w, at)
        const under = w[at].n.head
        lands(w[at], old)
        await pass(w)
        await pass(w)
        if (done) {
          const over = w[at].n.head
          w[at].finalize()
          await pass(w)
          await pass(w)
          expect(recOf(w, at).state).toBe('done')
          w[at].reorg(over)
          expect(await by(targetOf(at), 'Cancel', w).then(() => 'ok', String)).toBe('ok')
        } else {
          w[at].cancel()
          const store = ((at === 'eth' ? w.baseOp : w.monadOp).op as unknown as { store: { save(): void } }).store
          const written: unknown[] = []
          const saves = spyOn(store, 'save').mockImplementation(() => void written.push([recOf(w, at).seen?.kind, recOf(w, at).overBy]))
          expect(await pass(w)).toEqual([])
          saves.mockRestore()
          expect([written[0], recOf(w, at).seen!.kind]).toEqual([['cancelled', 'owner'], 'cancelled'])
        }
        // In the write of what the block shows, before it is final, and of the other one too.
        const { over, overBy, instead } = recOf(w, at)
        expect([overBy, instead!.map((x) => [x.to.threshold, x.overBy, x.over])]).toEqual(['owner', [[2, 'owner', over]]])
        w[at].reorg(under)
        const since = w[at].n.txs.length
        w[at].settle()
        for (let i = 0; i < 4; i++) (after(KEPT_RETRY_MOST_MS), await pass(w))
        expect([leftSince(w[at], since), recOf(w, at).to!.threshold, recOf(w, at).overBy, lineOf(w, at), recOf(w, at).challenge]).toEqual([[], 2, 'owner', 'open', body.nonce])
      })

    test(`on ${at} a reorg takes what finalized it: that is nobody's no, and it is finalized again`, async () => {
      const { w } = await split(at)
      await started(w, at)
      later(w, WEEK + 60)
      const under = w[at].n.head
      const since = w[at].n.txs.length
      await pass(w)
      expect([recOf(w, at).state, recOf(w, at).over, w[at].n.txs.length - since]).toEqual(['done', undefined, 1])
      w[at].reorg(under)
      w[at].settle()
      for (let i = 0; i < 4; i++) (after(KEPT_RETRY_MOST_MS), await pass(w))
      expect([w[at].n.owners, w[at].n.txs.length - since]).toEqual([TWO.owners, 2])
    })

    test(`on ${at} a node that is behind the block of the landing says nothing of a reorg: the last one signed is not sent for it`, async () => {
      const { w } = await split(at)
      const { old } = await twice(w, at)
      const under = w[at].n.head
      lands(w[at], old)
      w[at].mine({})
      await pass(w)
      expect([recOf(w, at).to!.threshold, recOf(w, at).landedIn]).toEqual([1, Number(under) + 2])
      const since = w[at].n.txs.length
      const [head, late] = [w[at].n.head, w[at].hold()]
      // It answers for the block before the one that was seen.
      w[at].reorg(under)
      w[at].n.head = head - 1n
      after(KEPT_RETRY_MOST_MS)
      const said = await pass(w)
      expect([lines(said, FEWER), recOf(w, at).to!.threshold, leftSince(w[at], since)]).toEqual([0, 1, []])
      late()
      await pass(w)
      expect([recOf(w, at).state, recOf(w, at).lostAt]).toEqual(['waiting', undefined])
      // The same from that block on is a reorg.
      w[at].reorg(under)
      expect([w[at].n.head > head, lines(await pass(w), FEWER), recOf(w, at).to!.threshold, recOf(w, at).landedIn]).toEqual([true, 1, 2, undefined])
    })

    test(`on ${at} one that is first seen there after its wait is said to wait, held or not, before it is finalized`, async () => {
      for (const as of [true, false]) {
        const { w } = await split(at)
        w[at].n.sends = 'lost'
        await started(w, at)
        w[at].n.sends = 'mined'
        lands(w[at], w[at].n.txs.at(-1)!)
        const until = String(w[at].n.request!.executeAfter)
        later(w, WEEK + 60)
        if (!as) homeHas(w, { needs: 2n })
        const since = w[at].n.txs.length
        await pass(w)
        expect([as, recOf(w, at).state, recOf(w, at).executeAfter, targetIn(w, at)!.held, w[at].n.txs.length - since]).toEqual([as, 'waiting', until, at === 'eth' && !as ? 'home-changed' : undefined, 0])
        await pass(w)
        expect([as, w[at].n.txs.length - since, targetIn(w, at)!.held]).toEqual([as, as ? 1 : 0, as ? undefined : 'home-changed'])
        // One of an attempt, which waits for the others, goes on as it did.
        const { op } = at === 'eth' ? w.baseOp : w.monadOp
        const relay = (op as unknown as { recoveryRelayOf(c: number): GuardianRecoveryRelay }).recoveryRelayOf(targetOf(at).chainId)
        const { to, seen: _seen, finalize: _finalize, ...rec } = recOf(w, at)
        w[at].mine({ owners: [SIGNER_WAS], request: { newOwners: [K3], newThreshold: 1n, executeAfter: w[at].n.now - 1n } })
        const asOf = async (more: Partial<RecoveryRecord>) => (await relay.advance({ ...rec, state: 'sending', ...more }, false)).kind
        expect([to!.owners[0], await asOf({}), await asOf({ to: { owners: [K3], threshold: 1 } })]).toEqual([K3, 'due', 'wait'])
      }
    })

    // The first one is over, the second is not; the first lands late, and a reorg takes it before anybody looks again.
    const oneBack = async () => {
      const { w } = await split(at)
      const { old, now, body } = await twice(w, at)
      const had = { nonce: w[at].n.nonce, request: null, owners: w[at].n.owners, needs: w[at].n.needs }
      lands(w[at], old)
      await pass(w)
      w[at].mine(had)
      expect([recOf(w, at).to!.threshold, !!recOf(w, at).over, recOf(w, at).instead!.map((x) => [x.to.threshold, x.over])]).toEqual([1, true, [[2, undefined]]])
      return { w, old, now, body, had }
    }
    /** The home got a wallet beside them, which stops none of the ones before. */
    const third = async (w: World) => {
      w[at].n.bare = w.base.n.bare = [WALLET]
      homeHas(w, { owners: [...TWO.owners, WALLET], needs: 2n })
      const alone = { target: { ...targetOf(at), module: RECOVERY_MODULE, waitSeconds: WEEK, recoveryNonce: '1' }, owners: [...TWO.owners, WALLET], threshold: 2 } as AloneRecovery
      const body = await signed(w, alone)
      // Straight to its operator, whatever the one of the home would say of it.
      const { op, acc } = w.monadOp
      return { body, sent: () => quietly(() => (at === 'eth' ? w.baseOp.op.startRecoveryAlone(ctx, body) : attemptsOf(op).aloneHere(acc, { ...body, account: HOME, keys }, () => () => {}))) }
    }

    test(`on ${at} an owner cancelled it, and that is not final: the file signs for the next nonce only once it is, by what either operator reads`, async () => {
     for (const landedFinal of [false, true]) {
      const { w } = await split(at)
      await started(w, at)
      if (landedFinal) await goesFinal(w)
      w[at].cancel()
      await pass(w)
      await pass(w)
      const alone = { target: { ...targetOf(at), module: RECOVERY_MODULE, waitSeconds: WEEK, recoveryNonce: '2' }, ...TWO } as AloneRecovery
      const there = async () => (at === 'eth' ? [] : [await code(quietly(async () => attemptsOf(w.monadOp.op).aloneHere(w.monadOp.acc, { ...(await signed(w, alone)), account: HOME, keys }, () => () => {})))])
      // Of Monad the home knows that it waits until that is final.
      const no = '503 RECOVERY_READ_UNAVAILABLE'
      expect([landedFinal, await code(asked(w, at)), await there()]).toEqual([landedFinal, at === 'eth' ? no : '409 RECOVERY_NOT_BEHIND', at === 'eth' ? [] : [no]])
      await goesFinal(w)
      expect([landedFinal, await code(asked(w, at)), await there()]).toEqual([landedFinal, 'ok', at === 'eth' ? [] : ['ok']])
     }
    })

    test(`on ${at} the first one landed and a reorg took it, its owners came by hand and the second one waits: that one is followed, to its end`, async () => {
      const { w } = await split(at)
      const { old, now } = await twice(w, at)
      const under = w[at].n.head
      lands(w[at], old)
      await pass(w)
      expect([recOf(w, at).to!.threshold, recOf(w, at).state]).toEqual([1, 'waiting'])
      w[at].reorg(under)
      w[at].mine({ owners: TWO.owners, needs: 1n })
      lands(w[at], now)
      for (let i = 0; i < 3; i++) (after(READY_AGAIN_MS), await goesFinal(w))
      expect([recOf(w, at).to!.threshold, recOf(w, at).state, lineOf(w, at), progress(w).state]).toEqual([2, 'waiting', 'waiting', 'split'])
      later(w, WEEK + 60)
      for (let i = 0; i < 4; i++) (await goesFinal(w), after(READY_AGAIN_MS))
      expect([w[at].n.needs, lineOf(w, at), progress(w).state]).toEqual([2n, 'done', 'bound'])
    })

    test(`on ${at} one that nobody here signed used its nonce, and its owners came by hand: it is not done, for the record or for who else is asked`, async () => {
      const { w } = await split(at)
      w[at].n.sends = 'lost'
      await started(w, at)
      w[at].mine({ owners: TWO.owners, needs: 1n, nonce: w[at].n.nonce + 1n, request: { newOwners: [other.address as Address], executeAfter: w[at].n.now + BigInt(WEEK) } })
      await goesFinal(w)
      await goesFinal(w)
      expect([recOf(w, at).state, progress(w).state]).toEqual(['sending', 'split'])
      const relay = (at === 'eth' ? w.baseOp.op : w.monadOp.op) as unknown as { recoveryRelayOf(chainId: number): GuardianRecoveryRelay }
      const ended = relay.recoveryRelayOf(targetOf(at).chainId) as unknown as { endedAs(rec: RecoveryRecord, r: object): string }
      const [rec, { owners, needs: threshold, nonce, request }] = [recOf(w, at), w[at].n]
      expect([request, null].map((r) => ended.endedAs(rec, { owners, threshold, nonce, request: r }))).toEqual(['waits', 'done'])
    })

    test(`on ${at} it was finalized, and another one waits there before anybody looked: it is done all the same`, async () => {
      const { w } = await split(at)
      await started(w, at)
      await pass(w)
      w[at].n.now += BigInt(WEEK + 60)
      w[at].mine({ owners: TWO.owners, needs: 1n, request: null })
      w[at].mine({ nonce: w[at].n.nonce + 1n, request: { newOwners: [other.address as Address], executeAfter: w[at].n.now + BigInt(WEEK) } })
      await pass(w)
      expect(recOf(w, at).state).toBe('done')
    })

    test(`on ${at} its Safe has the owners of the home by hand, and what waited there is gone, and that is not final: it is not said to have them already`, async () => {
      const { w } = await split(at)
      w[at].mine({ owners: TWO.owners, needs: 1n, nonce: w[at].n.nonce + 1n, request: { newOwners: [other.address as Address], executeAfter: w[at].n.now + BigInt(WEEK) } })
      await goesFinal(w)
      w[at].cancel()
      const alone = { target: { ...targetOf(at), module: RECOVERY_MODULE, waitSeconds: WEEK, recoveryNonce: String(w[at].n.nonce) }, ...TWO } as AloneRecovery
      const there = async () => (at === 'eth' ? null : code(quietly(async () => attemptsOf(w.monadOp.op).aloneHere(w.monadOp.acc, { ...(await signed(w, alone)), account: HOME, keys }, () => () => {}))))
      expect([await code(asked(w, at)), await there()]).toEqual(['503 RECOVERY_READ_UNAVAILABLE', at === 'eth' ? null : '503 RECOVERY_READ_UNAVAILABLE'])
      await goesFinal(w)
      expect(await code(asked(w, at))).toBe('409 RECOVERY_NOT_BEHIND')
    })

    test(`on ${at} the first one landed and a reorg took it, and the second one is not over: a third one is refused, as one that runs already`, async () => {
      const { w, body } = await oneBack()
      expect([await code((await third(w)).sent()), recOf(w, at).instead!.length]).toEqual(['409 RECOVERY_NOT_BEHIND', 1])
      // Once it is over too, it is taken.
      await pass(w)
      expect(recOf(w, at).challenge).toBe(body.nonce)
      homeHas(w, { needs: 3n })
      after(KEPT_RETRY_MOST_MS)
      await pass(w)
      expect([recOf(w, at).overBy, await code((await third(w)).sent())]).toEqual(['home', 'ok'])
    })

    for (const again of [false, true])
      test(`on ${at} three of them, and the second lands and a reorg takes it: it is not sent by any order of the steps${again ? ', nor by another process' : ''}`, async () => {
        const { w, now, had } = await oneBack()
        const { op } = at === 'eth' ? w.baseOp : w.monadOp
        // As if the third one had been let through.
        const runs = spyOn(attemptsOf(op) as unknown as { runs(): boolean }, 'runs').mockReturnValue(false)
        const { body, sent } = await third(w)
        w[at].n.sends = 'lost'
        expect(await code(sent())).toBe('ok')
        runs.mockRestore()
        const order = () => [recOf(w, at).nth, recOf(w, at).instead!.map((x) => [x.nth, !!x.over])]
        expect(order()).toEqual([2, [[undefined, true], [1, false]]])
        await quiet(w)
        await pass(w)
        w[at].n.sends = 'mined'
        lands(w[at], now)
        w[at].finalize()
        await pass(w)
        if (again) restart(w, at)
        expect([recOf(w, at).nth, recOf(w, at).state, !!recOf(w, at).over]).toEqual([1, 'sending', false])
        w[at].mine(had)
        const relay = (op as unknown as { recoveryRelayOf(c: number): GuardianRecoveryRelay }).recoveryRelayOf(targetOf(at).chainId)
        const tries = spyOn(relay, 'sendKept')
        const since = w[at].n.txs.length
        const second = structuredClone(recOf(w, at))
        after(KEPT_RETRY_MOST_MS)
        await pass(w)
        // Nothing is even tried for it, and the record is of the last one from here on.
        expect([tries.mock.calls.length, leftSince(w[at], since), recOf(w, at).challenge]).toEqual([0, [], body.nonce])
        // Nor by who asks for it to be sent.
        expect([await quietly(() => relay.sendKept(second, () => {})).then((s) => s.kind), leftSince(w[at], since)]).toEqual(['later', []])
        after(KEPT_RETRY_MOST_MS)
        await pass(w)
        expect([leftSince(w[at], since).length, recOf(w, at).state, recOf(w, at).challenge]).toEqual([1, 'waiting', body.nonce])
      })

    test(`on ${at} somebody finalized the first one, and a reorg takes that back before the next try: it is not sent, only the last one signed is`, async () => {
      const { w } = await split(at)
      const { old } = await twice(w, at)
      const nonce = w[at].n.nonce
      const had = { owners: w[at].n.owners, needs: w[at].n.needs }
      lands(w[at], old)
      w[at].finalize()
      await pass(w)
      expect([recOf(w, at).to!.threshold, recOf(w, at).state]).toEqual([1, 'sending'])
      w[at].mine({ nonce, ...had })
      // The home is again as the first one was signed for: that would let it go.
      homeHas(w, { needs: 1n })
      after(KEPT_RETRY_MOST_MS)
      const since = w[at].n.txs.length
      await pass(w)
      expect([leftSince(w[at], since), recOf(w, at).to!.threshold]).toEqual([[], 2])
    })

    test(`on ${at} an owner cancelled it, and that is lost: being confirmed at first, and then held and said`, async () => {
      const { w } = await split(at)
      await started(w, at)
      w[at].n.sends = 'lost'
      await by({ chainId: targetOf(at).chainId }, 'Cancel', w).catch(() => {})
      w[at].n.sends = 'mined'
      const NOT = 'an owner closed it'
      const told = async () => {
        const said = await pass(w)
        await pass(w, ['base'])
        const { confirming, held } = targetIn(w, at)!
        return [lines(said, NOT), confirming, held]
      }
      expect([recOf(w, at).overBy, await told()]).toEqual(['owner', [0, true, undefined]])
      after(CONFIRMING_MS)
      expect(await told()).toEqual([1, undefined, 'closed'])
      later(w, WEEK + 60)
      await pass(w)
      expect(w[at].n.owners).toEqual([SIGNER_WAS])
    })

    test(`on ${at} an owner stops it while it is about to be finalized: that does not leave`, async () => {
      const { w } = await split(at)
      await started(w, at)
      const { op, acc } = at === 'eth' ? w.baseOp : w.monadOp
      const stop = () => attemptsOf(op).stopped(acc, { ...targetOf(at), module: RECOVERY_MODULE }, 'an owner stopped it')
      later(w, WEEK + 60)
      const since = w[at].n.txs.length
      const call = spyOn(w[at].client, 'call').mockImplementationOnce((async (tx: never) => (stop(), w[at].client.call(tx))) as never)
      await pass(w)
      expect([call.mock.calls.length > 0, w[at].n.txs.length - since, recOf(w, at).overBy]).toEqual([true, 0, 'owner'])
      call.mockRestore()
    })
  }

  test('what waits is of a later nonce, for the owners that the first one was signed for: that is not the first one', async () => {
    const { w } = await split('eth')
    const { old, body } = await twice(w, 'eth')
    lands(w.eth, old)
    w.eth.mine({ nonce: w.eth.n.nonce + 1n })
    const said = [...(await pass(w)), ...(await pass(w))]
    expect([lines(said, 'landed first and is followed from here on'), recOf(w, 'eth').challenge]).toEqual([0, body.nonce])
  })

  test('three of them: whichever landed and is gone, the last one signed comes back', async () => {
    const { w } = await split('eth')
    for (const net of [w.base, w.eth]) net.n.bare = [WALLET]
    w.eth.n.sends = 'lost'
    const txs: { to: Address; data: Hex }[] = []
    for (const owners of [TWO.owners, [K2, WALLET], [K3, WALLET]]) {
      homeHas(w, { owners })
      await pass(w)
      await pass(w)
      await started(w, 'eth')
      txs.push(w.eth.n.txs.at(-1)!)
    }
    for (const i of [0, 1, 0]) {
      lands(w.eth, txs[i]!)
      await pass(w)
      const landed = recOf(w, 'eth').to!.owners
      goes(w.eth)
      await pass(w)
      expect([i, landed, recOf(w, 'eth').to!.owners, recOf(w, 'eth').instead!.length]).toEqual([i, i ? [K2, WALLET] : TWO.owners, [K3, WALLET], 2])
    }
    // One of them after another, with no block between them that has none.
    lands(w.eth, txs[0]!)
    await pass(w)
    w.eth.mine({ request: { ...w.eth.n.request!, newOwners: [K2, WALLET] } })
    await pass(w)
    expect(recOf(w, 'eth').to!.owners).toEqual([K2, WALLET])
    goes(w.eth)
    await pass(w)
    expect(recOf(w, 'eth').to!.owners).toEqual([K3, WALLET])
  })

  test('the first one is mined by its receipt, and a node that is behind has nothing of it: no second one is sent', async () => {
    const { w } = await split('eth')
    w.eth.n.sends = 'lost'
    await started(w, 'eth')
    const hash = recOf(w, 'eth').txHash!
    bothSign(w)
    await pass(w)
    w.eth.n.sends = 'refused'
    await started(w, 'eth')
    w.eth.n.sends = 'mined'
    const real = w.eth.client.getTransactionReceipt
    const receipts = spyOn(w.eth.client, 'getTransactionReceipt').mockImplementation((async (a: { hash: Hex }) => (a.hash === hash ? { status: 'success', transactionHash: hash } : real(a))) as never)
    const since = w.eth.n.txs.length
    after(KEPT_RETRY_MOST_MS)
    await pass(w)
    expect([w.eth.n.txs.length - since, recOf(w, 'eth').to!.threshold]).toEqual([0, 2])
    // It was in a block that is gone.
    receipts.mockRestore()
    after(KEPT_RETRY_MOST_MS)
    await pass(w)
    expect(leftSince(w.eth, since)).toEqual([[TWO.owners, 2n]])
  })

  test('the current one is over by its home, and the first lands with the owners that the home has: finalized', async () => {
    const { w } = await split('eth')
    const { old } = await twice(w, 'eth', { owners: [K3] })
    homeHas(w, { owners: TWO.owners, needs: 2n })
    after(KEPT_RETRY_MOST_MS)
    await pass(w)
    expect([recOf(w, 'eth').to!.owners, recOf(w, 'eth').overBy]).toEqual([[K3], 'home'])
    homeHas(w, { needs: 1n })
    lands(w.eth, old)
    await pass(w)
    await pass(w)
    expect([recOf(w, 'eth').to, lineOf(w, 'eth'), targetIn(w, 'eth')!.held]).toEqual([TWO, 'waiting', undefined])
    later(w, WEEK + 60)
    await pass(w)
    expect(w.eth.n.owners).toEqual(TWO.owners)
  })

  for (const [how, overBy, why] of [['by what an owner did elsewhere', undefined, 'its attempt ended'], ['by an owner through Mamoru', 'owner', 'an owner closed it']] as const) test(`one of an attempt that ended ${how}, and it lands after the file asked for that Safe alone: not finalized, and said`, async () => {
    const w = world()
    w.eth.n.sends = 'lost'
    await quietly(async () => w.baseOp.op.startRecovery(ctx, await asks(await w.baseOp.op.recoveryTargets(ctx, { guardian: FILE }))))
    await pass(w)
    const old = w.eth.n.txs.at(-1)!
    if (overBy) await taken(by({ chainId: 143 }, 'Cancel', w))
    else w.monad.cancel()
    await goesFinal(w)
    // Somebody finalizes the home though the attempt ended.
    w.base.mine({ owners: [K3], request: null })
    for (let i = 0; i < 3; i++) {
      after(NOT_THERE_AGAIN_MS)
      await goesFinal(w)
    }
    homeHas(w, { owners: TWO.owners })
    await started(w, 'eth')
    expect(recOf(w, 'eth').instead!.map((x) => [x.to.owners, !!x.over, x.overBy])).toEqual([[[K3], true, overBy]])
    w.eth.n.sends = 'mined'
    lands(w.eth, old)
    const said = [...(await pass(w)), ...(await pass(w))]
    expect([lines(said, `alone waits and is not finalized: ${why}`), targetIn(w, 'eth')!.held]).toEqual([1, 'closed'])
    later(w, WEEK + 60)
    await pass(w)
    expect(w.eth.n.owners).toEqual([SIGNER_WAS])
  })

  test('an owner closed the first one, and the last one is over by its home: the first is closed all the same', async () => {
    const { w } = await split('eth')
    w.eth.n.sends = 'lost'
    await started(w, 'eth')
    w.eth.n.signedFor = w.eth.n.nonce
    await by({ chainId: 1 }, 'Close', w).catch(() => {})
    homeHas(w, { owners: [K3] })
    await pass(w)
    await started(w, 'eth')
    const { over } = recOf(w, 'eth').instead![0]!
    homeHas(w, { owners: TWO.owners, needs: 2n })
    await pass(w)
    expect([recOf(w, 'eth').overBy, recOf(w, 'eth').instead!.map((x) => [x.overBy, x.over])]).toEqual(['home', [['owner', over]]])
  })

  test('that nothing more is done for it is told of one that is closed for good, and not of one that its home put over', async () => {
    const { w } = await split('monad')
    const { old } = await twice(w, 'monad')
    lands(w.monad, old)
    await pass(w)
    const says = () => attemptsOf(w.monadOp.op).standsHere(w.monadOp.acc, { attempt: recOf(w, 'monad').challenge })
    expect([recOf(w, 'monad').overBy, says()!.over, says()!.state]).toEqual(['home', undefined, 'waiting'])
    expect(await by({ chainId: 143 }, 'Cancel', w).then(() => 'ok', String)).toBe('ok')
    expect([recOf(w, 'monad').overBy, says()!.over]).toEqual(['owner', true])
  })

  test("an owner's stop ends what is of that Safe and that module, once, and nothing that is recovered for good", async () => {
    const { w } = await split('eth')
    await started(w, 'eth')
    const { op, acc, disk } = w.baseOp
    const rec = recOf(w, 'eth')
    const on = { chainId: 1, safe: HOME, module: RECOVERY_MODULE }
    const stopped = (of: object = {}) => {
      const had = disk.saves
      attemptsOf(op).stopped(acc, { ...on, ...of }, 'an owner stopped it')
      return [recOf(w, 'eth').overBy, disk.saves - had]
    }
    const nothing = [undefined, 0]
    expect([stopped({ safe: REMOTE }), stopped({ module: LONG }), stopped({ chainId: 143, safe: REMOTE })]).toEqual([nothing, nothing, nothing])
    for (const state of ['recovered', 'bound'] as const) {
      rec.state = state
      expect([state, stopped()]).toEqual([state, nothing])
    }
    // What was cancelled was there: a reorg took what finalized it, and nobody looked since.
    for (const state of ['done', 'waiting'] as const) {
      Object.assign(recOf(w, 'eth'), { state, over: undefined, overBy: undefined })
      expect([state, stopped(), stopped()]).toEqual([state, ['owner', 1], ['owner', 0]])
    }
  })

  test('its home is read when it waits there and once a day, each hour while that holds it, and the person is told days before its time', async () => {
    const { w } = await split('eth')
    await started(w, 'eth')
    const reads = readsOf(w.base, w, 'base')
    // `started` had one pass that found it there.
    expect(await reads()).toBe(0)
    later(w, LOST_AGAIN_MS / 1000 - 1)
    expect(await reads()).toBe(0)
    w.base.mine({ needs: 2n })
    w.base.settle()
    later(w, 1)
    expect([await reads(), targetIn(w, 'eth')!.held, await reads()]).toEqual([1, 'home-changed', 0])
    w.base.mine({ needs: 1n })
    w.base.settle()
    later(w, READY_AGAIN_MS / 1000 - 1)
    expect(await reads()).toBe(0)
    later(w, 1)
    expect([await reads(), targetIn(w, 'eth')!.held, await reads()]).toEqual([1, undefined, 0])
    // Not read: asked again in a minute, and not tomorrow.
    later(w, LOST_AGAIN_MS / 1000)
    w.base.n.down = true
    expect((await reads()) > 0).toBe(true)
    w.base.n.down = false
    after(KEPT_RETRY_MS)
    expect([await reads(), await reads()]).toEqual([1, 0])
    // With the flag off nobody asks.
    w.flags.base = false
    later(w, LOST_AGAIN_MS / 1000)
    expect(await reads()).toBe(0)
  })

  test('between its landing and the change of place the watch knows it for one that Mamoru sent', async () => {
    const { w } = await split('monad')
    const { old } = await twice(w, 'monad')
    lands(w.monad, old)
    await quietly(() => w.monadOp.op.tickRecoveryWatch())
    const ours = () => w.monadOp.op.recoveriesView().requests.filter((r) => r.newOwners[1] === K2).map((r) => r.ours)
    expect([recOf(w, 'monad').to!.threshold, ours()]).toEqual([2, [true]])
    // For the same owners, and of another nonce or on another module: somebody else made it.
    const at = { kind: 'safe', module: RECOVERY_MODULE, recoveryNonce: w.monad.n.nonce }
    const { op, acc } = w.monadOp
    const knows = (o: object, slot: object = acc) => (op as unknown as { relayedRecovery(...x: unknown[]): boolean }).relayedRecovery({ relayed: () => slot, chainId: () => 143 }, acc, w.monad.n.request, { ...at, ...o })
    expect([knows({}), knows({ recoveryNonce: w.monad.n.nonce + 1n }), knows({ module: LONG }), knows({ kind: 'none' })]).toEqual([true, false, false, false])
    // Only of the one that runs, and while what was signed is kept: of one that is over for good the others are nothing any more.
    const rec = acc.guardianRecovery!
    expect([knows({}, { guardianRecoveryDone: rec }), knows({}, { guardianRecovery: { ...rec, kept: undefined } }), knows({}, { guardianRecovery: rec })]).toEqual([false, false, true])
  })

  test('its operator says that it is done, and then that it waits again: asked until a final block shows it', async () => {
    const { w } = await split('monad')
    await started(w, 'monad')
    const peer = monadsPeer(w)
    const real = peer.recoveryStands!.bind(peer)
    const says = (state?: string) => void (peer.recoveryStands = async (c, id) => ({ ...(await real(c, id))!, ...(state ? { state } : {}) }) as never)
    says('done')
    await pass(w, ['base'])
    expect(lineOf(w, 'monad')).toBe('done')
    says()
    await pass(w, ['base'])
    expect(lineOf(w, 'monad')).toBe('waiting')
  })

  test('that the account is whole is asked and stored under its hold: the file starts nothing meanwhile, and what has it goes first', async () => {
    const { w } = await split('eth')
    const body = await signed(w, await asked(w, 'eth'))
    const attempts = attemptsOf(w.baseOp.op)
    const meanwhile: string[] = []
    const whole = spyOn(attempts, 'whole').mockImplementation(async () => (meanwhile.push(await code(w.baseOp.op.startRecoveryAlone(ctx, body))), false))
    await pass(w, ['base'])
    expect([meanwhile, w.baseOp.acc.recoveryAttempt!.alone]).toEqual([['409 RECOVERY_BUSY'], undefined])
    const release = w.baseOp.op.ownerSetLock('k')!
    w.mine.add('k')
    await pass(w, ['base'])
    expect(meanwhile.length).toBe(1)
    release()
    w.mine.delete('k')
    whole.mockRestore()
    expect(await code(sends(w, body))).toBe('ok')
  })

  test('what the file signed is in no answer, no view of ops and no line of the log, of the one that runs and of those it took the place of', async () => {
    for (const at of ['eth', 'monad'] as const) {
      const [{ w }, { w: b }] = [await split(at), await split(at)]
      const { old, body } = await twice(w, at)
      const two = await twice(b, at)
      const first = recOf(w, at).instead![0]!.kept!
      // From here on by the ticks themselves: `pass` takes the console for itself.
      const out: string[] = []
      const spies = (['log', 'info', 'warn', 'error', 'debug'] as const).map((k) => spyOn(console, k).mockImplementation((...a: unknown[]) => void out.push(a.map((x) => (x instanceof Error ? `${x.stack} ${JSON.stringify(x)}` : typeof x === 'string' ? x : JSON.stringify(x))).join(' '))))
      try {
        const on = { chainId: targetOf(at).chainId }
        const there = (w.baseOp.op.cfg.remotePeers![143]! as unknown as { url: string }).url
        const asksIt = async (url: string, path: string, init: RequestInit = {}) => {
          const res = await fetch(url + path, init)
          const said = await res.text()
          out.push(said)
          return `${res.status} ${path.split('/').slice(path.startsWith('/api') ? 4 : 1).join('/')}`
        }
        const route = (c: AccountContext, method: string, of: string, body?: object) => {
          const [path, header, raw, ts] = [`/api/accounts/${encodeURIComponent(c.accountKey)}/${of}`, Buffer.from(JSON.stringify(c)).toString('base64url'), body ? JSON.stringify(body) : '', String(Math.floor(Date.now() / 1000))]
          return asksIt(c === ctx ? w.homeUrl : there, path, { method, headers: { 'x-mamoru-account': header, 'x-mamoru-ts': ts, 'x-mamoru-sig': operatorSignature(SECRET, method, path, header, raw, ts), 'content-type': 'application/json' }, ...(body ? { body: raw } : {}) })
        }
        const views = async () => {
          const said: string[] = []
          for (const url of [w.homeUrl, there])
            for (const path of ['/metrics', '/recoveries', `${RECOVERY_DECISION_PATH}${w.baseOp.acc.recoveryAttempt!.id}`]) said.push(await asksIt(url, path, { headers: { 'x-mamoru-sig': await metricsSignature(SECRET, 'GET', path, Math.floor(Date.now() / 60_000)) } }))
          for (const c of [ctx, monadCtx]) for (const of of ['guardian', 'ops']) said.push(await route(c, 'GET', of))
          for (const [of, body] of [['progress', { newOwner: K3 }], ['alone', { guardian: FILE, target: targetOf(at), passkeys: keys }], ['targets', { guardian: FILE }]] as const) said.push(await route(ctx, 'POST', `guardian-recovery/${of}`, body))
          for (const of of ['cancel', 'close']) said.push(await route(ctx, 'POST', `guardian/${of}/prepare`, on))
          for (const [of, body] of [['recovery-stands', { attempt: recOf(w, at).challenge }], ['recovery-safe', { guardian: FILE, account: HOME }]] as const) said.push(await route(monadCtx, 'POST', of, body))
          return said.filter((l) => /^40[0145]/.test(l))
        }
        expect(await views()).toEqual([])
        // What fails says the whole transaction.
        const real = w[at].client.call
        const call = spyOn(w[at].client, 'call').mockImplementation((async (tx: { data: Hex }) => Promise.reject(new Error(`reverted with ${tx.data}\ndata: ${tx.data}`))) as never)
        after(KEPT_RETRY_MOST_MS)
        await w.baseOp.op.tickGuardianRecoveries()
        await w.monadOp.op.tickGuardianRecoveries()
        await quiet(w)
        expect([at, call.mock.calls.length > 0]).toEqual([at, true])
        call.mockRestore()
        expect(w[at].client.call).toBe(real)
        for (const step of [() => lands(w[at], old), () => goes(w[at]), () => {}]) {
          step()
          after(KEPT_RETRY_MOST_MS)
          for (const { op } of [w.baseOp, w.monadOp]) {
            await op.tickRecoveryWatch()
            await op.tickGuardianRecoveries()
          }
          await quiet(w)
          expect(await views()).toEqual([])
        }
        // Ops takes one out that never landed.
        const { op } = at === 'eth' ? b.baseOp : b.monadOp
        out.push(JSON.stringify(await op.releaseGuardianRecovery(at === 'eth' ? 'k' : 'k@143', 'a test of it', true, true, on.chainId)))
        const said = out.join('\n')
        const kept = [first, body.signature, two.body.signature]
        expect([at, kept.map((s) => s.length), kept.filter((s) => said.includes(s.slice(2, 66)))]).toEqual([at, [132, 132, 132], []])
        // What was asked was answered.
        expect([said.includes('"waiting"'), said.includes('landed first'), said.includes('released')]).toEqual([true, true, true])
      } finally {
        for (const s of spies) s.mockRestore()
      }
    }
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
