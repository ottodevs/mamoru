import { describe, expect, test } from 'bun:test'
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import type { GuardianStatusJson } from '@mamoru/account/guardian'
import { accountSecurity, passkeyMissingOn, type SecurityStatus } from '@mamoru/account/security'
import { address, baseRegistry } from '@mamoru/registry'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import type { Address, OwnerTxToSign } from '@mamoru/domain'
import { ApiContext, httpClient } from '../../src/web/api/client.ts'
import { queryKeys } from '../../src/web/api/queries.ts'
import { passkeyAddedFlow, passkeyPendingText, recoveryFacts, SecurityPanelBody, securityCopy, useAccountSecurity } from '../../src/web/components/account-security.tsx'
import { deviceSigner, PASSKEY_SIGNER, SignersList, signersCopy } from '../../src/web/components/signers.tsx'
import { fixtureClient } from '../../src/web/fixtures/client.ts'
import { FIXTURE_ACCOUNT_KEY, FIXTURE_ADDRESS } from '../../src/web/fixtures/empty-account.ts'
import { askedFor, assertPasskey, noteApproval, passkeyHint, rememberCredential, signOwnerTx } from '../../src/web/lib/passkey-sign.ts'
import { passkeyProblemCopy, PasskeyProblemDialog } from '../../src/web/components/passkey-problem.tsx'
import { base64url } from '../../src/web/lib/passkey.ts'
import { passkeyProblemOf } from '../../src/web/lib/passkey-problem.ts'
import { notOurs, ownCall } from '../own-call.ts'
import { render } from './render.ts'

// otto/mamoru#613 (spec 018 RC-02, RC-07, RC-08): the browser's side of approving with a second passkey: which passkeys the
// prompt asks for, what is sent with the approval, and what Settings > Security says of a second passkey.

const SHARED = address('SafeWebAuthnSharedSigner', baseRegistry).toLowerCase()
const SECOND = '0x5a7e000000000000000000000000000000000002'
const WALLET = '0x5a7e00000000000000000000000000000000aaaa'
const [C1, C2] = ['Y3JlZGVudGlhbC1vbmUtMQ', 'Y3JlZGVudGlhbC10d28tMg'] as const
const TX: OwnerTxToSign = { safe: FIXTURE_ADDRESS as Address, chainId: 8453, safeTxHash: `0x${'ab'.repeat(32)}`, summary: [], expiresAt: 'x', prepareId: 'p1' }

/** A browser with storage and an authenticator that answers with the first credential asked for; `asked`: every prompt's ids. */
async function browser(run: (asked: string[][]) => Promise<void> | void, answer: () => unknown = () => undefined) {
  const store = new Map<string, string>()
  const asked: string[][] = []
  const bytes = (s: string) => new TextEncoder().encode(s).buffer
  const get = async (o: { publicKey: { allowCredentials: { id: Uint8Array }[] } }) => {
    const ids = o.publicKey.allowCredentials.map((c) => base64url(c.id.buffer as ArrayBuffer))
    asked.push(ids)
    if (answer() === null) return null
    return { id: ids[0] ?? 'picked', response: { authenticatorData: bytes('a'), clientDataJSON: bytes('c'), signature: bytes('s') } }
  }
  const fakes: Record<string, unknown> = {
    localStorage: { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => void store.set(k, v), removeItem: (k: string) => void store.delete(k) },
    navigator: { credentials: { get } },
    PublicKeyCredential: class {},
    location: { hostname: 'app.mamoru.lol' },
  }
  const before = Object.keys(fakes).map((k) => [k, Object.getOwnPropertyDescriptor(globalThis, k)] as const)
  for (const [k, value] of Object.entries(fakes)) Object.defineProperty(globalThis, k, { value, configurable: true, writable: true })
  try {
    await run(asked)
  } finally {
    for (const [k, d] of before) {
      if (d) Object.defineProperty(globalThis, k, d)
      else delete (globalThis as Record<string, unknown>)[k]
    }
  }
}

describe('the passkey prompt', () => {
  test('a prepare that names nobody: the prompt and the approval sent are what they were', () =>
    browser(async (asked) => {
      expect(await signOwnerTx(TX, askedFor(TX, C1))).toEqual({ prepareId: 'p1', authenticatorData: 'YQ', clientDataJSON: 'Yw', signature: 'cw' })
      await signOwnerTx(TX, askedFor(TX, undefined))
      expect(asked).toEqual([[C1], []])
    }))

  test('a prepare that names who can approve: asks for those and no other, and says which one answered', () =>
    browser(async (asked) => {
      const tx = { ...TX, credentialIds: [C2] }
      // This device signed in with a passkey that cannot approve there: it is not asked for.
      expect(await signOwnerTx(tx, askedFor(tx, C1))).toMatchObject({ prepareId: 'p1', credentialId: C2 })
      expect(asked).toEqual([[C2]])
    }))

  // otto/mamoru#634: given several, a browser offers whichever it likes, also one that this device does not have.
  test('several can approve: asks for the one this device uses, and for all of them when it uses none', () => {
    const [A, B, C] = ['ZGV2aWNlLWE', 'ZGV2aWNlLWI', 'ZGV2aWNlLWM']
    const of = (credentialIds: string[], stored?: string) => askedFor({ credentialIds }, stored)
    expect(of([A!, B!], A)).toEqual([A!])
    expect(of([B!, A!], A)).toEqual([A!])
    expect(of([A!, B!])).toEqual([A!, B!])
    // Signed in with one that cannot approve there.
    expect(of([A!, B!], C)).toEqual([A!, B!])
    // The last to approve on this page goes before the one it signed in with, but not before the one it was prepared for.
    noteApproval('/api/accounts/device/transfer', JSON.stringify({ prepareId: 'p', credentialId: B }))
    expect(of([C!, B!, A!], A)).toEqual([B!])
    expect(of([A!, B!], A)).toEqual([A!])
  })

  test('closed when it asked for one alone: it says that there are others, and the next prompt has them all', async () => {
    const [A, B] = ['Y2xvc2VkLWE', 'Y2xvc2VkLWI'] as const
    const tx = { ...TX, credentialIds: [A, B] }
    let close = true
    await browser(
      async (asked) => {
        const problem = passkeyProblemOf(await signOwnerTx(tx, askedFor(tx, A)).catch((e: unknown) => e))
        expect(problem).toEqual({ kind: 'cancelled', others: true })
        expect(render(<PasskeyProblemDialog problem={problem} step="sign" onClose={() => {}} onRetry={() => {}} />).text).toContain(passkeyProblemCopy.othersHint)
        // Every one was there this time: there is nothing more to offer.
        expect(passkeyProblemOf(await signOwnerTx(tx, askedFor(tx, A)).catch((e: unknown) => e))).toEqual({ kind: 'cancelled' })
        close = false
        await signOwnerTx(tx, askedFor(tx, A))
        // Answered with it: it is the one used here again.
        await signOwnerTx(tx, askedFor(tx, A))
        expect(asked).toEqual([[A], [A, B], [A, B], [A]])
      },
      () => {
        if (close) throw new DOMException('closed', 'NotAllowedError')
      },
    )
  })

  test('failed when it asked for one alone, or answered with nothing: the next prompt has them all too', async () => {
    const ends: [string, () => never | null, string][] = [
      ['dW5rbm93bi1h', () => { throw new DOMException('no', 'UnknownError') }, 'no'],
      ['bm90aGluZy1h', () => null, 'No passkey signature was returned. Try again.'],
    ]
    for (const [A, end, message] of ends) {
      const tx = { ...TX, credentialIds: [A, 'c29tZS1vdGhlcg'] }
      await browser(async () => {
        const problem = passkeyProblemOf(await signOwnerTx(tx, askedFor(tx, A)).catch((e: unknown) => e))
        expect(problem).toMatchObject({ kind: 'failed', message, others: true })
        expect(render(<PasskeyProblemDialog problem={problem} step="sign" onClose={() => {}} onRetry={() => {}} />).text).toContain(passkeyProblemCopy.othersHint)
        expect(askedFor(tx, A)).toEqual(tx.credentialIds)
      }, end)
    }
    // The same one named twice is one: there is no other to offer.
    expect(askedFor({ credentialIds: ['c2FtZQ', 'c2FtZQ'] }, 'c2FtZQ')).toEqual(['c2FtZQ'])
  })

  test('closed by the screen that asked, or with no other to offer: the next prompt is the same', async () => {
    const [A, B] = ['bGVmdC1h', 'bGVmdC1i'] as const
    const off = new AbortController()
    await browser(
      async () => {
        off.abort()
        const asks = () => askedFor({ credentialIds: [A, B] }, A)
        const e = await assertPasskey(new Uint8Array(32), asks(), { timeout: 1, signal: off.signal }).catch((x: unknown) => x)
        expect(passkeyProblemOf(e)).toEqual({ kind: 'cancelled' })
        expect(asks()).toEqual([A])
        const only = await signOwnerTx(TX, askedFor({ credentialIds: [B] }, B)).catch((x: unknown) => x)
        expect(passkeyProblemOf(only)).toEqual({ kind: 'cancelled' })
        expect(askedFor({ credentialIds: [A, B] }, B)).toEqual([B])
      },
      () => {
        throw new DOMException('closed', 'AbortError')
      },
    )
    // Also when the browser answers a prompt that was called off with nothing at all.
    await browser(
      async () => {
        const asks = () => askedFor({ credentialIds: [A, B] }, A)
        const e = await assertPasskey(new Uint8Array(32), asks(), { timeout: 1, signal: off.signal }).catch((x: unknown) => x)
        expect(passkeyProblemOf(e)).not.toHaveProperty('others')
        expect(asks()).toEqual([A])
      },
      () => null,
    )
  })

  test('every prompt over a prepared transaction asks through askedFor', () => {
    const web = join(import.meta.dir, '../../src/web')
    const files = readdirSync(web, { recursive: true, encoding: 'utf8' }).filter((f) => /\.tsx?$/.test(f) && !f.startsWith('lab/'))
    const calls = files.flatMap((f) => [...readFileSync(join(web, f), 'utf8').matchAll(/(?<!function )signOwnerTx\((?!tx: ).*/g)].map((m) => `${f}: ${m[0]}`))
    const bare = calls.filter((c) => !/askedFor\(|, ask\)|\[credentialId\]/.test(c))
    // The proof of a backup's own challenge is no Safe transaction: it asks for the passkey that signs in.
    expect(bare).toEqual(['lib/backup-owner.ts: signOwnerTx('])
    expect(calls.length).toBeGreaterThanOrEqual(10)
  })
})

describe('the hint a prepare carries', () => {
  test('the passkey this device signed in with, on prepares and follows only, for the home of any of its Safes', () =>
    browser(async () => {
      rememberCredential('acct', C1)
      const of = (path: string) => passkeyHint(`/api/accounts/${path}`)['x-mamoru-passkey']
      expect([of('acct/transfer/prepare'), of('acct%40143/stop/prepare'), of('acct/guardian/cancel/prepare'), of('acct/backup-owner/follow')]).toEqual([C1, C1, C1, C1])
      expect([of('acct/transfer'), of('acct/dashboard'), of('acct/guardian'), of('other/transfer/prepare'), of('prepare')]).toEqual([undefined, undefined, undefined, undefined, undefined])
      expect(passkeyHint('/api/session')).toEqual({})
      const seen: Record<string, string>[] = []
      const real = globalThis.fetch
      globalThis.fetch = (async (path: string, init: RequestInit) => (ownCall(path) ? (seen.push(init.headers as Record<string, string>), Response.json(TX)) : notOurs(path))) as unknown as typeof fetch
      try {
        await httpClient.activatePrepare('acct')
      } finally {
        globalThis.fetch = real
      }
      expect(seen[0]!['x-mamoru-passkey']).toBe(C1)
    }))

  test('answered with another passkey than the one signed in with: the next operation is prepared for that one, a signer change is not', () =>
    browser(async () => {
      rememberCredential('fee-acct', C1)
      const of = (path: string) => passkeyHint(`/api/accounts/${path}`)['x-mamoru-passkey']
      const sent: string[] = []
      const real = globalThis.fetch
      globalThis.fetch = (async (path: string) => (ownCall(path) ? (sent.push(path), Response.json({})) : notOurs(path))) as unknown as typeof fetch
      try {
        const sig = await signOwnerTx({ ...TX, credentialIds: [C2, C1] }, [C2, C1])
        expect(of('fee-acct/transfer/prepare')).toBe(C1)
        await httpClient.transfer('fee-acct', sig)
      } finally {
        globalThis.fetch = real
      }
      expect(sent).toEqual(['/api/accounts/fee-acct/transfer'])
      expect([of('fee-acct/transfer/prepare'), of('fee-acct%40143/stop/prepare')]).toEqual([C2, C2])
      // The Worker takes the hint there for the signer that asks, which may not remove itself: still the one signed in with.
      expect([of('fee-acct/signers/remove/prepare'), of('fee-acct/guardian/remove/prepare'), of('fee-acct/backup-owner/follow')]).toEqual([C1, C1, C2])
      expect(of('another/transfer/prepare')).toBeUndefined()
      // Not an approval of a prepared transaction: nothing is kept.
      noteApproval('/api/accounts/fee-acct/second-passkey', JSON.stringify({ credentialId: 'x', x: '1', y: '2' }))
      expect(of('fee-acct/transfer/prepare')).toBe(C2)
    }))
})

type OnSafe = NonNullable<SecurityStatus['passkeysOn']>
const both = (chainId: number) => ({ chainId, passkeys: [{ owner: SHARED, credentialId: C1 }, { owner: SECOND, credentialId: C2 }] })
const first = (chainId: number) => ({ chainId, passkeys: [{ owner: SHARED, credentialId: C1 }] })
function status(o: { unusable?: boolean; passkeysOn?: OnSafe }): SecurityStatus & GuardianStatusJson {
  return {
    state: 'deployed',
    chainId: 8453,
    safe: FIXTURE_ADDRESS.toLowerCase(),
    owners: [SECOND, SHARED],
    threshold: '1',
    nonce: '7',
    moduleEnabled: false,
    guardians: [],
    guardianThreshold: '0',
    recoveryNonce: '0',
    request: null,
    methods: { signing: 2, recovery: 0, ok: true },
    guardiansIndependent: true,
    ownerKinds: { [SECOND]: 'passkey' },
    ...(o.unusable ? { unusableOwners: [SECOND] } : {}),
    ...(o.passkeysOn ? { passkeysOn: o.passkeysOn } : {}),
  } as SecurityStatus & GuardianStatusJson
}
const known = (s: SecurityStatus) => {
  const sec = accountSecurity(s, false)
  if (!sec.known) throw new Error('unknown')
  return sec
}
const inApp = (el: React.ReactNode) =>
  render(
    <ApiContext.Provider value={fixtureClient}>
      <QueryClientProvider client={new QueryClient()}>{el}</QueryClientProvider>
    </ApiContext.Provider>,
  ).text
const panel = (s: SecurityStatus) => inApp(<SecurityPanelBody sec={known(s)} facts={recoveryFacts(s)} accountKey={FIXTURE_ACCOUNT_KEY} address={FIXTURE_ADDRESS as Address} act wallets={[]} onChanged={() => undefined} />)
const signers = (s: ReturnType<typeof status>) => inApp(<SignersList accountKey={FIXTURE_ACCOUNT_KEY} address={FIXTURE_ADDRESS as Address} status={s} act onChanged={() => undefined} />)

describe('what Settings > Security says of a second passkey', () => {
  test('a status that says nothing per network: the same words as before', () => {
    const s = status({ unusable: true })
    expect(known(s)).not.toHaveProperty('partial')
    expect(panel(s)).toContain(securityCopy.passkeyPendingState)
    expect(signers(s)).toContain(signersCopy.unusable)
  })

  test('missing on one network: not counted, and the network is named', () => {
    const s = status({ unusable: true, passkeysOn: [both(8453), first(1)] })
    expect(passkeyMissingOn(s, SECOND.toUpperCase().replace('0X', '0x'))).toEqual([1])
    expect([known(s).secondSigner, known(s).partial]).toEqual([false, [{ owner: SECOND, missing: [1] }]])
    expect(panel(s)).toContain(securityCopy.passkeyPendingOn('Ethereum'))
    expect(signers(s)).toContain(signersCopy.unusableOn('Ethereum'))
    expect(passkeyPendingText([{ owner: SECOND, missing: [143, 1] }, { owner: 'x', missing: [1] }])).toBe(securityCopy.passkeyPendingOn('Monad and Ethereum'))
  })

  test('on every network it counts, and nothing says that Mamoru cannot approve with it', () => {
    const s = status({ passkeysOn: [both(8453), both(1)] })
    expect(known(s).secondSigner).toBe(true)
    for (const text of [panel(s), signers(s)]) expect(text).not.toMatch(/approve (in Mamoru|on \w+) yet/)
  })

  test('adding one ends with what the account then says of that one, not of another signer', () => {
    const done = { kind: 'done', text: securityCopy.passkeyAdded, added: SECOND.toUpperCase().replace('0X', '0x') }
    const says = (s: SecurityStatus, flow: { kind: string; text: string; added?: string } = done) => passkeyAddedFlow(flow, known(s)).text
    expect(says(status({ unusable: true }))).toBe(securityCopy.passkeyAddedPending)
    expect(says(status({}))).toBe(securityCopy.passkeyAddedLive)
    // A wallet beside it is a second signer already: the passkey is still one Mamoru does not approve with.
    const wallet = { ...status({ unusable: true }), owners: [SECOND, WALLET, SHARED], methods: { signing: 3, recovery: 0, ok: true } } as SecurityStatus
    expect([known(wallet).secondSigner, says(wallet)]).toEqual([true, securityCopy.passkeyAddedPending])
    expect(says({ ...wallet, unusableOwners: [WALLET] })).toBe(securityCopy.passkeyAddedLive)
    expect(says(status({}), { kind: 'done', text: 'Signer added.' })).toBe('Signer added.')
    expect(says(status({}), { kind: 'done', text: securityCopy.passkeyAdded })).toBe(securityCopy.passkeyAdded)
  })

  test('until a read made after the add lists that owner, only that it was added: the account had a second signer already', () => {
    const done = { kind: 'done', text: securityCopy.passkeyAdded, added: SECOND }
    const before = { ...status({}), owners: [WALLET, SHARED], ownerKinds: { [WALLET]: 'wallet' }, unusableOwners: [] } as unknown as Extract<SecurityStatus, { state: 'deployed' }>
    expect(known(before).secondSigner).toBe(true)
    const client = new QueryClient()
    const key = queryKeys.guardianStatus(FIXTURE_ACCOUNT_KEY)
    const read = () => {
      let sec: ReturnType<typeof useAccountSecurity>['sec']
      const Panel = () => ((sec = useAccountSecurity(FIXTURE_ACCOUNT_KEY, false, FIXTURE_ADDRESS).sec), null)
      render(<QueryClientProvider client={client}><ApiContext.Provider value={fixtureClient}><Panel /></ApiContext.Provider></QueryClientProvider>)
      return sec
    }
    // The read from before the add, still there while the next one runs.
    client.setQueryData(key, before)
    const stale = read()
    if (!stale?.known) throw new Error('unknown')
    expect(passkeyAddedFlow(done, stale).text).toBe('Passkey added.')
    // The next one failed: the account's security is not known, and what was read before still says nothing of that owner.
    client.getQueryCache().find({ queryKey: key })!.setState({ status: 'error', error: new Error('down') })
    expect([read(), passkeyAddedFlow(done, stale).text]).toEqual([undefined, 'Passkey added.'])
    // Read after the add: counted, or not.
    const after = { ...before, owners: [SECOND as Address, ...before.owners] }
    for (const [status, says] of [[after, securityCopy.passkeyAddedLive], [{ ...after, unusableOwners: [SECOND] }, securityCopy.passkeyAddedPending]] as const) {
      client.setQueryData(key, status)
      const sec = read()
      if (!sec?.known) throw new Error('unknown')
      expect(passkeyAddedFlow(done, sec).text).toBe(says)
    }
  })

  test("this device's own passkey, when a network could not be read: not counted, and it does not say that it approves", () =>
    browser(() => {
      rememberCredential(FIXTURE_ACCOUNT_KEY, C2)
      // The network that was not read is in no list, so none is missing by name.
      const text = signers(status({ unusable: true, passkeysOn: [both(8453)] }))
      expect(text).toContain(signersCopy.unusable)
      expect(text).not.toContain(signersCopy.primarySub)
    }))

  test("this device's own passkey, missing on a network: that is said before that it signs in and approves", () =>
    browser(() => {
      rememberCredential(FIXTURE_ACCOUNT_KEY, C2)
      const text = signers(status({ unusable: true, passkeysOn: [both(8453), first(1)] }))
      expect(text).toContain(signersCopy.unusableOn('Ethereum'))
      expect(text).not.toContain(signersCopy.primarySub)
    }))

  test('the first passkey is named as such however its address is written', () =>
    browser(() => {
      rememberCredential(FIXTURE_ACCOUNT_KEY, C2)
      const s = status({ passkeysOn: [both(8453)] })
      expect(signers({ ...s, owners: [SECOND, address('SafeWebAuthnSharedSigner', baseRegistry)] } as typeof s)).toContain(signersCopy.first)
    }))
})

describe('the signer this device is', () => {
  test('from the passkeys the status names on Base, and nobody when it is not one of them; the first passkey when it names none', () => {
    const s = status({ passkeysOn: [both(8453), first(1)] })
    expect([deviceSigner(s, C2), deviceSigner(s, C1), deviceSigner(s, 'x'), deviceSigner(s, undefined)]).toEqual([SECOND, PASSKEY_SIGNER, null, null])
    expect(deviceSigner(status({}), C2)).toBe(PASSKEY_SIGNER)
    // Base could not be read and another network could: who this device is on Base is not known.
    expect([deviceSigner(status({ passkeysOn: [first(1)] }), C2), deviceSigner(status({ passkeysOn: [] }), C2)]).toEqual([null, null])
  })

  test('approve_any_passkey off, signed in with the second passkey: the first one is not called this device\'s', () =>
    browser(() => {
      rememberCredential(FIXTURE_ACCOUNT_KEY, C2)
      const text = signers(status({ passkeysOn: [first(8453)] }))
      expect(text).toContain(signersCopy.first)
      expect(text).not.toContain(signersCopy.primarySub)
    }))

  test('signed in with the second passkey: that one signs in, and the first one is another signer', () =>
    browser(() => {
      rememberCredential(FIXTURE_ACCOUNT_KEY, C2)
      const text = signers(status({ passkeysOn: [both(8453)] }))
      expect(text).toContain(signersCopy.first)
      expect(text).toContain(signersCopy.primarySub)
      expect(text).not.toContain(signersCopy.passkey)
    }))
})
