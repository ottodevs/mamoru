import { afterEach, describe, expect, test } from 'bun:test'
import { getAddress, recoverAddress, recoverMessageAddress, type Hex, type PublicClient } from 'viem'
import type { Address } from '@mamoru/domain'
import { aloneRecoveryMessage, aloneRequestHash, MOST_OWNERS, type AloneRecovery, type OwnerSet } from '@mamoru/account/guardian/recovery-alone'
import { recoveryPasskeyOwner } from '@mamoru/account/guardian/recovery'
import { fileProofMessage } from '@mamoru/account/guardian/recovery-every'
import { recoverOneSafe, RecoveryRequestError, type RecoveryChallenge } from '../../src/web/lib/guardian-recovery.ts'
import { homeOwners } from '../../src/web/lib/home-owners.ts'
import { recoveryClient } from '../../src/web/lib/recovery-client.ts'
import { createRecoveryFile } from '../../src/web/lib/recovery-file.ts'
import { recoveryProblem, savedAttempt, saveAttempt } from '../../src/web/lib/recovery-flow.ts'
import { knownOwners } from '../../src/web/lib/recovery-owners.ts'
import { notOurs, ownCall } from '../own-call.ts'
import { nodeSays } from './nodes.ts'

// otto/mamoru#613 (spec 018 RC-37): the browser side of one Safe recovered alone. What is signed is for the owners that the browser read
// from Base itself (RCS-59): with any other, nothing is.

const at = (end: string) => getAddress(`0x5a7e${'00'.repeat(17)}${end}`) as Address
const [SAFE, NEW, K2, MONAD] = [at('01'), at('aa'), at('ab'), at('ad')] as [Address, Address, Address, Address]
const LONG = getAddress('0x9BacD92F4687Db306D7ded5d4513a51EA05df25b') as Address
const PASSWORD = 'correct horse battery staple'
const c: RecoveryChallenge = { account: SAFE, chainIds: [8453], domain: 'app.mamoru.lol', waitSeconds: 7 * 86_400, rpId: 'app.mamoru.lol', nonce: 'n'.repeat(43), issuedAt: '2026-12-04T10:00:00.000Z' }
const alone: AloneRecovery = { target: { chainId: 1, safe: SAFE, module: LONG, waitSeconds: 14 * 86_400, recoveryNonce: '2' }, owners: [NEW, K2], threshold: 1 }
const progress = { state: 'split', startedAt: '2026-11-20T10:00:00.000Z', readyAt: '1797588000', targets: [], leftOut: [] }
const code = (p: Promise<unknown>) => p.then(() => 'ok', (e: { code?: string }) => e.code)

describe('one Safe recovered alone, browser (#613)', () => {
  test('the file is shown, the owners are those of the home on Base, and only then is the request signed for them', async () => {
    const f = await createRecoveryFile(PASSWORD, { n: 2 ** 10 })
    const steps: string[] = []
    const bodies: Record<string, Record<string, unknown>> = {}
    let said: unknown = alone
    let started: unknown = { attempt: 'f'.repeat(43), progress }
    let home: OwnerSet | Error = { owners: [NEW, K2], threshold: 1 }
    let yes = true
    const asked: OwnerSet[] = []
    const read: unknown[] = []
    let says: boolean | Error = true
    const go = (over: Partial<Parameters<typeof recoverOneSafe>[0]> = {}) =>
      recoverOneSafe({
        account: SAFE,
        target: { chainId: 1, safe: SAFE },
        file: f.keystore,
        password: PASSWORD,
        host: 'app.mamoru.lol',
        post: async (path, body) => {
          const step = path.replace('/api/recovery/', '')
          steps.push(step)
          bodies[step] = body as Record<string, unknown>
          const r = step === 'challenge' ? c : step === 'alone' ? said : started
          if (r instanceof Error) throw r
          return r
        },
        read: async (a) => {
          steps.push(`read ${a === SAFE}`)
          if (home instanceof Error) throw home
          return home
        },
        chain: async (named, guardian) => {
          steps.push('networks')
          read.push([named, guardian])
          if (says instanceof Error) throw says
          return { same: says, unread: [] }
        },
        preparing: () => void steps.push('used'),
        owners: async (set) => (steps.push('owners?'), asked.push(set), yes),
        ...over,
      })
    expect(await go()).toEqual({ attempt: 'f'.repeat(43), progress } as never)
    // The time of the challenge does not run while somebody reads the owners.
    const order = ['read true', 'owners?', 'challenge', 'used', 'alone', 'networks', 'alone/start']
    expect(steps).toEqual(order)
    // Nor of one that the page brings.
    steps.length = asked.length = 0
    await go({ challenge: async () => (steps.push('challenge'), c) })
    expect(steps).toEqual(order)
    expect(asked).toEqual([{ owners: [NEW, K2], threshold: 1 }])
    const text = { domain: c.domain, account: SAFE, guardian: f.address, nonce: c.nonce, issuedAt: c.issuedAt }
    const signer = (p: unknown) => recoverMessageAddress(p as { message: string; signature: Hex })
    const shown = bodies.alone as { proof: { message: string } }
    expect([{ ...shown, proof: shown.proof.message }, await signer(shown.proof)]).toEqual([{ account: SAFE, nonce: c.nonce, guardian: f.address, target: { chainId: 1, safe: SAFE }, proof: fileProofMessage(text) }, f.address] as never)
    const { proof, signature, ...rest } = bodies['alone/start'] as { proof: { message: string; signature: Hex }; signature: Hex }
    expect([rest, proof.message, await signer(proof), await recoverAddress({ hash: aloneRequestHash(alone), signature })]).toEqual([{ account: SAFE, nonce: c.nonce }, aloneRecoveryMessage({ ...text, ...alone }), f.address, f.address] as never)

    const again = async (over?: Parameters<typeof go>[0]) => {
      steps.length = asked.length = 0
      return [await code(go(over)), steps.at(-1)]
    }
    // The same owners in another order are the same.
    home = { owners: [K2, NEW], threshold: 1 }
    expect(await again()).toEqual(['ok', 'alone/start'])
    // What the server says beside them is not what is signed.
    said = { ...alone, account: MONAD, guardian: MONAD, nonce: 'x', domain: 'example.com', issuedAt: 'x' }
    expect([await again(), (bodies['alone/start'] as { proof: { message: string } }).proof.message]).toEqual([['ok', 'alone/start'], aloneRecoveryMessage({ ...text, ...alone })])
    said = alone
    // RCS-59: the server names others. Nothing of it is signed.
    for (const other of [{ owners: [NEW], threshold: 1 }, { owners: [NEW, at('ee')], threshold: 1 }, { owners: [NEW, K2], threshold: 2 }]) {
      home = other
      expect(await again()).toEqual(['RECOVERY_OWNERS_DIFFER', 'alone'])
    }
    // otto/mamoru#642: the network of that Safe says something else of it than Mamoru, or nobody knows. Nothing of it is signed.
    home = { owners: [NEW, K2], threshold: 1 }
    expect(read.at(-1)).toEqual([{ targets: [alone.target] }, f.address])
    for (const [other, want] of [[false, 'RECOVERY_NETWORKS_DIFFER'], [new Error('down'), 'CHAIN_UNREADABLE']] as const) {
      says = other
      expect(await again()).toEqual([want, 'networks'])
    }
    says = true
    // Base is not read, or there are too many of them: the file is not opened, and Mamoru is asked nothing.
    for (const [e, want] of [[new Error('down'), 'CHAIN_UNREADABLE'], [Object.assign(new Error('11 owners'), { code: 'RECOVERY_TOO_MANY_OWNERS' }), 'RECOVERY_TOO_MANY_OWNERS']] as const) {
      home = e
      expect([await again(), steps.length]).toEqual([[want, 'read true'], 1])
    }
    home = { owners: [NEW, K2], threshold: 1 }
    // No is no, and the file was not opened for it: with a password that does not open it, it is the same.
    yes = false
    expect(await again({ password: 'not that one, no' })).toEqual(['RECOVERY_LEFT_OUT', 'owners?'])
    yes = true
    for (const [bad, want] of [[{ ...alone, target: { ...alone.target, chainId: 143, safe: MONAD } }, 'BUILD_MISMATCH'], [null, 'BUILD_MISMATCH'], [new RecoveryRequestError('RECOVERY_NOT_BEHIND', 'no'), 'RECOVERY_NOT_BEHIND']] as const) {
      said = bad
      expect(await again()).toEqual([want, 'alone'])
    }
    said = alone
    for (const [bad, want] of [
      [new RecoveryRequestError('RECOVERY_HOME_FIRST', 'no'), 'RECOVERY_HOME_FIRST'],
      [new RecoveryRequestError('RECOVERY_OWNERS_DIFFER', 'no'), 'RECOVERY_OWNERS_DIFFER'],
      [new RecoveryRequestError('RECOVERY_UNAVAILABLE', 'no'), 'RECOVERY_UNKNOWN'],
      [{ attempt: 7, progress }, 'RECOVERY_UNKNOWN'],
    ] as const) {
      started = bad
      expect(await again()).toEqual([want, 'alone/start'])
    }
    // Another site, a Safe that is not one of these, the wrong password.
    expect(await again({ host: 'beta.mamoru.lol' })).toEqual(['BUILD_MISMATCH', 'challenge'])
    expect(await again({ target: { chainId: 8453, safe: SAFE } })).toEqual(['BUILD_MISMATCH', undefined])
    expect(await again({ password: 'not that one, no' })).toEqual(['wrong-password', 'challenge'])
  })

  test('the home is as two nodes say that say the same, each in one block that is final; what is not the owners of a Safe is no answer', async () => {
    const asked: unknown[] = []
    const client = (owners: Address[], threshold: bigint, number: bigint | null = 77n) =>
      ({ getBlock: async (o: unknown) => (asked.push(o), { number }), readContract: async (o: { functionName: string; address: Address; blockNumber: bigint }) => (asked.push([o.functionName, o.address, o.blockNumber]), o.functionName === 'getOwners' ? owners : threshold) }) as unknown as PublicClient
    const two = (a: PublicClient, b = a) => homeOwners(SAFE, [a, b])
    // Each in its own block, and in the order that it gives them.
    expect(await two(client([NEW, K2], 2n), client([K2, NEW], 2n, 76n)).catch(String)).toEqual({ owners: [NEW, K2], threshold: 2 })
    expect(asked.map((a) => JSON.stringify(a, (_, v: unknown) => (typeof v === 'bigint' ? Number(v) : v))).sort()).toEqual([[{ blockTag: 'finalized' }, { blockTag: 'finalized' }], ['getOwners', 'getThreshold'].flatMap((f) => [76, 77].map((n) => [f, SAFE, n]))].flat().map((a) => JSON.stringify(a)).sort())
    const none = 'no two nodes of a network say the same'
    for (const bad of [client([NEW], 2n), client([], 0n), client([NEW], 1n, null)]) await expect(two(bad)).rejects.toThrow(none)
    // One of them alone is not enough, whichever it is: it says others, or does not answer, or is the only one. With a third one, two are.
    const down = { getBlock: () => Promise.reject(new Error('down')) } as unknown as PublicClient
    const good = client([NEW, K2], 1n)
    for (const bad of [client([NEW], 1n), client([NEW, K2], 2n), client([NEW, at('ee')], 1n), down]) {
      for (const pair of [[good, bad], [bad, good]] as const) await expect(two(...pair)).rejects.toThrow(none)
      for (const three of [[bad, good, good], [good, bad, good], [good, good, bad]]) expect(await homeOwners(SAFE, three)).toEqual({ owners: [NEW, K2], threshold: 1 })
    }
    for (const few of [[good], []]) await expect(homeOwners(SAFE, few)).rejects.toThrow(none)
    // More than one Safe alone is given: said as that when both say it, however they say it.
    const of = (n: number) => client(Array.from({ length: n }, (_, i) => at((i + 16).toString(16))), 1n)
    expect(await two(of(10)).then((s) => s.owners.length, String)).toBe(10)
    expect([await code(two(of(11))), await code(two(of(11), of(12))), await code(two(of(11), of(10))), await code(two(of(10), of(11))), await code(homeOwners(SAFE, [of(11)]))]).toEqual(['RECOVERY_TOO_MANY_OWNERS', 'RECOVERY_TOO_MANY_OWNERS', undefined, undefined, undefined])
    const { text } = recoveryProblem({ code: 'RECOVERY_TOO_MANY_OWNERS' }, false)
    expect(text.match(/\d+/g)).toEqual([`${MOST_OWNERS}`, `${MOST_OWNERS}`])
  })
})

describe('the client of the screens', () => {
  const kept = { fetch: globalThis.fetch, location: Object.getOwnPropertyDescriptor(globalThis, 'location'), localStorage: Object.getOwnPropertyDescriptor(globalThis, 'localStorage') }
  afterEach(() => {
    globalThis.fetch = kept.fetch
    for (const name of ['location', 'localStorage'] as const) {
      if (kept[name]) Object.defineProperty(globalThis, name, kept[name])
      else delete (globalThis as Record<string, unknown>)[name]
    }
  })

  test('what this device saved of the recovery stays, a challenge is used once, and a lost answer asks for no passkey to be kept', async () => {
    const device = new Map<string, string>()
    Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: { getItem: (k: string) => device.get(k) ?? null, setItem: (k: string, v: string) => void device.set(k, v), removeItem: (k: string) => void device.delete(k) } })
    Object.defineProperty(globalThis, 'location', { configurable: true, value: { host: 'app.mamoru.lol', hostname: 'app.mamoru.lol' } })
    const { keystore: file, address: guardian } = await createRecoveryFile(PASSWORD, { n: 2 ** 10 })
    const first = { account: SAFE, attempt: 'f'.repeat(43) }
    saveAttempt(first)
    const paths: string[] = []
    // By host and not any other: the global `fetch` is one for all test files, and one of them can leave a timer that asks elsewhere.
    const ours = ['mainnet.base.org', 'base-rpc.publicnode.com', 'gateway.tenderly.co', 'ethereum-rpc.publicnode.com', 'cloudflare-eth.com']
    const nodes = new Set<string>()
    let last = () => Response.json({ ...first, progress })
    let nonces = 0
    const answers = async (url: string, init: RequestInit) => {
      const host = ownCall(url) ? '' : new URL(url).hostname
      if (host && !ours.includes(host)) return notOurs(url)
      const body = JSON.parse(String(init.body)) as { method?: string; id?: number; params?: [{ to: Address; data: Hex }] }
      // Base, asked by the browser itself.
      if (host) {
        nodes.add(host)
        // And Ethereum, of the Safe that is recovered there.
        const there = nodeSays(body, { chainId: 1, module: LONG, guardian, nonce: 2n })
        if (there) return there
        const word = (n: bigint) => n.toString(16).padStart(64, '0')
        const owners = [NEW, K2].map((o) => word(BigInt(o))).join('')
        const result = body.method === 'eth_getBlockByNumber' ? { number: '0x4d', hash: `0x${'ab'.repeat(32)}`, transactions: [] } : body.params![0].data.startsWith('0xa0e67e2b') ? `0x${word(32n)}${word(2n)}${owners}` : `0x${word(1n)}`
        return Response.json({ jsonrpc: '2.0', id: body.id, result })
      }
      paths.push(url.replace('/api/recovery/', ''))
      if (url.endsWith('/challenge')) return Response.json({ ...c, nonce: `${nonces++}`.padStart(43, 'n') })
      return url.endsWith('/alone') ? Response.json(alone) : last()
    }
    globalThis.fetch = (async (url: string, init: RequestInit) => {
      // One of another test, beside each of its own.
      if (ownCall(url)) await answers('http://127.0.0.1:9/c/relayers', { body: '{}' }).catch(() => {})
      return answers(url, init)
    }) as unknown as typeof fetch
    const one = () => recoveryClient.one({ account: SAFE, target: { chainId: 1, safe: SAFE }, file, password: PASSWORD, owners: async (set) => set.owners.length === 2 })
    expect(await one()).toEqual({ attempt: first.attempt, progress } as never)
    expect([paths, savedAttempt(), [...nodes].sort()]).toEqual([['challenge', 'alone', 'alone/start'], first, [...ours].sort()])
    paths.length = 0
    last = () => new Response('', { status: 502 })
    const lost = await one().catch((e: unknown) => e)
    expect([paths, (lost as { code: string }).code, savedAttempt()]).toEqual([['challenge', 'alone', 'alone/start'], 'RECOVERY_ONE_UNKNOWN', first])
    expect(recoveryProblem(lost, false).text).toContain('may have arrived. If it did, this page shows it')
    last = () => Response.json({ error: 'no', code: 'RECOVERY_HOME_FIRST' }, { status: 409 })
    const refused = await one().catch((e: unknown) => e)
    expect([(refused as { code: string }).code, recoveryProblem(refused, false).text]).toEqual(['RECOVERY_HOME_FIRST', 'Your account on Base is not recovered yet, so nothing was sent. Try again when it is.'])
  })
})

describe('the signers that one Safe recovered alone will have, as the page shows them (#613)', () => {
  const x = '0x6b17d1f2e12c4247f8bce6e563a440f277037d812deb33a0f4a13945d898c296'
  const y = '0x4fe342e2fe1a7f9b8ee7eb4a7c0f9e162bce33576b315ececbb6406837bf51f5'
  const mine = recoveryPasskeyOwner(BigInt(x), BigInt(y)).address
  const passkey = { credentialId: 'id', x, y } as const

  test('the passkey that this device made is known by the address that its key gives, however that is written', () => {
    expect(knownOwners([K2, mine], passkey)).toEqual([{ address: K2, mine: false }, { address: mine, mine: true }])
    expect(knownOwners([mine.toLowerCase() as Address], passkey)[0]!.mine).toBe(true)
  })

  test('with no passkey here, another one, or what is not one, each stays an address', () => {
    const none = [{ address: K2, mine: false }, { address: mine, mine: false }]
    // The same x with the other y of the curve is another passkey.
    const other = { ...passkey, y: `0x${((1n << 256n) - (1n << 224n) + (1n << 192n) + (1n << 96n) - 1n - BigInt(y)).toString(16).padStart(64, '0')}` as Hex }
    for (const p of [null, other, { ...passkey, y: `0x${'22'.repeat(32)}` as Hex }, { ...passkey, x: 'no' as Hex }]) expect(knownOwners([K2, mine], p)).toEqual(none)
  })
})
