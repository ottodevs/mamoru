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
import { readStopChain } from './stop-reads.ts'
import type { AccountRow } from './store.ts'
import { HOLD_POLICY, notOffered, strategyGate, used, type Choice } from './strategy.ts'

// otto/mamoru#618 (spec 020 HB-03, spec 019 ST-03): the first `70 / 30` of an account is one signature, the owner
// transaction that puts it on that policy. The two routes are forwarded to the operator like any other owner transaction
// (operator.ts); this is what goes around them.
//
// Prepare: the account may choose (the same gate as a choice with an assertion), and what the operator answers is passed on
// only when this Worker builds the same transaction from the same input. Submit: the app sends that input back with the
// signature, the transaction is built again, the assertion is checked over its hash as a choice's is, and the choice is
// stored once the operator took it. The proof kept is the input and the assertion: all it takes to check it again.

const BASE = 8453
/** How far from now a prepared validity may start: the operator counts from the block it read. */
const CLOCK_SLACK_S = 600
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

/** What the builder cannot know of an input it accepts: that the approval starts now, lasts what the policy says and is for no more than a cap can be. */
function limitsOf(input: StrategyMoveInput, now: number): string | null {
  if (Math.abs(input.validAfter - now) > CLOCK_SLACK_S || input.validUntil - now > strategyMovePolicy(input.policyId, registryFor(BASE)).session.validitySeconds + CLOCK_SLACK_S) return 'validity'
  return BigInt(input.capUsdc) > BigInt(ENGINE_SETTINGS_BOUNDS.capUsdc.max) * 1_000_000n ? 'cap' : null
}

/**
 * Whether a refusal of the operator says that nothing was sent. Each of its own has a code; its unexpected error, and what
 * stands in front of it (a tunnel, a proxy), may come after the transaction left.
 */
function nothingSent(answer: { status: number; text: string }): boolean {
  if (answer.status < 400) return false
  const code = objectOf(answer.text)?.code
  return typeof code === 'string' && code !== 'OPERATOR_ERROR'
}

export function strategyMoveGuards(operatorFetch: OperatorFetch): { prepare: ForwardGuard; submit: ForwardGuard } {
  const { offered, mayChoose, approved, store } = strategyGate(operatorFetch)
  const refused = (c: Context<AppEnv>, row: AccountRow, why: string) => {
    console.error(`strategy-move prepare refused for ${row.account_key}: ${why}`)
    return apiError(c, 502, 'Mamoru could not confirm what you are about to approve. Nothing was signed.', 'BUILD_MISMATCH')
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
      const said = summaryMismatch(tx.summary, strategyMoveLines(m.input, registryFor(BASE)))
      if (said) return refused(c, row, said)
      // A session it left on the Safe would go on under limits of another strategy, whoever holds it.
      const read = await readStopChain(c.var.chainFetch, fundingRpcUrls(c.env, BASE), registryFor(BASE), row.address as Address, [])
      if (!read) {
        console.error(`strategy-move prepare for ${row.account_key} not checked: no chain read`)
        return apiError(c, 503, 'Mamoru could not check this approval against the chain just now. Nothing was signed. Try again in a minute.', 'STRATEGY_CHECK_UNAVAILABLE')
      }
      const revoked = new Set(m.input.revokes.map((id) => id.toLowerCase()))
      const left = read.enabled.filter((id) => !revoked.has(id.toLowerCase())).length
      return left ? refused(c, row, `${left} enabled session(s) not revoked`) : null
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
    if (await db.prepare('SELECT 1 AS used FROM account_strategies WHERE proof_id = ?').bind(m.hash).first()) return used(c)
    const may = await mayChoose(c, row, CHOICE, 'transaction')
    if (may instanceof Response) return may
    const proof = await approved(c, row, a, b64url(hexToBytes(m.hash)), may)
    if (proof instanceof Response) return proof
    return async (answer) => {
      if (answer && nothingSent(answer)) return null
      // Taken, or nobody can say: the owner chose it, and until the account runs it nothing is bought (HB-16). The answer
      // stays the operator's. With the row lost, the owner chooses again with one more approval once the account is there.
      try {
        await store(db, row, CHOICE, { kind: 'transaction', id: m.hash, json: { transaction: m.input, ...proof } }, now)
      } catch (e) {
        console.error(`strategy-move: the choice of ${row.account_key} was not stored: ${e instanceof Error ? e.message : String(e)}`)
      }
      return null
    }
  }

  return { prepare, submit }
}
