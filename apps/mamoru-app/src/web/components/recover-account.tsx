// otto/mamoru#497: "Recover your account", from the sign-in card, with no session: which account, the recovery file and its
// password, a new passkey, and the wait, on the same ink sheet as the Security panel (#616). The stroke fills a step at a
// time and then with the days of the wait. A page opened again finds the attempt this device started.
//
// The screens decide nothing about the recovery: lib/recovery-flow.ts maps what the Worker says to a screen, and
// lib/guardian-recovery.ts holds the key, only inside its one call.
import type { Address } from '@mamoru/domain'
import { useEffect, useRef, useState, type FormEvent, type ReactNode } from 'react'
import type { OwnerSet } from '@mamoru/account/guardian/recovery-alone'
import { shortAddress } from '../lib/passkey.ts'
import type { NewPasskey } from '../lib/guardian-recovery.ts'
import { accountOf, accountOfKit, dated, dayOf, dayText, endOf, forgetAttempt, isEnd, isRecoveryFile, keepEnd, keepPasskey, keptPasskey, type LeftOutSafe, listOf, mayArrive, mayHoldMoney, networkSays, type RecoveryClient, recoveryCopy as copy, type RecoveryProblem, recoveryProblem, type RecoveryProgress, type RecoveryTarget, saveAttempt, savedAttempt, strokeOf, whyBehind } from '../lib/recovery-flow.ts'
import { knownOwners } from '../lib/recovery-owners.ts'
import { InkHead, type InkStep } from './ink-sheet.tsx'
import { Modal } from './ui.tsx'
import '../recover.css'

type Screen = 'account' | 'file' | 'passkey' | 'wait'
const ORDER: readonly Screen[] = ['account', 'file', 'passkey', 'wait']
const FULL: Record<Exclude<Screen, 'wait'>, [number, number, number, number]> = { account: [0, 0, 0, 0], file: [1, 0, 0, 0], passkey: [1, 1, 0, 0] }
/** How often the waiting screen asks. */
const POLL_MS = 60_000

const whole = { day: 'numeric', month: 'long' } as const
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
        <span id={`${id}-a`}>{name ? copy.change : copy.chooseFile}</span>
        <input
          id={id}
          type="file"
          className="sr-only"
          aria-labelledby={`${id}-a ${id}-l`}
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
const Support = () => (
  <a className="ink-lk" href="/help">
    {copy.support}
  </a>
)
/** What went wrong, and the way to support when its text names it. */
const Problem = ({ of }: { of: RecoveryProblem | null }) => (
  <>
    <Alarm>{of?.text}</Alarm>
    {of?.help ? <div><Support /></div> : null}
  </>
)

/** About the networks that stay behind, or the owners that the Safe of one of them will have. */
type Question = { safes: LeftOutSafe[] } | { network: string; safe: string; set: OwnerSet }
type Asked = Question & { answer: (go: boolean) => void }

/** Nothing more to ask about: the answer does not change. */
const OVER: readonly RecoveryProgress['state'][] = ['bound', 'dropped', 'taken']

export function RecoverAccount({ client, offered, onClose, onSignIn, onSaved }: { client: RecoveryClient; /** A recovery can be started here; without it only the one this device started is shown. */ offered: boolean; onClose: () => void; onSignIn: () => void; /** A recovery was saved on this device, also after the sheet closed. */ onSaved: () => void }) {
  const [saved] = useState(savedAttempt)
  const [at, setAt] = useState<Screen>(saved || !offered ? 'wait' : 'account')
  const [back, setBack] = useState(false)
  const [address, setAddress] = useState('')
  const [kit, setKit] = useState<string | null>(null)
  const [account, setAccount] = useState<Address | null>(saved?.account ?? null)
  const [file, setFile] = useState<Picked | null>(null)
  const [password, setPassword] = useState('')
  const [show, setShow] = useState(false)
  const [made, setMade] = useState<NewPasskey | null>(null)
  const [busy, setBusy] = useState<'opening' | 'creating' | 'starting' | null>(null)
  const [problem, setProblem] = useState<RecoveryProblem | null>(null)
  const [leave, setLeave] = useState<Asked | null>(null)
  const [attempt, setAttempt] = useState<string | null>(saved?.attempt ?? null)
  const [progress, setProgress] = useState<RecoveryProgress | null>(null)
  const [unread, setUnread] = useState<'unread' | 'gone' | null>(saved || offered ? null : 'gone')
  /** A request with the passkey in hand left, and it can still arrive: this one is a retry of it, not another recovery. */
  const [out, setOut] = useState(false)
  /** One Safe left behind, recovered alone: the file again, no passkey. */
  const [one, setOne] = useState<RecoveryTarget | null>(null)
  const [now, setNow] = useState(() => Date.now())
  const live = useRef(true)
  const picks = useRef(0)
  const fileReads = useRef(0)
  const question = useRef<Asked | null>(null)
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
  // The question about a network that stays behind takes the place of the button that was pressed, and the button its own.
  const hadQuestion = useRef(false)
  useEffect(() => {
    if (leave) body.current?.querySelector<HTMLElement>('h3')?.focus({ preventScroll: true })
    else if (hadQuestion.current && document.activeElement === document.body) body.current?.closest('dialog')?.querySelector<HTMLElement>('[data-title]')?.focus({ preventScroll: true })
    hadQuestion.current = !!leave
  }, [leave])

  useEffect(() => {
    if (at === 'passkey' && account) client.ahead?.(account)
  }, [at, account, client])

  useEffect(() => {
    if (at !== 'wait' || !account || !attempt) return
    let on = true
    let asking = false
    let over = !!progress && OVER.includes(progress.state)
    /** That it ended, once seen: an answer that knows nothing of it does not undo it. */
    let end = isEnd(progress) ? progress : endOf({ account, attempt })
    const ask = async () => {
      // One question at a time, so an old answer never lands on a newer one.
      if (asking || over) return
      asking = true
      try {
        const said = await client.progress(account, attempt)
        if (!on) return
        if (said) {
          end = isEnd(said) ? said : null
          keepEnd({ account, attempt }, said)
        }
        const p = said ?? end
        setNow(Date.now())
        setUnread(p ? null : 'gone')
        setProgress(p)
        over = !!p && OVER.includes(p.state)
        // Over: the sign-in card offers a recovery again, not this one.
        if (p?.state === 'bound') {
          forgetAttempt({ account, attempt })
          keepPasskey(account, null)
        }
      } catch {
        if (on) setUnread('unread')
      } finally {
        asking = false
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
    // Another account: its own passkey, and nothing of the file given for the first one.
    if (a !== account) {
      setMade(keptOf(a))
      setOut(false)
      dropFile()
    }
    picks.current++
    setAccount(a)
    go('file')
  }
  const dropFile = () => {
    fileReads.current++
    setFile(null)
    setPassword('')
    setShow(false)
  }
  const pickFile = async (f: File) => {
    const n = ++fileReads.current
    setFile(null)
    const p = await readJson(f)
    if (n !== fileReads.current) return
    setFile(p)
    setProblem(isRecoveryFile(p.json) ? null : { at: 'file', text: copy.notAFile })
  }

  const started = (a: Address, s: { attempt: string; progress: RecoveryProgress }) => {
    const passkey = made ?? savedAttempt()?.passkey
    saveAttempt({ account: a, attempt: s.attempt, ...(passkey ? { passkey } : {}) })
    onSaved()
    if (!live.current) return
    setAttempt(s.attempt)
    setProgress(s.progress)
    setUnread(null)
    setNow(Date.now())
    // Done with: the file and its password do not stay in the page.
    dropFile()
    setOne(null)
    setOut(false)
    go('wait')
  }
  const fail = (e: unknown, has: boolean) => {
    if (!live.current) return
    setOut(mayArrive(e))
    const p = recoveryProblem(e, has)
    if (p.anew && account) {
      setMade(null)
      keepPasskey(account, null)
    }
    if (p.at === 'file' || p.at === 'password') go('file', p)
    else setProblem(p)
  }
  const useFile = async (e: FormEvent) => {
    e.preventDefault()
    if (busy) return
    if (!file) return setProblem({ at: 'file', text: copy.noFile })
    if (!isRecoveryFile(file.json)) return setProblem({ at: 'file', text: copy.notAFile })
    if (!password) return setProblem({ at: 'password', text: copy.noPassword })
    if (one) return startOne(one)
    const n = fileReads.current
    setBusy('opening')
    setProblem(null)
    try {
      await client.check({ file: file.json, password })
      if (live.current && n === fileReads.current) go('passkey')
    } catch (e) {
      if (live.current) setProblem(recoveryProblem(e, !!made, out))
    } finally {
      if (live.current) setBusy(null)
    }
  }
  // Not offered any more, or never: what is there can be looked at, nothing starts.
  const startOne = async (target: RecoveryTarget) => {
    if (!offered) return onClose()
    if (!account || !file || busy) return
    setBusy('opening')
    setProblem(null)
    try {
      // The owners are shown with the file closed: a password that does not open it is told before.
      await client.check({ file: file.json, password })
      if (!live.current) return
      setBusy('starting')
      started(account, await client.one({ account, target: { chainId: target.chainId, safe: target.safe }, file: file.json, password, owners: (set) => ask({ network: target.network, safe: target.safe, set }) }))
    } catch (e) {
      if (!live.current) return
      setProblem(recoveryProblem(e, false))
    } finally {
      if (live.current) {
        setBusy(null)
        setLeave(null)
      }
    }
  }
  const create = async () => {
    if (!offered) return onClose()
    if (!account || busy) return
    setBusy('creating')
    setProblem(null)
    try {
      // The prompt starts straight from this tap.
      const p = await client.createPasskey(account)
      keepPasskey(account, p)
      if (live.current) setMade(p)
    } catch (e) {
      fail(e, false)
    } finally {
      if (live.current) setBusy(null)
    }
  }
  /** Asked once, answered once: by a button, or "no" when the sheet closes, so nothing is sent. */
  const ask = (about: Question) =>
    new Promise<boolean>((resolve) => {
      if (!live.current) return resolve(false)
      const q: Asked = {
        ...about,
        answer: (go) => {
          if (question.current === q) question.current = null
          resolve(go)
          setLeave(null)
        },
      }
      question.current = q
      setLeave(q)
    })
  const start = async () => {
    if (!offered) return onClose()
    if (!account || !file || !made || busy) return
    setBusy('starting')
    setProblem(null)
    try {
      started(account, await client.start({ account, file: file.json, password, newPasskey: made, leaveOut: (safes) => ask({ safes }) }))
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
    if (account && attempt) forgetAttempt({ account, attempt })
    setAttempt(null)
    setProgress(null)
    setUnread(null)
    // Chosen again, the account finds the passkey made for it.
    setMade(null)
    setAccount(null)
    setOne(null)
    setOut(false)
    go('account')
  }
  const mine = savedAttempt()
  const keptOf = (a: Address) => (mine?.account === a ? mine.passkey : null) ?? keptPasskey(a)
  const kept = account ? keptOf(account) : null
  /** What may still arrive is asked for as it was: the same account and the same passkey, and it stays kept until then. */
  const askAgain = () => {
    setMade(kept)
    dropFile()
    setOne(null)
    setOut(true)
    go('file')
  }
  const forget = () => {
    if (account && attempt) forgetAttempt({ account, attempt })
    onClose()
  }
  const leaveStep = () => {
    if (at === 'passkey') return go('file')
    // The file and its password stay on their own step only.
    dropFile()
    setOne(null)
    // A retry goes back to what it is a retry of, read again.
    const sent = out ? savedAttempt() : null
    if (sent && sent.account === account) {
      setAttempt(sent.attempt)
      setProgress(null)
      setUnread(null)
      return go('wait')
    }
    go(one ? 'wait' : 'account')
  }
  // Closed in the middle of the question: the answer is no, and nothing is sent.
  useEffect(() => () => question.current?.answer(false), [])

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
              : progress.state === 'unsettled'
                ? [copy.unsettled, copy.unsettledWhy]
              : progress.state === 'waiting'
                ? [dayText(progress.readyAt!), day && day.day > 1 ? copy.dayWhy(day.day, day.days) : copy.waitWhy]
                : progress.state === 'home_ready'
                  ? [copy.someReady(n!.done, n!.of), copy.readyWhy]
                  : progress.state === 'split'
                    ? [copy.someReady(n!.done, n!.of), progress.targets.some((t) => t.state === 'left-behind' || t.held) ? copy.splitWhy : copy.readyWhy]
                    : progress.state === 'bound'
                      ? [copy.recovered, progress.leftOut.length ? copy.recoveredSomeWhy(progress.leftOut.map((s) => s.network)) : copy.recoveredWhy]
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
  // Nothing more comes for this attempt: another one where it can help, or the sign-in card without it.
  const restarts = offered && progress?.state !== 'taken'
  const againButton = (
    <div className="ink-acts">
      <button type="button" className="ink-act" onClick={askAgain} data-testid="recover-ask-again">
        {copy.askAgain}
      </button>
    </div>
  )
  // Not on chain or not known to Mamoru, and it may still arrive: the same passkey asks again. No new one is offered.
  const asksAgain = offered && !!kept
  const endButton = (
    <div className="ink-acts">
      <button type="button" className="ink-alt" onClick={restarts ? again : forget} data-testid={restarts ? 'recover-again' : 'recover-forget'}>
        {restarts ? copy.again : copy.forget}
      </button>
    </div>
  )
  // It can still arrive: leaving it is always possible here, and said for what it is.
  const letGo = (
    <>
      <p className="ink-note" data-testid="recover-forget-why">
        {copy.forgetWhy}
      </p>
      <div className="ink-acts">
        <button type="button" className="ink-alt" onClick={forget} data-testid="recover-forget">
          {copy.forget}
        </button>
      </div>
    </>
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
              picks.current++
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
    ) : leave && 'set' in leave ? (
      <div data-testid="recover-owners">
        <h3 tabIndex={-1}>{copy.ownersTitle(leave.network, leave.set.owners.length === 1)}</h3>
        <p className="ink-sub">{copy.ownersWhy(leave.set.owners.length, leave.set.threshold)}</p>
        <p className="rc-safe" data-testid="recover-owners-safe">
          {copy.ownersOf(leave.network)} <code>{leave.safe}</code>
        </p>
        <ul className="rc-nets" aria-label="Signers">
          {knownOwners(leave.set.owners, kept).map((o) => (
            <li key={o.address}>
              {o.mine ? (
                <>
                  <b>{copy.yourPasskey}</b>{' '}
                </>
              ) : null}
              <code>{o.address}</code>
            </li>
          ))}
        </ul>
        <div className="ink-flow">
          <div className="ink-acts">
            <button type="button" className="ink-act" onClick={() => leave.answer(true)} data-testid="recover-owners-go">
              {copy.ownersGo(leave.network)}
            </button>
            <button type="button" className="ink-alt" onClick={() => leave.answer(false)} data-testid="recover-owners-stop">
              {copy.leaveStop}
            </button>
          </div>
        </div>
      </div>
    ) : at === 'file' ? (
      <form className="rc-form" onSubmit={(e) => void useFile(e)} noValidate>
        <FilePick id="rc-file" label={copy.fileName} name={file?.name ?? null} none={copy.fileNone} bad={problem?.at === 'file'} onPick={(f) => void pickFile(f)} testid="recover-file" />
        <div className="ink-field">
          <label htmlFor="rc-password">{copy.password}</label>
          <div className="rc-password">
            <input
              id="rc-password"
              type={show ? 'text' : 'password'}
              autoComplete="off"
              autoCapitalize="off"
              autoCorrect="off"
              readOnly={busy !== null}
              // The file's password, not this site's: a password manager does not save it as one.
              data-1p-ignore=""
              data-bwignore=""
              data-lpignore="true"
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
        <Problem of={problem} />
        <div className="ink-acts">
          <button type="submit" className="ink-act" disabled={busy !== null} aria-busy={busy !== null || undefined} data-testid="recover-use-file">
            {busy ? copy[busy] : one ? copy.start : copy.continue}
          </button>
        </div>
      </form>
    ) : at === 'passkey' ? (
      leave && 'safes' in leave ? (
        <div data-testid="recover-leave">
          <h3 tabIndex={-1}>{copy.leaveTitle(leave.safes.map((s) => s.network))}</h3>
          {new Set(leave.safes.map(whyBehind)).size === 1 ? (
            <p className="ink-sub">{whyBehind(leave.safes[0]!)}</p>
          ) : (
            leave.safes.map((s) => (
              <p className="ink-sub" key={`${s.chainId}:${s.safe}`}>
                {copy.leaveWhyOn(s.network, whyBehind(s))}
              </p>
            ))
          )}
          {leave.safes.some(mayHoldMoney) ? <p className="ink-sub">{copy.leaveMoney(listOf(leave.safes.filter(mayHoldMoney).map((s) => s.network)))}</p> : null}
          <div className="ink-flow">
            <div className="ink-acts">
              <button
                type="button"
                className="ink-act"
                onClick={() => leave.answer(true)}
                data-testid="recover-leave-go"
              >
                {copy.leaveGo(listOf(leave.safes.map((s) => s.network)))}
              </button>
              <button
                type="button"
                className="ink-alt"
                onClick={() => leave.answer(false)}
                data-testid="recover-leave-stop"
              >
                {copy.leaveStop}
              </button>
            </div>
          </div>
        </div>
      ) : (
        <div className="rc-form">
          <p className="ink-sub">{problem?.signsIn ? copy.kept : made ? copy.made : copy.passkeyBody}</p>
          <Problem of={problem} />
          <div className="ink-acts">
            {problem?.signsIn && !busy ? (
              <>
                <button type="button" className="ink-act" onClick={onSignIn} data-testid="recover-signin">
                  {copy.signIn}
                </button>
                {/* A request with this one can still arrive: it is the one to keep, and the next try says what became of it. */}
                {out ? (
                  <button type="button" className="ink-alt" onClick={() => void start()} data-testid="recover-start-again">
                    {copy.tryAgain}
                  </button>
                ) : (
                  <button type="button" className="ink-alt" onClick={() => void create()} data-testid="recover-create-other">
                    {copy.createOther}
                  </button>
                )}
              </>
            ) : (
              <button type="button" className="ink-act" disabled={busy !== null} aria-busy={busy !== null || undefined} onClick={() => void (made ? start() : create())} data-testid={made ? 'recover-start' : 'recover-create'}>
                {busy ? copy[busy] : problem && !problem.anew ? copy.tryAgain : made ? copy.start : copy.create}
              </button>
            )}
          </div>
        </div>
      )
    ) : progress ? (
      <>
        {progress.targets.length || progress.leftOut.length ? (
          <ul className="rc-nets" aria-label="Networks">
            {progress.targets.map((t) => (
              <Network key={`${t.chainId}:${t.safe}`} t={t} ended={progress.state === 'ended'} onRecover={progress.state === 'split' && offered ? () => (setOne(t), go('file')) : undefined} />
            ))}
            {progress.leftOut.map((s) => (
              <li key={`${s.chainId}:${s.safe}`} data-tone="no">
                <b>{s.network}</b>
                <span>{copy.net['left-behind']}</span>
              </li>
            ))}
          </ul>
        ) : null}
        {progress.state === 'waiting' && progress.readyAt ? <p className="rc-rest">{copy.waitNote}</p> : null}
        {unread ? <p className="ink-note">{copy[unread]}</p> : null}
        {canSignIn ? <div className="ink-flow">{signInButton}</div> : null}
        {progress.state === 'taken' || progress.targets.some((t) => t.held === 'home-changed') ? (
          <div className="ink-flow">
            <Support />
          </div>
        ) : null}
        {progress.state === 'unsettled' ? (
          <div className="ink-flow">
            {asksAgain ? againButton : null}
            {letGo}
          </div>
        ) : null}
        {['dropped', 'ended', 'taken'].includes(progress.state) ? <div className="ink-flow">{endButton}</div> : null}
      </>
    ) : unread === 'gone' ? (
      <>
        {asksAgain ? againButton : null}
        {letGo}
      </>
    ) : null

  const canBack = !busy && !leave && (at === 'file' || at === 'passkey')
  return (
    <Modal open onClose={onClose} title={copy.title} sheet>
      <div className="ink-sheet rc-sheet" data-ink-sheet="" data-testid="recover-account" data-screen={at} data-state={at === 'wait' ? (progress?.state ?? 'reading') : undefined}>
        <InkHead title={copy.title} onClose={onClose} heading={head[0]} why={head[1]} headingTestid="recover-heading" risk={risk} wash={at === 'wait' && progress?.state === 'ended'} steps={steps} at={at} />
        <div className="ink-body" ref={body}>
          <div className="ink-step" key={`${at}${leave ? '-leave' : ''}`} data-back={back || undefined}>
            {screen}
          </div>
          {/* The wait changes by itself: said aloud when it does. */}
          <p className="sr-only" role="status">
            {at === 'wait' ? `${head[0]}. ${head[1]}` : ''}
          </p>
        </div>
        <footer className="ink-foot">
          <span>{at === 'account' || !account ? copy.noSignIn : copy.account(shortAddress(account))}</span>
          {canBack ? (
            <button type="button" className="ink-lk" onClick={leaveStep} data-testid="recover-back">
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
  const says = networkSays(t, ended)
  const state = says?.state ?? (t.state === 'waiting' && dated(t) ? copy.until(whenText(t.executeAfter!)) : copy.net[t.state])
  return (
    <li data-tone={t.state === 'done' ? 'in' : says?.risk || t.state === 'taken' ? 'no' : undefined} data-testid={`recover-net-${t.chainId}`}>
      <b>{t.network}</b>
      <span>{state}</span>
      {says ? <p>{says.text}</p> : null}
      {t.state === 'left-behind' && onRecover ? (
        <button type="button" className="ink-alt ink-sm" onClick={onRecover} data-testid="recover-one">
          {copy.recoverOne(t.network)}
        </button>
      ) : null}
    </li>
  )
}
