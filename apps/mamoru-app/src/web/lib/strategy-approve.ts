// otto/mamoru#617 (spec 019 ST-03): one approval of a strategy, from what the Worker asks to be signed to what the account
// runs afterwards. No screen here: components/strategy-flow.tsx shows what comes back.
import type { OpView, OwnerTxToSign, SignInRequest, StrategyChallenge, StrategyView } from '@mamoru/domain'
import type { QueryClient } from '@tanstack/react-query'
import { ApiRequestError, type ApiClient } from '../api/client.ts'
import { approveOnce, lostCopy, SearchOver } from './lost-answer.ts'
import { errorText } from './owner-flow.ts'
import { promptProblemOf, type PasskeyProblem } from './passkey-problem.ts'
import { askedFor, assertPasskey, base64urlDecode, hexToBytes, storedCredential } from './passkey-sign.ts'
import { strategiesCopy as copy, type StrategyId } from './strategies.ts'
import { choiceOf, idOf, MIX_POLICY } from './strategy-choice.ts'

type Move = OwnerTxToSign & { strategyMove: NonNullable<OwnerTxToSign['strategyMove']> }
/**
 * What the passkey signs for `strategy`. `of` names what the owner reads before it: an approval begun over one never signs
 * another. `terms`: what the transaction does; `pauseEnds`: also that it ends a guardian's pause, which is said apart.
 */
export type Asked = { strategy: StrategyId; of: string; askedAt: number } & ({ challenge: StrategyChallenge } | { tx: Move; terms: readonly string[]; pauseEnds: boolean })
type Proof = Omit<SignInRequest, 'token'>

/**
 * Both kinds are good for five minutes at the server. Counted from when they were asked for, on this device's own clock,
 * so one that is wrong does not matter: old after four, to leave the prompt its minute, and asked for again after three.
 */
const GOOD_MS = 4 * 60_000
export const RENEW_MS = 3 * 60_000
const PROMPT_MS = 60_000
export const stillGood = (a: Asked, now: number = Date.now()): boolean => now - a.askedAt < GOOD_MS

/** Asks the Worker whether the account may choose `strategy` now, and for what its owner has to sign. `move`: the first `70 / 30`. */
export async function askToSign(api: ApiClient, accountKey: string, strategy: StrategyId, move: boolean): Promise<Asked> {
  const askedAt = Date.now()
  if (!move) {
    const challenge = await api.strategyChallenge(accountKey, choiceOf(strategy))
    // An empty list would let any passkey of this site answer, or the one on this device, which the server did not name.
    if (!challenge.credentialIds?.length) throw new Error(copy.review.failed)
    return { strategy, of: strategy, askedAt, challenge }
  }
  const { strategyMove, ...tx } = await api.strategyMovePrepare(accountKey, { policyId: MIX_POLICY })
  const line = copy.review.pauseEnds
  const pauseEnds = strategyMove?.pauseEnds === true
  const lines = tx.summary.map((l) => l.trim()).filter(Boolean)
  const terms = lines.filter((l) => l !== line)
  // One that does not say what it built, what it does, or what it ends, cannot be read before it is signed.
  if (!strategyMove || !terms.length || pauseEnds !== lines.includes(line)) throw new Error(copy.review.failed)
  return { strategy, of: tx.safeTxHash, askedAt, tx: { ...tx, strategyMove }, terms, pauseEnds }
}

export const signWithPasskey = (accountKey: string, asked: Asked, signal: AbortSignal): Promise<Proof> =>
  'tx' in asked
    ? assertPasskey(hexToBytes(asked.tx.safeTxHash) as BufferSource, askedFor(asked.tx, storedCredential(accountKey)), { timeout: PROMPT_MS, signal })
    : assertPasskey(base64urlDecode(asked.challenge.challenge) as BufferSource, askedFor(asked.challenge, storedCredential(accountKey)), { timeout: PROMPT_MS, signal })

/** The answer itself says that the choice was not taken. Anything else (none, a proxy's) may have come after it was. */
const saidNo = (e: unknown): e is ApiRequestError => e instanceof ApiRequestError && !!e.code && e.code !== 'OPERATOR_ERROR' && (e.status < 500 || e.status === 503)

/** Whether `v` has this choice, made after `before`, as the newest one. */
export const taken = (v: StrategyView | null, strategy: StrategyId, before: number): boolean => !!v?.choice && v.choice.id > before && idOf(v.choice) === strategy

/**
 * `sent`: a signature left the device. `spent`: it did not, and another one is prepared. `message` null: nothing more to say (the owner closed the stage, or `prompt` tells
 * them). `unsure`: nobody could say what became of it, so nothing else is signed until that is read. `lost`: it was a
 * transaction, and Mamoru is asked about it until it is known (lib/lost-answer.ts).
 */
export type Approval = { ok: true; sent: true } | { ok: false; sent: false; message: string | null; prompt?: PasskeyProblem; spent?: true } | { ok: false; sent: true; message: string; unsure?: true; lost?: true }

/**
 * Signs `asked` and sends it. `ok` only when the Worker, read again, has this choice as the newest one: what is shown is
 * what it answers, never what was signed. `before`: the newest choice until now. `sign` runs at once, inside the gesture, and its
 * prompt closes with the signal it gets; `onSend` once the signature is on its way, when closing the stage no longer stops it. `read` null: it could not be read.
 */
export async function approveStrategy(d: { api: ApiClient; qc: QueryClient; accountKey: string; asked: Asked; before: number; signal: AbortSignal; sign: (signal: AbortSignal) => Promise<Proof>; onSend?: () => void; read: () => Promise<StrategyView | null> }): Promise<Approval> {
  const { api, accountKey, asked } = d
  if (!stillGood(asked)) return { ok: false, sent: false, message: copy.review.expired }
  let sent = false
  const onSend = () => {
    sent = true
    d.onSend?.()
  }
  /** What the answer said when it was a no: a refusal, or a transaction that did not run. */
  let no: string | null = null
  let answered = true
  try {
    if ('tx' in asked) {
      const { prepareId, strategyMove } = asked.tx
      const send = (proof: Proof) => api.strategyMove(accountKey, { prepareId, ...proof, strategyMove })
      // That nobody knows yet is told at once: the search goes on by itself, and the stage hears how it ends from what is kept.
      const op = await new Promise<OpView | null>((done, failed) => {
        let told = false
        const onLost = () => ((told = true), done(null))
        approveOnce({ api, qc: d.qc, what: { id: prepareId, accountKey, kind: 'strategy' }, sign: d.sign, send, signal: d.signal, onSend, onLost }).then(done, (e: unknown) => {
          // Why it was refused is not kept: the stage that is still open hears it from here.
          if (told && e instanceof SearchOver && e.refusal) pendingApproval.set(accountKey, { state: 'refused', message: e.message })
          failed(e)
        })
      })
      if (!op) return { ok: false, sent: true, unsure: true, lost: true, message: lostCopy.checking('strategy') }
      if (op.state === 'failed') no = copy.review.failed
    } else {
      const proof = await d.sign(d.signal)
      // The stage was closed over the prompt: that is a no.
      if (d.signal.aborted) return { ok: false, sent: false, message: null }
      onSend()
      await api.strategyChoose(accountKey, { ...choiceOf(asked.strategy), token: asked.challenge.token, ...proof })
    }
  } catch (e) {
    if (!sent) {
      if (d.signal.aborted) return { ok: false, sent: false, message: null }
      const prompt = promptProblemOf(e)
      if (prompt) return { ok: false, sent: false, message: null, prompt }
      const no = e instanceof SearchOver ? e.refusal : undefined
      return { ok: false, sent: false, message: errorText(no ?? e), ...(no ? { spent: true } : {}) }
    }
    if ('tx' in asked) {
      // The session ended before anybody knew, or the stage was closed and Home says it.
      if (!(e instanceof SearchOver && e.refusal)) return { ok: false, sent: true, unsure: true, lost: true, message: lostCopy.checking('strategy') }
      no = e.message
    } else if (saidNo(e)) no = e.message
    else answered = false
  }
  // Also when it came too late (STRATEGY_CHALLENGE_EXPIRED): what the account runs is read before anybody is asked to
  // approve again. An assertion is the whole choice, so a stored one is done whatever was answered; a transaction may not
  // have left, or not have run.
  const now = await d.read()
  if (taken(now, asked.strategy, d.before) && (!('tx' in asked) || (answered && no === null))) return { ok: true, sent: true }
  if (no !== null && now) return { ok: false, sent: true, message: no }
  return { ok: false, sent: true, unsure: true, message: answered && no === null ? copy.unsaved : copy.unsure }
}

/** An approval that left: on its way, with an answer nobody could read (`move`: it was a transaction), refused, or done and still on screen. */
export type Pending = { state: 'sending' } | { state: 'refused'; message: string } | { state: 'done'; strategy: StrategyId } | { state: 'unsure'; strategy: StrategyId; before: number; move: boolean; message: string; at: number }
/** A transaction that nobody saw in this long did not leave. Whatever comes after it takes the same place in the Safe. */
const LEFT_MS = 60_000
/**
 * What became of an unsure one, once the strategy, the account and its history were read again. `runs`: what the account
 * runs, or is on its way to. The choice of a transaction is kept also when nobody could say whether it left, so it takes
 * the account or its history to call that one done, and a minute without either to call it off.
 */
export function outcomeOf(p: Extract<Pending, { state: 'unsure' }>, v: StrategyView, runs: StrategyId | null, now: number = Date.now()): 'done' | 'unsure' | 'none' {
  if (taken(v, p.strategy, p.before) && (!p.move || runs === p.strategy)) return 'done'
  return p.move && now - p.at < LEFT_MS ? 'unsure' : 'none'
}
const pending = new Map<string, Pending>()
const listeners = new Set<() => void>()
/** By account, for as long as the page lives: a stage that is closed and opened again finds it, and signs nothing over it. */
export const pendingApproval = {
  get: (accountKey: string): Pending | null => pending.get(accountKey) ?? null,
  set: (accountKey: string, p: Pending | null): void => {
    if (p) pending.set(accountKey, p)
    else pending.delete(accountKey)
    for (const l of listeners) l()
  },
  subscribe: (l: () => void): (() => void) => {
    listeners.add(l)
    return () => void listeners.delete(l)
  },
}
