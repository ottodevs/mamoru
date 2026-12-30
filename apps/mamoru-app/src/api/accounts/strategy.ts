import { Hono, type Context } from 'hono'
import type { Address, FundingView, MoneyMap, StrategyChallenge, StrategyChoiceView, StrategyView } from '@mamoru/domain'
import { accountSecurity } from '@mamoru/account/security'
import { conservadorLiveV7, conservadorLiveV8, conservadorLiveV9, strategyCovers, V9_CHOSEN_FROM } from '@mamoru/policy'
import type { AppEnv } from '../context.ts'
import type { Db } from '../env.ts'
import { accountNotFound, apiError } from '../errors.ts'
import { accountFlagsFor } from '../ops-flags.ts'
import { SLEEVE_KEY } from '../onboarding/account.ts'
import { ownedSleeve } from '../sleeves.ts'
import { b64url, issueChallenge, openChallenge } from '../auth/challenge.ts'
import { assertionOf, readBody, verifyOwner, type AssertionBody } from '../auth/owner-assertion.ts'
import { site } from '../auth/routes.ts'
import { signerOf, signingKey } from '../auth/signer.ts'
import { sha256 } from '../auth/webauthn.ts'
import { approvalsOf, approvingPasskeys, cannotApprove, credentialsThatApprove } from './approver.ts'
import { statusForRules } from './guardian.ts'
import { operatorGet, type OperatorFetch } from './operator.ts'
import type { AccountRow } from './store.ts'

// otto/mamoru#617 (spec 019 ST-02, ST-03, ST-10, ST-16, ST-17): an owner chooses the strategy of the account.
//
// A session never changes a strategy. A choice is one passkey assertion, by a passkey that approves for the account and
// owns its Safe now, over a challenge that is the hash of the whole choice: the site, the account, its environment, the
// strategy, the policy it names and a nonce this server issued. What is kept with the choice (proof_json) is all it takes to check it
// again without this server. Nothing goes on chain and no operator is sent the choice: it pulls the choices with the engine
// settings (engine-settings.ts).
//
// Both the challenge and the choice ask first whether the account may choose at all, each with reads of its own: the policy
// it runs and its guardian status, from the operator, now. Anything that could not be read refuses.

const BASE = 8453
/** ST-02: the policies `100% vault` is offered on, those that hold Stable in vaults. */
const OFFERED_ON: ReadonlySet<string> = new Set([conservadorLiveV7, conservadorLiveV8, conservadorLiveV9].filter(strategyCovers).map((p) => p.policyId))

/** The policy `70 / 30` is (otto/mamoru#618), the only one a choice may name. */
export const HOLD_POLICY = conservadorLiveV9.policyId

export type Choice = { strategy: 'vault'; policyId: null } | { strategy: 'policy'; policyId: string }

/** The choice a body names, or null when it names none. A policy is only an id here: whether it is offered is decided later. */
function choiceOf(body: Record<string, unknown>): Choice | null {
  const { strategy, policyId } = body
  if (strategy === 'vault') return policyId === undefined || policyId === null ? { strategy, policyId: null } : null
  if (strategy === 'policy') return typeof policyId === 'string' && /^[a-z0-9-]{1,64}$/.test(policyId) ? { strategy, policyId } : null
  return null
}

/** What the passkey approves, one field per line; none of them can hold a line break. The passkey signs its hash. */
const messageOf = (p: { origin: string; row: AccountRow; choice: Choice; nonce: string; exp: number }): string =>
  ['mamoru:strategy:v1', p.origin, keyOf(p.row), p.row.env, p.choice.strategy, p.choice.policyId ?? '', p.nonce, p.exp].join('\n')

const challengeOf = async (message: string): Promise<string> => b64url(await sha256(message))

/** As the table keeps it. */
const keyOf = (row: Pick<AccountRow, 'account_key'>): string => row.account_key.toLowerCase()

/** Money under this on another chain is what a return home leaves behind, not money that is invested there. */
const LEFT_BEHIND_USDC = 1_000_000n
/** The account has money on another chain, or on its way to one. */
const elsewhere = (money: MoneyMap | undefined): boolean =>
  !!money && (money.chains.some((m) => m.chainId !== BASE && BigInt(m.totalUsdc) >= LEFT_BEHIND_USDC) || money.inFlight.some((m) => m.to !== BASE && m.stage !== 'failed'))

type ChoiceRow = { id: number; strategy: 'vault' | 'policy'; policy_id: string | null; approved_at: string }
const viewOf = (r: ChoiceRow): StrategyChoiceView => ({ id: r.id, strategy: r.strategy, policyId: r.policy_id, approvedAt: r.approved_at })

/** How many choices an answer carries: the newest is the one in force, the rest are for History. */
const CHOICES_SHOWN = 50
/** The choices of the account where it is now (ST-04), newest first, and whether its owner kept the pools: one statement each. */
const choicesIn = (db: Db, row: AccountRow, limit = CHOICES_SHOWN) => db.prepare('SELECT id, strategy, policy_id, approved_at FROM account_strategies WHERE account_key = ? AND env = ? ORDER BY id DESC LIMIT ?').bind(keyOf(row), row.env, limit)
const keptIn = (db: Db, row: AccountRow) => db.prepare('SELECT kept_at FROM account_strategy_kept WHERE account_key = ? AND env = ?').bind(keyOf(row), row.env)
const viewFrom = (rows: unknown[], [kept]: unknown[]): StrategyView => {
  const choices = (rows as ChoiceRow[]).map(viewOf)
  return { choice: choices[0] ?? null, keptPools: !!kept, choices }
}

const badRequest = (c: Context) => apiError(c, 400, 'Bad request.', 'BAD_REQUEST')
export const notOffered = (c: Context) => apiError(c, 409, 'This strategy is not available for your account.', 'STRATEGY_NOT_OFFERED')
export const used = (c: Context) => apiError(c, 409, 'This approval was already used.', 'STRATEGY_CHALLENGE_USED')
const sameOwners = (a: readonly string[], b: readonly string[]): boolean => [...a].map((o) => o.toLowerCase()).sort().join() === [...b].map((o) => o.toLowerCase()).sort().join()
const noStore = { 'cache-control': 'no-store' }

/**
 * What every choice goes through, with an assertion (below) or with the signed transaction of the first `70 / 30`
 * (strategy-move.ts): whether the account is offered one, whether it may make this one now, whether its owner approved it,
 * and the row it becomes.
 */
export function strategyGate(operatorFetch: OperatorFetch) {
  /** ST-16: the flag covers the account. It is the Base account: a strategy is of one Safe, and never of a Monad sleeve. */
  const offered = async (c: Context<AppEnv>, row: AccountRow): Promise<boolean> => {
    const flags = await accountFlagsFor(c.env.DB, ['strategies'], { accountKey: row.account_key, address: row.address, env: row.env })
    return !!flags.strategies && row.chain_id === BASE && !row.remote_json
  }

  /**
   * ST-02, ST-17: whether the account may make this choice now, and the credentials that can approve it; else the refusal.
   * The policy and the guardian status are the operator's, read for this request. The security is counted as the Security
   * panel counts it (accounts/guardian.ts): a second passkey only when it approves on every Safe of the account.
   */
  const mayChoose = async (c: Context<AppEnv>, row: AccountRow, choice: Choice, by: 'assertion' | 'transaction' = 'assertion'): Promise<{ credentialIds: string[]; owners: string[] } | Response> => {
    // ST-02: `policy` is the version of otto/mamoru#618 and nothing else.
    if (choice.strategy === 'policy' && choice.policyId !== HOLD_POLICY) return notOffered(c)
    const [funding, guardian, passkeys, approvals, inForce] = await Promise.all([
      operatorGet(c, operatorFetch, row, 'funding') as Promise<Partial<FundingView> | null>,
      operatorGet(c, operatorFetch, row, 'guardian'),
      approvingPasskeys(c, row),
      approvalsOf(c, row, 'owner'),
      choicesIn(c.env.DB, row, 1).first<ChoiceRow>(),
    ])
    if (!funding) return apiError(c, 503, 'Mamoru could not read your account just now. Nothing changed. Try again.', 'OPERATOR_UNAVAILABLE')
    // Not running, or on a policy with no vault: nothing would carry the choice out.
    const runs = funding.approval?.policyId ?? ''
    if (!OFFERED_ON.has(runs)) return notOffered(c)
    // `70 / 30` takes the signed transaction that puts the account on its policy, and an assertion once it runs it.
    if (choice.strategy === 'policy' && !(by === 'transaction' ? V9_CHOSEN_FROM.has(runs) : runs === HOLD_POLICY)) return notOffered(c)
    if (choice.strategy === 'policy' && elsewhere(funding.money)) return apiError(c, 409, 'Part of your money is on another network. Bring it home first, then choose this strategy.', 'FUNDS_ON_MONAD')

    const unread = () => apiError(c, 503, 'Mamoru could not check the ways back into your account just now. Nothing changed. Try again.', 'STRATEGY_SECURITY_NOT_READ')
    if (!guardian) return unread()
    const status = await statusForRules(c.env, row, { status: 200, text: JSON.stringify(guardian), type: '' }, passkeys?.counted)
    if (!status) return unread()
    const security = accountSecurity(status, undefined)
    if (!security.known || status.state !== 'deployed' || status.chainId !== BASE || status.safe.toLowerCase() !== row.address.toLowerCase()) return unread()
    if (security.reason === 'recovery-waiting') return apiError(c, 409, 'A recovery of your account is waiting. Cancel it or let it finish, then choose.', 'RECOVERY_PENDING')
    // otto/mamoru#615: another passkey would not lift this one, so it is not asked for.
    if (security.reason === 'unknown-module') return apiError(c, 409, 'A contract Mamoru does not know can act on your account. Nothing changed. Contact support.', 'UNKNOWN_MODULE')
    // The owner can take it off the account: the notice says it first, and so does this.
    if (security.reason === 'unknown-guardian') return apiError(c, 409, 'A guardian Mamoru does not know can start a recovery of your account. Remove it in Settings first, then choose.', 'UNKNOWN_GUARDIAN')
    if (security.reason === 'held-by-others') return apiError(c, 409, 'Your account is held by signers Mamoru does not know. Nothing changed.', 'SIGNER_NOT_OWNER')
    // A passkey that was not counted because a Safe of the account did not answer is not one that is missing. Nor is one
    // when `passkeys` could not say (null) and the flag it depends on is on (`approvals`).
    if (security.level < 1 && (passkeys ? passkeys.unread : approvals)) return unread()
    if (security.level < 1) return apiError(c, 409, 'Add a second way back into your account first, then choose.', 'STRATEGY_NEEDS_WAY_BACK')
    // ST-02: the one in force. A row of `70 / 30` is not in force on an account that does not run its policy yet.
    if (inForce && inForce.strategy === choice.strategy && inForce.policy_id === choice.policyId && by === 'assertion') return apiError(c, 409, 'Your account already runs this strategy.', 'STRATEGY_IN_FORCE')
    // One passkey approves a choice, so it has to be enough to approve anything else.
    const credentialIds = security.threshold === 1 ? credentialsThatApprove(approvals, row, status.owners as Address[]) : []
    return credentialIds.length ? { credentialIds, owners: status.owners } : cannotApprove(c)
  }

  /** Whether `a` is an approval of `challenge` by a passkey that may approve this choice: what is kept of it, or the refusal. */
  const approved = async (c: Context<AppEnv>, row: AccountRow, a: AssertionBody, challenge: string, may: { credentialIds: string[]; owners: string[] }): Promise<Record<string, unknown> | Response> => {
    if (!may.credentialIds.includes(a.credentialId)) return cannotApprove(c)
    const db = c.env.DB
    const { origin, rpId } = site(c)
    // The same credential, as a sign-in reads it: its key and its counter. And the Safe's owners as two providers say now,
    // which a sign-in asks for only when they changed: this is about money, so it always does.
    const { signer, unread } = await signerOf(c, a.credentialId, 'always')
    const notRead = () => apiError(c, 503, 'Mamoru could not read who approves for your account just now. Nothing changed. Try again.', 'SIGNER_NOT_READ')
    if (unread) return notRead()
    if (!signer || signer.row.account_key !== row.account_key) return cannotApprove(c)
    // The ways back in were counted on the operator's owners: they must be these too.
    if (!signer.seen || !sameOwners(signer.seen.owners, may.owners)) return notRead()
    const { why } = await verifyOwner(db, a, { challenge, origin, rpId }, signer.row, signingKey(db, signer, true))
    if (why) {
      console.warn(`strategy: approval refused for ${row.account_key}: ${why}`)
      return apiError(c, 400, 'Mamoru could not check this approval. Nothing changed. Try again.', 'STRATEGY_PROOF_REFUSED')
    }
    // What was checked, as it came.
    return { rpId, passkey: { kind: signer.kind, credentialId: a.credentialId, x: signer.x, y: signer.y }, authenticatorData: b64url(a.authenticatorData), clientDataJSON: b64url(a.clientDataJSON), signature: b64url(a.signature) }
  }

  /**
   * The choice, written and read back in one transaction. Null: nothing was written, because its proof is already a choice
   * (`proof_id` is unique) or the owner approved another one after `since` (ST-04: a row is written when the operator
   * answered, and that can be after a later approval; the newest approval wins, not the newest answer).
   */
  const store = async (db: Db, row: AccountRow, choice: Choice, proof: { kind: 'assertion' | 'transaction'; id: string; json: Record<string, unknown> }, at: Date, since: Date = at): Promise<StrategyView | null> => {
    const write = db
      .prepare(
        `INSERT INTO account_strategies (account_key, env, strategy, policy_id, approved_at, proof_kind, proof_id, proof_json) SELECT ?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8
         WHERE NOT EXISTS (SELECT 1 FROM account_strategies WHERE account_key = ?1 AND env = ?2 AND approved_at > ?9)
         ON CONFLICT(proof_id) DO NOTHING RETURNING id`,
      )
      .bind(keyOf(row), row.env, choice.strategy, choice.policyId, at.toISOString(), proof.kind, proof.id, JSON.stringify(proof.json), since.toISOString())
    const [made, inForce, kept] = await db.batch([write, choicesIn(db, row), keptIn(db, row)])
    if (!made!.results.length) return null
    console.log(`strategy: ${row.account_key} (${row.env}) chose ${choice.policyId ?? choice.strategy} by ${proof.kind}, choice ${(made!.results[0] as { id: number }).id}`)
    return viewFrom(inForce!.results, kept!.results)
  }

  /** Whether the owner approved any choice for the account after `since`: a time, or another choice. */
  const approvedAfter = async (db: Db, row: AccountRow, since: Date | number): Promise<boolean> =>
    !!(await db.prepare(`SELECT 1 AS later FROM account_strategies WHERE account_key = ? AND env = ? AND ${typeof since === 'number' ? 'id' : 'approved_at'} > ? LIMIT 1`).bind(keyOf(row), row.env, typeof since === 'number' ? since : since.toISOString()).first())

  return { offered, mayChoose, approved, approvedAfter, store }
}

export function strategyRoutes(operatorFetch: OperatorFetch) {
  const routes = new Hono<AppEnv>()
  const { offered, mayChoose, approved, store } = strategyGate(operatorFetch)

  /** The signed-in owner's account for the path's key, or a response that says why not. */
  const ownRow = async (c: Context<AppEnv>): Promise<AccountRow | Response> => {
    const session = await c.var.auth.current(c)
    if (!session) return apiError(c, 401, 'Sign in first.', 'AUTH_REQUIRED')
    const accountKey = c.req.param('accountKey') ?? ''
    if (!SLEEVE_KEY.test(accountKey)) return accountNotFound(c)
    const row = await ownedSleeve(c, session.userId, accountKey)
    if (!row) return accountNotFound(c)
    c.set('accountKey', row.account_key)
    return row
  }

  /** That account, when it is offered a choice. */
  const offeredRow = async (c: Context<AppEnv>): Promise<AccountRow | Response> => {
    const row = await ownRow(c)
    return row instanceof Response || (await offered(c, row)) ? row : notOffered(c)
  }

  // What the account chose, whatever the flag says: turning it off changes nothing an account runs.
  routes.get('/:accountKey/strategy', async (c) => {
    const row = await ownRow(c)
    if (row instanceof Response) return row
    const [choice, kept] = await c.env.DB.batch([choicesIn(c.env.DB, row), keptIn(c.env.DB, row)])
    return c.json(viewFrom(choice!.results, kept!.results), 200, noStore)
  })

  // ST-10: "Keep my pools" is the answer to the notice, not a choice: a session is enough, and nothing about the account changes.
  routes.post('/:accountKey/strategy/keep', async (c) => {
    const row = await offeredRow(c)
    if (row instanceof Response) return row
    const db = c.env.DB
    const keep = db.prepare('INSERT INTO account_strategy_kept (account_key, env, kept_at) VALUES (?, ?, ?) ON CONFLICT(account_key, env) DO NOTHING').bind(keyOf(row), row.env, c.var.now().toISOString())
    // One transaction, as below: it is written and answered, or neither.
    const [, choice, kept] = await db.batch([keep, choicesIn(db, row), keptIn(db, row)])
    return c.json(viewFrom(choice!.results, kept!.results), 200, noStore)
  })

  routes.post('/:accountKey/strategy/challenge', async (c) => {
    const row = await offeredRow(c)
    if (row instanceof Response) return row
    const body = await readBody(c)
    const choice = body && choiceOf(body)
    if (!choice) return badRequest(c)
    const may = await mayChoose(c, row, choice)
    if (may instanceof Response) return may
    const { origin, rpId } = site(c)
    const { challenge: nonce, token, expiresAt } = await issueChallenge(c.var.settings.sessionSecret, rpId, c.var.now(), 'strategy')
    const message = messageOf({ origin, row, choice, nonce, exp: Date.parse(expiresAt) / 1000 })
    const out: StrategyChallenge = { challenge: await challengeOf(message), token, rpId, expiresAt, credentialIds: may.credentialIds }
    return c.json(out, 200, noStore)
  })

  routes.post('/:accountKey/strategy', async (c) => {
    const row = await offeredRow(c)
    if (row instanceof Response) return row
    const db = c.env.DB
    const body = await readBody(c)
    const now = c.var.now()
    const choice = body && choiceOf(body)
    const a = body && assertionOf(body)
    if (!choice || !a) return badRequest(c)
    const { origin, rpId } = site(c)
    const opened = await openChallenge(c.var.settings.sessionSecret, rpId, body.token, now, 'strategy')
    if (!opened) return apiError(c, 409, 'This approval expired. Nothing changed. Approve it again.', 'STRATEGY_CHALLENGE_EXPIRED')
    // The challenge is made again from this account and this choice: an assertion over any other one does not pass.
    const message = messageOf({ origin, row, choice, nonce: opened.challenge, exp: opened.exp })
    const challenge = await challengeOf(message)
    // Asked before the assertion is checked too: sent again, a passkey that counts its signatures would look like a copy.
    if (await db.prepare('SELECT 1 AS used FROM account_strategies WHERE proof_id = ?').bind(challenge).first()) return used(c)
    const may = await mayChoose(c, row, choice)
    if (may instanceof Response) return may
    const proof = await approved(c, row, a, challenge, may)
    if (proof instanceof Response) return proof
    const view = await store(db, row, choice, { kind: 'assertion', id: challenge, json: { message, ...proof } }, now)
    if (!view) return used(c)
    return c.json(view, 200, noStore)
  })

  return routes
}
