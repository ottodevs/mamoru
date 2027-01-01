import { describe, expect, spyOn, test } from 'bun:test'
import { getAddress, toHex, type Hex, type PublicClient } from 'viem'
import { privateKeyToAccount } from 'viem/accounts'
import type { AccountContext, Address } from '@mamoru/domain'
import { POLICIES } from '@mamoru/policy'
import { baseRegistry } from '@mamoru/registry'
import { backupOwnerChallenge } from '@mamoru/account/backup-owner'
import { RECOVERY_MODULE, recoveryTypedData } from '@mamoru/account/guardian'
import type { RecoveryRecord } from '../src/guardian-recovery.ts'
import { Operator, type OperatorConfig } from '../src/operator.ts'
import type { SignedRecovery } from '../src/recovery-signed.ts'
import type { Relayer } from '../src/relayer.ts'
import type { AccountState, StateStore } from '../src/state.ts'
import { account, DAY, file, fresh, holding, later, live, LONG, owner, recoverBody, SAFE, setUpBody, SIGNER, T0, waiting, world, type World } from './guardian-world.ts'
import { approve, coordinates } from './recovery-fork-world.ts'

// otto/mamoru#648 (spec 018 RC-14, RC-28): what a file signed for one nonce of one module stays good until that nonce is spent. When
// the account's record goes on to another request, or ops releases it, the first one is kept beside it.

const FILE = file.address as Address
/** A second file of the same person. */
const other = privateKeyToAccount(`0x${'5a7e'.repeat(16)}`)
const stranger = getAddress(`0x${'5a7e'.repeat(10)}`) as Address
const ctx = { accountKey: 'k', chainId: 8453, address: SAFE, owners: [SIGNER], saltNonce: '7', passkey: { credentialId: 'unit', x: toHex(live.x), y: toHex(live.y) } } as AccountContext
/** Asked for on the 7-day module, at its nonce 4, and never seen on chain. */
const first: RecoveryRecord = { chainId: 8453, safe: SAFE, guardian: FILE, owner: owner.address, ...coordinates(fresh), recoveryNonce: '4', module: RECOVERY_MODULE, ownersBefore: [SIGNER], requestedAt: '2026-12-29T09:00:00Z', state: 'sending', executeAfter: '0' }
const kept = { chainId: 8453, safe: SAFE, module: RECOVERY_MODULE, recoveryNonce: '4', guardian: FILE, owner: owner.address }
const at4 = { guardians: [] as Address[], threshold: 0n, nonce: 4n }

let providers = 0
/** What a provider that is asked on its own has as the nonce of the Safe on the 7-day module, in its own final block. It answers nothing else. */
const provider = (operator: string, nonce: () => bigint | null) => {
  const final = toHex(++providers, { size: 32 })
  return {
    operator,
    client: {
      getBlock: async ({ blockTag }: { blockTag?: string } = {}) => {
        if (blockTag !== 'finalized') throw new Error('only the final block is asked for')
        return { number: 90n, hash: final }
      },
      readContract: async ({ address, args, functionName, blockHash, requireCanonical }: { address: Address; args: readonly unknown[]; functionName: string; blockHash?: Hex; requireCanonical?: boolean }) => {
        const n = nonce()
        if (functionName !== 'nonce' || address !== RECOVERY_MODULE || args.length !== 1 || args[0] !== SAFE) throw new Error(`${functionName} of ${address} (${args}) is not what is asked`)
        if (blockHash !== final || !requireCanonical) throw new Error('not asked of its own final block, by its hash')
        if (n === null) throw new Error('HTTP 503')
        return n
      },
    } as unknown as PublicClient,
  }
}

function operator(o: World = {}) {
  const said: { one: bigint | null; two: bigint | null } = { one: 4n, two: 4n }
  const w = world({ witnesses: [provider('one', () => said.one), provider('two', () => said.two)], ...o })
  const acc = { accountKey: 'k', ctx, trusted: true, active: false, grants: [], revoked: [], managedTokenIds: [], depositsAfter: '0', historyFromBlock: '0', epoch: 0, ops: [], seq: 0 } as unknown as AccountState
  const flags = { guardian_recovery: true, approve_any_passkey: true, second_passkey_live: true }
  const cfg = { chainId: 8453, registry: o.registry ?? later, blockTimeMs: 2_000, live: true, rpcUrl: '', bundlerUrl: '', policy: POLICIES['conservador-live-v2']!, reviewMs: 1, waitBlockMs: 1, maxWaitBlocks: 1, recoveryWitnesses: 'none', opsFlags: () => flags, opsScopedFlags: () => ({ guardian_recovery: null, approve_any_passkey: null }) } as unknown as OperatorConfig
  const disk = { full: false, before: () => {}, saves: [] as Pick<AccountState, 'guardianRecovery' | 'recoverySigned'>[] }
  const save = () => {
    disk.before()
    if (disk.full) throw new Error('ENOSPC')
    disk.saves.push(structuredClone({ guardianRecovery: acc.guardianRecovery, recoverySigned: acc.recoverySigned }))
  }
  const op = new Operator(cfg, (w.guardian as unknown as { deps: { client: PublicClient } }).deps.client, { address: stranger } as unknown as Relayer, { state: { accounts: { k: acc } }, save } as unknown as StateStore)
  Object.assign(op, { guardianRelayHeld: w.guardian, recoveryRelay: w.recovery, account: () => ({ acc, live: { safe: SAFE, webauthn: account.webauthn } }), recoveryGate: async () => null })
  /** The file asks for the recovery, as its page does. */
  const recover = async (module = LONG, nonce = 0n) => {
    const t = await op.prepareGuardianRecovery(ctx, await recoverBody(module === LONG ? 14 * DAY : 7 * DAY))
    return op.requestGuardianRecovery(ctx, { prepareId: t.prepareId, signature: await file.signTypedData(recoveryTypedData({ chainId: 8453, safe: SAFE, newOwners: [owner.address], nonce, module })) })
  }
  const release = () => op.releaseGuardianRecovery('k', 'stuck since monday', false)
  return { op, acc, w, disk, said, flags, recover, release }
}

/** What went to the error log while `run` ran, and what came of it. */
async function logged(run: () => Promise<unknown>): Promise<{ out: string; alerts: string[]; lines: string[] }> {
  const spy = spyOn(console, 'error').mockImplementation(() => {})
  try {
    const out = await run().then(() => 'ok', (e: { code?: string; message: string }) => e.code ?? e.message)
    const lines = spy.mock.calls.map((c) => c.map(String).join(' '))
    return { out, lines, alerts: lines.filter((l) => l.startsWith('[alert]')) }
  } finally {
    spy.mockRestore()
  }
}
const watched = (d: ReturnType<typeof operator>, at = T0) => logged(() => d.op.tickRecoveryWatch(() => at))
const askedAgain = (o: World = {}) => {
  const d = operator({ on: [LONG], held: { [LONG]: holding, [RECOVERY_MODULE]: at4 }, ...o })
  d.acc.guardianRecovery = { ...first }
  return d
}
/** An account whose first request was released, on whatever modules it has now. */
const released = (o: World = {}, over: Partial<SignedRecovery> = {}) => {
  const d = operator(o)
  d.acc.recoverySigned = [{ ...kept, at: '2026-12-29T10:00:00Z', ...over }]
  return d
}
const setUpOf = async (by: typeof other) => {
  const b = await setUpBody()
  const message = backupOwnerChallenge({ account: SAFE, backup: by.address, nonce: b.nonce, issuedAt: b.issuedAt })
  return { ...b, guardian: by.address, proof: { ...b.proof, address: by.address, message, signature: await by.signMessage({ message }) } }
}

describe('a request signed before stays known until its nonce is spent (#648)', () => {
  test('asked for again on another module: the first is kept in the save that puts the second in its place', async () => {
    const d = askedAgain({ send: 'lost' })
    await logged(() => d.recover())
    expect(d.disk.saves[0]).toMatchObject({ guardianRecovery: { module: LONG, recoveryNonce: '0', state: 'sending' }, recoverySigned: [kept] })
    // Once, however many times the second is written.
    expect([d.disk.saves.length > 1, d.acc.recoverySigned]).toMatchObject([true, [kept]])
    expect(d.acc.recoverySigned).toHaveLength(1)
  })

  test('not on disk, not sent, and nothing of it stays in memory: no later save has it', async () => {
    const d = askedAgain()
    d.disk.full = true
    expect((await logged(() => d.recover())).out).toBe('ENOSPC')
    expect([d.acc.guardianRecovery, d.acc.recoverySigned, d.w.sent]).toEqual([first, undefined, []])
    d.disk.full = false
    expect((await logged(d.release)).out).toBe('ok')
    expect(d.disk.saves).toMatchObject([{ guardianRecovery: undefined, recoverySigned: [kept] }])
    expect(d.disk.saves[0]!.recoverySigned).toHaveLength(1)
  })

  test('one that landed after all while the file signed for another module is kept too', async () => {
    const d = askedAgain({ send: 'lost' })
    d.w.set({ simulating: async () => void (d.acc.guardianRecovery!.state = 'waiting') })
    await logged(() => d.recover())
    expect([d.acc.guardianRecovery, d.acc.recoverySigned]).toMatchObject([{ module: LONG }, [kept]])
  })

  test('asked for again on the same module it is the same request, and nothing is kept apart', async () => {
    const d = operator({ on: [RECOVERY_MODULE], held: { [RECOVERY_MODULE]: { ...holding, nonce: 4n } }, send: 'lost' })
    d.acc.guardianRecovery = { ...first }
    await logged(() => d.recover(RECOVERY_MODULE, 4n))
    expect(d.acc.guardianRecovery).toMatchObject({ module: RECOVERY_MODULE, recoveryNonce: '4', state: 'sending' })
    expect(d.acc.recoverySigned).toBeUndefined()
  })

  test('released by ops: kept, and the alert says that it is good and where', async () => {
    // The module is on with the file: it can start now, and the release says it.
    const now = operator({ on: [RECOVERY_MODULE], held: { [RECOVERY_MODULE]: { ...holding, nonce: 4n } } })
    now.acc.guardianRecovery = { ...first }
    const said = await logged(now.release)
    expect([said.out, now.acc.guardianRecovery, now.acc.recoverySigned]).toMatchObject(['ok', undefined, [{ ...kept, live: true }]])
    expect(said.alerts).toEqual([expect.stringMatching(/signed for nonce 4 of module 0x088f.* is still good and can start now, on record or not: .*until that nonce is spent$/), expect.stringMatching(/released by ops/)])
    // The watch has nothing to add.
    expect((await watched(now)).alerts).toEqual([])

    // Off, or without the file: not now.
    const off = askedAgain()
    const quiet = await logged(off.release)
    expect(quiet.alerts).toEqual([expect.stringMatching(/ is still good, on record or not: /), expect.stringMatching(/released by ops/)])
    expect([off.acc.guardianRecovery, off.acc.recoverySigned]).toEqual([undefined, [{ ...kept, at: expect.any(String) }]])
    expect(off.disk.saves.at(-1)).toMatchObject({ recoverySigned: [kept] })

    // On with the file, at a nonce before the one it signed for: good, and not now.
    const ahead = operator({ on: [RECOVERY_MODULE], held: { [RECOVERY_MODULE]: { ...holding, nonce: 3n } } })
    ahead.acc.guardianRecovery = { ...first }
    expect((await logged(ahead.release)).alerts[0]).toMatch(/ is still good, on record or not: /)
    expect(ahead.acc.recoverySigned![0]!.live).toBeUndefined()
  })

  test('a release says it before it is saved, and one that is not saved leaves everything as it was', async () => {
    const d = askedAgain()
    let said = 0
    d.disk.before = () => void (said = (console.error as unknown as { mock: { calls: unknown[][] } }).mock.calls.filter((c) => /is still good/.test(String(c[0]))).length)
    const done: RecoveryRecord = { ...first, module: LONG, recoveryNonce: '0', state: 'bound', told: 'bound' }
    const before = [{ ...kept, recoveryNonce: '3', at: '2026-12-28T10:00:00Z' }]
    Object.assign(d.acc, { guardianRecoveryDone: done, recoverySigned: before })
    d.disk.full = true
    const no = await logged(d.release)
    expect([no.out, said, no.alerts.filter((l) => /released by ops/.test(l))]).toEqual(['ENOSPC', 1, []])
    expect([d.acc.guardianRecovery, d.acc.guardianRecoveryDone, d.acc.recoverySigned]).toEqual([first, done, before])
    d.disk.full = false
    expect((await logged(d.release)).out).toBe('ok')
    expect([d.acc.guardianRecovery, d.acc.guardianRecoveryDone, d.acc.recoverySigned]).toMatchObject([done, undefined, [before[0], kept]])
  })

  test('one that nobody can send now, its file off that module, is as good as any other later: kept', async () => {
    const d = operator({ on: [RECOVERY_MODULE], held: { [RECOVERY_MODULE]: at4 } })
    d.acc.guardianRecovery = { ...first, reported: 'void' }
    expect((await logged(d.release)).out).toBe('ok')
    expect([d.acc.guardianRecovery, d.acc.recoverySigned]).toEqual([undefined, [{ ...kept, at: expect.any(String) }]])
  })

  test('one seen done in a block that is not final yet is kept when it is dropped, and not when it stays', async () => {
    const seen = (): RecoveryRecord => ({ ...first, state: 'done' })
    const d = operator({ on: [RECOVERY_MODULE], held: { [RECOVERY_MODULE]: { ...holding, nonce: 5n } } })
    d.acc.guardianRecovery = seen()
    expect((await logged(d.release)).out).toBe('ok')
    expect([d.acc.guardianRecovery, d.acc.recoverySigned]).toEqual([seen(), undefined])
    expect((await logged(() => d.op.releaseGuardianRecovery('k', 'settled with the person', true, true))).out).toBe('ok')
    expect([d.acc.guardianRecovery, d.acc.recoverySigned]).toMatchObject([undefined, [kept]])
  })

  test('released with its module off, it is that module that is asked: a request that waits there is not let go', async () => {
    const d = askedAgain()
    Object.assign(d.w.chain.held.get(RECOVERY_MODULE)!, { nonce: 5n, request: waiting.request })
    expect((await logged(d.release)).out).toBe('RECOVERY_PENDING')
    expect([d.acc.guardianRecovery, d.acc.recoverySigned]).toEqual([first, undefined])
    const down = askedAgain({ unread: [RECOVERY_MODULE], said: true })
    expect((await logged(down.release)).out).toBe('RECOVERY_READ_UNAVAILABLE')
    expect(down.acc.guardianRecovery).toEqual(first)
  })

  test('released with its module off, and that module read where the Safe is not deployed: nothing is let go', async () => {
    const d = askedAgain()
    const { recovery } = d.w
    const read = recovery.read.bind(recovery)
    recovery.read = async (...a: Parameters<typeof read>) => (a[2] === RECOVERY_MODULE ? { kind: 'none' } : read(...a))
    expect((await logged(d.release)).out).toBe('RECOVERY_IN_FLIGHT')
    expect([d.acc.guardianRecovery, d.acc.recoverySigned]).toEqual([first, undefined])
  })

  test('one that landed and is gone is kept too, until two providers have its nonce spent, and it is not said to be good', async () => {
    const d = operator({ on: [RECOVERY_MODULE], held: { [RECOVERY_MODULE]: { ...holding, nonce: 5n } } })
    d.acc.guardianRecovery = { ...first, state: 'waiting', executeAfter: '2000' }
    expect((await logged(d.release)).alerts).toEqual([expect.stringMatching(/released by ops/)])
    expect(d.acc.recoverySigned).toEqual([{ ...kept, at: expect.any(String) }])
    Object.assign(d.said, { one: 5n, two: 5n })
    await watched(d)
    expect(d.acc.recoverySigned).toBeUndefined()
  })

  test('a recovery that finished spent its nonce: nothing is kept of it', async () => {
    for (const state of ['taken', 'home_ready', 'bound'] as const) {
      const d = operator({ on: [RECOVERY_MODULE], held: { [RECOVERY_MODULE]: { ...holding, nonce: 5n } } })
      d.acc.guardianRecovery = { ...first, state, ...(state === 'taken' ? {} : { told: state }) }
      expect((await logged(() => d.op.releaseGuardianRecovery('k', 'settled with the person', true))).out).toBe('ok')
      expect([state, d.acc.guardianRecovery, d.acc.recoverySigned]).toEqual([state, undefined, undefined])
    }
  })

  test('it goes when two independent providers have its nonce spent in a final block, and not before', async () => {
    const d = released({ on: [LONG], held: { [LONG]: holding, [RECOVERY_MODULE]: at4 } })
    const still = async () => (await watched(d), d.acc.recoverySigned?.length ?? 0)
    expect(await still()).toBe(1)
    // This operator's own node alone says so, then one more, then one that does not answer.
    d.w.chain.held.get(RECOVERY_MODULE)!.nonce = 5n
    expect(await still()).toBe(1)
    d.said.one = 5n
    expect(await still()).toBe(1)
    d.said.two = null
    expect(await still()).toBe(1)
    d.said.two = 5n
    expect(await still()).toBe(0)
    expect(d.disk.saves.at(-1)).toEqual({ guardianRecovery: undefined, recoverySigned: undefined })
  })

  test('who says it counts once, and for neither side when its two keys differ; a tie settles nothing, nor does nobody to ask', async () => {
    const spentBy = async (...says: [string, bigint | null][]) => {
      const d = released({ on: [LONG], held: { [LONG]: holding, [RECOVERY_MODULE]: { ...at4, nonce: 5n } }, witnesses: says.map(([who, nonce]) => provider(who, () => nonce)) })
      await watched(d)
      return !d.acc.recoverySigned
    }
    expect(await spentBy(['one', 5n], ['one', 5n], ['two', 4n])).toBe(false)
    expect(await spentBy(['one', 5n], ['one', 4n], ['two', 5n])).toBe(false)
    expect(await spentBy(['one', 5n], ['two', 5n], ['three', 4n], ['four', 4n])).toBe(false)
    expect(await spentBy(['one', 5n], ['two', 5n], ['three', 4n])).toBe(true)
    expect(await spentBy(['one', 5n], ['two', 5n], ['three', 5n], ['three', 4n], ['four', 4n], ['four', 5n])).toBe(true)
    // One that does not answer says nothing, of its other key neither.
    expect(await spentBy(['one', 5n], ['one', null], ['two', 5n], ['three', null], ['four', null])).toBe(true)
    // On a fork this operator's own node is the only one, and it is not enough here either.
    const alone = released({ on: [LONG], held: { [LONG]: holding, [RECOVERY_MODULE]: { ...at4, nonce: 5n } }, witnesses: 'none' })
    await watched(alone)
    expect(alone.acc.recoverySigned).toMatchObject([kept])
  })

  test('nobody else is asked while this operator has the nonce unspent', async () => {
    let asked = 0
    const says = (who: string) => provider(who, () => (asked++, 4n))
    const d = released({ on: [LONG], held: { [LONG]: holding, [RECOVERY_MODULE]: at4 }, witnesses: [says('one'), says('two')] })
    await watched(d)
    expect(asked).toBe(0)
    d.w.chain.held.get(RECOVERY_MODULE)!.nonce = 5n
    await watched(d)
    expect([asked, d.acc.recoverySigned?.length]).toEqual([2, 1])
  })

  test('that it is spent is not written: it stays, and goes in the next pass', async () => {
    const d = released({ on: [LONG], held: { [LONG]: holding, [RECOVERY_MODULE]: { ...at4, nonce: 5n } } })
    Object.assign(d.said, { one: 5n, two: 5n })
    d.disk.full = true
    await watched(d)
    expect([d.acc.recoverySigned, d.op.recoveriesView().passAt]).toMatchObject([[kept], null])
    d.disk.full = false
    await watched(d)
    expect([d.acc.recoverySigned, d.disk.saves.at(-1)?.recoverySigned]).toEqual([undefined, undefined])
  })

  test('too few to ask whether it is spent: it stays, and the pass is not a whole one', async () => {
    const d = released({ on: [LONG], held: { [LONG]: holding, [RECOVERY_MODULE]: { ...at4, nonce: 5n } }, witnesses: [provider('one', () => 5n)] })
    await watched(d)
    expect([d.acc.recoverySigned, d.op.recoveriesView().passAt]).toMatchObject([[kept], null])
    // Nor when the pass has something of it to write: it could start, and with that nonce it cannot.
    const was = released({ on: [RECOVERY_MODULE], held: { [RECOVERY_MODULE]: { ...holding, nonce: 5n } }, witnesses: [provider('one', () => 5n)] }, { live: true })
    await watched(was)
    expect([was.disk.saves.length, was.acc.recoverySigned![0]!.live, was.op.recoveriesView().passAt]).toEqual([1, undefined, null])
  })

  test('another nonce of the same module is another request', async () => {
    const next = released({ on: [LONG], held: { [LONG]: holding, [RECOVERY_MODULE]: { ...at4, nonce: 5n } } }, { recoveryNonce: '5' })
    Object.assign(next.said, { one: 5n, two: 5n })
    await watched(next)
    expect(next.acc.recoverySigned).toHaveLength(1)
  })
})

describe('the file that signed it is not set up there again from the app (#648)', () => {
  const off = { registry: baseRegistry, on: [], held: { [RECOVERY_MODULE]: at4 } }

  test('turning the module on with that file is refused, and with a new one it is not', async () => {
    const d = released(off)
    const no = await d.op.prepareGuardian(ctx, await setUpBody()).then(() => null, (e: { status: number; code: string; message: string }) => e)
    expect([no?.status, no?.code, no?.message]).toEqual([409, 'GUARDIAN_SIGNED_BEFORE', expect.stringMatching(/a new recovery file/)])
    const t = await d.op.prepareGuardian(ctx, await setUpOf(other))
    expect(await d.op.submitGuardian(ctx, approve(live, t))).toMatchObject({ state: 'done' })
    expect(d.w.chain.held.get(RECOVERY_MODULE)!.guardians).toEqual([other.address])
    expect(d.acc.recoverySigned).toHaveLength(1)
  })

  test('while the nonce it signed for is spent and two providers do not say it of a final block yet, it says that it ended, and not that it never started', async () => {
    const why = (d: ReturnType<typeof operator>, run: () => Promise<unknown>) => run().then(() => 'ok', (e: { code: string; message: string }) => `${e.code}: ${e.message}`)
    const never = expect.stringMatching(/^GUARDIAN_SIGNED_BEFORE: .*never started/)
    const ended = expect.stringMatching(/^GUARDIAN_SIGNED_BEFORE: .*was ended a short while ago, .*try again in half an hour, or make a new recovery file/)
    const spent = { ...off, held: { [RECOVERY_MODULE]: { ...at4, nonce: 5n } } }
    // Ops released the record of one whose close had just landed.
    const d = operator({ ...spent, on: [RECOVERY_MODULE] })
    d.acc.guardianRecovery = { ...first, onChain: true }
    expect((await logged(d.release)).out).toBe('ok')
    expect(d.acc.recoverySigned).toMatchObject([kept])
    expect(await why(d, async () => d.op.prepareGuardian(ctx, await setUpBody()))).toEqual(ended)
    // Of two, the last one counts.
    d.acc.recoverySigned!.unshift({ ...d.acc.recoverySigned![0]!, recoveryNonce: '5' })
    expect(await why(d, async () => d.op.prepareGuardian(ctx, await setUpBody()))).toEqual(never)
    const good = released(off)
    expect(await why(good, async () => good.op.prepareGuardian(ctx, await setUpBody()))).toEqual(never)
    // The nonce of the module that is on says nothing of the one that it goes on to.
    const moves = released({ on: [RECOVERY_MODULE], held: { [RECOVERY_MODULE]: { ...holding, nonce: 5n } } }, { module: LONG, recoveryNonce: '0' })
    expect(await why(moves, async () => moves.op.prepareGuardian(ctx, await setUpBody()))).toEqual(never)
    // And once it was signed.
    const late = operator(spent)
    const t = await late.op.prepareGuardian(ctx, await setUpBody())
    late.acc.recoverySigned = [{ ...kept, at: '2026-12-29T10:00:00Z' }]
    expect(await why(late, () => late.op.submitGuardian(ctx, approve(live, t)))).toEqual(ended)
    delete late.acc.recoverySigned
    late.w.set({ queued: async () => void (late.acc.recoverySigned = [{ ...kept, at: '2026-12-29T10:00:00Z' }]) })
    expect(await why(late, () => late.op.submitGuardian(ctx, approve(live, t)))).toEqual(ended)
    expect(late.w.sent).toEqual([])
  })

  test('nor put back on a module that stayed on', async () => {
    const d = released({ ...off, on: [RECOVERY_MODULE] })
    expect((await logged(async () => d.op.prepareGuardian(ctx, await setUpBody()))).out).toBe('GUARDIAN_SIGNED_BEFORE')
  })

  test('nor taken along to the module it signed for, when the account goes on to it', async () => {
    const d = released({ on: [RECOVERY_MODULE], held: { [RECOVERY_MODULE]: holding } }, { module: LONG, recoveryNonce: '0' })
    expect((await logged(async () => d.op.prepareGuardian(ctx, await setUpBody()))).out).toBe('GUARDIAN_SIGNED_BEFORE')
    // One signed for the module it leaves says nothing of the one it goes to.
    const leaves = released({ on: [RECOVERY_MODULE], held: { [RECOVERY_MODULE]: holding } }, { recoveryNonce: '0' })
    expect(await leaves.op.prepareGuardian(ctx, await setUpBody())).toMatchObject({ module: LONG, guardians: [FILE] })
  })

  test('nor does it come back with the module, where that one kept it while it was off: nothing is turned on over it', async () => {
    const holds = { ...holding, nonce: 4n }
    const d = released({ ...off, held: { [RECOVERY_MODULE]: holds } })
    // With that file, and with a new one.
    for (const body of [await setUpBody(), await setUpOf(other)]) expect((await logged(async () => d.op.prepareGuardian(ctx, body))).out).toBe('GUARDIAN_KEPT')
    // The same of the module that the account would go on to.
    const next = released({ on: [RECOVERY_MODULE], held: { [RECOVERY_MODULE]: { ...holding, guardians: [other.address as Address] }, [LONG]: holding } }, { module: LONG, recoveryNonce: '0' })
    expect((await logged(async () => next.op.prepareGuardian(ctx, await setUpOf(other)))).out).toBe('GUARDIAN_BLOCKED')
    // And when it is there only once the set-up of a new file was signed.
    const late = released(off)
    const t = await late.op.prepareGuardian(ctx, await setUpOf(other))
    Object.assign(late.w.chain.held.get(RECOVERY_MODULE)!, holds)
    expect((await logged(() => late.op.submitGuardian(ctx, approve(live, t)))).out).toBe('GUARDIAN_STALE')
    expect([d.w.sent, next.w.sent, late.w.sent]).toEqual([[], [], []])
  })

  test('kept while the set-up was being signed: asked again before it is sent, and as the last thing before it leaves', async () => {
    const d = operator(off)
    const t = await d.op.prepareGuardian(ctx, await setUpBody())
    d.acc.recoverySigned = [{ ...kept, at: '2026-12-29T10:00:00Z' }]
    expect((await logged(() => d.op.submitGuardian(ctx, approve(live, t)))).out).toBe('GUARDIAN_SIGNED_BEFORE')
    // That approval was not spent on it.
    delete d.acc.recoverySigned
    d.w.set({ queued: async () => void (d.acc.recoverySigned = [{ ...kept, at: '2026-12-29T10:00:00Z' }]) })
    expect((await logged(() => d.op.submitGuardian(ctx, approve(live, t)))).out).toBe('GUARDIAN_SIGNED_BEFORE')
    expect([d.w.sent, d.acc.guardian]).toEqual([[], undefined])
  })
})

describe('the watch says when one can start again (#648)', () => {
  const back = { on: [RECOVERY_MODULE], held: { [RECOVERY_MODULE]: { ...holding, nonce: 4n } } }

  test('its module is on with that file: one alert, and another one only after it was off', async () => {
    const d = released({ on: [LONG], held: { [LONG]: holding, [RECOVERY_MODULE]: { ...holding, nonce: 4n } } })
    expect((await watched(d)).alerts).toEqual([])
    const turn = (on: Address[]) => void (d.w.chain.modules = on)
    turn([RECOVERY_MODULE])
    const said = await watched(d)
    expect(said.alerts).toEqual([expect.stringMatching(/^\[alert\] .*chain 8453: module 0x088f.* nonce 4 .*still good.*\(invalidateNonce\)$/)])
    // A whole address is redacted from the log, and what is told has to be found by somebody.
    expect(said.alerts[0]).not.toMatch(/0x[0-9a-fA-F]{40}/)
    expect(d.disk.saves.at(-1)!.recoverySigned).toMatchObject([{ ...kept, live: true }])
    expect((await watched(d)).alerts).toEqual([])
    turn([LONG])
    expect((await watched(d)).alerts).toEqual([])
    expect(d.acc.recoverySigned![0]!.live).toBeUndefined()
    turn([RECOVERY_MODULE])
    expect((await watched(d)).alerts).toHaveLength(1)
  })

  test('on with another file, or with its nonce spent, it can start nothing and nothing is said', async () => {
    for (const held of [{ guardians: [other.address as Address], threshold: 1n, nonce: 4n }, { ...holding, nonce: 5n }]) expect((await watched(released({ ...back, held: { [RECOVERY_MODULE]: held } }))).alerts).toEqual([])
  })

  test('a module that does not answer changes nothing, and the pass is not a whole one', async () => {
    const d = released({ ...back, unread: [RECOVERY_MODULE], said: true }, { live: true })
    const said = await watched(d)
    expect([said.alerts, d.acc.recoverySigned![0]!.live, d.op.recoveriesView().passAt]).toEqual([[], true, null])
    d.w.set({ unread: [] })
    await watched(d)
    expect(d.op.recoveriesView().passAt).toBe(new Date(T0).toISOString())
    // Also when it is this look alone that fails.
    const alone = released(back)
    Object.assign(alone.w.recovery, { read: async () => ({ kind: 'unread', error: 'HTTP 503' }) })
    expect([(await watched(alone)).alerts, alone.op.recoveriesView().passAt, alone.acc.recoverySigned]).toMatchObject([[], null, [kept]])
  })

  test('signed for a nonce that is still ahead it starts nothing: told when the module gets there, and once', async () => {
    const d = released({ ...back, held: { [RECOVERY_MODULE]: { ...holding, nonce: 3n } } })
    const at = async (nonce: bigint) => {
      d.w.chain.held.get(RECOVERY_MODULE)!.nonce = nonce
      const { alerts } = await watched(d)
      return [alerts.length, !!d.acc.recoverySigned![0]!.live]
    }
    expect(await at(3n)).toEqual([0, false])
    expect(await at(4n)).toEqual([1, true])
    // A node that is behind for one pass does not make it news again.
    expect([await at(3n), await at(4n)]).toEqual([[0, true], [0, true]])
  })

  /** Passes five minutes apart, on the module that is on and with the disk full or not: alerts, `live` after it, and whether that pass was a whole one. */
  const passes = (d: ReturnType<typeof operator>) => {
    let now = T0
    return async (on: Address, disk: 'full' | 'ok') => {
      now += 300_000
      d.disk.full = disk === 'full'
      d.w.chain.modules = [on]
      const { alerts } = await watched(d, now)
      return [alerts.length, !!d.acc.recoverySigned![0]!.live, d.op.recoveriesView().passAt === new Date(now).toISOString()]
    }
  }
  const both = { held: { [LONG]: holding, [RECOVERY_MODULE]: { ...holding, nonce: 4n } } }

  test('what is not written is as it was: a restart does not find it said when it was not', async () => {
    const d = released({ on: [LONG], ...both }, { live: true })
    const pass = passes(d)
    // It can start no more, and that is not written: tried again in the next pass.
    expect(await pass(LONG, 'full')).toEqual([0, true, false])
    expect(await pass(LONG, 'ok')).toEqual([0, false, true])
    expect(d.disk.saves.at(-1)!.recoverySigned![0]).not.toHaveProperty('live')
    // It can again: told each time until it is written that it was.
    expect(await pass(RECOVERY_MODULE, 'full')).toEqual([1, false, false])
    expect(await pass(RECOVERY_MODULE, 'ok')).toEqual([1, true, true])
    expect(await pass(RECOVERY_MODULE, 'ok')).toEqual([0, true, true])
    expect(d.disk.saves.at(-1)!.recoverySigned).toMatchObject([{ ...kept, live: true }])
  })

  test('off for one pass that could not be written, and on again: told, and once', async () => {
    const d = released({ on: [RECOVERY_MODULE], ...both }, { live: true })
    const pass = passes(d)
    expect(await pass(RECOVERY_MODULE, 'ok')).toEqual([0, true, true])
    expect(await pass(LONG, 'full')).toEqual([0, true, false])
    // Also when that it is on again cannot be written either.
    expect(await pass(RECOVERY_MODULE, 'full')).toEqual([1, true, false])
    expect(await pass(RECOVERY_MODULE, 'ok')).toEqual([1, true, true])
    expect(await pass(RECOVERY_MODULE, 'ok')).toEqual([0, true, true])
  })

  test('one that cannot be looked at does not keep the next from being told, and the pass is not a whole one', async () => {
    const d = released(back)
    d.acc.recoverySigned!.unshift({ ...kept, module: LONG, recoveryNonce: '0', at: '2026-12-29T09:00:00Z' })
    const read = d.w.recovery.read.bind(d.w.recovery)
    Object.assign(d.w.recovery, { read: async (...a: Parameters<typeof read>) => (a[2] === LONG ? Promise.reject(new Error('out of gas')) : read(...a)) })
    const said = await watched(d)
    expect([said.alerts.length, d.op.recoveriesView().passAt, d.acc.recoverySigned]).toMatchObject([1, null, [{ module: LONG }, { ...kept, live: true }]])
    expect(said.lines.some((l) => /was not looked at: .*out of gas/.test(l))).toBe(true)
  })

  test('with recoveries off for everybody it is looked at and told all the same', async () => {
    const d = released(back)
    Object.assign(d.flags, { guardian_recovery: false, approve_any_passkey: false, second_passkey_live: false })
    expect((await watched(d)).alerts).toHaveLength(1)
  })

  test('of another chain, it is that operator that looks', async () => {
    const d = released(back, { chainId: 143 })
    expect([(await watched(d)).alerts, d.acc.recoverySigned]).toMatchObject([[], [{ chainId: 143 }]])
  })
})
