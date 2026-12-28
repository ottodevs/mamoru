// otto/mamoru#617 (spec 019 ST-03): one approval of a strategy, from what the Worker asks to be signed to what the account
// runs afterwards. No screen here: components/strategy-flow.tsx shows what comes back.
import type { OwnerTxToSign, SignInRequest, StrategyChallenge, StrategyView } from '@mamoru/domain'
import { ApiRequestError, type ApiClient } from '../api/client.ts'
import { errorText } from './owner-flow.ts'
import { promptProblemOf, type PasskeyProblem } from './passkey-problem.ts'
import { askedFor, assertPasskey, base64urlDecode, hexToBytes, storedCredential } from './passkey-sign.ts'
import { strategiesCopy as copy, type StrategyId } from './strategies.ts'
import { choiceOf, idOf, MIX_POLICY } from './strategy-choice.ts'

type Move = OwnerTxToSign & { strategyMove: NonNullable<OwnerTxToSign['strategyMove']> }
/** What the passkey signs for `strategy`, and until when it is good. */
export type Asked = { strategy: StrategyId; expiresAt: string } & ({ challenge: StrategyChallenge } | { tx: Move })
type Proof = Omit<SignInRequest, 'token'>

/** The prompt and the way back take time: less than this left is expired. */
const MARGIN_MS = 15_000
const PROMPT_MS = 60_000
export const stillGood = (a: Asked, now: number = Date.now()): boolean => Date.parse(a.expiresAt) - now > MARGIN_MS

/** Asks the Worker whether the account may choose `strategy` now, and for what its owner has to sign. `move`: the first `70 / 30`. */
export async function askToSign(api: ApiClient, accountKey: string, strategy: StrategyId, move: boolean): Promise<Asked> {
  if (!move) {
    const challenge = await api.strategyChallenge(accountKey, choiceOf(strategy))
    return { strategy, expiresAt: challenge.expiresAt, challenge }
  }
  const { strategyMove, ...tx } = await api.strategyMovePrepare(accountKey, { policyId: MIX_POLICY })
  // An operator that does not say what it built: nothing to check the summary against, so nothing to sign.
  if (!strategyMove) throw new Error(copy.review.failed)
  return { strategy, expiresAt: tx.expiresAt, tx: { ...tx, strategyMove } }
}

export const signWithPasskey = (accountKey: string, asked: Asked, signal: AbortSignal): Promise<Proof> =>
  'tx' in asked
    ? assertPasskey(hexToBytes(asked.tx.safeTxHash) as BufferSource, askedFor(asked.tx, storedCredential(accountKey)), { timeout: PROMPT_MS, signal })
    : assertPasskey(base64urlDecode(asked.challenge.challenge) as BufferSource, asked.challenge.credentialIds, { timeout: PROMPT_MS, signal })

/** The answer itself says that the choice was not taken. Anything else (none, a proxy's) may have come after it was. */
const saidNo = (e: unknown): e is ApiRequestError => e instanceof ApiRequestError && !!e.code && e.code !== 'OPERATOR_ERROR' && (e.status < 500 || e.status === 503)

/** `message` null: nothing more to say (the owner closed the stage, or `prompt` tells them). `sent`: a signature left the device. */
export type Approval = { ok: true; sent: true } | { ok: false; sent: boolean; message: string | null; prompt?: PasskeyProblem }

/**
 * Signs `asked` and sends it. `ok` only when the Worker, read again, has this choice as the newest one: what is shown is
 * what it answers, never what was signed. `before`: the newest choice until now. `sign` runs at once, inside the gesture.
 */
export async function approveStrategy(d: { api: ApiClient; accountKey: string; asked: Asked; before: number; signal: AbortSignal; sign: () => Promise<Proof>; read: () => Promise<StrategyView | null> }): Promise<Approval> {
  const { api, accountKey, asked } = d
  const taken = (v: StrategyView | null) => !!v?.choice && v.choice.id > d.before && idOf(v.choice) === asked.strategy
  if (!stillGood(asked)) return { ok: false, sent: false, message: copy.review.expired }
  let proof: Proof
  try {
    proof = await d.sign()
  } catch (e) {
    if (d.signal.aborted) return { ok: false, sent: false, message: null }
    const prompt = promptProblemOf(e)
    return prompt ? { ok: false, sent: false, message: null, prompt } : { ok: false, sent: false, message: errorText(e) }
  }
  // The stage was closed over the prompt: that is a no.
  if (d.signal.aborted) return { ok: false, sent: false, message: null }
  try {
    if ('tx' in asked) await api.strategyMove(accountKey, { prepareId: asked.tx.prepareId, ...proof, strategyMove: asked.tx.strategyMove })
    else await api.strategyChoose(accountKey, { ...choiceOf(asked.strategy), token: asked.challenge.token, ...proof })
  } catch (e) {
    // Also when it came too late (STRATEGY_CHALLENGE_EXPIRED): what the account runs is read before anybody is asked to
    // approve again. An assertion is the whole choice, so a stored one is done; a transaction may not have left.
    const now = await d.read()
    if (!('tx' in asked) && taken(now)) return { ok: true, sent: true }
    return { ok: false, sent: true, message: saidNo(e) ? e.message : copy.unsure }
  }
  return taken(await d.read()) ? { ok: true, sent: true } : { ok: false, sent: true, message: copy.unsaved }
}
