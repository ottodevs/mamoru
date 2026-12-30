import { afterEach, beforeAll, beforeEach, describe, expect, test } from 'bun:test'
import { getAddress, type Hex } from 'viem'
import type { Address } from '@mamoru/domain'
import { RECOVERY_MODULE, recoveryHash } from '@mamoru/account/guardian'
import { recoveryPasskeyOwner } from '@mamoru/account/guardian/recovery'
import { recoveryClientOf } from '../../src/web/lib/recovery-client.ts'
import { createRecoveryFile, type KeystoreV3 } from '../../src/web/lib/recovery-file.ts'
import { forgetAttempt, recoveryCopy, recoveryProblem, type RecoveryProgress, savedAttempt, saveAttempt } from '../../src/web/lib/recovery-flow.ts'
import { notOurs, ownCall } from '../own-call.ts'

// otto/mamoru#613: the client of the recovery screens against the Worker's routes, for an account with one Safe: what is asked
// before the prompt, what a lost answer means, and that asking again with the same passkey is the same recovery. The server
// here answers as recovery/routes.ts does; the whole of it in a browser is in recover-start.pw.ts.

const SAFE = getAddress(`0x5a7e${'00'.repeat(16)}beef`) as Address
const X = '0xb0c9b23dbe2da93634265119a5f60ff0e0ff38695b6214b4bc934a4fe8a43124' as Hex
const Y = '0xbbdfe38eb01ecd82ffa5b6dc3d139f4c5f2bc579e8cb8ff24a317bf5f5fca859' as Hex
const owner = recoveryPasskeyOwner(BigInt(X), BigInt(Y)).address
const PASSWORD = 'correct horse battery staple'
const waiting: RecoveryProgress = { state: 'waiting', startedAt: '2026-12-04T10:00:00.000Z', readyAt: '1796983200', targets: [{ chainId: 8453, network: 'Base', safe: SAFE, state: 'waiting', executeAfter: '1796983200', waitSeconds: 604_800 }], leftOut: [] }

let file: KeystoreV3
beforeAll(async () => {
  file = (await createRecoveryFile(PASSWORD, { n: 2 ** 4 })).keystore
})

type Reply = Response | 'lost' | undefined
const saved = { fetch: globalThis.fetch, location: Object.getOwnPropertyDescriptor(globalThis, 'location'), navigator: Object.getOwnPropertyDescriptor(globalThis, 'navigator'), key: Object.getOwnPropertyDescriptor(globalThis, 'PublicKeyCredential'), device: Object.getOwnPropertyDescriptor(globalThis, 'localStorage'), storage: Object.getOwnPropertyDescriptor(globalThis, 'sessionStorage'), now: Date.now }
let calls: { path: string; body: Record<string, unknown> }[]
/** What a step says instead of the honest answer, once each. */
let instead: Partial<Record<'challenge' | 'prepare' | 'request' | 'progress' | 'targets' | 'start', Reply[]>>
let prompts: string[]
/** What this device keeps, as a page opened later finds it. */
let device: Map<string, string>
/** The prompt comes straight from the tap or it is refused: nothing was asked of the server since. */
let strict: boolean
let asked: boolean
let nonces: number
let passkeys = 0
let newPasskey: { credentialId: string; x: Hex; y: Hex }
const another = () => void (newPasskey = { credentialId: Buffer.from(`a new passkey, number ${passkeys++}`).toString('base64url'), x: X, y: Y })
const define = (name: string, value: unknown) => Object.defineProperty(globalThis, name, { value, configurable: true, writable: true })
const json = (status: number, body: unknown) => Response.json(body, { status })
const refusal = (status: number, code: string) => json(status, { error: 'no', code })
/** What /progress says of an attempt; one that ended is cancelled on its network. */
const stands = (state: string, on = state === 'ended' ? 'cancelled' : 'waiting') => json(200, { ...waiting, state, targets: [{ ...waiting.targets[0], state: on }] })

beforeEach(() => {
  calls = []
  instead = {}
  prompts = []
  strict = asked = false
  nonces = 0
  another()
  const kept = (m: Map<string, string>) => ({ getItem: (k: string) => m.get(k) ?? null, setItem: (k: string, v: string) => void m.set(k, v), removeItem: (k: string) => void m.delete(k) })
  device = new Map()
  define('localStorage', kept(device))
  define('sessionStorage', kept(new Map()))
  define('location', { host: 'beta.mamoru.lol', hostname: 'beta.mamoru.lol' })
  define('PublicKeyCredential', class {})
  const bytes = new Uint8Array([1])
  define('navigator', {
    credentials: {
      get: async (o: { publicKey: { challenge: Uint8Array } }) => {
        if (strict && asked) throw new DOMException('not from the tap', 'NotAllowedError')
        prompts.push(Buffer.from(o.publicKey.challenge).toString('base64url'))
        return { rawId: Buffer.from(newPasskey.credentialId, 'base64url'), response: { authenticatorData: bytes, clientDataJSON: bytes, signature: bytes } }
      },
    },
  })
  globalThis.fetch = (async (path: string, init: RequestInit) => {
    if (!ownCall(path)) return notOurs(path)
    const body = JSON.parse(String(init.body)) as Record<string, unknown>
    calls.push({ path, body })
    asked = true
    const step = path.split('/').at(-1) as keyof typeof instead
    const other = instead[step]?.shift()
    if (other === 'lost') throw new TypeError('Failed to fetch')
    if (other) return other
    if (step === 'challenge') return json(200, { account: SAFE, chainIds: [8453], domain: 'beta.mamoru.lol', waitSeconds: 604_800, rpId: 'beta.mamoru.lol', nonce: String(nonces++).padStart(43, 'n'), issuedAt: '2026-12-04T10:00:00.000Z' })
    if (step === 'prepare') return json(200, { prepareId: 'ab'.repeat(16), chainId: 8453, safe: SAFE, guardian: body.guardian, newOwner: owner, recoveryNonce: '0', module: RECOVERY_MODULE, waitSeconds: 604_800, recoveryHash: recoveryHash({ chainId: 8453, safe: SAFE, newOwners: [owner], nonce: 0n, module: RECOVERY_MODULE }) })
    if (step === 'request') return json(200, { state: 'requested', chainId: 8453, safe: SAFE, newOwner: owner, executeAfter: '1796983200' })
    if (step === 'targets') return json(200, { targets: [{ chainId: 8453, safe: SAFE, module: RECOVERY_MODULE, waitSeconds: 604_800, recoveryNonce: '0' }], leftOut: [{ chainId: 143, safe: owner, reason: 'no-file', hasMoney: true }] })
    if (step === 'start') return json(200, { attempt: body.nonce, progress: waiting })
    return json(200, waiting)
  }) as unknown as typeof fetch
})
afterEach(() => {
  globalThis.fetch = saved.fetch
  Date.now = saved.now
  for (const [name, d] of [['location', saved.location], ['navigator', saved.navigator], ['PublicKeyCredential', saved.key], ['sessionStorage', saved.storage], ['localStorage', saved.device]] as const) {
    if (d) Object.defineProperty(globalThis, name, d)
    else Reflect.deleteProperty(globalThis, name)
  }
})

/** Which of the two ways to start: of every Safe of the account, or of one with one Safe. */
let every = true
const client = () => recoveryClientOf(every)
const start = (password = PASSWORD) => client().start({ account: SAFE, file, password, newPasskey, leaveOut: async () => { if (!every) throw new Error('nothing is left out of an account with one Safe'); return true } })
const refused = async (p: Promise<unknown>) => p.then(() => 'ok', (e: { code?: string }) => e.code ?? String(e))
const steps = () => calls.map((c) => c.path.split('/').at(-1))
/** What was asked for the next tap goes out by itself. */
const settle = () => new Promise((r) => setTimeout(r, 5))

describe.each([[true, 'every Safe'], [false, 'one Safe, as before']])('the client of the recovery screens (#613)', (all, what) => {
  // Every rule here is of both ways to start: what asks for the thing to sign, and what sends it.
  const [ASK, SEND] = all ? (['targets', 'start'] as const) : (['prepare', 'request'] as const)
  beforeEach(() => void (every = all))

  test(`${what}: the prompt comes from the tap: its challenge was asked for when the passkey screen opened`, async () => {
    client().ahead!(SAFE)
    client().ahead!(SAFE)
    expect(steps()).toEqual(['challenge'])
    const s = await start()
    expect(steps()).toEqual(['challenge', ASK, SEND])
    expect(prompts).toHaveLength(1)
    expect(s).toEqual({ attempt: String(0).padStart(43, 'n'), progress: { ...waiting, startedAt: expect.any(String) as unknown as string } })
    // What the file signed goes; the file and its password never do.
    expect(JSON.stringify(calls)).not.toContain(PASSWORD)
    expect(JSON.stringify(calls)).not.toContain(file.crypto.ciphertext)
  })

  test(`${what}: a challenge is used once, not when it is old, and one that failed is asked for again`, async () => {
    client().ahead!(SAFE)
    const t = Date.now()
    Date.now = () => t + 5 * 60_000
    await start()
    expect(steps()).toEqual(['challenge', 'challenge', ASK, SEND])
    expect(calls[2]!.body.nonce).toBe(String(1).padStart(43, 'n'))
    calls = []
    another()
    instead.challenge = ['lost']
    client().ahead!(SAFE)
    await start()
    expect(steps()).toEqual(['challenge', 'challenge', ASK, SEND])
  })

  test(`${what}: refused: nothing is sent, and the code is the one of the refusal`, async () => {
    instead[ASK] = [refusal(404, 'RECOVERY_NOT_OFFERED'), refusal(409, 'RECOVERY_PENDING'), refusal(409, 'RECOVERY_NOT_OFFERED_MULTICHAIN'), 'lost', new Response('<html>', { status: 502 })]
    for (const code of ['RECOVERY_NOT_OFFERED', 'RECOVERY_PENDING', 'RECOVERY_NOT_OFFERED_MULTICHAIN', 'RECOVERY_UNAVAILABLE', 'RECOVERY_UNAVAILABLE']) expect(await refused(start())).toBe(code)
    expect(steps()).not.toContain(SEND)
    expect(savedAttempt()).toBeNull()
    await settle()
    // A wrong password: told at the file's own step, and nothing leaves if it is tried here.
    calls = []
    expect(await refused(client().check({ file, password: 'not the password' }))).toBe('wrong-password')
    expect(steps()).toEqual([])
    // Its challenge was not used by it: the one that waits is still good.
    expect(await refused(start('not the password'))).toBe('wrong-password')
    expect(steps()).toEqual([])
  })

  const lostly = ['lost', refusal(504, 'RECOVERY_UNKNOWN'), refusal(503, 'RECOVERY_UNSETTLED'), new Response('<html>', { status: 502 }), new Response('<html>', { status: 408 }), json(404, { error: 'not found' }), refusal(409, 'SOMETHING_ELSE'), new Response('', { status: 200 }), ...(all
    ? // One of its refusals says that nothing was sent, whatever its status. Of the answer, the attempt and how each network stands.
      [{ attempt: 'a' }, { progress: waiting }, { attempt: 'a', progress: { state: 'waiting' } }, { attempt: 'a', progress: { targets: [] } }].map((r) => json(200, r))
    : [refusal(503, 'RECOVERY_BUSY'), refusal(300, 'BAD_REQUEST'), json(200, { state: 'requested', executeAfter: '0' }), ...[{ chainId: 1 }, { safe: owner }, { newOwner: SAFE }, { newOwner: undefined }].map((over) => json(200, { state: 'requested', chainId: 8453, safe: SAFE, newOwner: owner, executeAfter: '1796983200', ...over }))])] as Reply[]

  test(`${what}: the attempt and its passkey are kept on the device before the request leaves, and forgotten only when it is refused`, async () => {
    const was = globalThis.fetch
    let atRequest: unknown
    globalThis.fetch = (async (path: string, init: RequestInit) => {
      if (path.endsWith(`/${SEND}`)) atRequest = JSON.parse(device.get('mamoru.recovery') ?? 'null')
      else if (path.endsWith(`/${ASK}`)) expect(savedAttempt()).toBeNull()
      return was(path, init)
    }) as unknown as typeof fetch
    instead[SEND] = [refusal(409, 'RECOVERY_BUSY')]
    expect(await refused(start())).toBe('RECOVERY_BUSY')
    expect(atRequest).toEqual({ account: SAFE, attempt: calls.find((c) => c.path.endsWith(`/${SEND}`))!.body.nonce, passkey: newPasskey })
    expect(savedAttempt()).toBeNull()
    // From the first of the 4xx.
    another()
    instead[SEND] = [refusal(400, 'BAD_SIGNATURE')]
    expect([await refused(start()), savedAttempt()]).toEqual(['BAD_SIGNATURE', null])
    // Any other end of it is unknown, never "nothing was sent": it stays kept.
    for (const reply of lostly) {
      forgetAttempt(savedAttempt() ?? { account: SAFE, attempt: '' })
      another()
      instead[SEND] = [reply]
      expect(await refused(start())).toBe('RECOVERY_UNKNOWN')
      expect(savedAttempt()).toEqual(atRequest as never)
    }
  })

  test(`${what}: the key is gone before the request leaves`, async () => {
    // Every buffer the browser's cipher gives while the file opens: the key is one of them.
    const out: Uint8Array[] = []
    const subtle = crypto.subtle
    const real = { encrypt: subtle.encrypt, decrypt: subtle.decrypt }
    const keep = (f: 'encrypt' | 'decrypt') => async (...a: unknown[]) => {
      const r = (await (real[f] as (...x: unknown[]) => Promise<ArrayBuffer>).apply(subtle, a)) as ArrayBuffer
      out.push(new Uint8Array(r))
      return r
    }
    const was = globalThis.fetch
    const held: [string, boolean][] = []
    globalThis.fetch = (async (path: string, init: RequestInit) => {
      if (!ownCall(path)) return notOurs(path)
      held.push([path.split('/').at(-1)!, out.some((b) => b.some((v) => v !== 0))])
      return was(path, init)
    }) as unknown as typeof fetch
    Object.assign(subtle, { encrypt: keep('encrypt'), decrypt: keep('decrypt') })
    try {
      await start()
    } finally {
      Reflect.deleteProperty(subtle, 'encrypt')
      Reflect.deleteProperty(subtle, 'decrypt')
    }
    expect(held).toEqual([['challenge', false], [ASK, true], [SEND, false]])
  })

  test(`${what}: every step has a limit, and the limit of the request is not "nothing was sent"`, async () => {
    const limits: [string, number][] = []
    const real = AbortSignal.timeout
    let ms = 0
    AbortSignal.timeout = ((n: number) => ((ms = n), real.call(AbortSignal, n))) as typeof AbortSignal.timeout
    const was = globalThis.fetch
    globalThis.fetch = (async (path: string, init: RequestInit) => {
      if (!ownCall(path)) return notOurs(path)
      expect(init.signal).toBeInstanceOf(AbortSignal)
      limits.push([path.split('/').at(-1)!, ms])
      if (path.endsWith(`/${SEND}`)) throw new DOMException('timed out', 'TimeoutError')
      return was(path, init)
    }) as unknown as typeof fetch
    try {
      expect(await refused(start())).toBe('RECOVERY_UNKNOWN')
      expect(await start()).toMatchObject({ progress: { state: 'waiting' } })
    } finally {
      AbortSignal.timeout = real
    }
    // The Worker gives the operator 90 seconds: its own answer comes first.
    expect(limits).toEqual([['challenge', 45_000], [ASK, 45_000], [SEND, 120_000], ['progress', 45_000]])
  })

  test(`${what}: its answer was lost: the second start with the same passkey is the same attempt, with no prompt and no second request, in another tab too`, async () => {
    instead[SEND] = ['lost']
    expect(await refused(start())).toBe('RECOVERY_UNKNOWN')
    const attempt = calls.at(-1)!.body.nonce as string
    calls = []
    prompts = []
    // What is of the tab alone is gone.
    ;(globalThis.sessionStorage as unknown as { getItem: () => null }).getItem = () => null
    expect(await start()).toEqual({ attempt, progress: waiting })
    expect([calls, prompts]).toEqual([[{ path: '/api/recovery/progress', body: { account: SAFE, attempt } }], []])
    // How it stands is not known either: nothing is asked for again.
    calls = []
    instead.progress = ['lost', refusal(503, 'RECOVERY_PROGRESS_UNAVAILABLE'), json(200, {}), refusal(429, 'RECOVERY_RATE_LIMITED')]
    for (let i = 0; i < 4; i++) expect(await refused(start())).toBe('RECOVERY_UNKNOWN')
    expect(steps()).toEqual(['progress', 'progress', 'progress', 'progress'])
    expect(savedAttempt()?.attempt).toBe(attempt)
    // What is kept of another account is not of this one.
    saveAttempt({ account: owner, attempt, passkey: newPasskey })
    calls = []
    expect((await start()).attempt).not.toBe(attempt)
    expect(steps()).not.toContain('progress')
  })

  test(`${what}: Mamoru has no record of it, it may still land, or it is over: the same passkey asks for it again`, async () => {
    for (const reply of [refusal(404, 'RECOVERY_NOT_FOUND'), json(200, { ...waiting, state: 'unsettled' }), json(200, { ...waiting, state: 'ended' })]) {
      another()
      instead[SEND] = ['lost']
      expect(await refused(start())).toBe('RECOVERY_UNKNOWN')
      const first = calls.at(-1)!.body.nonce as string
      calls = []
      instead.progress = [reply]
      const s = await start()
      expect(steps()).toEqual(['progress', 'challenge', ASK, SEND])
      expect(s.attempt).not.toBe(first)
      expect(savedAttempt()).toEqual({ account: SAFE, attempt: s.attempt, passkey: newPasskey })
    }
  })

  test(`${what}: asked again and refused: the first one stays kept, and if it is what waits, that is the answer`, async () => {
    for (const [step, code] of [[ASK, 'RECOVERY_PENDING'], [SEND, 'RECOVERY_BUSY'], [SEND, 'RECOVERY_STALE'], [ASK, 'RECOVERY_RATE_LIMITED']] as const) {
      for (const landed of [true, false]) {
        await settle()
        another()
        instead = { [SEND]: ['lost'] }
        expect(await refused(start())).toBe('RECOVERY_UNKNOWN')
        const first = savedAttempt()!
        const none = () => refusal(404, 'RECOVERY_NOT_FOUND')
        instead = { [step]: [refusal(409, code)], progress: landed ? [none()] : [none(), none()] }
        const same = landed && (code === 'RECOVERY_PENDING' || code === 'RECOVERY_BUSY')
        const r = await start().catch((e: { code: string }) => e.code)
        expect([step, code, landed, r]).toEqual([step, code, landed, same ? { attempt: first.attempt, progress: waiting } : code])
        expect(savedAttempt()).toEqual(first)
      }
    }
  })

  test(`${what}: a retry that fails says why, that the first request can still arrive, and to keep the passkey; never that nothing was sent`, async () => {
    const said = (e: unknown) => recoveryProblem(e, true).text
    const failures: [string, Partial<Record<typeof ASK | typeof SEND, Reply>> | 'closed' | 'password', string][] = [
      ['prompt', 'closed', 'The passkey was not used. Try again.'],
      ['password', 'password', 'The password does not open this file, or the file was changed.'],
      ['network limit', { [ASK]: refusal(429, 'RECOVERY_RATE_LIMITED') }, 'Too many attempts from this network. Wait a few minutes and try again.'],
      ['chain', { [ASK]: refusal(503, 'CHAIN_UNREADABLE') }, 'The account could not be read. Try again in a minute.'],
      ['no answer', { [ASK]: 'lost' }, 'Mamoru did not answer. Try again.'],
      ['not offered', { [ASK]: refusal(404, 'RECOVERY_NOT_OFFERED') }, 'Mamoru cannot recover this account with a file now.'],
      ['the request itself', { [SEND]: refusal(409, 'RECOVERY_STALE') }, 'The account changed meanwhile. Try again.'],
      ['one with no words of its own', { [SEND]: refusal(404, 'PREPARE_NOT_FOUND') }, 'This try failed. Try again.'],
    ]
    const get = navigator.credentials.get
    for (const [name, how, why] of failures) {
      for (const first of ['not known', 'unsettled', 'ended', 'ended, and open on a network'] as const) {
        await settle()
        another()
        instead = { [SEND]: ['lost'] }
        await refused(start())
        const kept = savedAttempt()
        instead = { progress: [first === 'not known' ? refusal(404, 'RECOVERY_NOT_FOUND') : first === 'ended, and open on a network' ? stands('ended', 'open') : stands(first)] }
        if (typeof how === 'object') for (const [step, reply] of Object.entries(how) as [typeof ASK | typeof SEND, Reply][]) instead[step] = [reply instanceof Response ? reply.clone() : reply]
        if (how === 'closed') navigator.credentials.get = async () => { throw new DOMException('closed', 'NotAllowedError') }
        const e = await start(how === 'password' ? 'not the password' : PASSWORD).then(() => null, (x: unknown) => x)
        navigator.credentials.get = get
        // One that ended cannot arrive any more: then it is as for any other try.
        const text = said(e)
        if (first === 'ended') expect([name, text.includes(recoveryCopy.stillOut)]).toEqual([name, false])
        else expect([name, first, text]).toEqual([name, first, `${why} ${recoveryCopy.stillOut}`])
        expect([name, savedAttempt()]).toEqual([name, first === 'ended' ? { ...kept!, ended: true } : kept])
      }
    }
  })

  // Another one waits: only when Mamoru says that it is this same attempt is it told as its own, and never as calm otherwise.
  const says = (state: string) => () => stands(state)
  const none = () => refusal(404, 'RECOVERY_NOT_FOUND')
  const ended = says('ended')
  const maybe = `A recovery of this account already waits, and it may be with another passkey. ${recoveryCopy.notYours} ${recoveryCopy.stillOut}`
  const other = `A recovery of this account already waits, with another passkey. ${recoveryCopy.notYours}`
  const answers: [string, () => Reply, string][] = [
    ['unsettled', says('unsettled'), recoveryCopy.onItsWay],
    ['not found', none, maybe],
    ['no answer', () => 'lost', maybe],
    ['an error', () => refusal(503, 'RECOVERY_PROGRESS_UNAVAILABLE'), maybe],
    // Its own cannot arrive any more, so the one that waits is not its own.
    ['ended', ended, other],
    ['dropped', says('dropped'), other],
    ['taken', says('taken'), other],
  ]
  test.each(answers)(`${what}: another one waits, and of its own Mamoru says: %s`, async (name, answer, text) => {
    // What was said before the try decides nothing.
    for (const before of [says('unsettled'), none, ended, says('dropped')]) {
      for (const step of [ASK, SEND] as const) {
        await settle()
        another()
        instead = { [SEND]: ['lost'] }
        await refused(start())
        const first = savedAttempt()
        instead = { [step]: [refusal(409, 'RECOVERY_PENDING')], progress: [before(), answer()] }
        const e = await start().then(() => null, (x: unknown) => x)
        expect([name, step, recoveryProblem(e, true).text]).toEqual([name, step, text])
        expect(recoveryProblem(e, true).text.includes('on its way')).toBe(name === 'unsettled')
        // It stays kept, whatever is said, and that it ended too: once another one starts, Mamoru does not know it.
        expect([name, savedAttempt()]).toEqual([name, { ...first!, ...(name === 'ended' || (before === ended && !['unsettled', 'dropped', 'taken'].includes(name)) ? { ended: true } : {}) }])
        // Another failure a minute later says the same of it.
        instead = { [ASK]: [refusal(503, 'RECOVERY_READ_UNAVAILABLE')] }
        expect([name, step, recoveryProblem(await start().then(() => null, (x: unknown) => x), true).text.endsWith(recoveryCopy.stillOut)]).toEqual([name, step, text !== other])
      }
    }
  })

  test(`${what}: an account that is busy, one of its own that waits, and one with none of its own`, async () => {
    // An account that is busy says nothing of a recovery that waits.
    await settle()
    another()
    instead = { [SEND]: ['lost'] }
    await refused(start())
    instead = { [SEND]: [refusal(409, 'RECOVERY_BUSY')], progress: [none(), says('unsettled')()] }
    expect(recoveryProblem(await start().then(() => null, (x: unknown) => x), true).text).toBe(`The account is being updated. Try again in a few minutes. ${recoveryCopy.stillOut}`)
    // It is on its way or it waits: that is what the page shows.
    for (const state of ['staging', 'waiting']) {
      await settle()
      another()
      instead = { [SEND]: ['lost'] }
      await refused(start())
      const { attempt } = savedAttempt()!
      instead = { [ASK]: [refusal(409, 'RECOVERY_PENDING')], progress: [none(), says(state)()] }
      expect(await start()).toEqual({ attempt, progress: { ...waiting, state } as never })
    }
    // A first request has none of its own: it is another passkey's, and Mamoru is asked nothing more.
    await settle()
    another()
    saveAttempt(null)
    calls = []
    instead = { [ASK]: [refusal(409, 'RECOVERY_PENDING')] }
    expect(recoveryProblem(await start().then(() => null, (x: unknown) => x), true).text).toBe(other)
    expect(steps()).not.toContain('progress')
  })

  test(`${what}: refused: what was saved before this request left is put back, of another account too, and what was saved since stays`, async () => {
    const mine = { account: owner, attempt: 'of another account', passkey: { credentialId: 'another', x: X, y: Y } }
    saveAttempt(mine)
    instead[SEND] = [refusal(409, 'RECOVERY_BUSY')]
    expect(await refused(start())).toBe('RECOVERY_BUSY')
    expect(savedAttempt()).toEqual(mine)
    // Another tab saved its own while this one waited for the answer.
    const was = globalThis.fetch
    const theirs = { ...mine, attempt: 'of another tab' }
    for (const over of [theirs, { ...theirs, account: SAFE }]) {
      another()
      saveAttempt(mine)
      instead[SEND] = [refusal(409, 'RECOVERY_BUSY')]
      globalThis.fetch = (async (path: string, init: RequestInit) => {
        if (path.endsWith(`/${SEND}`)) saveAttempt(over)
        return was(path, init)
      }) as unknown as typeof fetch
      expect(await refused(start())).toBe('RECOVERY_BUSY')
      expect(savedAttempt()).toEqual(over)
      globalThis.fetch = was
    }
  })

  test(`${what}: the storage of the browser refuses: the page that is open still knows its attempt`, async () => {
    define('localStorage', { getItem: () => null, setItem: () => { throw new Error('full') }, removeItem: () => undefined })
    instead[SEND] = ['lost']
    expect(await refused(start())).toBe('RECOVERY_UNKNOWN')
    const attempt = calls.at(-1)!.body.nonce as string
    expect(await start()).toEqual({ attempt, progress: waiting })
    saveAttempt(null)
    expect(savedAttempt()).toBeNull()
  })

  // Safari may refuse a prompt that did not come straight from the tap.
  test(`${what}: a browser that wants the prompt straight from the tap: whatever went wrong before, no more than one tap is lost`, async () => {
    strict = true
    const t = Date.now()
    let later = 0
    Date.now = () => t + later
    const tap = async () => {
      asked = false
      return refused(start())
    }
    const opened = async () => {
      forgetAttempt(savedAttempt() ?? { account: SAFE, attempt: '' })
      another()
      later += 6 * 60_000
      calls = []
      instead = {}
      client().ahead!(SAFE)
      await settle()
    }
    const NOT_THE_TAP = 'PASSKEY_CANCELLED'
    const cases: Record<string, [() => void | Promise<void>, string[]]> = {
      'as it goes': [() => undefined, ['ok']],
      'the early challenge failed': [async () => { later += 6 * 60_000; instead.challenge = ['lost']; client().ahead!(SAFE); await settle() }, [NOT_THE_TAP, 'ok']],
      'it is old': [() => void (later += 6 * 60_000), [NOT_THE_TAP, 'ok']],
      'the prepare was refused': [() => void (instead[ASK] = [refusal(503, 'CHAIN_UNREADABLE')]), ['CHAIN_UNREADABLE', 'ok']],
      'the prepare was lost': [() => void (instead[ASK] = ['lost']), ['RECOVERY_UNAVAILABLE', 'ok']],
      'the request was refused': [() => void (instead[SEND] = [refusal(409, 'RECOVERY_BUSY')]), ['RECOVERY_BUSY', 'ok']],
      'its answer was lost, and Mamoru has none': [() => void (instead = { [SEND]: ['lost'], progress: [refusal(404, 'RECOVERY_NOT_FOUND'), refusal(404, 'RECOVERY_NOT_FOUND')] }), ['RECOVERY_UNKNOWN', NOT_THE_TAP, 'ok']],
      'its answer was lost, and it may still land': [() => void (instead = { [SEND]: ['lost'], progress: [json(200, { ...waiting, state: 'unsettled' }), json(200, { ...waiting, state: 'unsettled' })] }), ['RECOVERY_UNKNOWN', NOT_THE_TAP, 'ok']],
      'its answer was lost, and it waits': [() => void (instead = { [SEND]: ['lost'] }), ['RECOVERY_UNKNOWN', 'ok']],
    }
    for (const [name, [before, want]] of Object.entries(cases)) {
      await opened()
      await before()
      const got: string[] = []
      for (const _ of want) {
        got.push(await tap())
        await settle()
      }
      expect([name, got]).toEqual([name, want])
    }
  })

  test(`${what}: how it stands: none is null, and no answer is an error`, async () => {
    expect(await client().progress(SAFE, 'a')).toEqual(waiting)
    instead.progress = [refusal(404, 'RECOVERY_NOT_FOUND'), 'lost', refusal(400, 'BAD_REQUEST')]
    expect(await client().progress(SAFE, 'a')).toBeNull()
    expect(await refused(client().progress(SAFE, 'a'))).toBe('RECOVERY_UNAVAILABLE')
    expect(await refused(client().progress(SAFE, 'a'))).toBe('BAD_REQUEST')
  })

})

describe('the client of the recovery screens, every Safe (#613)', () => {
  test('of every Safe: what is left out is asked, the attempt is kept as before, and one that was running already is the one kept', async () => {
    let leave = true
    const asked: unknown[] = []
    const start = () => recoveryClientOf(true).start({ account: SAFE, file, password: PASSWORD, newPasskey, leaveOut: async (safes) => (asked.push(safes), leave) })
    const s = await start()
    expect([steps(), s.progress, prompts.length]).toEqual([['challenge', 'targets', 'start'], waiting, 1])
    expect(asked).toEqual([[{ chainId: 143, network: 'Monad', safe: owner, reason: 'no-file', hasMoney: true }]])
    expect(savedAttempt()).toEqual({ account: SAFE, attempt: s.attempt, passkey: newPasskey })
    // Its answer is lost: the same passkey asks how it stands, and nothing more.
    another()
    instead.start = ['lost']
    expect(await refused(start())).toBe('RECOVERY_UNKNOWN')
    calls = []
    expect((await start()).attempt).toBe(savedAttempt()!.attempt)
    expect(steps()).toEqual(['progress'])
    // Refused, or left at the question: nothing is kept of it.
    another()
    forgetAttempt(savedAttempt()!)
    instead.start = [refusal(409, 'RECOVERY_TARGET_REFUSED')]
    expect([await refused(start()), savedAttempt()]).toEqual(['RECOVERY_TARGET_REFUSED', null])
    await settle()
    leave = false
    calls = []
    expect([await refused(start()), savedAttempt()]).toEqual(['RECOVERY_LEFT_OUT', null])
    expect(steps()).not.toContain('start')
    await settle()
    // The same recovery was running by an earlier challenge: that is the one this device asks about.
    leave = true
    instead.start = [json(200, { attempt: 'e'.repeat(43), progress: waiting })]
    expect([(await start()).attempt, savedAttempt()?.attempt]).toEqual(['e'.repeat(43), 'e'.repeat(43)])
  })

  test('what each refusal of the server says, and on which screen', () => {
    const at = (code: string) => recoveryProblem({ code }, true)
    expect(at('RECOVERY_NOT_GUARDIAN')).toEqual(at('RECOVERY_NOT_OFFERED'))
    expect(at('RECOVERY_NOT_OFFERED').at).toBe('file')
    // The file is not blamed: the server does not tell why.
    expect(at('RECOVERY_NOT_OFFERED').text).toContain('Mamoru cannot recover this account with a file now. Nothing was sent.')
    const other = at('SOMETHING_ELSE').text
    for (const code of ['RECOVERY_NOT_OFFERED_MULTICHAIN', 'RECOVERY_UNBOUND', 'RECOVERY_BUSY', 'CHAIN_UNREADABLE', 'RECOVERY_READ_UNAVAILABLE', 'RECOVERY_PENDING']) {
      expect([code, at(code).at, at(code).text === other]).toEqual([code, 'passkey', false])
    }
  })
})
