// otto/mamoru#495 (owner's rule, 7 Dec 2026): the onboarding step "Add a second way in". The browser side (recovery file
// made here, saved, picked again and opened; or the owner's own wallet) against the real Worker routes, and the first
// screen as the mock draws it, with the terms and risks accepted on it.
import { describe, expect, test } from 'bun:test'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { privateKeyToAccount } from 'viem/accounts'
import { RISKS_URL, TERMS_URL, type OwnerPending, type OwnerResponse, type SecondMethodChallenge, type SignInChallenge } from '@mamoru/domain'
import { address, baseRegistry } from '@mamoru/registry'
import type { EIP1193Provider } from 'viem'
import { ApiContext } from '../../src/web/api/client.ts'
import { fixtureClient } from '../../src/web/fixtures/client.ts'
import { createRecoveryFile, passwordStrength, RecoveryFileError } from '../../src/web/lib/recovery-file.ts'
import { completeSecondMethod, isPending, prepareSecondMethod, prepareWithFile, prepareWithWallet, readyExpired, SecondMethodError } from '../../src/web/lib/second-method.ts'
import { SecondWayIn, secondWayCopy } from '../../src/web/routes/second-way-in.tsx'
import { harness, PASSKEY_A, PASSKEY_B, possessionProof, register, sessionCookie } from '../api/helpers.ts'
import { render } from './render.ts'

const SIGNER = address('SafeWebAuthnSharedSigner', baseRegistry)
const PASSWORD = 'blue-river-candle-42-agent'
const WALLET = privateKeyToAccount('0x8b3a350cf5c34c9194ca85829a2df0ec3153be0318b5e2d3348e872092edffba')

/** A Worker harness with second_method_required on, a passkey registered and waiting, and the web client's calls over it. */
async function waiting(passkey = PASSKEY_A) {
  const h = harness()
  h.db.raw.query("INSERT INTO ops_flag_changes (flag, enabled, author, reason, created_at, accounts) VALUES ('second_method_required', 1, 't', 't', '2026-09-26T00:00:00Z', '*')").run()
  const res = await register(h, passkey, { body: (b) => ({ ...b, secondMethod: true }) })
  const pending = (await res.clone().json()) as OwnerPending
  const cookie = sessionCookie(res)
  const json = async <T,>(r: Response): Promise<T> => {
    const body = (await r.json()) as T & { error?: string }
    if (!r.ok) throw new Error(`${r.status} ${body.error}`)
    return body
  }
  const api = {
    secondMethodChallenge: async (b: { address: string; kind: string }) => json<SecondMethodChallenge>(await h.post('/api/onboarding/second-method/challenge', b, { cookie })),
    secondMethod: async (b: unknown) => json<OwnerResponse>(await h.post('/api/onboarding/second-method', b, { cookie })),
  }
  // The registered passkey's assertion over the binding challenge (what navigator.credentials.get answers in a browser).
  const bind = (owner = passkey) => async (challenge: string, credentialId: string) => {
    expect(credentialId).toBe(pending.credentialId)
    const { token: _t, ...a } = await possessionProof(owner, { challenge, token: '' } as unknown as SignInChallenge)
    return a
  }
  return { h, api, pending, bind, res }
}

const walletProvider = (key = WALLET): EIP1193Provider =>
  ({
    request: async ({ method, params }: { method: string; params?: unknown[] }) => {
      if (method === 'eth_requestAccounts') return [key.address]
      if (method === 'personal_sign') return key.signMessage({ message: { raw: (params as `0x${string}`[])[0]! } })
      throw new Error(method)
    },
  }) as unknown as EIP1193Provider

describe('second way in, browser side against the Worker (#495)', () => {
  test('recovery file: made here, saved, picked again and opened; the passkey binds it; owners [passkey], the file is the guardian', async () => {
    const { api, pending, bind, h } = await waiting()
    expect(isPending(pending)).toBe(true)
    expect(pending.credentialId).toBe(PASSKEY_A.credentialId)
    const made = await createRecoveryFile(PASSWORD, { n: 2 ** 10 })
    // What the owner picks again: the saved bytes, parsed, not the object in memory.
    const picked = JSON.parse(`${JSON.stringify(made.keystore)}\n`) as unknown
    const ready = await prepareWithFile(api, picked, PASSWORD)
    expect(ready.proof.kind).toBe('recovery-file')
    const account = await completeSecondMethod(api, pending.credentialId, ready, bind())
    expect(account.owners).toEqual([SIGNER])
    expect(account.guardian?.toLowerCase()).toBe(made.address.toLowerCase())
    expect(h.db.raw.query('SELECT terms_version FROM terms_acceptances').all()).toEqual([{ terms_version: '2026-11-02' }])
  })

  test('own wallet: it signs the server text, the passkey binds it; owners [passkey, wallet]', async () => {
    const { api, pending, bind } = await waiting()
    const account = await completeSecondMethod(api, pending.credentialId, await prepareWithWallet(api, walletProvider()), bind())
    expect(account.owners).toEqual([SIGNER, WALLET.address])
  })

  test('the wrong password stops before the passkey is asked; another passkey cannot bind it', async () => {
    const { api, pending, bind } = await waiting()
    const made = await createRecoveryFile(PASSWORD, { n: 2 ** 10 })
    await expect(prepareWithFile(api, made.keystore, 'not-the-password-123')).rejects.toBeInstanceOf(RecoveryFileError)
    const ready = await prepareWithFile(api, made.keystore, PASSWORD)
    await expect(completeSecondMethod(api, pending.credentialId, ready, bind(PASSKEY_B))).rejects.toThrow('400')
  })

  test('a method that signs another text than the server asked is stopped before the passkey is asked', async () => {
    const { api } = await waiting()
    await expect(prepareSecondMethod(api, 'wallet', WALLET.address, async () => ({ kind: 'wallet', address: WALLET.address, message: 'other', signature: '0x00' }))).rejects.toBeInstanceOf(SecondMethodError)
  })

  test('a prepared step reads as expired 15 s before its challenge does', () => {
    const r = { ch: { expiresAt: new Date(100_000).toISOString() } } as Parameters<typeof readyExpired>[0]
    expect(readyExpired(r, 80_000)).toBe(false)
    expect(readyExpired(r, 86_000)).toBe(true)
  })
})

describe('recovery file password strength (#498 audit P2)', () => {
  test('obvious passwords are refused even at 12 characters; long or mixed ones pass', async () => {
    for (const p of ['aaaaaaaaaaaa', 'abcdefghijkl', '123456789012', 'password1234', 'Password1234!', 'sunshinesunshine', 'blue-river-candle-42', 'P@ssw0rdP@ssw0rd!', 'Aa1!Aa1!Aa1!?', 'Sunsh1neSunsh1ne99', 'Aa1!#Aa1!X7Aa1!X7', 'P@ssw0rdP4sswOrd!p455W0rDp4$$w0rD@P@55wOrD', 'İaİbİcİdİeİfİgİhP@ssw0rdX', '123456789012', 'zyxwvutsrqpo', '11223344556677889900', 'opassword-jkletmein-yuiloveyou', 'password!@#$%^&*(']) expect(passwordStrength(p).ok).toBe(false)
    for (const p of [PASSWORD, 'tR7#qL9!mZ2@', 'correct horse battery staple', '😀🚀🐘📚🔥💎🕹🔑🙈🐙💡🚲']) expect(passwordStrength(p).ok).toBe(true)
    // Each emoji is one character: more of them, more strength (never collapsed to one token).
    expect(passwordStrength('😀🚀🐘📚🔥💎🕹🔑🙈🐙💡🚲🌵').bits).toBeGreaterThan(passwordStrength('😀🚀🐘📚🔥💎🕹🔑🙈🐙💡🚲').bits)
    await expect(createRecoveryFile('Password1234!', { n: 2 ** 10 })).rejects.toMatchObject({ code: 'weak-password' })
  })
})

describe('password strength, round 5 cases', () => {
  test('a flag or an emoji with modifiers is one character: six flags are too short', () => {
    expect(passwordStrength('🇦🇩🇦🇪🇦🇫🇦🇬🇦🇮🇦🇱').label).toBe('Too short')
  })
  test('flags or emoji typed in code-point order are a run; picked ones are not', () => {
    expect(passwordStrength('🇦🇩🇦🇪🇦🇫🇦🇬🇦🇮🇦🇱🇦🇲🇦🇴🇦🇶🇦🇷🇦🇸🇦🇹').ok).toBe(false)
    expect(passwordStrength('😀😁😂🤣😃😄😅😆😉😊😋😎').ok).toBe(false)
    expect(passwordStrength('🇯🇵🇧🇷🇰🇪🇳🇴🇦🇺🇨🇦🇲🇽🇮🇳🇫🇷🇿🇦🇰🇷🇪🇸').ok).toBe(true)
  })
  test('digits counted in pairs across separators are one run', () => {
    expect(passwordStrength('0011-2233-4455-6677-8899').ok).toBe(false)
  })
  test('the number row walked with Shift on and off is a run', () => {
    expect(passwordStrength('1@3$5^7*9)!2#4%6&8(0').ok).toBe(false)
  })
})

describe('the first screen (A1)', () => {
  const html = () =>
    render(
      <ApiContext.Provider value={fixtureClient}>
        <QueryClientProvider client={new QueryClient()}>
          <SecondWayIn credentialId="cred" onCreated={() => undefined} />
        </QueryClientProvider>
      </ApiContext.Provider>,
    )

  test('the recovery file first, recommended and chosen; the own wallet second; no deposit address before this step', () => {
    const { html: h, text } = html()
    expect(text).toContain(secondWayCopy.title)
    expect(text.indexOf(secondWayCopy.file)).toBeLessThan(text.indexOf(secondWayCopy.wallet))
    expect(text).toContain(secondWayCopy.recommended)
    expect(h).toMatch(/<input[^>]*checked=""[^>]*value="file"/)
    expect(text).toContain(secondWayCopy.depositAfter)
    expect(text).not.toMatch(/0x[0-9a-fA-F]{40}/)
  })

  test('the disclaimer and the terms and risks are on the same screen; Continue waits for the acceptance', () => {
    const { html: h, text } = html()
    expect(text).toContain(secondWayCopy.disclaimer)
    expect(h).toContain(`href="${TERMS_URL}"`)
    expect(h).toContain(`href="${RISKS_URL}"`)
    expect(h).toMatch(/data-testid="second-way-continue"[^>]*disabled=""|disabled=""[^>]*data-testid="second-way-continue"/)
  })
})
