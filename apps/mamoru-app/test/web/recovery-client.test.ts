import { afterEach, beforeAll, beforeEach, describe, expect, test } from 'bun:test'
import { getAddress, type Hex } from 'viem'
import type { Address } from '@mamoru/domain'
import { RECOVERY_MODULE, recoveryHash } from '@mamoru/account/guardian'
import { recoveryPasskeyOwner } from '@mamoru/account/guardian/recovery'
import { recoveryClient } from '../../src/web/lib/recovery-client.ts'
import { createRecoveryFile, type KeystoreV3 } from '../../src/web/lib/recovery-file.ts'
import { recoveryProblem, type RecoveryProgress } from '../../src/web/lib/recovery-flow.ts'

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
  file = (await createRecoveryFile(PASSWORD, { n: 2 ** 10 })).keystore
})

type Reply = Response | 'lost' | undefined
const saved = { fetch: globalThis.fetch, location: Object.getOwnPropertyDescriptor(globalThis, 'location'), navigator: Object.getOwnPropertyDescriptor(globalThis, 'navigator'), key: Object.getOwnPropertyDescriptor(globalThis, 'PublicKeyCredential'), storage: Object.getOwnPropertyDescriptor(globalThis, 'sessionStorage'), now: Date.now }
let calls: { path: string; body: Record<string, unknown> }[]
/** What a step says instead of the honest answer, once each. */
let instead: Partial<Record<'challenge' | 'prepare' | 'request' | 'progress', Reply[]>>
let prompts: string[]
let nonces: number
let passkeys = 0
let newPasskey: { credentialId: string; x: Hex; y: Hex }
const another = () => void (newPasskey = { credentialId: Buffer.from(`a new passkey, number ${passkeys++}`).toString('base64url'), x: X, y: Y })
const define = (name: string, value: unknown) => Object.defineProperty(globalThis, name, { value, configurable: true, writable: true })
const json = (status: number, body: unknown) => Response.json(body, { status })
const refusal = (status: number, code: string) => json(status, { error: 'no', code })

beforeEach(() => {
  calls = []
  instead = {}
  prompts = []
  nonces = 0
  another()
  const kept = new Map<string, string>()
  define('sessionStorage', { getItem: (k: string) => kept.get(k) ?? null, setItem: (k: string, v: string) => void kept.set(k, v), removeItem: (k: string) => void kept.delete(k) })
  define('location', { host: 'beta.mamoru.lol', hostname: 'beta.mamoru.lol' })
  define('PublicKeyCredential', class {})
  const bytes = new Uint8Array([1])
  define('navigator', {
    credentials: {
      get: async (o: { publicKey: { challenge: Uint8Array } }) => {
        prompts.push(Buffer.from(o.publicKey.challenge).toString('base64url'))
        return { rawId: Buffer.from(newPasskey.credentialId, 'base64url'), response: { authenticatorData: bytes, clientDataJSON: bytes, signature: bytes } }
      },
    },
  })
  globalThis.fetch = (async (path: string, init: RequestInit) => {
    const body = JSON.parse(String(init.body)) as Record<string, unknown>
    calls.push({ path, body })
    const step = path.split('/').at(-1) as keyof typeof instead
    const other = instead[step]?.shift()
    if (other === 'lost') throw new TypeError('Failed to fetch')
    if (other) return other
    if (step === 'challenge') return json(200, { account: SAFE, chainIds: [8453], domain: 'beta.mamoru.lol', waitSeconds: 604_800, rpId: 'beta.mamoru.lol', nonce: String(nonces++).padStart(43, 'n'), issuedAt: '2026-12-04T10:00:00.000Z' })
    if (step === 'prepare') return json(200, { prepareId: 'ab'.repeat(16), chainId: 8453, safe: SAFE, guardian: body.guardian, newOwner: owner, recoveryNonce: '0', module: RECOVERY_MODULE, waitSeconds: 604_800, recoveryHash: recoveryHash({ chainId: 8453, safe: SAFE, newOwners: [owner], nonce: 0n, module: RECOVERY_MODULE }) })
    if (step === 'request') return json(200, { state: 'requested', chainId: 8453, safe: SAFE, newOwner: owner, executeAfter: '1796983200' })
    return json(200, waiting)
  }) as unknown as typeof fetch
})
afterEach(() => {
  globalThis.fetch = saved.fetch
  Date.now = saved.now
  for (const [name, d] of [['location', saved.location], ['navigator', saved.navigator], ['PublicKeyCredential', saved.key], ['sessionStorage', saved.storage]] as const) {
    if (d) Object.defineProperty(globalThis, name, d)
    else Reflect.deleteProperty(globalThis, name)
  }
})

const start = (password = PASSWORD) => recoveryClient.start({ account: SAFE, file, password, newPasskey, leaveOut: async () => { throw new Error('nothing is left out of an account with one Safe') } })
const refused = async (p: Promise<unknown>) => p.then(() => 'ok', (e: { code?: string }) => e.code ?? String(e))
const steps = () => calls.map((c) => c.path.split('/').at(-1))

describe('the client of the recovery screens, one Safe (#613)', () => {
  test('the prompt comes from the tap: its challenge was asked for when the passkey screen opened', async () => {
    recoveryClient.ahead!(SAFE)
    recoveryClient.ahead!(SAFE)
    expect(steps()).toEqual(['challenge'])
    const s = await start()
    expect(steps()).toEqual(['challenge', 'prepare', 'request'])
    expect(prompts).toHaveLength(1)
    expect(s).toEqual({ attempt: String(0).padStart(43, 'n'), progress: { ...waiting, startedAt: expect.any(String) as unknown as string } })
    // What the file signed goes; the file and its password never do.
    expect(JSON.stringify(calls)).not.toContain(PASSWORD)
    expect(JSON.stringify(calls)).not.toContain(file.crypto.ciphertext)
  })

  test('a challenge is used once, not when it is old, and one that failed is asked for again', async () => {
    recoveryClient.ahead!(SAFE)
    const t = Date.now()
    Date.now = () => t + 5 * 60_000
    await start()
    expect(steps()).toEqual(['challenge', 'challenge', 'prepare', 'request'])
    expect(calls[2]!.body.nonce).toBe(String(1).padStart(43, 'n'))
    calls = []
    another()
    instead.challenge = ['lost']
    recoveryClient.ahead!(SAFE)
    await start()
    expect(steps()).toEqual(['challenge', 'challenge', 'prepare', 'request'])
  })

  test('refused: nothing is sent, and the code is the one of the refusal', async () => {
    instead.prepare = [refusal(404, 'RECOVERY_NOT_OFFERED'), refusal(409, 'RECOVERY_PENDING'), refusal(409, 'RECOVERY_NOT_OFFERED_MULTICHAIN'), 'lost', new Response('<html>', { status: 502 })]
    for (const code of ['RECOVERY_NOT_OFFERED', 'RECOVERY_PENDING', 'RECOVERY_NOT_OFFERED_MULTICHAIN', 'RECOVERY_UNAVAILABLE', 'RECOVERY_UNAVAILABLE']) expect(await refused(start())).toBe(code)
    expect(steps()).not.toContain('request')
    // A wrong password: told at the file's own step, and nothing leaves if it is tried here.
    calls = []
    expect(await refused(recoveryClient.check({ file, password: 'not the password' }))).toBe('wrong-password')
    expect(steps()).toEqual([])
    expect(await refused(start('not the password'))).toBe('wrong-password')
    expect(steps()).toEqual(['challenge'])
  })

  test('the request was refused: said as it is. Any other end of it is unknown, never "nothing was sent"', async () => {
    instead.request = [refusal(409, 'RECOVERY_BUSY')]
    expect(await refused(start())).toBe('RECOVERY_BUSY')
    for (const reply of ['lost', refusal(504, 'RECOVERY_UNKNOWN'), refusal(503, 'RECOVERY_UNSETTLED'), new Response('<html>', { status: 502 }), new Response('', { status: 200 }), json(200, { state: 'requested', executeAfter: '0' })] as const) {
      another()
      instead.request = [reply]
      expect(await refused(start())).toBe('RECOVERY_UNKNOWN')
    }
  })

  test('its answer was lost: the second start with the same passkey is the same attempt, with no prompt and no second request', async () => {
    instead.request = ['lost']
    expect(await refused(start())).toBe('RECOVERY_UNKNOWN')
    const attempt = calls.at(-1)!.body.nonce as string
    calls = []
    prompts = []
    expect(await start()).toEqual({ attempt, progress: waiting })
    expect([calls, prompts]).toEqual([[{ path: '/api/recovery/progress', body: { account: SAFE, attempt } }], []])
    // How it stands is not known either: nothing is asked for again.
    calls = []
    instead.progress = ['lost', refusal(503, 'RECOVERY_PROGRESS_UNAVAILABLE'), json(200, {})]
    for (let i = 0; i < 3; i++) expect(await refused(start())).toBe('RECOVERY_UNKNOWN')
    expect(steps()).toEqual(['progress', 'progress', 'progress'])
  })

  test('Mamoru has no record of it, or it is over: the same passkey starts another one', async () => {
    for (const reply of [refusal(404, 'RECOVERY_NOT_FOUND'), json(200, { ...waiting, state: 'ended' })]) {
      another()
      instead.request = ['lost']
      expect(await refused(start())).toBe('RECOVERY_UNKNOWN')
      const first = calls.at(-1)!.body.nonce
      calls = []
      instead.progress = [reply]
      const s = await start()
      expect(steps()).toEqual(['progress', 'challenge', 'prepare', 'request'])
      expect(s.attempt).not.toBe(first as string)
    }
  })

  test('how it stands: none is null, and no answer is an error', async () => {
    expect(await recoveryClient.progress(SAFE, 'a')).toEqual(waiting)
    instead.progress = [refusal(404, 'RECOVERY_NOT_FOUND'), 'lost', refusal(400, 'BAD_REQUEST')]
    expect(await recoveryClient.progress(SAFE, 'a')).toBeNull()
    expect(await refused(recoveryClient.progress(SAFE, 'a'))).toBe('RECOVERY_UNAVAILABLE')
    expect(await refused(recoveryClient.progress(SAFE, 'a'))).toBe('BAD_REQUEST')
  })

  test('what each refusal of the server says, and on which screen', () => {
    const at = (code: string) => recoveryProblem({ code }, true)
    expect(at('RECOVERY_NOT_GUARDIAN')).toEqual(at('RECOVERY_NOT_OFFERED'))
    expect(at('RECOVERY_NOT_OFFERED').at).toBe('file')
    const other = at('SOMETHING_ELSE').text
    for (const code of ['RECOVERY_NOT_OFFERED_MULTICHAIN', 'RECOVERY_UNBOUND', 'RECOVERY_BUSY', 'CHAIN_UNREADABLE', 'RECOVERY_READ_UNAVAILABLE', 'RECOVERY_PENDING']) {
      expect([code, at(code).at, at(code).text === other]).toEqual([code, 'passkey', false])
    }
  })
})
