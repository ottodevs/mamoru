import { afterEach, describe, expect, test } from 'bun:test'
import type { SignInChallenge } from '@mamoru/domain'
import type { ApiClient } from '../../src/web/api/client.ts'
import { PasskeyProblemDialog, passkeyProblemCopy } from '../../src/web/components/passkey-problem.tsx'
import { PasskeyError } from '../../src/web/lib/passkey.ts'
import { renderToStaticMarkup } from 'react-dom/server'
import { endsScreen } from '../../src/web/lib/passkey-problem.ts'
import { errorText } from '../../src/web/lib/owner-flow.ts'
import { signInProblem } from '../../src/web/lib/signin.ts'
import { clearPasskeyProblem, currentPasskeyProblem, passkeyProblemOf, promptProblemOf, usePasskeyReporter, reportPasskeyProblem, type PasskeyNotice, type PasskeyStep } from '../../src/web/lib/passkey-problem.ts'
import { signInWithPasskey } from '../../src/web/lib/signin.ts'
import { inPrompt, signOwnerTx } from '../../src/web/lib/passkey-sign.ts'
import { render } from './render.ts'

// otto/mamoru#587: a closed or failed passkey prompt (create account, sign in, sign) opens one dialog with the next step.
// The browser steps (retry, close, the screen after) run in passkey-problem.pw.ts against the fixtures.

const closed = () => new DOMException('The operation either timed out or was not allowed.', 'NotAllowedError')
const failed = () => new DOMException('InvalidStateError: credential already registered (code 11)', 'InvalidStateError')

// The dialog is a native <dialog>: server markup paints only an open one's body, so the copy is read from the open state.
const dialog = (step: PasskeyStep, e: unknown, withRetry = true) => render(<PasskeyProblemDialog problem={passkeyProblemOf(e)} step={step} onClose={() => {}} {...(withRetry ? { onRetry: () => {} } : {})} />)

describe('what stops a ceremony', () => {
  test('a closed prompt is "cancelled"; a failed one, this app\'s own error and the browser\'s refusals are "failed"; anything else is not a passkey problem', () => {
    expect(passkeyProblemOf(closed())).toEqual({ kind: 'cancelled' })
    expect(passkeyProblemOf(new DOMException('x', 'AbortError'))).toEqual({ kind: 'cancelled' })
    expect(passkeyProblemOf(failed())).toMatchObject({ kind: 'failed' })
    expect(passkeyProblemOf(new PasskeyError('This browser does not support passkeys.'))).toEqual({ kind: 'failed', message: 'This browser does not support passkeys.', plain: true, final: true })
    expect(passkeyProblemOf(new Error('Mamoru did not answer.'))).toBeNull()
  })
})

describe('the dialog, per ceremony', () => {
  const steps: Exclude<PasskeyStep, 'security'>[] = ['create', 'signin', 'sign']
  for (const step of steps) {
    test(`${step}: closed says what did not happen, calmly, with Try again and Close`, () => {
      const { html, text } = dialog(step, closed())
      expect(text).toContain(passkeyProblemCopy.cancelledTitle)
      expect(text).toContain(passkeyProblemCopy.steps[step].cancelled)
      expect(html).toContain('data-testid="passkey-problem-retry"')
      expect(html).toContain('data-testid="passkey-problem-close"')
      expect(html).toContain(`data-step="${step}"`)
      // Not an error, and nothing said to have been sent.
      expect(text).not.toMatch(/error|failed|sent|cancelled/i)
    })
    test(`${step}: failed says so in the app's words, never the browser's text or a code`, () => {
      const { html, text } = dialog(step, failed())
      expect(text).toContain(passkeyProblemCopy.failedTitle)
      expect(text).toContain(passkeyProblemCopy.steps[step].failed)
      expect(text).not.toMatch(/InvalidStateError|credential already|code 11/)
      expect(html).toContain('data-testid="passkey-problem-retry"')
    })
  }
  test("this app's own words for an unsupported browser reach the screen", () => {
    expect(dialog('signin', new PasskeyError('This browser does not support passkeys. Open Mamoru in the browser that holds your passkey.')).text).toContain('Open Mamoru in the browser that holds your passkey.')
  })
  test('a browser with no passkeys is not offered Try again', () => {
    expect(dialog('signin', new PasskeyError('This browser does not support passkeys. Open Mamoru in the browser that holds your passkey.')).html).not.toContain('passkey-problem-retry')
    expect(dialog('sign', new DOMException('x', 'NotSupportedError')).html).not.toContain('passkey-problem-retry')
  })
  test('no retry given: only Close', () => {
    expect(dialog('sign', closed(), false).html).not.toContain('passkey-problem-retry')
  })
  test('the Security panel keeps its own words', () => {
    expect(dialog('security', closed()).text).toContain(passkeyProblemCopy.cancelled)
  })
})

describe('the ceremonies report through one place', () => {
  afterEach(() => clearPasskeyProblem())
  const stubBrowser = async (get: () => Promise<unknown>, run: () => Promise<void>) => {
    const g = globalThis as Record<string, unknown>
    const before = { pkc: g.PublicKeyCredential, location: g.location, credentials: Object.getOwnPropertyDescriptor(navigator, 'credentials') }
    g.PublicKeyCredential = class {}
    g.location = { hostname: 'app.mamoru.lol' }
    Object.defineProperty(navigator, 'credentials', { configurable: true, value: { get } })
    try {
      await run()
    } finally {
      g.PublicKeyCredential = before.pkc
      g.location = before.location
      if (before.credentials) Object.defineProperty(navigator, 'credentials', before.credentials)
      else delete (navigator as unknown as Record<string, unknown>).credentials
    }
  }
  const challenge: SignInChallenge = { challenge: 'AAAA', token: 'tok', rpId: 'app.mamoru.lol', expiresAt: '2026-10-01T10:05:00Z' }

  test('sign in: a closed prompt and a failed one reject with what the dialog classifies; nothing reaches the API', async () => {
    let asked = 0
    let sent = 0
    const api = { signIn: async () => (sent++, null) } as unknown as ApiClient
    for (const make of [closed, failed]) {
      await stubBrowser(
        async () => {
          asked++
          throw make()
        },
        async () => {
          const e = await signInWithPasskey(api, challenge).catch((x: unknown) => x)
          expect(passkeyProblemOf(e)?.kind).toBe(make === closed ? 'cancelled' : 'failed')
        },
      )
    }
    expect(asked).toBe(2)
    expect(sent).toBe(0)
  })

  test('sign: a closed prompt and a failed one reject from the signature ceremony with the same classes', async () => {
    const tx = { prepareId: 'p', safeTxHash: `0x${'11'.repeat(32)}`, expiresAt: '2099-01-01T00:00:00Z', summary: [] } as never
    for (const make of [closed, failed]) {
      await stubBrowser(
        async () => {
          throw make()
        },
        async () => {
          const e = await signOwnerTx(tx, []).catch((x: unknown) => x)
          expect(passkeyProblemOf(e)?.kind).toBe(make === closed ? 'cancelled' : 'failed')
        },
      )
    }
  })

  test('a report opens the dialog once; its retry is the step again; a late close of an older report leaves a newer one', () => {
    const seen: (PasskeyNotice | null)[] = []
    let retries = 0
    reportPasskeyProblem({ problem: { kind: 'cancelled' }, step: 'sign', retry: () => retries++ })
    const first = currentPasskeyProblem()
    first?.retry?.()
    expect(retries).toBe(1)
    reportPasskeyProblem({ problem: { kind: 'failed', message: 'x' }, step: 'sign', retry: () => retries++ })
    clearPasskeyProblem(first) // the first dialog's own late close event
    seen.push(currentPasskeyProblem())
    expect(seen[0]?.problem.kind).toBe('failed')
    clearPasskeyProblem(seen[0])
    expect(currentPasskeyProblem()).toBeNull()
  })
})

// Review round 1 of #636.
describe('only the passkey prompt opens the dialog', () => {
  afterEach(() => clearPasskeyProblem())
  test('an AbortError from anywhere else (an aborted fetch after the signature) is not "you closed the prompt"', () => {
    const aborted = new DOMException('The user aborted a request.', 'AbortError')
    expect(promptProblemOf(aborted)).toBeNull()
    expect(promptProblemOf(closed())).toBeNull()
    return inPrompt(async () => {
      throw closed()
    }).catch((e: unknown) => expect(promptProblemOf(e)).toEqual({ kind: 'cancelled' }))
  })

  test('sign in: the prompt answered, then the API call aborted: not a passkey problem, so no dialog and no retry', async () => {
    const g = globalThis as Record<string, unknown>
    const before = { pkc: g.PublicKeyCredential, location: g.location, credentials: Object.getOwnPropertyDescriptor(navigator, 'credentials') }
    const bytes = (...b: number[]) => new Uint8Array(b).buffer
    g.PublicKeyCredential = class {}
    g.location = { hostname: 'app.mamoru.lol' }
    Object.defineProperty(navigator, 'credentials', { configurable: true, value: { get: async () => ({ rawId: bytes(1), response: { authenticatorData: bytes(1), clientDataJSON: bytes(2), signature: bytes(3) } }) } })
    try {
      const api = { signIn: async () => { throw new DOMException('The user aborted a request.', 'AbortError') } } as unknown as ApiClient
      const e = await signInWithPasskey(api, { challenge: 'AAAA', token: 't', rpId: 'app.mamoru.lol', expiresAt: '2026-10-01T10:05:00Z' }).catch((x: unknown) => x)
      expect(e).toBeInstanceOf(DOMException)
      expect(promptProblemOf(e)).toBeNull()
    } finally {
      g.PublicKeyCredential = before.pkc
      g.location = before.location
      if (before.credentials) Object.defineProperty(navigator, 'credentials', before.credentials)
      else delete (navigator as unknown as Record<string, unknown>).credentials
    }
  })

  test("a Try again runs only while its screen's guard holds; otherwise the dialog just goes", () => {
    let report!: ReturnType<typeof usePasskeyReporter>['report']
    const Probe = () => {
      report = usePasskeyReporter().report
      return null
    }
    renderToStaticMarkup(<Probe />)
    let ran = 0
    let same = true
    report({ problem: { kind: 'cancelled' }, step: 'sign', retry: () => ran++ }, () => same)
    currentPasskeyProblem()?.retry?.()
    expect(ran).toBe(1)
    same = false // another account, or a plan that moved on
    report({ problem: { kind: 'cancelled' }, step: 'sign', retry: () => ran++ }, () => same)
    currentPasskeyProblem()?.retry?.()
    expect(ran).toBe(1)
    expect(currentPasskeyProblem()).toBeNull()
  })

  test('the dialog says what is true: the account part, the Ethereum part, a device that has the passkey', () => {
    const lead = 'The Ethereum part was not signed. Base is approved and Mamoru runs there.'
    const { text } = render(<PasskeyProblemDialog problem={{ kind: 'cancelled' }} step="sign" lead={lead} onClose={() => {}} onRetry={() => {}} />)
    expect(text).toContain(lead)
    expect(text).not.toContain('nothing changed')
    const have = render(<PasskeyProblemDialog problem={{ kind: 'failed', message: 'x' }} step="create" alt={{ label: 'Sign in', run: () => {} }} onClose={() => {}} />)
    expect(have.html).toContain('passkey-problem-alt')
    expect(have.html).not.toContain('passkey-problem-retry')
  })
})

describe('round 2 of #636', () => {
  const aborted = () => new DOMException('The user aborted a request.', 'AbortError')
  test('"Passkey closed" only for what came out of the prompt: a request aborted after the signature says what it is', async () => {
    expect(errorText(aborted())).not.toContain('Passkey closed')
    expect(signInProblem(aborted()).kind).toBe('failed')
    expect(errorText(closed())).toContain('Passkey closed')
    const fromPrompt = await inPrompt(async () => {
      throw aborted()
    }).catch((e: unknown) => e)
    expect(errorText(fromPrompt)).toContain('Passkey closed')
    expect(signInProblem(fromPrompt).kind).toBe('cancelled')
  })
  test('a session arriving after the second way in keeps the dialog; one key to another, or to none, ends the screen', () => {
    const at = { where: '/', account: null as string | null, lock: false }
    expect(endsScreen(at, { ...at, account: 'acct_a' })).toBe(false)
    expect(endsScreen({ ...at, account: 'acct_a' }, { ...at, account: 'acct_b' })).toBe(true)
    expect(endsScreen({ ...at, account: 'acct_a' }, { ...at, account: null })).toBe(true)
    expect(endsScreen(at, { ...at, where: '/history' })).toBe(true)
    expect(endsScreen(at, { ...at, lock: true })).toBe(true)
  })
})
