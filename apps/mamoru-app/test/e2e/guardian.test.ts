import { describe, expect, test } from 'bun:test'
import { getAddress } from 'viem'
import { addOwnerTx, safeTxHashOf } from '@mamoru/account/backup-owner'
import { cancelRecoveryTx, guardianChangeTx, guardianSetupTx, RECOVERY_MODULE, revokeGuardianTx, type GuardianStatusJson } from '@mamoru/account/guardian'
import type { Address } from '@mamoru/domain'
import { baseRegistry } from '@mamoru/registry'
import { ApiRequestError } from '../../src/web/api/client.ts'
import { approveCancel, checkCancelPrepared, NO_CREDENTIAL, NOT_CONFIRMED, prepareCancel } from '../../src/web/lib/account-security.ts'
import { checkPrepared, type GuardianToSign } from '../../src/web/lib/guardian.ts'
import { approveRemoval } from '../../src/web/lib/signers.ts'
import { notOurs, ownCall } from '../own-call.ts'

// otto/mamoru#512: the browser checks a guardian prepare again before the passkey is asked.
const SAFE = getAddress('0x5262a1b0c0ffee00000000000000000000025ed0')
const FILE = getAddress('0x70997970c51812dc3a010c7d01b50e0d17dc79c8')
/** As the operator answers: a setup names its guardian. */
const as = (action: 'setup' | 'cancel', tx: ReturnType<typeof cancelRecoveryTx>, guardian = FILE): GuardianToSign => ({
  prepareId: 'p',
  action,
  safe: SAFE,
  chainId: 8453,
  safeTxHash: safeTxHashOf(SAFE, 8453, tx),
  tx: { to: tx.to, value: '0', data: tx.data, operation: tx.operation, nonce: tx.nonce.toString() },
  ...(action === 'setup' ? { guardian } : {}),
  expiresAt: 'x',
})

const LONG = getAddress('0x9BacD92F4687Db306D7ded5d4513a51EA05df25b')
const SENTINEL = getAddress('0x0000000000000000000000000000000000000001')
const DAY = 86_400

describe('guardian prepare, checked in the browser', () => {
  const setup = guardianSetupTx(SAFE, FILE, 2n, { registry: baseRegistry })
  test('exactly the setup for this file, or exactly the cancel, on this Safe', () => {
    expect(() => checkPrepared(as('setup', setup), SAFE, FILE)).not.toThrow()
    expect(() => checkCancelPrepared(as('cancel', cancelRecoveryTx(2n, RECOVERY_MODULE)), SAFE, RECOVERY_MODULE)).not.toThrow()
  })
  test('anything else is refused: an owner add, another file, another Safe, a wrong hash, a cancel posing as a setup', () => {
    expect(() => checkPrepared(as('setup', addOwnerTx(SAFE, FILE, 2n)), SAFE, FILE)).toThrow()
    expect(() => checkPrepared(as('setup', setup), SAFE, getAddress(`0x${'12'.repeat(20)}`))).toThrow()
    expect(() => checkPrepared(as('setup', setup), getAddress(`0x${'34'.repeat(20)}`), FILE)).toThrow()
    expect(() => checkPrepared({ ...as('setup', setup), safeTxHash: `0x${'00'.repeat(32)}` }, SAFE, FILE)).toThrow()
    const cancel = as('cancel', cancelRecoveryTx(2n, RECOVERY_MODULE))
    expect(() => checkPrepared(cancel, SAFE, FILE)).toThrow()
    expect(() => checkPrepared({ ...cancel, action: 'setup' }, SAFE, FILE)).toThrow()
    expect(() => checkPrepared({ ...as('setup', setup), action: 'cancel' }, SAFE, FILE)).toThrow()
    // The same Safe address on another chain: refused.
    expect(() => checkPrepared({ ...as('setup', setup), chainId: 143, safeTxHash: safeTxHashOf(SAFE, 143, setup) }, SAFE, FILE)).toThrow()
  })
})

describe('otto/mamoru#615: what an approval does, checked and named in the browser', () => {
  const evil = getAddress(`0x5a7e${'0e'.repeat(18)}`)
  const held = getAddress(`0x5a7e${'0a'.repeat(18)}`)
  /** As an operator that builds it, and says so, answers. */
  const setup = (add: Address[], leaves?: Address[], says: Partial<GuardianToSign> = {}): GuardianToSign => {
    const change = { module: RECOVERY_MODULE, enable: true, add, ...(leaves ? { from: { module: LONG, prev: SENTINEL, guardians: leaves } } : {}) }
    return { ...as('setup', guardianChangeTx(SAFE, change, 2n)), enables: true, module: RECOVERY_MODULE, waitSeconds: 7 * DAY, guardians: add, ...(change.from ? { from: change.from } : {}), ...says }
  }

  test('a guardian nobody asked for is refused, beside the file or in a move, and so is an answer that keeps it quiet', () => {
    for (const p of [setup([FILE, evil]), setup([evil]), setup([FILE, evil, held], [held]), setup([FILE, evil], undefined, { guardians: [FILE] }), setup([FILE, evil], [evil], { guardians: [FILE] }), setup([FILE, evil], [evil], { from: undefined })]) expect(() => checkPrepared(p, SAFE, FILE)).toThrow('could not confirm')
  })

  test('from the transaction itself: every guardian it adds, the module they go on and its wait, which must be the one it says', () => {
    const file = { adds: [{ address: FILE, asked: true }], module: RECOVERY_MODULE, waitSeconds: 7 * DAY }
    expect(checkPrepared(setup([FILE]), SAFE, FILE)).toEqual(file)
    // An operator from before otto/mamoru#615 says neither.
    expect(checkPrepared(as('setup', guardianSetupTx(SAFE, FILE, 2n, { registry: baseRegistry })), SAFE, FILE)).toEqual(file)
    for (const waitSeconds of [14 * DAY, 7 * DAY + 1, 0, '604800' as unknown as number, undefined]) expect(() => checkPrepared(setup([FILE], undefined, { waitSeconds }), SAFE, FILE)).toThrow('could not confirm')
  })

  test('never to a module that does not wait longer, whoever it takes along', () => {
    expect(() => checkPrepared(setup([held, FILE], [held]), SAFE, FILE)).toThrow('could not confirm')
  })
})

describe('otto/mamoru#615: the cancel is of the recovery the owner was shown', () => {
  const q = (module: Address, due: number) => ({ module: module.toLowerCase(), executeAfter: String(due), approvals: '1', newThreshold: '1', newOwners: [FILE] })
  const iso = (due: number) => new Date(due * 1000).toISOString()
  /** The module of an operator from before is absent. */
  const status = (...waiting: { module?: string }[]) => ({ state: 'deployed', request: waiting[0] ?? null, ...(waiting.length > 1 ? { requests: waiting } : {}) }) as unknown as GuardianStatusJson
  /** `s`: what the status answers, or null when it does not. `builds`: the module the operator's cancel is on, and its end when it says one. */
  const api = (s: GuardianStatusJson | null, builds: { on?: Address; end?: number } = {}) => {
    const asked: (string | undefined)[] = []
    return {
      asked,
      guardianStatus: async () => {
        asked.push('status')
        if (!s) throw new Error('HTTP 503')
        return s
      },
      guardianCancelPrepare: async (_k: string, { module }: { module?: string }) => {
        asked.push(module)
        const on = builds.on ?? getAddress(module!)
        return { ...as('cancel', cancelRecoveryTx(2n, on)), module: on, ...(builds.end !== undefined ? { executeAfter: String(builds.end) } : {}) }
      },
    }
  }
  const [SOON, LATE] = [1_797_000_000, 1_798_000_000]
  const unread = (...waiting: { module?: string }[]) => ({ state: 'not-read', ...(waiting[0] ? { request: waiting[0] } : {}), ...(waiting.length > 1 ? { requests: waiting } : {}), modulesNotRead: [LONG.toLowerCase()] }) as unknown as GuardianStatusJson

  test('with two that wait: the one of the module, or the one that ends then; the other one is never signed', async () => {
    const two = status(q(RECOVERY_MODULE, SOON), q(LONG, LATE))
    for (const [shown, module, reads] of [[{ module: LONG.toLowerCase() }, LONG, false], [{ executeAfter: iso(LATE) }, LONG, true], [{ executeAfter: iso(SOON) }, RECOVERY_MODULE, true]] as const) {
      const a = api(two)
      const ready = await prepareCancel(a, 'k', SAFE, shown)
      expect([ready.module, ready.prepared.module]).toEqual([module, module])
      expect(a.asked).toEqual([...(reads ? ['status'] : []), module])
    }
    // The answer is the cancel of the other, or of one that ends at another time.
    await expect(prepareCancel(api(two, { on: RECOVERY_MODULE }), 'k', SAFE, { module: LONG })).rejects.toThrow(NOT_CONFIRMED)
    await expect(prepareCancel(api(two, { on: LONG }), 'k', SAFE, { executeAfter: iso(SOON) })).rejects.toThrow(NOT_CONFIRMED)
    await expect(prepareCancel(api(two, { end: LATE }), 'k', SAFE, { executeAfter: iso(SOON) })).rejects.toThrow(NOT_CONFIRMED)
    expect((await prepareCancel(api(two, { end: SOON }), 'k', SAFE, { executeAfter: iso(SOON) })).module).toBe(RECOVERY_MODULE)
  })

  test('two that end at the same time: nobody guesses, and nothing is asked for', async () => {
    for (const s of [status(q(RECOVERY_MODULE, SOON), q(LONG, SOON)), unread(q(RECOVERY_MODULE, SOON), q(LONG, SOON))]) {
      const a = api(s)
      await expect(prepareCancel(a, 'k', SAFE, { executeAfter: iso(SOON) })).rejects.toThrow('Open Security and cancel each one there')
      expect(a.asked).toEqual(['status'])
    }
    // From Security, which shows one by its module, each is cancelled.
    for (const module of [LONG, RECOVERY_MODULE]) expect((await prepareCancel(api(null), 'k', SAFE, { module })).module).toBe(module)
  })

  test('the status does not say its module: the operator is asked without a name, and its answer must be the one that ends then', async () => {
    // No answer at all; the Safe not read; or read with another one, and the module of this one not.
    for (const s of [null, unread(), unread(q(RECOVERY_MODULE, SOON)), { ...status(q(RECOVERY_MODULE, SOON)), modulesNotRead: [LONG] } as GuardianStatusJson]) {
      const a = api(s, { on: LONG, end: LATE })
      expect((await prepareCancel(a, 'k', SAFE, { executeAfter: iso(LATE) })).module).toBe(LONG)
      expect(a.asked).toEqual(['status', undefined])
      // Another end, or an operator from before, which says none and knew one module: not what the owner was shown.
      for (const builds of [{ on: LONG, end: SOON }, { on: RECOVERY_MODULE }, { on: FILE, end: LATE }]) await expect(prepareCancel(api(s, builds), 'k', SAFE, { executeAfter: iso(LATE) })).rejects.toThrow(NOT_CONFIRMED)
    }
    // Not read, and the one the owner was shown was seen all the same: by its name.
    const seen = api(unread(q(RECOVERY_MODULE, SOON)))
    expect((await prepareCancel(seen, 'k', SAFE, { executeAfter: iso(SOON) })).module).toBe(RECOVERY_MODULE)
    expect(seen.asked).toEqual(['status', RECOVERY_MODULE])
  })

  test('one that is not there any more, or a module Mamoru does not know: nothing is asked for', async () => {
    const one = status(q(LONG, LATE))
    for (const [a, shown, says] of [
      [api(one), { executeAfter: iso(SOON) }, 'not waiting any more'],
      [api(status()), { executeAfter: iso(LATE) }, 'not waiting any more'],
      [api({ state: 'not-deployed' } as GuardianStatusJson), { executeAfter: iso(LATE) }, 'not waiting any more'],
      [api(status(q(FILE, LATE))), { executeAfter: iso(LATE) }, NOT_CONFIRMED],
      [api(one), { module: FILE }, NOT_CONFIRMED],
    ] as const) {
      await expect(prepareCancel(a, 'k', SAFE, shown)).rejects.toThrow(says)
      expect(a.asked.filter((x) => x !== 'status')).toEqual([])
    }
  })

  test('an operator from before names no module: the one it knew', async () => {
    const { module: _, ...old }: { module?: string } = q(RECOVERY_MODULE, SOON)
    for (const shown of [{ module: undefined }, { executeAfter: iso(SOON) }]) expect((await prepareCancel(api(status(old)), 'k', SAFE, shown)).module).toBe(RECOVERY_MODULE)
  })

  test('the cancel alone, labelled as one, on this Safe, on Base, with its own hash', () => {
    const ok = { ...as('cancel', cancelRecoveryTx(2n, LONG)), module: LONG }
    expect(() => checkCancelPrepared(ok, SAFE, LONG)).not.toThrow()
    expect(() => checkCancelPrepared(ok, SAFE, RECOVERY_MODULE)).toThrow(NOT_CONFIRMED)
    for (const over of [{ module: undefined }, { module: RECOVERY_MODULE }, { chainId: 143 }, { action: 'setup' as const }, { safeTxHash: `0x${'00'.repeat(32)}` as const }]) expect(() => checkCancelPrepared({ ...ok, ...over }, SAFE, LONG)).toThrow(NOT_CONFIRMED)
  })

  test('the last tap checks against the module kept from the first one: a whole cancel of the other recovery, right in itself, is refused before the passkey', async () => {
    const sent: unknown[] = []
    const w = { guardianCancel: async (_k: string, s: unknown) => (sent.push(s), { state: 'done' as const, status: status() }) }
    const ready = await prepareCancel(api(status(q(RECOVERY_MODULE, SOON), q(LONG, LATE))), 'k', SAFE, { module: LONG })
    const other = await prepareCancel(api(null), 'k', SAFE, { module: RECOVERY_MODULE })
    expect(() => checkCancelPrepared(other.prepared, SAFE, RECOVERY_MODULE)).not.toThrow()
    await expect(approveCancel(w, 'k', SAFE, { ...ready, prepared: other.prepared }, 'cred')).rejects.toThrow(NOT_CONFIRMED)
    // The one that was shown gets as far as the passkey, which this device does not have.
    await expect(approveCancel(w, 'k', SAFE, ready, undefined)).rejects.toThrow(NO_CREDENTIAL)
    expect(sent).toEqual([])
  })
})

describe('the Security panel sets up the recovery file in two parts (#512)', () => {
  test('prepare opens the picked file and checks the setup; the setup for another file is refused before the passkey', async () => {
    const { createRecoveryFile } = await import('../../src/web/lib/recovery-file.ts')
    const { prepareGuardianSetup } = await import('../../src/web/lib/guardian.ts')
    const file = await createRecoveryFile('blue-river-candle-42-agent', { n: 2 ** 10 })
    const other = getAddress(`0x${'12'.repeat(20)}`)
    const answer = (guardian: string) => async (url: string | URL | Request, init?: RequestInit) => {
      const path = String(url)
      const body = path.endsWith('/challenge')
        ? { nonce: 'nonce-0001-test', issuedAt: new Date().toISOString(), expiresAt: new Date(Date.now() + 60_000).toISOString(), guardian: file.address, message: '' }
        : as('setup', guardianSetupTx(SAFE, getAddress(guardian), 2n, { registry: baseRegistry }), getAddress(guardian))
      void init
      return new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } })
    }
    const real = globalThis.fetch
    try {
      globalThis.fetch = answer(file.address) as typeof fetch
      const ready = await prepareGuardianSetup('k', SAFE, JSON.parse(JSON.stringify(file.keystore)), 'blue-river-candle-42-agent')
      expect([ready.guardian, ready.adds]).toEqual([getAddress(file.address), [{ address: getAddress(file.address), asked: true }]])
      globalThis.fetch = answer(other) as typeof fetch
      await expect(prepareGuardianSetup('k', SAFE, file.keystore, 'blue-river-candle-42-agent')).rejects.toThrow('could not confirm')
      await expect(prepareGuardianSetup('k', SAFE, file.keystore, 'wrong-password-12345')).rejects.toThrow()
    } finally {
      globalThis.fetch = real
    }
  })
})

describe('otto/mamoru#615: a set-up whose answer is lost is told as what the account says', () => {
  const guardian = getAddress(`0x${'34'.repeat(20)}`)
  const ready = { guardian, module: RECOVERY_MODULE }
  const signature = { prepareId: 'p1' } as unknown as Parameters<typeof import('../../src/web/lib/guardian.ts').sendAndConfirm>[2]
  const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })
  const on = (over: object = {}) => ({ state: 'deployed', moduleEnabled: true, module: RECOVERY_MODULE.toLowerCase(), guardians: [guardian.toLowerCase()], ...over })

  /** Runs one send: `send` is its answer, `reads` the account's in order (the last one repeats). Returns the error, and how many reads. */
  async function run(send: (n: number) => Response, reads: (() => Response)[]) {
    const { sendAndConfirm } = await import('../../src/web/lib/guardian.ts')
    const real = globalThis.fetch
    let n = 0
    let sends = 0
    try {
      globalThis.fetch = (async (path: string, init?: RequestInit) => (!ownCall(path) ? notOurs(path) : init?.method === 'POST' ? send(++sends) : reads[Math.min(n++, reads.length - 1)]!())) as unknown as typeof fetch
      const error = await sendAndConfirm('k', ready, signature, 1).then(
        () => null,
        (e: Error) => e.message,
      )
      return { error, reads: n }
    } finally {
      globalThis.fetch = real
    }
  }
  const lost = () => {
    throw new TypeError('Failed to fetch')
  }

  test('answered: nothing is read', async () => {
    expect(await run(() => json({ state: 'done', status: {} }), [lost])).toEqual({ error: null, reads: 0 })
  })
  test('no answer: added when the account shows it, at once or some seconds later', async () => {
    expect(await run(lost, [() => json(on())])).toEqual({ error: null, reads: 1 })
    expect(await run(lost, [lost, () => json(on({ guardians: [] })), () => json(on())])).toEqual({ error: null, reads: 3 })
  })
  test('no answer and never seen: not known, and not told as failed', async () => {
    for (const read of [lost, () => json(on({ guardians: [] }))]) expect(await run(lost, [read])).toEqual({ error: 'We could not confirm it was added. Close this and open Security again in a minute.', reads: 5 })
  })
  test('the same guardian on another module, on one the answer does not name, or on one that is off does not count', async () => {
    for (const over of [{ module: `0x${'56'.repeat(20)}` }, { module: undefined }, { moduleEnabled: false }]) expect((await run(lost, [() => json(on(over))])).error).toContain('could not confirm')
  })
  test('a server error says nothing of what happened; a refusal without a code is still a refusal', async () => {
    expect(await run(() => json({ error: 'no answer from the operator', code: 'OPERATOR_TIMEOUT' }, 503), [() => json(on({ guardians: [] })), () => json(on())])).toEqual({ error: null, reads: 2 })
    expect(await run(() => new Response('no', { status: 401 }), [() => json(on({ guardians: [] }))])).toEqual({ error: 'HTTP 401', reads: 1 })
  })
  test('a 200 with nothing in it says nothing either', async () => {
    expect(await run(() => new Response('', { status: 200 }), [() => json(on({ guardians: [] })), () => json(on())])).toEqual({ error: null, reads: 2 })
  })
  test('a refusal with its code is told as it is, after one look', async () => {
    const refusal = () => json({ error: 'that approval expired, tap again', code: 'PREPARE_EXPIRED' }, 410)
    expect(await run(refusal, [() => json(on({ guardians: [] }))])).toEqual({ error: 'that approval expired, tap again', reads: 1 })
    expect(await run(refusal, [() => json(on())])).toEqual({ error: null, reads: 1 })
  })

  const off = () => json(on({ guardians: [] }))
  const held = (code: string, status = 409) => () => json({ error: `${code}, approve again`, code }, status)
  /** Answers each send in turn, and says how many there were. */
  const inTurn = (...answers: (() => Response)[]) => {
    const sent = { n: 0, send: (n: number) => ((sent.n = n), answers[n - 1]!()) }
    return sent
  }
  test('refused because a node may be behind: the same approval goes once more, and never a third time', async () => {
    for (const [code, status] of [['GUARDIAN_STALE', 409], ['RECOVERY_PENDING', 409], ['GUARDIAN_READ_UNAVAILABLE', 503]] as const) {
      const passes = inTurn(held(code, status), () => json({ state: 'done', status: {} }))
      expect([code, await run(passes.send, [lost]), passes.n]).toEqual([code, { error: null, reads: 0 }, 2])
      // Refused again: told in the operator's words after one look, also with a 503.
      const stays = inTurn(held(code, status), held(code, status))
      expect([code, await run(stays.send, [off]), stays.n]).toEqual([code, { error: `${code}, approve again`, reads: 1 }, 2])
    }
  })
  test('the second send finds it used up: what the first one said stands', async () => {
    const s = inTurn(held('GUARDIAN_STALE'), () => json({ error: 'not held', code: 'PREPARE_NOT_FOUND' }, 404))
    expect([await run(s.send, [off]), s.n]).toEqual([{ error: 'GUARDIAN_STALE, approve again', reads: 1 }, 2])
  })
  test('the second send has no answer: not known, and the account is read', async () => {
    const s = inTurn(held('GUARDIAN_STALE'), lost)
    expect([await run(s.send, [off, () => json(on())]), s.n]).toEqual([{ error: null, reads: 2 }, 2])
  })
  test('any other refusal is not sent again', async () => {
    for (const [code, status] of [['BAD_SIGNATURE', 400], ['GUARDIAN_NOT_OFFERED', 409], ['GUARDIAN_SEND_FAILED', 502], ['PREPARE_NOT_FOUND', 404]] as const) {
      const s = inTurn(held(code, status))
      expect([code, await run(s.send, [off]), s.n]).toEqual([code, { error: `${code}, approve again`, reads: 1 }, 1])
    }
    const unknown = inTurn(held('GUARDIAN_UNKNOWN', 503))
    expect([await run(unknown.send, [off]), unknown.n]).toEqual([{ error: 'We could not confirm it was added. Close this and open Security again in a minute.', reads: 5 }, 1])
  })
})

describe('otto/mamoru#615: a cancel or a removal refused by a node that is behind', () => {
  const answer = { state: 'done' as const, status: {} as GuardianStatusJson }
  /** Runs `fn` with a passkey that answers, and says how many times it was asked. */
  async function withPasskey(fn: () => Promise<unknown>): Promise<{ said: unknown; prompts: number }> {
    const g = globalThis as Record<string, unknown>
    const before = { pkc: g.PublicKeyCredential, location: g.location, credentials: Object.getOwnPropertyDescriptor(navigator, 'credentials') }
    const bytes = (...b: number[]) => new Uint8Array(b).buffer
    let prompts = 0
    g.PublicKeyCredential = class {}
    g.location = { hostname: 'app.mamoru.lol' }
    const get = async () => (prompts++, { rawId: bytes(1), response: { authenticatorData: bytes(1), clientDataJSON: bytes(2), signature: bytes(3) } })
    Object.defineProperty(navigator, 'credentials', { configurable: true, value: { get } })
    try {
      return { said: await fn().catch((e: Error) => e.message), prompts }
    } finally {
      g.PublicKeyCredential = before.pkc
      g.location = before.location
      if (before.credentials) Object.defineProperty(navigator, 'credentials', before.credentials)
      else delete (navigator as unknown as Record<string, unknown>).credentials
    }
  }
  /** An operator that refuses `times` times. `sent` keeps what it was given. */
  const operator = (times: number, code: string, error = 'approve again') => {
    const sent: unknown[] = []
    const take = async (_k: string, sig: unknown) => {
      if (sent.push(sig) <= times) throw new ApiRequestError(409, { error, code })
      return answer
    }
    return { sent, guardianCancel: take, guardianRemove: take, signerRemove: async () => Promise.reject(new Error('not this one')) }
  }
  const later = new Date(Date.now() + 60_000).toISOString()
  const cancel = { module: LONG, prepared: { ...as('cancel', cancelRecoveryTx(2n, LONG)), module: LONG, expiresAt: later } }
  const removal = {
    kind: 'recovery-file' as const,
    guardian: FILE,
    guardians: [FILE],
    prepared: { ...as('setup', revokeGuardianTx(getAddress(`0x${'0'.repeat(39)}1`), FILE, 0n, 2n, RECOVERY_MODULE)), action: 'remove' as const, module: RECOVERY_MODULE, expiresAt: later },
  }
  const runs = {
    cancel: (o: ReturnType<typeof operator>) => approveCancel(o, 'k', SAFE, cancel, 'AQ', Date.now(), 1),
    removal: (o: ReturnType<typeof operator>) => approveRemoval(o, 'k', SAFE, removal, 'AQ', Date.now(), 1),
  }

  for (const [name, code] of [['cancel', 'NO_RECOVERY_PENDING'], ['cancel', 'GUARDIAN_STALE'], ['removal', 'RECOVERY_PENDING'], ['removal', 'GUARDIAN_STALE']] as const) {
    test(`${name}, ${code}: once more with the same signature, one prompt; refused again it is told`, async () => {
      const once = operator(1, code)
      expect(await withPasskey(() => runs[name](once))).toEqual({ said: answer, prompts: 1 })
      expect(once.sent).toHaveLength(2)
      expect(once.sent[1]).toEqual(once.sent[0])
      const always = operator(9, code)
      expect(await withPasskey(() => runs[name](always))).toEqual({ said: 'approve again', prompts: 1 })
      expect(always.sent).toHaveLength(2)
    })
  }
  test('an approval the operator says is used up is not sent again', async () => {
    const o = operator(9, 'NO_RECOVERY_PENDING', 'the cancel did not go through, and the approval is used up')
    expect((await withPasskey(() => runs.cancel(o))).said).toContain('used up')
    expect(o.sent).toHaveLength(1)
  })
})
