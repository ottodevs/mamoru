import type { Context } from 'hono'
import { hexToBytes, type Hex } from 'viem'
import { buildStrategyMove, strategyMoveLines, strategyMovePolicy } from '@mamoru/account/strategy-move'
import { summaryMismatch } from '@mamoru/account/return-home'
import type { Address, StrategyMoveInput } from '@mamoru/domain'
import { ENGINE_SETTINGS_BOUNDS } from '@mamoru/policy'
import { registryFor } from '@mamoru/registry'
import type { AppEnv } from '../context.ts'
import { apiError } from '../errors.ts'
import { b64url } from '../auth/challenge.ts'
import { assertionOf } from '../auth/owner-assertion.ts'
import { fundingRpcUrls } from './chain-funding.ts'
import type { ForwardGuard, OperatorFetch } from './operator.ts'
import { readMoveChain, type MoveChain } from './stop-reads.ts'
import type { AccountRow } from './store.ts'
import { HOLD_POLICY, notOffered, strategyGate, used, type Choice } from './strategy.ts'

// otto/mamoru#618 (spec 020 HB-03, spec 019 ST-03): the first `70 / 30` of an account is one signature, the owner
// transaction that puts it on that policy. The two routes are forwarded to the operator like any other owner transaction
// (operator.ts); this is what goes around them.
//
// Prepare: the account may choose (the same gate as a choice with an assertion), and what the operator answers is passed on
// only when this Worker builds the same transaction from the same input. Submit: the app sends that input back with the
// signature, the transaction is built again, the assertion is checked over its hash as a choice's is, and the choice is
// stored once the operator took it. The proof kept is the input and the assertion: all it takes to check it again. Sent
// again after an answer that did not say, it is the same choice: it goes to the operator, which sends it once.

const BASE = 8453
/** How far from now a prepared validity may start: the operator counts from the block it read. */
const CLOCK_SLACK_S = 600
/** How far ahead of this clock its block may be: about two blocks. */
const BLOCK_AHEAD_MS = 5_000
const CHOICE = { strategy: 'policy', policyId: HOLD_POLICY } satisfies Choice

const objectOf = (text: string): Record<string, unknown> | null => {
  try {
    const v: unknown = JSON.parse(text)
    return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null
  } catch {
    return null
  }
}

/** The hash of the transaction of `v`, for this account and the one policy a choice names; or why it is none. */
function hashOf(row: AccountRow, v: unknown): { input: StrategyMoveInput; hash: Hex } | { why: string } {
  if (!v || typeof v !== 'object') return { why: 'no input' }
  const input = v as StrategyMoveInput
  if (input.chainId !== BASE || row.chain_id !== BASE) return { why: 'chain' }
  if (typeof input.safe !== 'string' || input.safe.toLowerCase() !== row.address.toLowerCase()) return { why: 'safe' }
  if (input.policyId !== HOLD_POLICY) return { why: 'policy' }
  try {
    return { input, hash: buildStrategyMove(input, registryFor(BASE)).safeTxHash.toLowerCase() as Hex }
  } catch (e) {
    return { why: `build: ${e instanceof Error ? e.message : String(e)}` }
  }
}

/** The block time the operator prepared it at, unix seconds: the approval ends what the policy says after it. */
const preparedAt = (input: StrategyMoveInput): number => input.validUntil - strategyMovePolicy(input.policyId, registryFor(BASE)).session.validitySeconds

/** What the builder cannot know of an input it accepts: that the approval starts now, lasts what the policy says and is for no more than a cap can be. */
function limitsOf(input: StrategyMoveInput, now: number): 'validity' | 'cap' | null {
  if ([input.validAfter, preparedAt(input)].some((t) => Math.abs(t - now) > CLOCK_SLACK_S)) return 'validity'
  return BigInt(input.capUsdc) > BigInt(ENGINE_SETTINGS_BOUNDS.capUsdc.max) * 1_000_000n ? 'cap' : null
}

/**
 * Whether a refusal of the operator says that nothing was sent. Each of its own is a 4xx or a 503 with a code; its
 * unexpected error, and what stands in front of it (a tunnel, a proxy), may come after the transaction left.
 */
function nothingSent(answer: { status: number; text: string }): boolean {
  if (!(answer.status >= 400 && answer.status < 500) && answer.status !== 503) return false
  const code = objectOf(answer.text)?.code
  return typeof code === 'string' && code !== 'OPERATOR_ERROR'
}

/** It may be one that already ran, sent twice: it does not say that nothing changed. */
const expired = (c: Context<AppEnv>) => apiError(c, 409, 'This approval expired. Check your strategy before you approve again.', 'STRATEGY_CHALLENGE_EXPIRED')

/** A choice whose transaction may be on its way is written after each of these waits, until one works: these while the owner waits, */
const STORE_MS = [0, 300, 1_500]
/** and these once they have their answer, within the 30 seconds a Worker has left then. */
const STORE_LATER_MS = [5_000, 15_000]
const wait = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms))

/** The sessions on the Safe that this approval does not take away: they would go on under the limits of another strategy. */
const leftBy = (input: StrategyMoveInput, enabled: readonly Hex[]): number => {
  const revoked = new Set(input.revokes.map((id) => id.toLowerCase()))
  return enabled.filter((id) => !revoked.has(id.toLowerCase())).length
}

export function strategyMoveGuards(operatorFetch: OperatorFetch): { prepare: ForwardGuard; submit: ForwardGuard } {
  const { offered, mayChoose, approved, approvedAfter, store } = strategyGate(operatorFetch)
  const refused = (c: Context<AppEnv>, row: AccountRow, why: string) => {
    console.error(`strategy-move prepare refused for ${row.account_key}: ${why}`)
    return apiError(c, 502, 'Mamoru could not confirm what you are about to approve. Nothing was signed.', 'BUILD_MISMATCH')
  }

  /** The account on chain, or the answer that says it could not be read. */
  const chainOf = async (c: Context<AppEnv>, row: AccountRow): Promise<MoveChain | Response> => {
    const read = await readMoveChain(c.var.chainFetch, fundingRpcUrls(c.env, BASE), registryFor(BASE), row.address as Address)
    if (read) return read
    console.error(`strategy-move for ${row.account_key} not checked: no chain read`)
    return apiError(c, 503, 'Mamoru could not check this approval against the chain just now. Nothing was sent. Try again in a minute.', 'STRATEGY_CHECK_UNAVAILABLE')
  }

  const prepare: ForwardGuard = async (c, row, body) => {
    if (!(await offered(c, row)) || objectOf(body)?.policyId !== HOLD_POLICY) return notOffered(c)
    const may = await mayChoose(c, row, CHOICE, 'transaction')
    if (may instanceof Response) return may
    return async (answer) => {
      if (!answer || answer.status < 200 || answer.status >= 300) return null
      const tx = objectOf(answer.text)
      if (!tx) return refused(c, row, 'not JSON')
      const m = hashOf(row, tx.strategyMove)
      if ('why' in m) return refused(c, row, m.why)
      if (tx.chainId !== BASE || typeof tx.safe !== 'string' || tx.safe.toLowerCase() !== row.address.toLowerCase()) return refused(c, row, 'safe')
      if (typeof tx.safeTxHash !== 'string' || tx.safeTxHash.toLowerCase() !== m.hash) return refused(c, row, 'hash')
      const limits = limitsOf(m.input, Math.floor(c.var.now().getTime() / 1000))
      if (limits) return refused(c, row, limits)
      // The submit tells what the owner chose after this from its block's time, so that time has to be behind the answer.
      const ahead = preparedAt(m.input) * 1000 - c.var.now().getTime()
      if (ahead > BLOCK_AHEAD_MS) return refused(c, row, 'clock')
      if (ahead > 0) await wait(ahead + 1)
      const said = summaryMismatch(tx.summary, strategyMoveLines(m.input, registryFor(BASE)))
      if (said) return refused(c, row, said)
      // No session is left, whoever holds it. A guardian's pause ends with this approval, so the owner reads it before signing.
      const read = await chainOf(c, row)
      if (read instanceof Response) return read
      if (m.input.safeNonce !== read.nonce) return refused(c, row, 'nonce')
      const left = leftBy(m.input, read.enabled)
      if (left) return refused(c, row, `${left} enabled session(s) not revoked`)
      return read.paused === !!m.input.pauseEnds ? null : refused(c, row, `paused ${read.paused}, and it says otherwise`)
    }
  }

  const submit: ForwardGuard = async (c, row, body) => {
    if (!(await offered(c, row))) return notOffered(c)
    const db = c.env.DB
    const now = c.var.now()
    const sent = objectOf(body)
    const a = sent && assertionOf(sent)
    const m = sent && hashOf(row, sent.strategyMove)
    if (!a || !m || 'why' in m) return apiError(c, 400, 'Bad request.', 'BAD_REQUEST')
    const limits = limitsOf(m.input, Math.floor(now.getTime() / 1000))
    if (limits) return limits === 'validity' ? expired(c) : apiError(c, 400, 'Bad request.', 'BAD_REQUEST')
    // Already this account's choice: whether the transaction left is the operator's to say, and it checks the signature
    // as in any other. Nothing is written again. Not after another choice: it may never have left.
    const kept = await db.prepare('SELECT id, account_key, env FROM account_strategies WHERE proof_id = ?').bind(m.hash).first<{ id: number; account_key: string; env: string }>()
    if (kept && (kept.account_key !== row.account_key.toLowerCase() || kept.env !== row.env)) return used(c)
    if (kept) return (await approvedAfter(db, row, kept.id)) ? expired(c) : async () => null
    const may = await mayChoose(c, row, CHOICE, 'transaction')
    if (may instanceof Response) return may
    // Prepared before the last thing the owner did: another choice (S-12), another transaction, or a guardian's pause they
    // did not read of. The chain's clock is not this one: never later than now.
    const since = new Date(Math.min(preparedAt(m.input) * 1000, now.getTime()))
    if (await approvedAfter(db, row, since)) return expired(c)
    const read = await chainOf(c, row)
    if (read instanceof Response) return read
    if (m.input.safeNonce !== read.nonce || read.paused !== !!m.input.pauseEnds || leftBy(m.input, read.enabled)) return expired(c)
    const proof = await approved(c, row, a, b64url(hexToBytes(m.hash)), may)
    if (proof instanceof Response) return proof
    return async (answer) => {
      if (answer && nothingSent(answer)) return null
      // Taken, or nobody can say: the owner chose it, and until the account runs it nothing is bought (HB-16). The answer
      // stays the operator's.
      const written = async (waits: readonly number[]): Promise<boolean> => {
        for (const ms of waits) {
          if (ms) await wait(ms)
          try {
            const view = await store(db, row, CHOICE, { kind: 'transaction', id: m.hash, json: { transaction: m.input, ...proof } }, now, since)
            if (!view) console.warn(`strategy-move: ${row.account_key} approved another choice meanwhile: that one stays`)
            return true
          } catch (e) {
            console.error(`strategy-move: the choice of ${row.account_key} was not stored: ${e instanceof Error ? e.message : String(e)}`)
          }
        }
        return false
      }
      if (await written(STORE_MS)) return null
      // Lost for good, the account keeps the strategy it had, buys no bitcoin, and its owner chooses again (ST-03). Said now:
      // a database that hangs could take all the time the Worker has left.
      console.error(`[alert] strategy-move: ${row.account_key} signed ${CHOICE.policyId} and the choice is not stored: unless the log says it was later, its owner has to choose again`)
      const later = written(STORE_LATER_MS).then((ok) => ok && console.log(`strategy-move: the choice of ${row.account_key} is settled after all`))
      try {
        c.executionCtx.waitUntil(later)
      } catch {
        // No ExecutionContext in this runtime (e.g. tests): it runs detached.
      }
      return null
    }
  }

  return { prepare, submit }
}
