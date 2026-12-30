import { describe, expect, test } from 'bun:test'
import { getAddress, type Hex } from 'viem'
import type { Address } from '@mamoru/domain'
import { address, baseRegistry } from '@mamoru/registry'
import { RECOVERY_MODULE, recoveryTypedData } from '@mamoru/account/guardian'
import { BackupOwnerRefusal } from '../src/backup-owner.ts'
import { type RecoveryRecord } from '../src/guardian-recovery.ts'
import { GUARDIAN_MAX_OWN } from '../src/guardian.ts'
import { account, code, DAY, file, fresh, holding, later, live, LONG, owner, recoverBody, SAFE, SAFE7579, SENTINEL, setUpBody, SIGNER, T0, waiting, world, type World } from './guardian-world.ts'
import { approve, coordinates } from './recovery-fork-world.ts'

// otto/mamoru#615: the relays on accounts of either recovery module, against a node that keeps each module's own state and
// runs the calls it is sent. The same on forks: guardian-wait-fork.test.ts.

describe('the module an account has, and its wait (#615)', () => {
  test('the status says which module is on and its wait, read once from its code', async () => {
    const w = world({ on: [LONG], held: { [LONG]: holding } })
    for (let i = 0; i < 3; i++) expect(await w.guardian.status(account)).toMatchObject({ module: LONG.toLowerCase(), waitSeconds: 14 * DAY, guardians: [file.address.toLowerCase()] })
    expect(w.codes).toEqual([LONG])
    expect(await world({ held: { [RECOVERY_MODULE]: holding } }).guardian.status(account)).toMatchObject({ module: RECOVERY_MODULE.toLowerCase(), waitSeconds: 7 * DAY })
  })

  test('a module whose code is not the pinned one: the status has no wait, and nothing is set up on it', async () => {
    const w = world({ on: [LONG], held: { [LONG]: holding }, codeOf: () => '0x6080' })
    expect(await w.guardian.status(account)).toMatchObject({ module: LONG.toLowerCase(), waitSeconds: null })
    expect(await code(world({ on: [], codeOf: () => '0x6080' }).guardian.prepareSetup(account, await setUpBody()))).toBe('GUARDIAN_READ_UNAVAILABLE')
  })

  test('new set-ups go on the module the registry names, with its wait in the answer', async () => {
    for (const [registry, module, days] of [[baseRegistry, RECOVERY_MODULE, 7], [later, LONG, 14]] as const) {
      const w = world({ on: [], registry })
      const p = await w.guardian.prepareSetup(account, await setUpBody())
      expect(p).toMatchObject({ module, waitSeconds: days * DAY, guardians: [file.address], enables: true })
      expect(p.from).toBeUndefined()
      expect((await w.guardian.submit(account, 'setup', approve(live, p))).status).toMatchObject({ module: module.toLowerCase(), waitSeconds: days * DAY, guardians: [file.address.toLowerCase()] })
    }
  })
})

describe('a Safe with modules Mamoru did not turn on (#615)', () => {
  const stranger = getAddress(`0x${'d0'.repeat(20)}`) as Address

  test('a module that is not in the registry reaches the status: never read as "no recovery"', async () => {
    const s = await world({ on: [stranger] }).guardian.status(account)
    expect(s).toMatchObject({ moduleEnabled: false, request: null, moduleProblem: { code: 'UNKNOWN_MODULE', modules: [stranger.toLowerCase()] } })
    // Beside the account's own module too; and nothing is said of an account with only that one.
    expect(await world({ on: [stranger, RECOVERY_MODULE], held: { [RECOVERY_MODULE]: holding } }).guardian.status(account)).toMatchObject({ guardians: [file.address.toLowerCase()], moduleProblem: { modules: [stranger.toLowerCase()] } })
    expect(await world({ held: { [RECOVERY_MODULE]: holding } }).guardian.status(account)).not.toHaveProperty('moduleProblem')
  })

  test('the 14-day module turned on outside Mamoru, with a request: the status shows it, alone or beside the 7-day one', async () => {
    const request = { module: LONG.toLowerCase(), newOwners: [owner.address.toLowerCase()], newThreshold: '1', approvals: '1', executeAfter: waiting.request.executeAfter.toString() }
    expect(await world({ registry: baseRegistry, on: [LONG], held: { [LONG]: waiting } }).guardian.status(account)).toMatchObject({ module: LONG.toLowerCase(), waitSeconds: 14 * DAY, request })
    const both = await world({ registry: baseRegistry, on: [RECOVERY_MODULE, LONG], held: { [RECOVERY_MODULE]: holding, [LONG]: waiting } }).guardian.status(account)
    // The account's own is the first of the two: the request says which one it waits on.
    expect(both).toMatchObject({ module: RECOVERY_MODULE.toLowerCase(), request, moduleProblem: { code: 'UNKNOWN_MODULE', modules: [] } })
  })
})

describe('moving from the 7-day module to the 14-day one', () => {
  test('one approval: the file changes module, the old one is off and empty', async () => {
    const w = world({ held: { [RECOVERY_MODULE]: holding } })
    const p = await w.guardian.prepareSetup(account, await setUpBody())
    expect(p).toMatchObject({ module: LONG, from: { module: RECOVERY_MODULE, prev: SENTINEL, guardians: [file.address] }, guardians: [file.address] })
    const done = await w.guardian.submit(account, 'setup', approve(live, p))
    expect(done.status).toMatchObject({ module: LONG.toLowerCase(), waitSeconds: 14 * DAY, guardians: [file.address.toLowerCase()], guardianThreshold: '1' })
    expect(w.sent).toEqual([SAFE])
    expect(w.chain.modules).toEqual([LONG, SAFE7579])
    expect(w.chain.held.get(RECOVERY_MODULE)).toMatchObject({ guardians: [], threshold: 0n })
    expect(await code(w.guardian.prepareSetup(account, await setUpBody()))).toBe('GUARDIAN_PRESENT')
  })

  test('with today\'s registry nobody moves: the file is already there', async () => {
    expect(await code(world({ registry: baseRegistry, held: { [RECOVERY_MODULE]: holding } }).guardian.prepareSetup(account, await setUpBody()))).toBe('GUARDIAN_PRESENT')
  })

  test('never to a shorter wait: an account on the 14-day module keeps it, and what is added goes there', async () => {
    const other = getAddress(`0x${'0c'.repeat(20)}`) as Address
    expect(await code(world({ registry: baseRegistry, on: [LONG], held: { [LONG]: holding } }).guardian.prepareSetup(account, await setUpBody()))).toBe('GUARDIAN_PRESENT')
    const w = world({ registry: baseRegistry, on: [LONG] })
    expect(await w.guardian.prepareSetup(account, await setUpBody())).toMatchObject({ module: LONG, enables: false, waitSeconds: 14 * DAY })
    expect(await code(world({ registry: baseRegistry, on: [LONG], held: { [LONG]: { guardians: [other], threshold: 2n } } }).guardian.prepareSetup(account, await setUpBody()))).toBe('GUARDIAN_BLOCKED')
  })

  test('not while a recovery waits, on whichever module, nor onto a module that already holds something for this Safe', async () => {
    expect(await code(world({ held: { [RECOVERY_MODULE]: holding, [LONG]: { ...waiting, guardians: [], threshold: 0n } } }).guardian.prepareSetup(account, await setUpBody()))).toBe('GUARDIAN_BLOCKED')
    expect(await code(world({ on: [], held: { [RECOVERY_MODULE]: waiting } }).guardian.prepareSetup(account, await setUpBody()))).toBe('GUARDIAN_BLOCKED')
    expect(await code(world({ on: [], held: { [LONG]: { threshold: 1n } } }).guardian.prepareSetup(account, await setUpBody()))).toBe('GUARDIAN_BLOCKED')
    expect(await code(world({ held: { [RECOVERY_MODULE]: waiting } }).guardian.prepareSetup(account, await setUpBody()))).toBe('GUARDIAN_BLOCKED')
    expect(await code(world({ held: { [RECOVERY_MODULE]: holding, [LONG]: { guardians: [getAddress(`0x${'0c'.repeat(20)}`) as Address], threshold: 1n } } }).guardian.prepareSetup(account, await setUpBody()))).toBe('GUARDIAN_BLOCKED')
  })
})

describe('a recovery on the 14-day module', () => {
  test('cancel and removal are sent to the module that is on', async () => {
    const w = world({ on: [LONG], held: { [LONG]: waiting } })
    const c = await w.guardian.prepareCancel(account, { module: LONG })
    expect([c.module, c.tx.to]).toEqual([LONG, LONG])
    expect((await w.guardian.submit(account, 'cancel', approve(live, c))).status).toMatchObject({ request: null })
    const r = await w.guardian.prepareRemove(account, { guardian: file.address })
    expect([r.module, r.tx.to]).toEqual([LONG, LONG])
    expect((await w.guardian.submit(account, 'remove', approve(live, r))).status).toMatchObject({ guardians: [] })
  })

  test('with both modules on, a request on either one can be cancelled; no recovery starts there', async () => {
    const w = world({ on: [RECOVERY_MODULE, LONG], held: { [RECOVERY_MODULE]: holding, [LONG]: waiting } })
    const c = await w.guardian.prepareCancel(account, { module: LONG })
    expect(c.module).toBe(LONG)
    expect((await w.guardian.submit(account, 'cancel', approve(live, c))).state).toBe('done')
    expect(w.chain.held.get(LONG)!.request).toBeNull()
    expect(await code(w.recovery.prepare({ accountKey: 'k', safe: SAFE }, await recoverBody(7 * DAY)))).toBe('RECOVERY_NOT_GUARDIAN')
  })

  test('two that wait: each is cancelled by its module, and the answer to the first still shows the second', async () => {
    const later = { ...waiting, request: { ...waiting.request, executeAfter: waiting.request.executeAfter + 9n } }
    const w = world({ on: [RECOVERY_MODULE, LONG], held: { [RECOVERY_MODULE]: waiting, [LONG]: later } })
    const s = await w.guardian.status(account)
    expect((s as { requests?: { module: string }[] }).requests?.map((q) => q.module)).toEqual([RECOVERY_MODULE.toLowerCase(), LONG.toLowerCase()])
    const c = await w.guardian.prepareCancel(account, { module: LONG.toLowerCase() })
    expect([c.module, c.tx.to]).toEqual([LONG, LONG])
    const done = await w.guardian.submit(account, 'cancel', approve(live, c))
    expect(done.status).toMatchObject({ request: { module: RECOVERY_MODULE.toLowerCase(), executeAfter: waiting.request.executeAfter.toString() } })
    expect(done.status).not.toHaveProperty('requests')
    expect(done.cancelled).toEqual({ module: LONG.toLowerCase(), executeAfter: later.request.executeAfter.toString() })
    expect(await code(w.guardian.prepareCancel(account, { module: LONG }))).toBe('NO_RECOVERY_PENDING')
    expect(await code(w.guardian.prepareCancel(account, { module: SAFE7579 }))).toBe('BAD_REQUEST')
  })

  test('two that wait have a cancel each, and none takes the place of the other; one that the Safe can no longer run holds up nothing else', async () => {
    const w = world({ on: [RECOVERY_MODULE, LONG], held: { [RECOVERY_MODULE]: waiting, [LONG]: waiting } })
    const [a, b] = [await w.guardian.prepareCancel(account, { module: RECOVERY_MODULE }), await w.guardian.prepareCancel(account, { module: LONG })]
    expect([w.guardian.held(), a.prepareId === b.prepareId, a.tx.nonce === b.tx.nonce]).toEqual([2, false, true])
    expect((await w.guardian.submit(account, 'cancel', approve(live, a))).state).toBe('done')
    // Both spend the same nonce of the Safe: the second is approved again.
    expect(await code(w.guardian.submit(account, 'cancel', approve(live, b)))).toBe('GUARDIAN_STALE')
    const again = await w.guardian.prepareCancel(account)
    expect([again.module, (await w.guardian.submit(account, 'cancel', approve(live, again))).state]).toEqual([LONG, 'done'])

    const one = world({ on: [LONG], held: { [LONG]: waiting } })
    const c = await one.guardian.prepareCancel(account)
    one.chain.held.get(LONG)!.request = null
    expect(await code(one.guardian.prepareRemove(account, { guardian: file.address }))).toBe('ok')
    // Nothing waits, so there is nothing to cancel: nothing sent and nothing spent, and the removal is still held.
    expect([one.guardian.held(), await code(one.guardian.submit(account, 'cancel', approve(live, c))), one.guardian.held(), one.sent]).toEqual([2, 'NO_RECOVERY_PENDING', 2, []])

    // As many as an account can have for one module, and the one of the other module stays.
    const many = world({ on: [RECOVERY_MODULE, LONG], held: { [RECOVERY_MODULE]: waiting, [LONG]: waiting } })
    const kept = await many.guardian.prepareCancel(account, { module: LONG })
    for (let n = 0n; n <= GUARDIAN_MAX_OWN; n++) {
      many.chain.nonce = 20n + n
      await many.guardian.prepareCancel(account, { module: RECOVERY_MODULE })
    }
    many.chain.nonce = BigInt(kept.tx.nonce)
    expect([many.guardian.held(), await code(many.guardian.submit(account, 'cancel', approve(live, kept)))]).toEqual([GUARDIAN_MAX_OWN + 1, 'ok'])
  })

  test('a cancel that names no module: the one that waits, on whichever, with its end; with two, or none seen, nothing is chosen', async () => {
    const ends = waiting.request.executeAfter
    for (const [mine, other] of [[LONG, RECOVERY_MODULE], [RECOVERY_MODULE, LONG]] as const) {
      // On or off, and with the other one, or the one the account has on, not answering.
      for (const o of [{ on: [mine] }, { on: [other] }, { on: [mine], unread: [other] }, { on: [other], unread: [other] }]) {
        const w = world({ ...o, held: { [mine]: waiting } })
        const c = await w.guardian.prepareCancel(account)
        expect([c.module, c.tx.to, c.executeAfter]).toEqual([mine, mine, ends.toString()])
        expect(await w.guardian.submit(account, 'cancel', approve(live, c))).toMatchObject({ state: 'done', cancelled: { module: mine.toLowerCase(), executeAfter: ends.toString() } })
        expect(w.chain.held.get(mine)!.request).toBeNull()
      }
    }
    // The same end, or another: it is not for the operator to say which one the owner was shown.
    for (const more of [0n, 9n]) expect(await code(world({ held: { [RECOVERY_MODULE]: waiting, [LONG]: { ...waiting, request: { ...waiting.request, executeAfter: ends + more } } } }).guardian.prepareCancel(account))).toBe('RECOVERY_NOT_NAMED')
    expect(await code(world({ held: { [RECOVERY_MODULE]: holding } }).guardian.prepareCancel(account))).toBe('NO_RECOVERY_PENDING')
    expect(await code(world({ held: { [RECOVERY_MODULE]: holding }, unread: [LONG] }).guardian.prepareCancel(account))).toBe('GUARDIAN_READ_UNAVAILABLE')
  })

  test('the module the account has on does not answer: the status still says the recovery that waits on the other, and nothing else starts', async () => {
    const w = world({ on: [LONG], held: { [LONG]: holding, [RECOVERY_MODULE]: waiting }, unread: [LONG] })
    expect(await w.guardian.status(account)).toMatchObject({ state: 'not-read', request: { module: RECOVERY_MODULE.toLowerCase(), executeAfter: waiting.request.executeAfter.toString() }, modulesNotRead: [LONG.toLowerCase()] })
    expect(await code(w.guardian.prepareSetup(account, await setUpBody()))).toBe('GUARDIAN_READ_UNAVAILABLE')
    expect(await code(w.guardian.prepareRemove(account, { guardian: file.address }))).toBe('GUARDIAN_READ_UNAVAILABLE')
    expect(await code(w.recovery.prepare({ accountKey: 'k', safe: SAFE }, await recoverBody(14 * DAY)))).toBe('RECOVERY_READ_UNAVAILABLE')
    // Read, and the other one was not: what was seen waiting stops them too.
    w.set({ unread: [RECOVERY_MODULE], said: true })
    w.chain.held.get(LONG)!.request = waiting.request
    expect(await w.guardian.status(account)).toMatchObject({ state: 'deployed', request: { module: LONG.toLowerCase() }, modulesNotRead: [RECOVERY_MODULE.toLowerCase()] })
    expect(await code(w.guardian.prepareRemove(account, { guardian: file.address }))).toBe('RECOVERY_PENDING')
    expect(await code(w.recovery.prepare({ accountKey: 'k', safe: SAFE }, await recoverBody(14 * DAY)))).toBe('RECOVERY_PENDING')
  })

  test('a cancel is not held up by the other module, on or off, that does not answer', async () => {
    const w = world({ on: [LONG], held: { [LONG]: waiting }, unread: [RECOVERY_MODULE] })
    const c = await w.guardian.prepareCancel(account, { module: LONG })
    expect(await w.guardian.submit(account, 'cancel', approve(live, c))).toMatchObject({ state: 'done', status: { state: 'not-read' } })
    // Off, a request still waits there and is still cancelled there.
    const off = world({ on: [LONG], held: { [LONG]: holding, [RECOVERY_MODULE]: waiting } })
    const c7 = await off.guardian.prepareCancel(account, { module: RECOVERY_MODULE })
    expect((await off.guardian.submit(account, 'cancel', approve(live, c7))).status).toMatchObject({ request: null, module: LONG.toLowerCase() })
  })

  test('a recovery that waits on the module that is off holds up a removal and a new recovery', async () => {
    const w = world({ on: [RECOVERY_MODULE], held: { [RECOVERY_MODULE]: holding, [LONG]: { ...waiting, guardians: [], threshold: 0n } } })
    expect(await code(w.guardian.prepareRemove(account, { guardian: file.address }))).toBe('RECOVERY_PENDING')
    expect(await code(w.recovery.prepare({ accountKey: 'k', safe: SAFE }, await recoverBody(7 * DAY)))).toBe('RECOVERY_PENDING')
    w.chain.held.get(LONG)!.request = null
    expect(await code(w.guardian.prepareRemove(account, { guardian: file.address }))).toBe('ok')
    expect(await code(w.recovery.prepare({ accountKey: 'k', safe: SAFE }, await recoverBody(7 * DAY)))).toBe('ok')
  })

  test('the text the file signs says the wait of the account: another one is refused, and so is one no module has', async () => {
    const w = world({ on: [LONG], held: { [LONG]: holding } })
    expect(await w.recovery.prepare({ accountKey: 'k', safe: SAFE }, await recoverBody(14 * DAY))).toMatchObject({ module: LONG, waitSeconds: 14 * DAY })
    expect(await code(w.recovery.prepare({ accountKey: 'k', safe: SAFE }, await recoverBody(7 * DAY)))).toBe('RECOVERY_STALE')
    expect(await code(w.recovery.prepare({ accountKey: 'k', safe: SAFE }, await recoverBody(15 * DAY)))).toBe('RECOVERY_PROOF_REFUSED')
    const seven = world({ held: { [RECOVERY_MODULE]: holding } })
    expect(await code(seven.recovery.prepare({ accountKey: 'k', safe: SAFE }, await recoverBody(14 * DAY)))).toBe('RECOVERY_STALE')
  })

  test('the file signs for that module: a signature for the other one is refused; an account that changed module since is stale', async () => {
    const signed = (nonce: string, module: Address) => file.signTypedData(recoveryTypedData({ chainId: 8453, safe: SAFE, newOwners: [owner.address], nonce: BigInt(nonce), module }))
    const w = world({ on: [LONG], held: { [LONG]: holding } })
    const t = await w.recovery.prepare({ accountKey: 'k', safe: SAFE }, await recoverBody(14 * DAY))
    expect(await code(w.recovery.request({ accountKey: 'k', safe: SAFE }, { prepareId: t.prepareId, signature: await signed(t.recoveryNonce, RECOVERY_MODULE) }, () => {}))).toBe('BAD_SIGNATURE')
    const t2 = await w.recovery.prepare({ accountKey: 'k', safe: SAFE }, await recoverBody(14 * DAY))
    w.chain.modules = [RECOVERY_MODULE, SAFE7579]
    Object.assign(w.chain.held.get(RECOVERY_MODULE)!, holding)
    expect(await code(w.recovery.request({ accountKey: 'k', safe: SAFE }, { prepareId: t2.prepareId, signature: await signed(t2.recoveryNonce, LONG) }, () => {}))).toBe('RECOVERY_STALE')
    expect(w.sent).toEqual([])
  })

  test('a record is followed on its own module, and one without a module is the 7-day one\'s', async () => {
    const rec = { chainId: 8453, safe: SAFE, guardian: file.address, owner: owner.address, ...coordinates(fresh), recoveryNonce: '0', ownersBefore: [SIGNER], requestedAt: new Date(T0).toISOString(), state: 'waiting', executeAfter: String(T0 / 1000 + 14 * DAY) } as unknown as RecoveryRecord
    const block = { number: 100n, hash: `0x${'11'.repeat(32)}` as Hex, timestamp: BigInt(T0 / 1000) }
    const at = (w: ReturnType<typeof world>) => {
      const client = (w.recovery as unknown as { deps: { client: Record<string, unknown> } }).deps.client
      client.getBlock = async () => block
      return w.recovery
    }
    // The Safe turned the 14-day module off since: the request still waits there, and only there.
    const w = world({ on: [RECOVERY_MODULE], held: { [LONG]: waiting } })
    expect((await at(w).advance({ ...rec, module: LONG } as RecoveryRecord)).kind).toBe('wait')
    const old = world({ held: { [RECOVERY_MODULE]: waiting } })
    expect((await at(old).advance(rec)).kind).toBe('wait')
  })
})

describe('what the owner is told of a send (#615)', () => {
  const hash = `0x${'ab'.repeat(32)}` as Hex
  const refused = (p: Promise<unknown>) => p.then(() => ({ code: 'ok', status: 200, message: '', txHash: undefined }), (e: unknown) => (e instanceof BackupOwnerRefusal ? { code: e.code, status: e.status, message: e.message, txHash: e.txHash } : Promise.reject(e)))

  test('sent, and then the Safe could not be read or does not show it: not known, with the hash, never "nothing changed"', async () => {
    for (const action of ['setup', 'cancel', 'remove'] as const) {
      const held = action === 'setup' ? {} : { [LONG]: action === 'cancel' ? waiting : holding }
      const prepare = async (w: ReturnType<typeof world>) => (action === 'setup' ? w.guardian.prepareSetup(account, await setUpBody()) : action === 'cancel' ? w.guardian.prepareCancel(account, { module: LONG }) : w.guardian.prepareRemove(account, { guardian: file.address }))
      const on = action === 'setup' ? [] : [LONG]
      // The read after it fails, and no receipt of ours shows that the Safe ran it; one that was undone says nothing of the Safe now.
      for (const send of ['silent', 'lost', 'reverted'] as const) {
        const w: ReturnType<typeof world> = world({ on, held, send, landing: () => w.set({ unread: [LONG] }) })
        const e = await refused(w.guardian.submit(account, action, approve(live, await prepare(w))))
        expect(e).toMatchObject({ status: 503, code: 'GUARDIAN_UNKNOWN', txHash: hash })
        expect(e.message).toContain(hash)
        expect(e.message).not.toContain('nothing changed')
        // An undone one is confirmed to be: what is not known is the account.
        expect([e.message.includes('did not go through'), e.message.includes('not confirmed yet')]).toEqual([send === 'reverted', send !== 'reverted'])
        // Not known: the account is looked at first.
        expect(e.message).toMatch(/the approval is used up.*look at (it|your account) again.*before you approve once more$/)
      }
      // The receipt shows that the Safe ran this hash: done, whatever can be read after it.
      const ran: ReturnType<typeof world> = world({ on, held, landing: () => ran.set({ unread: [LONG] }) })
      expect(await ran.guardian.submit(account, action, approve(live, await prepare(ran)))).toMatchObject({
        state: 'done',
        txHash: hash,
        status: { state: 'not-read' },
        ...(action === 'cancel' ? { cancelled: { module: LONG.toLowerCase(), executeAfter: waiting.request.executeAfter.toString() } } : action === 'remove' ? { remaining: '0' } : {}),
      })
      // Read, and it is not there yet: it may still land.
      const late = world({ on, held, send: 'lost' })
      expect(await refused(late.guardian.submit(account, action, approve(live, await prepare(late))))).toMatchObject({ status: 503, code: 'GUARDIAN_UNKNOWN', txHash: hash })
      // Never signed, or its own receipt says that it did nothing: nothing changed.
      for (const send of ['refused', 'reverted'] as const) {
        const w = world({ on, held, send })
        const e = await refused(w.guardian.submit(account, action, approve(live, await prepare(w))))
        expect(e).toMatchObject({ status: 502, code: 'GUARDIAN_SEND_FAILED' })
        const what = action === 'cancel' ? 'the cancel' : 'this change'
        expect(e.message).toBe(`${action === 'cancel' ? 'the recovery still waits' : 'nothing changed on your account'}: ${what} ${send === 'refused' ? 'was not sent' : 'was sent and did not go through'}, and the approval is used up. Approve again${action === 'cancel' ? ' now' : ''}`)
      }
      // Never sent, and the account not read since: nothing is said of what is on it.
      const unsent: ReturnType<typeof world> = world({ on, held, send: 'refused', landing: () => unsent.set({ unread: [LONG] }) })
      const e = await refused(unsent.guardian.submit(account, action, approve(live, await prepare(unsent))))
      expect(e).toMatchObject({ status: 502, code: 'GUARDIAN_SEND_FAILED' })
      expect(e.message).toMatch(/was not sent, and the approval is used up\. Your account could not be read just now: look at it again before you approve once more$/)
      expect(e.message).not.toMatch(/still waits|nothing changed/)
    }
  })

  test('a cancel is done only when it ran, and names the recovery it stopped: not when that was gone before, nor when the chain only shows none', async () => {
    const gone = world({ on: [LONG], held: { [LONG]: waiting } })
    const c = await gone.guardian.prepareCancel(account, { module: LONG })
    gone.chain.held.get(LONG)!.request = null
    await expect(gone.guardian.submit(account, 'cancel', approve(live, c))).rejects.toMatchObject({ status: 409, code: 'NO_RECOVERY_PENDING', message: 'nothing was cancelled: no recovery waits there, by what was read just now. If your account still shows one, cancel it again in a minute' })
    // Nothing was sent and the approval is held: it goes when the read was wrong.
    expect([gone.sent, gone.guardian.held()]).toEqual([[], 1])
    gone.chain.held.get(LONG)!.request = waiting.request
    expect((await gone.guardian.submit(account, 'cancel', approve(live, c))).cancelled).toEqual({ module: LONG.toLowerCase(), executeAfter: waiting.request.executeAfter.toString() })
    const silent = world({ on: [LONG], held: { [LONG]: waiting }, send: 'silent' })
    expect(await code(silent.guardian.submit(account, 'cancel', approve(live, await silent.guardian.prepareCancel(account, { module: LONG }))))).toBe('GUARDIAN_UNKNOWN')
  })

  test('between the approval and the send: a request that started, a module turned on or a guardian added ends it, and nothing is sent', async () => {
    const stopped = async (o: World, change: (w: ReturnType<typeof world>) => void) => {
      const w = world(o)
      const p = await w.guardian.prepareSetup(account, await setUpBody())
      change(w)
      const c = await code(w.guardian.submit(account, 'setup', approve(live, p)))
      expect(w.sent).toEqual([])
      return c
    }
    const stranger = getAddress(`0x${'d0'.repeat(20)}`) as Address
    // On the module it uses, or on the other one, which is off.
    for (const m of [LONG, RECOVERY_MODULE]) expect(await stopped({ on: [] }, (w) => (w.chain.held.get(m)!.request = waiting.request))).toBe('RECOVERY_PENDING')
    expect(await stopped({ on: [] }, (w) => w.chain.modules.unshift(RECOVERY_MODULE))).toBe('GUARDIAN_STALE')
    expect(await stopped({ on: [] }, (w) => w.chain.modules.unshift(stranger))).toBe('GUARDIAN_STALE')
    expect(await stopped({ on: [] }, (w) => Object.assign(w.chain.held.get(LONG)!, { guardians: [stranger], threshold: 1n }))).toBe('GUARDIAN_STALE')
    expect(await stopped({ on: [RECOVERY_MODULE] }, (w) => Object.assign(w.chain.held.get(RECOVERY_MODULE)!, { guardians: [stranger], threshold: 1n }))).toBe('GUARDIAN_STALE')
    expect(await stopped({ on: [] }, (w) => w.set({ unread: [RECOVERY_MODULE] }))).toBe('GUARDIAN_READ_UNAVAILABLE')
  })

  test('a removal ends the same way, and so does one whose module is not the one that is on any more', async () => {
    const w = world({ on: [LONG], held: { [LONG]: holding, [RECOVERY_MODULE]: holding } })
    const p = await w.guardian.prepareRemove(account, { guardian: file.address })
    w.chain.held.get(RECOVERY_MODULE)!.request = waiting.request
    expect(await code(w.guardian.submit(account, 'remove', approve(live, p)))).toBe('RECOVERY_PENDING')
    w.chain.held.get(RECOVERY_MODULE)!.request = null
    const q = await w.guardian.prepareRemove(account, { guardian: file.address })
    w.chain.modules = [RECOVERY_MODULE, SAFE7579]
    expect(await code(w.guardian.submit(account, 'remove', approve(live, q)))).toBe('GUARDIAN_STALE')
    expect(w.sent).toEqual([])
  })
})

describe('a cancel stops the recovery it was approved for (#613)', () => {
  const at = { ...waiting, nonce: 1n }
  // Two guardians together put another request in the place of the one that waits. The Safe's own nonce does not move.
  const others = [
    { nonce: 2n, request: { ...at.request!, newOwners: [file.address], executeAfter: at.request!.executeAfter + 5n } },
    // In the same second.
    { nonce: 2n, request: { ...at.request!, newOwners: [file.address] } },
    // And after a reorg, for the same nonce.
    { nonce: 1n, request: { ...at.request!, newOwners: [file.address], executeAfter: at.request!.executeAfter + 5n } },
  ]

  test('with another one in its place nothing is sent, and that one is asked for on its own', async () => {
    for (const other of others) {
      const w = world({ held: { [RECOVERY_MODULE]: at } })
      const held = w.chain.held.get(RECOVERY_MODULE)!
      const c = await w.guardian.prepareCancel(account)
      Object.assign(held, other)
      const said = await w.guardian.submit(account, 'cancel', approve(live, c)).then(() => null, (e: { code: string; message: string }) => e)
      expect([said?.code, said?.message, w.sent]).toEqual(['GUARDIAN_STALE', 'another recovery waits on this account now: look at your account again and cancel that one', []])
      // Another approval, for the same transaction: the one from before is not good for it.
      const d = await w.guardian.prepareCancel(account)
      expect([d.safeTxHash === c.safeTxHash, d.prepareId === c.prepareId]).toEqual([true, false])
      expect(await code(w.guardian.submit(account, 'cancel', approve(live, c)))).toBe('GUARDIAN_STALE')
      expect((await w.guardian.submit(account, 'cancel', approve(live, d))).cancelled).toEqual({ module: RECOVERY_MODULE.toLowerCase(), executeAfter: other.request.executeAfter.toString() })
    }
  })
})

describe('asking again for a recovery that is in doubt (#615)', () => {
  const who = { accountKey: 'k', safe: SAFE }
  const same = { recoveryNonce: '0', guardian: file.address, owner: owner.address, module: LONG }
  const signed = (nonce: string, module: Address) => file.signTypedData(recoveryTypedData({ chainId: 8453, safe: SAFE, newOwners: [owner.address], nonce: BigInt(nonce), module }))

  test('with the same file and the same new passkey, while what was signed before has not landed', async () => {
    const w = world({ on: [LONG], held: { [LONG]: holding } })
    const ask = async (retry: Parameters<typeof w.recovery.prepare>[2]) => code(w.recovery.prepare(who, await recoverBody(14 * DAY), retry))
    expect(await ask(same)).toBe('ok')
    for (const over of [{ recoveryNonce: '1' }, { guardian: owner.address }, { owner: file.address }]) expect(await ask({ ...same, ...over })).toBe('RECOVERY_PENDING')
  })

  test('on an account that has another module on now: only while the first one can do nothing where it was signed for (#613)', async () => {
    const first = { ...same, module: RECOVERY_MODULE }
    const w = world({ on: [LONG], held: { [LONG]: holding, [RECOVERY_MODULE]: { ...holding, nonce: 4n } } })
    const ask = async (retry: Parameters<typeof w.recovery.prepare>[2]) => w.recovery.prepare(who, await recoverBody(14 * DAY), retry)
    // It landed there, or its module cannot be asked, or it is for another passkey.
    expect(await code(ask(first))).toBe('RECOVERY_PENDING')
    expect(await code(ask({ ...first, recoveryNonce: '4', owner: file.address }))).toBe('RECOVERY_PENDING')
    const down = world({ on: [LONG], held: { [LONG]: holding }, unread: [RECOVERY_MODULE], said: true })
    expect(await code(down.recovery.prepare(who, await recoverBody(14 * DAY), first))).toBe('RECOVERY_READ_UNAVAILABLE')

    const t = await ask({ ...first, recoveryNonce: '4' })
    expect(t).toMatchObject({ module: LONG, recoveryNonce: '0', waitSeconds: 14 * DAY })
    const kept: unknown[] = []
    // It lands while this one is being signed: read again at the send, and nothing of the second is written or sent.
    w.chain.held.get(RECOVERY_MODULE)!.nonce = 5n
    expect(await code(w.recovery.request(who, { prepareId: t.prepareId, signature: await signed('0', LONG) }, (r) => void kept.push(r)))).toBe('RECOVERY_PENDING')
    expect([kept, w.sent]).toEqual([[], []])
    w.chain.held.get(RECOVERY_MODULE)!.nonce = 4n
    const again = await ask({ ...first, recoveryNonce: '4' })
    await code(w.recovery.request(who, { prepareId: again.prepareId, signature: await signed('0', LONG) }, (r) => void kept.push(r)))
    expect(kept[0]).toMatchObject({ module: LONG, recoveryNonce: '0', owner: owner.address, state: 'sending' })
    expect(w.sent).toHaveLength(1)
  })
})
