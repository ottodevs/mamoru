import { RISKS_URL, TERMS_URL, type OwnerResponse } from '@mamoru/domain'
import { useRef, useState, type ReactNode } from 'react'
import { useApi } from '../api/client.ts'
import { approvalGone, errorText } from '../lib/owner-flow.ts'
import { createRecoveryFile, MIN_PASSWORD_LENGTH, passwordStrength, RecoveryFileError, saveRecoveryFile, withDecryptedKey, type RecoveryFile } from '../lib/recovery-file.ts'
import { completeSecondMethod, fileAddress, prepareWithFile, prepareWithWallet, readyExpired, SecondMethodError, type ReadySecondMethod } from '../lib/second-method.ts'
import { connectWithWalletConnect, useInjectedWallets, useWalletConnectId, walletChoices, type InjectedWallet } from '../lib/wallets.ts'
import { CARD_LINK } from './onboarding.tsx'

// otto/mamoru#495: "Add a second way in", the step between the passkey and the deposit address (owner's rule, 7 Dec 2026).
// Copy and order from the agreed mock (noema product/mocks/2026-12-04-recovery, screens A1-A4): the recovery file first and
// recommended, the owner's own wallet otherwise. The terms and risks of the landing are accepted on this same screen.
// "Another passkey or a USB key" (A1, middle option) waits for #496: a second passkey kept nowhere Mamoru can ask it to sign.

export const secondWayCopy = {
  steps: ['1 · Passkey ✓', '2 · Second way in', '3 · Deposit'],
  title: 'Add a second way in',
  body: "Your passkey lives on this device. If you lose the device, Mamoru can't let you back in. A second way in keeps the account yours. It takes about a minute.",
  file: 'Recovery file',
  recommended: 'Recommended',
  fileSub: 'A file locked with a password you choose. Keep it off this device: in your email, a cloud drive or on a USB stick.',
  fileNote: "If you use it, it takes 7 days, and your passkey can stop it. So a stolen file can't empty your account.",
  wallet: 'A wallet you already have',
  walletSub: 'MetaMask, Rabby, Ledger and others. You sign once to add it.',
  walletNote: 'Opens your account right away.',
  disclaimer: 'Mamoru never holds your keys and cannot reset your access. If you lose your passkey and your second way in, nobody can open the account for you.',
  acceptLead: 'I have read and accept the ',
  terms: 'Terms',
  and: ' and the ',
  risks: 'Risks',
  continue: 'Continue',
  depositAfter: 'Your deposit address shows after this step.',
  back: 'Back',
  // A2
  fileStep: (n: number, of = 3) => `Recovery file · ${n} of ${of}`,
  pwTitle: 'Choose a password',
  pwBody: 'It locks the file. Mamoru never sees it, so nobody can reset it. Keep it apart from the file: in a password manager or on paper.',
  pwLabel: 'Password',
  pwAgain: 'Same password again',
  show: 'Show',
  hide: 'Hide',
  matches: 'Matches',
  noMatch: 'Does not match',
  createFile: 'Create file',
  creating: 'Creating file',
  pwHint: `At least ${MIN_PASSWORD_LENGTH} characters. The file is made here, in your browser.`,
  strength: (label: string, n: number) => `${label} · ${n} characters`,
  // A3
  saveTitle: 'Save your file',
  saveBody: "Put it somewhere you'll still have if this device is gone.",
  saveLocked: 'Locked with your password',
  download: 'Download',
  sendTo: 'Send to…',
  saveTips: ['Email it to yourself, or put it in iCloud Drive or Google Drive.', 'Or copy it to a USB stick you keep at home.'],
  saveNot: 'Not only on this device: if it goes, the file goes with it.',
  saved: "I've saved it",
  // A4
  checkTitle: 'Open it once',
  checkBody: 'Pick the file you saved and type its password. This shows both work before you ever need them.',
  pick: 'Pick the file',
  change: 'Change',
  opening: 'Opening the file',
  approve: 'Approve with passkey',
  approveBody: 'Last step: your passkey approves this second way in. Then your account and its deposit address are made.',
  approving: 'Waiting for passkey',
  expired: 'That took too long. Do this step again.',
  // An account that exists: approved first, then downloaded, opened again, and only then added (owner's rule, 29 Dec 2026).
  signTitle: 'Approve your file',
  preparing: 'Preparing the approval',
  tapAgain: 'Your approval ran out and is ready again. Approve once more.',
  notYet: 'It is not on your account yet. The next step adds it.',
  checkThenAdd: 'Pick the file you saved and type its password. If your approval ran out, you approve once more.',
  add: 'Add the file',
  adding: 'Adding the file',
  approveAgain: 'This file needs a new approval.',
  ranOutAgain: 'That approval ran out too. Type the password again and add the file.',
  otherFile: 'This is a different recovery file. Pick the one you just saved.',
  restart: 'Start again with a new passkey',
  restarting: 'Starting again',
  // wallet
  walletTitle: 'Add your wallet',
  walletBody: 'Your wallet signs once to show it is yours, then your passkey approves it.',
  useWallet: (name: string) => `Use ${name}`,
  noWallet: 'No browser wallet found. Open this page in a browser with your wallet, or use a recovery file.',
  waitingWallet: 'Waiting for your wallet',
  // otto/mamoru#593: no browser wallet (a phone): pick one over WalletConnect.
  chooseWallet: 'Choose your wallet',
  waitingWalletApp: 'Approve in your wallet app',
}

type Choice = 'file' | 'wallet'
type Step = { at: 'choose' } | { at: 'password' } | { at: 'sign'; file: RecoveryFile } | { at: 'save'; file: RecoveryFile } | { at: 'check'; made: RecoveryFile | null } | { at: 'wallet' }

const muted = 'text-[color-mix(in_srgb,var(--color-ink)_60%,transparent)]'

function Steps() {
  return (
    <ol className="m-0 mb-5 grid list-none grid-cols-3 gap-2 p-0 font-mono text-[0.68rem] tracking-[0.08em] uppercase" aria-label="Steps">
      {secondWayCopy.steps.map((s, i) => (
        <li key={s} className={`border-t-2 pt-2 ${i === 0 ? 'border-emerald text-emerald' : i === 1 ? 'border-ink font-semibold' : `border-[color-mix(in_srgb,var(--color-ink)_20%,transparent)] ${muted}`}`} aria-current={i === 1 ? 'step' : undefined}>
          {s}
        </li>
      ))}
    </ol>
  )
}

function Option({ id, selected, onSelect, title, tag, sub, note }: { id: Choice; selected: boolean; onSelect: () => void; title: string; tag?: string; sub: string; note: string }) {
  return (
    <label className={`grid cursor-pointer grid-cols-[1fr_auto] gap-3 border p-4 ${selected ? 'border-ink' : 'border-[color-mix(in_srgb,var(--color-ink)_18%,transparent)]'}`} data-testid={`way-${id}`}>
      <span>
        <span className="text-[1.15rem]">{title}</span>
        {tag ? <span className="ml-2 border border-emerald px-1.5 py-0.5 align-middle font-mono text-[0.6rem] tracking-[0.08em] text-emerald uppercase">{tag}</span> : null}
        <span className={`mt-1 block text-[0.9rem] leading-snug ${muted}`}>{sub}</span>
        <span className="mt-1 block text-[0.82rem] leading-snug text-emerald">{note}</span>
      </span>
      <input type="radio" name="second-way" value={id} checked={selected} onChange={onSelect} className="mt-1 accent-[var(--color-ink)]" />
    </label>
  )
}

const errOf = (e: unknown) => (e instanceof RecoveryFileError || e instanceof SecondMethodError ? e.message : errorText(e))

/** The second-way-in step. `credentialId`: the passkey just registered (it binds the choice). `onCreated`: the account exists. */
/**
 * otto/mamoru#512 (mock B2: "the recovery file steps are the same as for a new account, A2 to A4"): an existing account
 * runs the same file steps, with its approval before the download. `prepare` readies what the passkey approves for the file just
 * made; `sign` is that approval, run from the owner's tap, and sends nothing; `send` adds the file, once it was picked and
 * opened again. No step header, no terms (accepted when the account was made).
 */
/** `notes`: what else the approval does, said before its button. */
type ReadyExisting = { expiresAt: string; notes?: string[]; sign: () => Promise<SignedExisting> }
type SignedExisting = { expiresAt: string; send: () => Promise<void> }
export type ExistingFileFlow = { prepare: (file: unknown, password: string) => Promise<ReadyExisting>; onBack: () => void; approveBody: string }

export function SecondWayIn({ credentialId, onCreated, onRestart, existing }: { credentialId: string; onCreated: (o: OwnerResponse) => void; /** The passkey that waits is gone from this device: start again with a new one. */ onRestart?: () => void | Promise<void>; existing?: ExistingFileFlow }) {
  const api = useApi()
  // otto/mamoru#593: injected wallets as before; with none (a phone), WalletConnect when the app has a project id.
  const wallets = walletChoices(useInjectedWallets(), useWalletConnectId())
  const [choice, setChoice] = useState<Choice>('file')
  const [accepted, setAccepted] = useState(false)
  const [step, setStep] = useState<Step>(existing ? { at: 'password' } : { at: 'choose' })
  const [readyExisting, setReadyExisting] = useState<ReadyExisting | null>(null)
  const [signed, setSigned] = useState<SignedExisting | null>(null)
  const [pw, setPw] = useState('')
  const [again, setAgain] = useState('')
  const [show, setShow] = useState(false)
  const [busy, setBusy] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [lost, setLost] = useState(false)
  // Each pick gets a number; a read that finishes after a newer pick is dropped (reads can end out of order).
  const pickSeq = useRef(0)
  /** A new approval looks past its time as well: this device's clock is ahead, and says nothing of when one runs out. */
  const retimed = useRef(false)
  const [picked, setPicked] = useState<{ name: string; json: unknown } | null>(null)
  const [checkPw, setCheckPw] = useState('')
  const [ready, setReady] = useState<ReadySecondMethod | null>(null)

  const run = async (what: string, fn: () => Promise<void>) => {
    setBusy(what)
    setError(null)
    try {
      await fn()
    } catch (e) {
      setError(errOf(e))
      // A passkey prompt that fails (cancelled, or the passkey is gone from this device) may need a new passkey.
      if (e instanceof SecondMethodError && (e.code === 'PASSKEY_MISSING' || e.code === 'PASSKEY_CANCELLED')) setLost(true)
    } finally {
      setBusy(null)
    }
  }
  /** What was picked and typed is of the screen it was on: a read that ends later is dropped too. */
  const dropPick = () => {
    pickSeq.current++
    setPicked(null)
    setCheckPw('')
  }
  const strength = passwordStrength(pw)
  const of = existing ? 4 : 3
  const status = (
    <div role="status" aria-live="polite">
      {busy ? <p className="mt-3 mb-0 text-[0.95rem] text-emerald">{busy}…</p> : null}
      {error ? <p className="err mt-3" data-testid="second-way-error">{error}</p> : null}
      {lost && onRestart ? (
        <button
          type="button"
          className={`${CARD_LINK} mt-2`}
          disabled={busy !== null}
          onClick={() => void run(secondWayCopy.restarting, async () => void (await onRestart()))}
          data-testid="second-way-restart"
        >
          {secondWayCopy.restart}
        </button>
      ) : null}
    </div>
  )
  const backTo = (s: Step) => (
    <button type="button" className={CARD_LINK} onClick={() => (setError(null), setReady(null), setReadyExisting(null), dropPick(), existing && s.at === 'choose' ? existing.onBack() : setStep(s))} disabled={busy !== null}>
      {secondWayCopy.back}
    </button>
  )
  const frame = (eyebrow: string | null, title: string, body: string, children: ReactNode) => (
    <div className="enter" data-testid={`second-way-${step.at}`}>
      {existing ? null : <Steps />}
      {eyebrow ? <p className="ob-step uppercase">{eyebrow}</p> : null}
      <h1 className="ob-title">{title}</h1>
      <p className="ob-body">{body}</p>
      {children}
      {status}
    </div>
  )

  const approvalStep = existing && readyExisting ? (
    <div className="mt-5 grid gap-3" data-testid="second-way-approve">
      {readyExisting.notes?.map((n) => (
        <p key={n} className="m-0 text-[0.95rem] leading-snug">
          {n}
        </p>
      ))}
      <div>
        <button
          type="button"
          className="ob-btn solid"
          disabled={busy !== null}
          data-testid="second-way-approve-button"
          onClick={() => {
            const file = step.at === 'sign' ? step.file : null
            if (!retimed.current && Date.parse(readyExisting.expiresAt) - 15_000 <= Date.now()) {
              // Before the download the password is still here: the same file, prepared again for the next tap.
              if (file)
                return void run(secondWayCopy.preparing, async () => {
                  const next = await existing.prepare(file.keystore, pw)
                  retimed.current = Date.parse(next.expiresAt) - 15_000 <= Date.now()
                  setReadyExisting(next)
                  setError(secondWayCopy.tapAgain)
                })
              setReadyExisting(null)
              setError(secondWayCopy.expired)
              return
            }
            // No await before the prompt: it starts from this tap.
            void run(secondWayCopy.approving, async () => {
              const s = await readyExisting.sign()
              setReadyExisting(null)
              if (!file) {
                try {
                  return await s.send()
                } catch (e) {
                  throw approvalGone(e) ? new Error(secondWayCopy.ranOutAgain) : e
                }
              }
              setSigned(s)
              setPw('')
              setStep({ at: 'save', file })
            })
          }}
        >
          {secondWayCopy.approve}
        </button>
      </div>
    </div>
  ) : null
  // The method is proven: the passkey's tap binds it and creates the account.
  const approve = existing ? approvalStep : ready ? (
    <div className="mt-5 grid gap-3" data-testid="second-way-approve">
      <p className="m-0 text-[0.95rem] leading-snug">{secondWayCopy.approveBody}</p>
      <div>
        <button
          type="button"
          className="ob-btn solid"
          disabled={busy !== null}
          data-testid="second-way-approve-button"
          onClick={() => {
            if (readyExpired(ready)) {
              setReady(null)
              setError(secondWayCopy.expired)
              return
            }
            // No await before the prompt: it starts from this tap.
            void run(secondWayCopy.approving, async () => onCreated(await completeSecondMethod(api, credentialId, ready)))
          }}
        >
          {secondWayCopy.approve}
        </button>
      </div>
    </div>
  ) : null

  if (step.at === 'choose') {
    return frame(
      null,
      secondWayCopy.title,
      secondWayCopy.body,
      <>
        <fieldset className="m-0 mt-5 grid gap-3 border-0 p-0">
          <legend className="sr-only">{secondWayCopy.title}</legend>
          <Option id="file" selected={choice === 'file'} onSelect={() => setChoice('file')} title={secondWayCopy.file} tag={secondWayCopy.recommended} sub={secondWayCopy.fileSub} note={secondWayCopy.fileNote} />
          <Option id="wallet" selected={choice === 'wallet'} onSelect={() => setChoice('wallet')} title={secondWayCopy.wallet} sub={secondWayCopy.walletSub} note={secondWayCopy.walletNote} />
        </fieldset>
        <p className={`mt-5 mb-0 text-[0.9rem] leading-snug ${muted}`} data-testid="second-way-disclaimer">
          {secondWayCopy.disclaimer}
        </p>
        <label className="mt-3 flex items-start gap-2 text-[0.95rem] leading-snug" data-testid="second-way-terms">
          <input type="checkbox" checked={accepted} onChange={(e) => setAccepted(e.target.checked)} className="mt-1 accent-[var(--color-ink)]" />
          <span>
            {secondWayCopy.acceptLead}
            <a href={TERMS_URL} target="_blank" rel="noopener noreferrer" className="underline underline-offset-4">
              {secondWayCopy.terms}
            </a>
            {secondWayCopy.and}
            <a href={RISKS_URL} target="_blank" rel="noopener noreferrer" className="underline underline-offset-4">
              {secondWayCopy.risks}
            </a>
            .
          </span>
        </label>
        <div className="mt-5">
          <button type="button" className="ob-btn solid" disabled={!accepted} onClick={() => setStep(choice === 'file' ? { at: 'password' } : { at: 'wallet' })} data-testid="second-way-continue">
            {secondWayCopy.continue}
          </button>
        </div>
        <p className={`mt-4 mb-0 border-t border-dashed border-[color-mix(in_srgb,var(--color-ink)_25%,transparent)] pt-3 text-[0.85rem] ${muted}`}>{secondWayCopy.depositAfter}</p>
      </>,
    )
  }

  if (step.at === 'password') {
    const ready = strength.ok && again === pw
    return frame(
      secondWayCopy.fileStep(1, of),
      secondWayCopy.pwTitle,
      secondWayCopy.pwBody,
      <form
        className="mt-5 grid gap-4"
        onSubmit={(e) => {
          e.preventDefault()
          if (ready) void run(secondWayCopy.creating, async () => {
            const file = await createRecoveryFile(pw)
            const next = existing ? await existing.prepare(file.keystore, pw) : null
            setAgain('')
            setReadyExisting(next)
            if (!next) setPw('')
            setStep({ at: next ? 'sign' : 'save', file })
          })
        }}
      >
        <label className="grid gap-1">
          <span className="font-mono text-[0.7rem] tracking-[0.08em] uppercase">{secondWayCopy.pwLabel}</span>
          <span className="flex gap-2">
            <input className="field" type={show ? 'text' : 'password'} autoComplete="new-password" value={pw} onChange={(e) => setPw(e.target.value)} disabled={busy !== null} data-testid="file-password" />
            <button type="button" className="chipbtn" onClick={() => setShow(!show)}>
              {show ? secondWayCopy.hide : secondWayCopy.show}
            </button>
          </span>
          {pw ? (
            <span className={`text-[0.82rem] ${strength.ok ? 'text-emerald' : muted}`} data-testid="file-strength">
              {secondWayCopy.strength(strength.label, pw.length)}
            </span>
          ) : null}
        </label>
        <label className="grid gap-1">
          <span className="font-mono text-[0.7rem] tracking-[0.08em] uppercase">{secondWayCopy.pwAgain}</span>
          <input className="field" type={show ? 'text' : 'password'} autoComplete="new-password" value={again} onChange={(e) => setAgain(e.target.value)} disabled={busy !== null} data-testid="file-password-again" />
          {again ? <span className={`text-[0.82rem] ${again === pw ? 'text-emerald' : muted}`}>{again === pw ? secondWayCopy.matches : secondWayCopy.noMatch}</span> : null}
        </label>
        <div className="flex items-center gap-4">
          <button type="submit" className="ob-btn solid" disabled={!ready || busy !== null} data-testid="file-create">
            {secondWayCopy.createFile}
          </button>
          {backTo({ at: 'choose' })}
        </div>
        <p className={`m-0 text-[0.85rem] ${muted}`}>{secondWayCopy.pwHint}</p>
      </form>,
    )
  }

  if (step.at === 'sign') {
    return frame(
      secondWayCopy.fileStep(2, of),
      secondWayCopy.signTitle,
      existing?.approveBody ?? '',
      <>
        {approvalStep}
        <div className="mt-5">{backTo({ at: 'password' })}</div>
      </>,
    )
  }

  if (step.at === 'save') {
    const share = typeof navigator !== 'undefined' && typeof navigator.share === 'function'
    return frame(
      secondWayCopy.fileStep(of - 1, of),
      secondWayCopy.saveTitle,
      secondWayCopy.saveBody,
      <>
        <p className="mt-5 mb-0 border border-[color-mix(in_srgb,var(--color-ink)_18%,transparent)] p-3 font-mono text-[0.85rem] [overflow-wrap:anywhere]" data-testid="file-name">
          {step.file.filename}
          <span className={`block text-[0.75rem] ${muted}`}>{secondWayCopy.saveLocked}</span>
        </p>
        <div className="mt-4 flex flex-wrap gap-3">
          <button type="button" className="ob-btn solid" onClick={() => void run(secondWayCopy.download, async () => void (await saveRecoveryFile(step.file)))} data-testid="file-download">
            {secondWayCopy.download}
          </button>
          {share ? (
            <button type="button" className="ob-btn ghost" onClick={() => void run(secondWayCopy.sendTo, async () => void (await saveRecoveryFile(step.file)))}>
              {secondWayCopy.sendTo}
            </button>
          ) : null}
        </div>
        <ul className="mt-4 mb-0 grid list-none gap-2 p-0 text-[0.9rem]">
          {secondWayCopy.saveTips.map((t) => (
            <li key={t} className="grid grid-cols-[1.4rem_1fr]">
              <span className="text-emerald" aria-hidden="true">
                ✓
              </span>
              {t}
            </li>
          ))}
          <li className="grid grid-cols-[1.4rem_1fr]">
            <span className="text-[var(--color-red,#9b2c2c)]" aria-hidden="true">
              ×
            </span>
            {secondWayCopy.saveNot}
          </li>
        </ul>
        {existing ? (
          <p className="mt-4 mb-0 text-[0.95rem] leading-snug" data-testid="file-not-yet">
            {secondWayCopy.notYet}
          </p>
        ) : null}
        <div className="mt-5">
          <button type="button" className="ob-btn ghost" onClick={() => (dropPick(), setStep({ at: 'check', made: step.file }))} data-testid="file-saved">
            {secondWayCopy.saved}
          </button>
        </div>
      </>,
    )
  }

  if (step.at === 'check') {
    return frame(
      secondWayCopy.fileStep(of, of),
      secondWayCopy.checkTitle,
      existing ? secondWayCopy.checkThenAdd : secondWayCopy.checkBody,
      <form
        className="mt-5 grid gap-4"
        onSubmit={(e) => {
          e.preventDefault()
          if (!picked || !checkPw) return
          void run(existing ? secondWayCopy.adding : secondWayCopy.opening, async () => {
            // Opened from the file picked again, never the copy made a moment ago (#498 audit P2): it is the one made (its address, at
            // the pick), and withDecryptedKey refuses a key that is not the address its file names.
            const seq = pickSeq.current
            try {
              if (existing) {
                await withDecryptedKey(picked.json, checkPw, () => undefined)
                if (seq !== pickSeq.current) return
                // Opened: what is left to do needs it only from this run.
                setCheckPw('')
                if (signed && Date.parse(signed.expiresAt) > Date.now()) {
                  try {
                    return await signed.send()
                  } catch (e) {
                    // One send per approval, whatever it answered.
                    setSigned(null)
                    if (!approvalGone(e)) throw e
                  }
                }
                const again = await existing.prepare(picked.json, checkPw)
                if (seq !== pickSeq.current) return
                setReadyExisting(again)
                setError(secondWayCopy.approveAgain)
              } else {
                const r = await prepareWithFile(api, picked.json, checkPw)
                if (seq !== pickSeq.current) return
                setReady(r)
                setCheckPw('')
              }
            } catch (e) {
              // An error for a file no longer on screen is not shown.
              if (seq !== pickSeq.current) return
              throw e
            }
          })
        }}
      >
        <label className="grid gap-1 border border-[color-mix(in_srgb,var(--color-ink)_30%,transparent)] p-3">
          <span className="font-mono text-[0.85rem] [overflow-wrap:anywhere]">{picked ? `✓ ${picked.name}` : secondWayCopy.pick}</span>
          <input
            type="file"
            accept="application/json,.json"
            className="text-[0.85rem]"
            data-testid="file-pick"
            disabled={busy !== null}
            onChange={async (e) => {
              const f = e.target.files?.[0]
              const seq = ++pickSeq.current
              setError(null)
              // A new pick drops what the previous file proved: the passkey binds only the file on screen. A password already typed stays.
              setReady(null)
              setReadyExisting(null)
              setPicked(null)
              if (!f) return
              try {
                const text = await f.text()
                if (seq !== pickSeq.current) return
                const json = JSON.parse(text) as unknown
                // The file made at step 1 is the one to keep: another file is refused here, before anything is signed.
                if (step.made && fileAddress(json).toLowerCase() !== step.made.address.toLowerCase()) {
                  setPicked(null)
                  setError(secondWayCopy.otherFile)
                  return
                }
                setPicked({ name: f.name, json })
              } catch {
                if (seq !== pickSeq.current) return
                setPicked(null)
                setError('This is not a recovery file. Pick the file Mamoru made.')
              }
            }}
          />
        </label>
        <label className="grid gap-1">
          <span className="font-mono text-[0.7rem] tracking-[0.08em] uppercase">{secondWayCopy.pwLabel}</span>
          <input className="field" type="password" autoComplete="current-password" value={checkPw} onChange={(e) => setCheckPw(e.target.value)} disabled={busy !== null} data-testid="file-check-password" />
        </label>
        <div className="flex items-center gap-4">
          <button type="submit" className="ob-btn solid" disabled={!picked || !checkPw || busy !== null || ready !== null || readyExisting !== null} data-testid="file-check">
            {existing ? secondWayCopy.add : secondWayCopy.continue}
          </button>
          {step.made ? backTo({ at: 'save', file: step.made }) : backTo({ at: 'choose' })}
        </div>
        {approve}
      </form>,
    )
  }

  // wallet
  const use = (w: InjectedWallet) => void run(secondWayCopy.waitingWallet, async () => setReady(await prepareWithWallet(api, w.provider)))
  const pickWalletConnect = (projectId: string) => void run(secondWayCopy.waitingWalletApp, async () => setReady(await prepareWithWallet(api, await connectWithWalletConnect(projectId))))
  return frame(
    null,
    secondWayCopy.walletTitle,
    secondWayCopy.walletBody,
    <>
      <div className="mt-5 flex flex-wrap gap-3">
        {wallets.length === 0 ? (
          <p className={`m-0 text-[0.95rem] ${muted}`} data-testid="wallet-none">
            {secondWayCopy.noWallet}
          </p>
        ) : (
          wallets.map((c) =>
            c.kind === 'walletconnect' ? (
              <button key="walletconnect" type="button" className="ob-btn solid" disabled={busy !== null || ready !== null} onClick={() => pickWalletConnect(c.projectId)} data-testid="wallet-use">
                {secondWayCopy.chooseWallet}
              </button>
            ) : (
              <button key={c.wallet.id} type="button" className="ob-btn solid" disabled={busy !== null || ready !== null} onClick={() => use(c.wallet)} data-testid="wallet-use">
                {secondWayCopy.useWallet(c.wallet.name)}
              </button>
            ),
          )
        )}
      </div>
      {approve}
      <div className="mt-5">{backTo({ at: 'choose' })}</div>
    </>,
  )
}
