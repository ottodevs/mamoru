// otto/mamoru#497: "Recover your account", from the sign-in card, with no session: which account, the recovery file and its
// password, a new passkey, and the wait, on the same ink sheet as the Security panel (#616). The stroke fills a step at a
// time and then with the days of the wait. A page opened again finds the attempt this device started.
//
// The screens decide nothing about the recovery: lib/recovery-flow.ts maps what the Worker says to a screen, and
// lib/guardian-recovery.ts holds the key, only inside its one call.
import type { Address } from '@mamoru/domain'
import { useEffect, useRef, useState, type FormEvent, type ReactNode } from 'react'
import { shortAddress } from '../lib/passkey.ts'
import type { NewPasskey } from '../lib/guardian-recovery.ts'
import { accountOf, accountOfKit, dayOf, listOf, recoveryCopy as copy, recoveryProblem, savedAttempt, saveAttempt, strokeOf, type LeftOutSafe, type RecoveryClient, type RecoveryProblem, type RecoveryProgress, type RecoveryTarget } from '../lib/recovery-flow.ts'
import { InkHead, type InkStep } from './ink-sheet.tsx'
import { Modal } from './ui.tsx'
import '../recover.css'

type Screen = 'account' | 'file' | 'passkey' | 'wait'
const ORDER: readonly Screen[] = ['account', 'file', 'passkey', 'wait']
const FULL: Record<Exclude<Screen, 'wait'>, [number, number, number, number]> = { account: [0, 0, 0, 0], file: [1, 0, 0, 0], passkey: [1, 1, 0, 0] }
/** How often the waiting screen asks. */
const POLL_MS = 60_000

const whole = { day: 'numeric', month: 'long' } as const
const dayText = (unix: string) => new Date(Number(unix) * 1000).toLocaleDateString('en-GB', whole)
const whenText = (unix: string) => new Date(Number(unix) * 1000).toLocaleString('en-GB', { ...whole, hour: '2-digit', minute: '2-digit' })

type Picked = { name: string; json: unknown }
/** The JSON of a chosen file; a file that is no JSON is `undefined`, never an error of its own. */
async function readJson(f: File): Promise<Picked> {
  try {
    return { name: f.name, json: f.size > 200_000 ? undefined : JSON.parse(await f.text()) }
  } catch {
    return { name: f.name, json: undefined }
  }
}

function FilePick({ id, label, name, none, bad = false, onPick, testid }: { id: string; label: string; name: string | null; none: string; bad?: boolean; onPick: (f: File) => void; testid: string }) {
  return (
    <div className="rc-pick" data-bad={bad || undefined}>
      <p id={`${id}-l`}>
        {label}
        <code>{name ?? none}</code>
      </p>
      <label className="ink-alt ink-sm" htmlFor={id}>
        <span aria-hidden="true">{name ? copy.change : copy.chooseFile}</span>
        <input
          id={id}
          type="file"
          className="sr-only"
          accept="application/json,.json"
          aria-labelledby={`${id}-l`}
          aria-invalid={bad || undefined}
          data-testid={testid}
          onChange={(e) => {
            const f = e.target.files?.[0]
            // The same file chosen again is a new choice.
            e.target.value = ''
            if (f) onPick(f)
          }}
        />
      </label>
    </div>
  )
}

const Alarm = ({ children }: { children: ReactNode }) => (
  <div role="alert">{children ? <p className="rc-alarm" data-testid="recover-error">{children}</p> : null}</div>
)

type Leave = { safes: LeftOutSafe[]; answer: (go: boolean) => void }

export function RecoverAccount({ client, onClose, onSignIn }: { client: RecoveryClient; onClose: () => void; onSignIn: () => void }) {
  const [saved] = useState(savedAttempt)
  const [at, setAt] = useState<Screen>(saved ? 'wait' : 'account')
  const [back, setBack] = useState(false)
  const [address, setAddress] = useState('')
  const [kit, setKit] = useState<string | null>(null)
  const [account, setAccount] = useState<Address | null>(saved?.account ?? null)
  const [file, setFile] = useState<Picked | null>(null)
  const [password, setPassword] = useState('')
  const [show, setShow] = useState(false)
  const [made, setMade] = useState<NewPasskey | null>(null)
  const [busy, setBusy] = useState<'creating' | 'starting' | null>(null)
  const [problem, setProblem] = useState<RecoveryProblem | null>(null)
  const [leave, setLeave] = useState<Leave | null>(null)
  const [attempt, setAttempt] = useState<string | null>(saved?.attempt ?? null)
  const [progress, setProgress] = useState<RecoveryProgress | null>(null)
  const [unread, setUnread] = useState<'unread' | 'gone' | null>(null)
  /** One Safe left behind, recovered alone: the file again, no passkey. */
  const [one, setOne] = useState<RecoveryTarget | null>(null)
  const [now, setNow] = useState(() => Date.now())
  const live = useRef(true)
  const picks = useRef(0)
  const body = useRef<HTMLDivElement>(null)
  useEffect(() => {
    live.current = true
    return () => {
      live.current = false
    }
  }, [])

  const go = (to: Screen, p: RecoveryProblem | null = null) => {
    setBack(ORDER.indexOf(to) < ORDER.indexOf(at))
    setAt(to)
    setProblem(p)
  }
  // The reader's place on a new screen: its first line, not the button that is gone.
  const seen = useRef(at)
  useEffect(() => {
    if (seen.current === at) return
    seen.current = at
    body.current?.scrollTo?.({ top: 0 })
    body.current?.closest('dialog')?.querySelector<HTMLElement>('[data-title]')?.focus({ preventScroll: true })
  }, [at])
  // The question about a network that stays behind takes the place of the button that was pressed.
  useEffect(() => {
    if (leave) body.current?.querySelector<HTMLElement>('h3')?.focus({ preventScroll: true })
  }, [leave])

  useEffect(() => {
    if (at !== 'wait' || !account || !attempt) return
    let on = true
    const ask = async () => {
      try {
        const p = await client.progress(account, attempt)
        if (!on) return
        setNow(Date.now())
        setUnread(p ? null : 'gone')
        if (p) setProgress(p)
        // Over: the sign-in card offers a recovery again, not this one.
        if (p?.state === 'bound') saveAttempt(null)
      } catch {
        if (on) setUnread('unread')
      }
    }
    if (!progress) void ask()
    const t = setInterval(() => void ask(), POLL_MS)
    return () => {
      on = false
      clearInterval(t)
    }
  }, [at, account, attempt, client])

  const pickKit = async (f: File) => {
    const n = ++picks.current
    const p = await readJson(f)
    if (n !== picks.current) return
    const found = accountOfKit(p.json)
    if (!found || found === 'recovery-file') {
      setKit(null)
      return setProblem({ at: 'account', text: found ? copy.kitIsFile : copy.kitWrong })
    }
    setKit(p.name)
    setAddress(found)
    setProblem(null)
  }
  const chooseAccount = (e: FormEvent) => {
    e.preventDefault()
    const a = accountOf(address)
    if (!a) return setProblem({ at: 'account', text: copy.addressWrong })
    // A passkey made for another account carries that account's name.
    if (a !== account) setMade(null)
    setAccount(a)
    go('file')
  }
  const pickFile = async (f: File) => {
    const n = ++picks.current
    const p = await readJson(f)
    if (n !== picks.current) return
    setFile(p)
    setProblem(p.json === undefined ? { at: 'file', text: copy.notAFile } : null)
  }

  const started = (a: Address, s: { attempt: string; progress: RecoveryProgress }) => {
    saveAttempt({ account: a, attempt: s.attempt })
    if (!live.current) return
    setAttempt(s.attempt)
    setProgress(s.progress)
    setUnread(null)
    setNow(Date.now())
    // Done with: the file and its password do not stay in the page.
    setFile(null)
    setPassword('')
    setOne(null)
    go('wait')
  }
  const fail = (e: unknown, has: boolean) => {
    if (!live.current) return
    const p = recoveryProblem(e, has)
    if (p.at === 'file' || p.at === 'password') go('file', p)
    else setProblem(p)
  }
  const useFile = (e: FormEvent) => {
    e.preventDefault()
    if (!file) return setProblem({ at: 'file', text: copy.noFile })
    if (file.json === undefined) return setProblem({ at: 'file', text: copy.notAFile })
    if (!password) return setProblem({ at: 'password', text: copy.noPassword })
    if (one) return void startOne(one)
    go('passkey')
  }
  const startOne = async (target: RecoveryTarget) => {
    if (!account || !file || busy) return
    setBusy('starting')
    setProblem(null)
    try {
      started(account, await client.one({ account, target: { chainId: target.chainId, safe: target.safe }, file: file.json, password }))
    } catch (e) {
      if (!live.current) return
      const p = recoveryProblem(e, false)
      setProblem(p.at === 'passkey' ? { at: 'file', text: p.text } : p)
    } finally {
      if (live.current) setBusy(null)
    }
  }
  const create = async () => {
    if (!account || busy) return
    setBusy('creating')
    setProblem(null)
    try {
      // The prompt starts straight from this tap.
      const p = await client.createPasskey(account)
      if (live.current) setMade(p)
    } catch (e) {
      fail(e, false)
    } finally {
      if (live.current) setBusy(null)
    }
  }
  const start = async () => {
    if (!account || !file || !made || busy) return
    setBusy('starting')
    setProblem(null)
    try {
      started(account, await client.start({ account, file: file.json, password, newPasskey: made, leaveOut: (safes) => new Promise<boolean>((answer) => (live.current ? setLeave({ safes, answer }) : answer(false))) }))
    } catch (e) {
      fail(e, true)
    } finally {
      if (live.current) {
        setBusy(null)
        setLeave(null)
      }
    }
  }
  const again = () => {
    saveAttempt(null)
    setAttempt(null)
    setProgress(null)
    setUnread(null)
    setMade(null)
    setOne(null)
    go('account')
  }
  // Closed in the middle of the question: the answer is no, and nothing is sent.
  const asked = useRef<Leave | null>(null)
  asked.current = leave
  useEffect(() => () => asked.current?.answer(false), [])

  const n = progress ? { done: progress.targets.filter((t) => t.state === 'done').length, of: progress.targets.length + progress.leftOut.length } : null
  const day = progress ? dayOf(progress, now) : null
  const head: [string, string] =
    at === 'account'
      ? [copy.whichAccount, copy.whichAccountWhy]
      : at === 'file'
        ? [one ? one.network : copy.file, copy.fileWhy]
        : at === 'passkey'
          ? [copy.passkey, copy.passkeyWhy]
          : !progress
            ? unread
              ? [unread === 'gone' ? copy.notFound : copy.noAnswer, copy[unread]]
              : [copy.steps.wait, '']
            : progress.state === 'staging' || (progress.state === 'waiting' && !progress.readyAt)
              ? [copy.sending, copy.sendingWhy]
              : progress.state === 'waiting'
                ? [dayText(progress.readyAt!), day && day.day > 1 ? copy.dayWhy(day.day, day.days) : copy.waitWhy]
                : progress.state === 'home_ready'
                  ? [copy.someReady(n!.done, n!.of), copy.readyWhy]
                  : progress.state === 'split'
                    ? [copy.someReady(n!.done, n!.of), copy.splitWhy]
                    : progress.state === 'bound'
                      ? [copy.recovered, copy.recoveredWhy]
                      : progress.state === 'taken'
                        ? [copy.taken, copy.takenWhy]
                        : progress.state === 'dropped'
                          ? [copy.dropped, copy.droppedWhy]
                          : [copy.stopped, copy.stoppedWhy]
  const risk = at === 'wait' && !!progress && ['ended', 'taken', 'dropped'].includes(progress.state)
  const filled = at === 'wait' ? strokeOf(progress, now) : one ? ([1, 0, 1, 0] as const) : at === 'passkey' && made ? ([1, 1, 0.5, 0] as const) : FULL[at]
  const steps: InkStep[] = ORDER.map((id, i) => {
    const f = filled[i]!
    return { id, name: copy.steps[id], label: f === 1 ? `${copy.steps[id]}, ${copy.done}` : copy.steps[id], done: f === 1 ? true : f === 0 ? false : f }
  })
  const canSignIn = at === 'wait' && !!progress && ['home_ready', 'split', 'bound'].includes(progress.state)
  const signInButton = (
    <div className="ink-acts">
      <button type="button" className="ink-act" onClick={onSignIn} data-testid="recover-signin">
        {copy.signIn}
      </button>
    </div>
  )

  const screen =
    at === 'account' ? (
      <form className="rc-form" onSubmit={chooseAccount} noValidate>
        <FilePick id="rc-kit" label={copy.kit} name={kit} none={copy.kitNone} onPick={(f) => void pickKit(f)} testid="recover-kit" />
        <p className="rc-or">{copy.or}</p>
        <div className="ink-field">
          <label htmlFor="rc-address">{copy.address}</label>
          <input
            id="rc-address"
            type="text"
            autoComplete="off"
            autoCapitalize="off"
            spellCheck={false}
            placeholder="0x…"
            value={address}
            aria-invalid={problem?.at === 'account' || undefined}
            data-testid="recover-address"
            onChange={(e) => {
              setAddress(e.target.value)
              setKit(null)
              setProblem(null)
            }}
          />
        </div>
        <Alarm>{problem?.text}</Alarm>
        <div className="ink-acts">
          <button type="submit" className="ink-act" data-testid="recover-continue">
            {copy.continue}
          </button>
        </div>
      </form>
    ) : at === 'file' ? (
      <form className="rc-form" onSubmit={useFile} noValidate>
        <FilePick id="rc-file" label={copy.fileName} name={file?.name ?? null} none={copy.fileNone} bad={problem?.at === 'file'} onPick={(f) => void pickFile(f)} testid="recover-file" />
        <div className="ink-field">
          <label htmlFor="rc-password">{copy.password}</label>
          <div className="rc-password">
            <input
              id="rc-password"
              type={show ? 'text' : 'password'}
              autoComplete="off"
              autoCapitalize="off"
              spellCheck={false}
              value={password}
              aria-invalid={problem?.at === 'password' || undefined}
              data-testid="recover-password"
              onChange={(e) => {
                setPassword(e.target.value)
                if (problem?.at === 'password') setProblem(null)
              }}
            />
            <button type="button" className="ink-lk" aria-label={show ? copy.hidePassword : copy.showPassword} onClick={() => setShow((s) => !s)}>
              {show ? copy.hide : copy.show}
            </button>
          </div>
        </div>
        <Alarm>{problem?.text}</Alarm>
        <div className="ink-acts">
          <button type="submit" className="ink-act" disabled={busy !== null} aria-busy={busy !== null || undefined} data-testid="recover-use-file">
            {one ? (busy ? copy.starting : copy.start) : copy.continue}
          </button>
        </div>
      </form>
    ) : at === 'passkey' ? (
      leave ? (
        <div data-testid="recover-leave">
          <h3 tabIndex={-1}>{copy.leaveTitle(listOf(leave.safes.map((s) => s.network)))}</h3>
          <p className="ink-sub">{copy.leaveWhy[leave.safes[0]!.reason]}</p>
          {leave.safes.some((s) => s.hasMoney) ? <p className="ink-sub">{copy.leaveMoney(listOf(leave.safes.filter((s) => s.hasMoney).map((s) => s.network)))}</p> : null}
          <div className="ink-flow">
            <div className="ink-acts">
              <button
                type="button"
                className="ink-act"
                onClick={() => {
                  leave.answer(true)
                  setLeave(null)
                }}
                data-testid="recover-leave-go"
              >
                {copy.leaveGo(listOf(leave.safes.map((s) => s.network)))}
              </button>
              <button
                type="button"
                className="ink-alt"
                onClick={() => {
                  leave.answer(false)
                  setLeave(null)
                }}
                data-testid="recover-leave-stop"
              >
                {copy.leaveStop}
              </button>
            </div>
          </div>
        </div>
      ) : (
        <div className="rc-form">
          <p className="ink-sub">{made ? copy.made : copy.passkeyBody}</p>
          <Alarm>{problem?.text}</Alarm>
          <div className="ink-acts">
            <button type="button" className="ink-act" disabled={busy !== null} aria-busy={busy !== null || undefined} onClick={() => void (made ? start() : create())} data-testid={made ? 'recover-start' : 'recover-create'}>
              {busy ? copy[busy] : problem ? copy.tryAgain : made ? copy.start : copy.create}
            </button>
          </div>
        </div>
      )
    ) : progress ? (
      <>
        <ul className="rc-nets" aria-label="Networks">
          {progress.targets.map((t) => (
            <Network key={`${t.chainId}:${t.safe}`} t={t} ended={progress.state === 'ended'} onRecover={progress.state === 'split' ? () => (setOne(t), go('file')) : undefined} />
          ))}
          {progress.leftOut.map((s) => (
            <li key={`${s.chainId}:${s.safe}`} data-tone="no">
              <b>{s.network}</b>
              <span>{copy.net['left-behind']}</span>
            </li>
          ))}
        </ul>
        {progress.state === 'waiting' || progress.state === 'staging' ? <p className="rc-rest">{copy.waitNote}</p> : null}
        {unread ? <p className="ink-note">{copy[unread]}</p> : null}
        {canSignIn ? <div className="ink-flow">{signInButton}</div> : null}
        {progress.state === 'taken' ? (
          <div className="ink-flow">
            <a className="ink-lk" href="/help">
              {copy.support}
            </a>
          </div>
        ) : null}
        {progress.state === 'dropped' || progress.state === 'ended' ? (
          <div className="ink-flow">
            <div className="ink-acts">
              <button type="button" className="ink-alt" onClick={again} data-testid="recover-again">
                {copy.again}
              </button>
            </div>
          </div>
        ) : null}
      </>
    ) : unread === 'gone' ? (
      <div className="ink-acts">
        <button type="button" className="ink-alt" onClick={again} data-testid="recover-again">
          {copy.again}
        </button>
      </div>
    ) : null

  const canBack = !busy && !leave && (at === 'file' || at === 'passkey')
  return (
    <Modal open onClose={busy === 'starting' && !leave ? () => undefined : onClose} title={copy.title} sheet>
      <div className="ink-sheet rc-sheet" data-ink-sheet="" data-testid="recover-account" data-screen={at} data-state={at === 'wait' ? (progress?.state ?? 'reading') : undefined}>
        <InkHead title={copy.title} onClose={busy === 'starting' && !leave ? undefined : onClose} heading={head[0]} why={head[1]} headingTestid="recover-heading" risk={risk} wash={at === 'wait' && progress?.state === 'ended'} steps={steps} at={at} />
        <div className="ink-body" ref={body}>
          <div className="ink-step" key={`${at}${leave ? '-leave' : ''}`} data-back={back || undefined}>
            {screen}
          </div>
        </div>
        <footer className="ink-foot">
          <span>{at === 'account' || !account ? copy.noSignIn : copy.account(shortAddress(account))}</span>
          {canBack ? (
            <button type="button" className="ink-lk" onClick={() => (one ? (setOne(null), go('wait')) : go(at === 'passkey' ? 'file' : 'account'))} data-testid="recover-back">
              {copy.back}
            </button>
          ) : at === 'wait' ? (
            <button type="button" className="ink-lk" onClick={onClose}>
              {copy.close}
            </button>
          ) : null}
        </footer>
      </div>
    </Modal>
  )
}

function Network({ t, ended, onRecover }: { t: RecoveryTarget; ended: boolean; onRecover: (() => void) | undefined }) {
  const still = ended && t.state === 'waiting'
  const state = still ? copy.stillWaiting : t.state === 'waiting' && t.executeAfter ? copy.until(whenText(t.executeAfter)) : copy.net[t.state]
  const text = still ? copy.stillWaitingText : t.state === 'open' ? copy.openText : t.state === 'left-behind' ? copy.behind(Math.round(t.waitSeconds / 86_400)) : null
  return (
    <li data-tone={t.state === 'done' ? 'in' : still || t.state === 'left-behind' || t.state === 'taken' ? 'no' : undefined} data-testid={`recover-net-${t.chainId}`}>
      <b>{t.network}</b>
      <span>{state}</span>
      {text ? <p>{text}</p> : null}
      {t.state === 'left-behind' && onRecover ? (
        <button type="button" className="ink-alt ink-sm" onClick={onRecover} data-testid="recover-one">
          {copy.recoverOne(t.network)}
        </button>
      ) : null}
    </li>
  )
}
