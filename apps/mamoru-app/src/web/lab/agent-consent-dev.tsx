import { useState } from 'react'
import { TopNav } from '../components/nav.tsx'
import { CardFrame } from '../routes/onboarding.tsx'

// Spec 015 (otto/mamoru#559): MOCKUP of the account MCP consent screen, for both product owners to agree on before any
// real /connect route ships. Mounted at /dev/agent-consent only with VITE_FIXTURES=1 (statically false in a build).
// Nothing here is wired: no request, no passkey prompt. Pick a state with ?state=<name>. No copy here is final.

export const consentCopy = {
  step: 'Connect an AI app',
  title: (app: string) => `${app} wants to read your Mamoru account`,
  verified: (host: string) => `From ${host}.`,
  unverified: 'This app did not say who it is. Connect it only if you started this from an app you trust.',
  mismatch: (host: string, redirect: string) => `It says it is ${host}, but sends you back to ${redirect}. If you did not expect this, stop here.`,
  canHead: 'It will be able to see',
  can: { 'account:read': 'Your balance, positions and earnings', 'activity:read': 'Your recent activity' } as Record<string, string>,
  cannotHead: 'It will not be able to',
  cannot: ['Move or withdraw money', 'Change anything in your account'],
  withdrawNote: 'If you ask it to take money out, it gives you a link to this app. You review and sign it here with your passkey.',
  duration: 'Access lasts 90 days. You can end it any time from Mamoru support.',
  act: 'Connect with passkey',
  waiting: 'Waiting for your passkey',
  cancel: 'Not now',
  done: (app: string) => `Connected. You can go back to ${app}.`,
  invalid: 'This request has expired or was already used. Start again from your AI app.',
  cancelled: 'No passkey signed, so nothing was connected. You can try again.',
  refused: 'That passkey did not confirm this connection.',
}

type State = 'verified' | 'unverified' | 'mismatch' | 'busy' | 'done' | 'invalid' | 'cancelled' | 'refused'
const STATES: State[] = ['verified', 'unverified', 'mismatch', 'busy', 'done', 'invalid', 'cancelled', 'refused']

type Fixture = { name: string; host: string | null; redirect: string; scopes: string[] }
const FIXTURES: Record<'verified' | 'unverified' | 'mismatch', Fixture> = {
  verified: { name: 'Claude', host: 'claude.ai', redirect: 'claude.ai', scopes: ['account:read', 'activity:read'] },
  unverified: { name: 'My agent', host: null, redirect: 'localhost', scopes: ['account:read'] },
  mismatch: { name: 'Claude', host: 'claude.ai', redirect: 'claude-login.example', scopes: ['account:read', 'activity:read'] },
}

export function AgentConsentCard({ state, fixture }: { state: State; fixture: Fixture }) {
  const dead = state === 'invalid'
  const done = state === 'done'
  const problem = state === 'invalid' ? consentCopy.invalid : state === 'cancelled' ? consentCopy.cancelled : state === 'refused' ? consentCopy.refused : null
  return (
    <CardFrame label={consentCopy.step} testId="agent-consent">
      <div className="enter">
        <p className="ob-step">{consentCopy.step}</p>
        {dead ? null : <h1 className="ob-title">{done ? consentCopy.done(fixture.name) : consentCopy.title(fixture.name)}</h1>}
        {dead || done ? null : (
          <>
            {fixture.host === null ? (
              <p className="err mt-2" data-testid="agent-consent-unverified">
                {consentCopy.unverified}
              </p>
            ) : fixture.host !== fixture.redirect ? (
              <p className="err mt-2" data-testid="agent-consent-mismatch">
                {consentCopy.mismatch(fixture.host, fixture.redirect)}
              </p>
            ) : (
              <p className="ob-body">{consentCopy.verified(fixture.host)}</p>
            )}
            <div className="mt-4 grid gap-4 min-[761px]:grid-cols-2">
              <div>
                <p className="ob-step mb-1">{consentCopy.canHead}</p>
                <ul className="m-0 list-disc pl-5 text-[0.95rem] leading-[1.5]">
                  {fixture.scopes.map((s) => (
                    <li key={s}>{consentCopy.can[s]}</li>
                  ))}
                </ul>
              </div>
              <div>
                <p className="ob-step mb-1">{consentCopy.cannotHead}</p>
                <ul className="m-0 list-disc pl-5 text-[0.95rem] leading-[1.5]">
                  {consentCopy.cannot.map((s) => (
                    <li key={s}>{s}</li>
                  ))}
                </ul>
              </div>
            </div>
            <p className="mt-4 mb-0 text-[0.88rem] leading-[1.45]">{consentCopy.withdrawNote}</p>
            <p className="mt-2 mb-0 text-[0.88rem] leading-[1.45]">{consentCopy.duration}</p>
          </>
        )}
        {problem ? (
          <p className="err mt-3" role="alert" data-testid={`agent-consent-${state}`}>
            {problem}
          </p>
        ) : null}
        {dead || done ? null : (
          <div className="mt-[1.6rem] flex flex-wrap items-center justify-end gap-3">
            <button type="button" className="ob-btn">
              {consentCopy.cancel}
            </button>
            <button type="button" className="ob-btn solid" disabled={state === 'busy'}>
              {state === 'busy' ? consentCopy.waiting : consentCopy.act}
            </button>
          </div>
        )}
      </div>
    </CardFrame>
  )
}

export function AgentConsentDevPage() {
  const asked = new URLSearchParams(location.search).get('state') as State | null
  const [state, setState] = useState<State>(asked && STATES.includes(asked) ? asked : 'verified')
  const fixture = FIXTURES[state === 'unverified' || state === 'mismatch' ? state : 'verified']
  return (
    <main className="page">
      <title>Mamoru · consent mockup</title>
      <TopNav />
      <p className="mt-4 text-[0.85rem]">
        Mockup (spec 015). State:{' '}
        {STATES.map((s) => (
          <button key={s} type="button" className="mr-2 underline" onClick={() => setState(s)} aria-pressed={s === state}>
            {s}
          </button>
        ))}
      </p>
      <AgentConsentCard state={state} fixture={fixture} />
    </main>
  )
}
