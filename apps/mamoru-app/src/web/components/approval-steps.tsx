// otto/mamoru#675: the steps of adding a signer or removing one, all of them from the start: what is done, the one of now with
// its one button and which passkey it asks for (the phone's prompt looks the same for both), and what comes next. The wait for
// the networks is the last line (#676): an approval that was given keeps its tick, and its line is of now again only when its
// network needs another one. The run is lib/signer-run.ts; the Security panel and the signers list draw it with this.
import { useEffect, useRef } from 'react'
import { shortAddress } from '../lib/passkey.ts'
import { BASE, givenFor, isApproved, isBusy, networkList, networkName, type SignerRun } from '../lib/signer-run.ts'
import '../approval-steps.css'

export const stepsCopy = {
  titles: { passkey: 'Add a passkey', wallet: 'Add a wallet', remove: (who: string) => `Remove ${who}` },
  aSigner: 'a signer',
  list: 'Steps',
  create: { passkey: 'Create the new passkey', wallet: 'Connect your wallet' },
  confirm: { passkey: 'Confirm it', wallet: 'Confirm it in your wallet' },
  approve: (network: string) => `Approve on ${network}`,
  networks: (on: string, one: boolean) => `${on} ${one ? 'confirms' : 'confirm'} it`,
  // The line of now: what to do, and with which passkey.
  createHint: { passkey: 'Your device asks where to save it.', wallet: 'Choose the account to add.' },
  confirmHint: { passkey: 'Use your new passkey.', wallet: 'Sign the message. It moves no funds.' },
  approveHint: 'Use the passkey you sign in with.',
  approveOther: 'Use another passkey of your account.',
  // Nobody has to do anything.
  checking: 'Mamoru is checking it.',
  saving: 'Mamoru is saving its details.',
  preparing: 'Getting this approval ready.',
  confirming: (network: string) => `${network} is confirming it. Nothing to approve now.`,
  // The last approval was given and Mamoru has it: the rest needs nobody, with this open or closed.
  confirmingLast: (network: string) => `${network} is confirming it. You can close this.`,
  // Spec 024: every approval was given with the one on Base, and Mamoru sends the others once Base has the change.
  confirmingBase: (rest: string) => `Base first, then ${rest}. Nothing else to approve.`,
  sending: (network: string) => `Mamoru is sending it to ${network}. Nothing to approve now.`,
  // It went out, and nobody said that it arrived.
  arriving: (network: string) => `Mamoru is checking whether it reached ${network}.`,
  buttons: { create: 'Create passkey', connect: 'Connect wallet', confirm: 'Confirm passkey', confirmWallet: 'Confirm in wallet', approve: 'Approve with passkey', again: 'Try again', check: 'Check again', finish: 'Finish', restart: 'Start again' },
  states: { done: 'Done', given: 'Approved', now: 'Now', waiting: 'Waiting', next: 'Next' },
  more: 'Mamoru could not read your other networks yet. Each one it finds is one more approval.',
  ends: { passkey: (on: string) => `Passkey added on ${on}.`, wallet: (on: string) => `Wallet added on ${on}.`, remove: (on: string) => `Signer removed on ${on}.` },
}

/** `given`: approved, and its network does not have it yet. */
export type StepLine = { id: string; text: string; state: 'done' | 'given' | 'now' | 'waiting' | 'next'; hint?: string }

export const runTitle = (run: SignerRun): string => (run.op === 'remove' ? stepsCopy.titles.remove(run.who ? shortAddress(run.who) : stepsCopy.aSigner) : stepsCopy.titles[run.kind])
export const runEnd = (run: SignerRun): string => (run.op === 'remove' ? stepsCopy.ends.remove : stepsCopy.ends[run.kind])(networkList(run.chains))

/** Nobody is needed any more: Mamoru has the last approval, no change waits for this one, and nothing of a new passkey is to be saved. */
const canClose = (run: SignerRun): boolean => !!run.taken && !run.then && !run.second && run.known && !!run.fresh && run.chains.every((c) => c === run.at || run.done.includes(c))

/** What the line of now says. `credential`: the passkey this device signed in with. */
function hintOf(run: SignerRun, credential: string | undefined): string {
  if (run.at === 'create' || run.at === 'confirm') return run.doing === 'ready' ? stepsCopy.checking : (run.at === 'create' ? stepsCopy.createHint : stepsCopy.confirmHint)[run.kind]
  const network = networkName(run.at as number)
  if (run.doing === 'network') {
    const rest = run.chains.filter((c) => c !== run.at && !run.done.includes(c))
    if (!run.unsure && run.known && run.at === BASE && rest.length && rest.every((c) => givenFor(run, c))) return stepsCopy.confirmingBase(networkList(rest))
    return (run.unsure ? stepsCopy.arriving : canClose(run) ? stepsCopy.confirmingLast : givenFor(run, run.at as number) ? stepsCopy.sending : stepsCopy.confirming)(network)
  }
  if (run.doing === 'ready') return run.work.do === 'record' ? stepsCopy.saving : isApproved(run, run.at as number) ? stepsCopy.checking : stepsCopy.preparing
  const p = run.work.do === 'add' || (run.work.do === 'remove' && run.work.ready.kind === 'owner') ? run.work.ready.prepared : run.work.do === 'follow' ? run.work.follow.prepared : run.work.do === 'next' ? run.work.next.prepared : null
  if (!p) return ''
  const can = 'credentialIds' in p ? p.credentialIds : undefined
  return can?.length && (!credential || !can.includes(credential)) ? stepsCopy.approveOther : stepsCopy.approveHint
}

/** Every line of the run and how it stands. */
export function linesOf(run: SignerRun, credential?: string): StepLine[] {
  const all = [...(run.short ? [] : (['create', 'confirm'] as const)), ...run.chains, 'networks' as const]
  // Nothing to approve where the run is: what is left there is its network's.
  const at = run.at === 'end' ? all.length : all.indexOf(typeof run.at === 'number' && isApproved(run, run.at) ? 'networks' : run.at)
  const textOf = (id: (typeof all)[number]) => {
    if (typeof id === 'number') return stepsCopy.approve(networkName(id))
    if (id === 'networks') return stepsCopy.networks(networkList(run.chains), run.chains.length === 1)
    // Which wallet it is, said before anything is approved for it.
    return stepsCopy[id][run.kind] + (id === 'create' && run.kind === 'wallet' && run.who ? ` ${shortAddress(run.who)}` : '')
  }
  // Green once the network said that it has the change, whatever its place in the list.
  const stateOf = (id: (typeof all)[number], i: number): StepLine['state'] => {
    if (i === at) return run.doing === 'ready' || run.doing === 'network' ? 'waiting' : 'now'
    if (typeof id !== 'number') return i < at ? 'done' : 'next'
    return run.at === 'end' || run.done.includes(id) ? 'done' : isApproved(run, id) ? 'given' : 'next'
  }
  return all.map((id, i) => {
    const hint = i === at ? hintOf(run, credential) : ''
    return { id: String(id), text: textOf(id), state: stateOf(id, i), ...(hint ? { hint } : {}) }
  })
}

/** The one button: what it does, in a word or two. */
export function buttonOf(run: SignerRun): string {
  const b = stepsCopy.buttons
  switch (run.work.do) {
    case 'create':
      return b.create
    case 'wallet':
      return run.at === 'create' ? b.connect : b.confirmWallet
    case 'confirm':
      return b.confirm
    case 'add':
    case 'remove':
    case 'next':
    case 'follow':
      return b.approve
    case 'record':
      return b.finish
    case 'seen':
    case 'networks':
      return b.check
    case 'drop':
      return b.restart
    case 'again':
    case 'look':
    case 'prepare-removal':
      return b.again
  }
}

const Mark = ({ state }: { state: StepLine['state'] }) => (
  <svg className="aps-mark" width="20" height="20" viewBox="0 0 20 20" fill="none" stroke="currentColor" aria-hidden="true">
    {state === 'done' || state === 'given' ? (
      <path d="M4.5 10.6l3.6 3.6 7.4-8.6" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" />
    ) : state === 'now' ? (
      <circle cx="10" cy="10" r="5.5" fill="currentColor" stroke="none" />
    ) : state === 'waiting' ? (
      <>
        <circle cx="10" cy="10" r="5.5" strokeWidth="1.6" />
        <path d="M10 4.5a5.5 5.5 0 0 1 0 11Z" fill="currentColor" stroke="none" />
      </>
    ) : (
      <circle cx="10" cy="10" r="5.5" strokeWidth="1.2" />
    )}
  </svg>
)

/** `can` false: this device cannot approve now. `act`: the class of the button where it is shown. `also`: said after the end. */
export function ApprovalSteps({ run, credential, can, act, onPress, also }: { run: SignerRun; credential: string | undefined; can: boolean; act: string; onPress: () => void; also?: string | undefined }) {
  const lines = linesOf(run, credential)
  const ended = run.at === 'end'
  const now = lines.find((l) => l.state === 'now' || l.state === 'waiting')
  // The button stays while the device asks, so nothing moves under the prompt; it goes while there is nothing to do.
  const button = !ended && (run.doing === 'tap' || run.doing === 'prompt')
  const list = useRef<HTMLOListElement>(null)
  const pressed = useRef(false)
  useEffect(() => {
    const el = list.current
    // On a low screen the line of now comes into view by itself.
    el?.querySelector('[aria-current]')?.scrollIntoView({ block: 'nearest' })
    // The button that was pressed is gone: whoever uses the keyboard stays on the list.
    if (pressed.current && document.activeElement === document.body) el?.focus({ preventScroll: true })
  }, [run.at, run.doing, run.error])
  return (
    <div className="aps" data-testid="approval-steps" data-at={run.at} data-doing={ended ? undefined : run.doing}>
      <ol ref={list} tabIndex={-1} aria-label={stepsCopy.list}>
        {lines.map((l) => (
          <li key={l.id} data-state={l.state} data-testid={`approval-step-${l.id}`} {...(l === now ? { 'aria-current': 'step' as const } : {})}>
            <Mark state={l.state} />
            <div>
              <p className="aps-name">
                <span className="sr-only">{stepsCopy.states[l.state]}: </span>
                {l.text}
              </p>
              {l === now && run.error ? (
                <p className="aps-err" role="alert">
                  {run.error}
                </p>
              ) : null}
              {l.hint ? <p className="aps-hint">{l.hint}</p> : null}
              {l === now && button ? (
                <button type="button" className={act} disabled={!can || isBusy(run)} aria-busy={isBusy(run) || undefined} onClick={() => ((pressed.current = true), onPress())} data-testid="approval-press">
                  {buttonOf(run)}
                </button>
              ) : null}
            </div>
          </li>
        ))}
      </ol>
      {run.known || ended || !run.unread ? null : <p className="aps-hint">{stepsCopy.more}</p>}
      {/* One place that speaks, there from the start: each change once (an error speaks by itself), and the end for everybody. */}
      <p className={ended ? 'aps-end' : 'sr-only'} role="status" data-testid="approval-said">
        {ended ? [runEnd(run), also].filter(Boolean).join(' ') : now && !run.error ? `${stepsCopy.states[now.state]}: ${now.text}. ${now.hint ?? ''}` : ''}
      </p>
    </div>
  )
}
