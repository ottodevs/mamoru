import { Hono, type Context } from 'hono'
import { getAddress, isAddress, isAddressEqual, toHex, type Hex } from 'viem'
import { RECOVERY_REQUEST_REFUSALS, SUPPORTED_CHAINS, type Address, type RecoveryProgressView } from '@mamoru/domain'
import { preparedModule, preparedWaitMismatch, recoveryHash, recoveryModule, setUpWaitSeconds } from '@mamoru/account/guardian'
import { registryFor } from '@mamoru/registry'
import { addressOrNull, parsePasskeyKey, RECOVERY_PROOF_MAX_AGE_MS, recoveryPasskeyOwner, verifyRecoveryRequestProof } from '@mamoru/account/guardian/recovery'
import type { AppEnv } from '../context.ts'
import { liveFunds, operatorUrlFor } from '../env.ts'
import { apiError } from '../errors.ts'
import { envOfHostname } from '../accounts/env-of-host.ts'
import type { AccountRow } from '../accounts/store.ts'
import { accountContext, base64url, MAX_BODY_BYTES, OPERATOR_TIMEOUT_MS, operatorSignature, type OperatorFetch } from '../accounts/operator.ts'
import { allow, ipKey, RECOVERY_PER_IP, RECOVERY_UNFOUND_PER_IP } from '../auth/rate-limit.ts'
import { site } from '../auth/routes.ts'
import { guardianRecoveryOffered } from '../ops-flags.ts'
import { verifyOpsRequest } from '@mamoru/operator-auth'
import { BASE } from '../sleeves.ts'
import { attemptOf, credentialFree, credentialOnSecondPasskey, nameNewPasskey, newPasskeyProof, recoveryOnSafe, unboundFinishedRecovery } from './binding.ts'
import { recoveryWaitOf } from './wait.ts'

// otto/mamoru#497: a recovery with the recovery file, which is a guardian of the account's recovery module
// (otto/mamoru#512): after the module's wait a NEW passkey (its SafeWebAuthnSignerProxy, #496) becomes the owner, unless the live
// passkey cancels during the wait. Whoever asks has lost the passkey: there is no session. What stands in for one:
//
// 1. challenge: names the account by its Safe address; the Worker issues a nonce, single use, bound to that account, for
//    RECOVERY_CHALLENGE_TTL_MS. Bounded per IP bucket (never per account: a stranger could then lock the owner out).
// 2. prepare: the recovery file's signature (personal_sign) over `recoveryRequestMessage`: this site, the account, the
//    file's address, the new passkey's owner address, the chains, the nonce. The nonce is spent first, the text checked,
//    then the operator is asked to hold the module's EIP-712 request (it checks the text again and reads the chain). Its
//    answer is rebuilt here: this Safe, this chain, this file, this owner, and the hash of that request.
// 3. request: the file's EIP-712 signature over that request, passed to the operator, which checks it, simulates and
//    sends; the started recovery is recorded with the new passkey's credential.
//
// 4. progress: how it stands, for the device that holds the nonce of its challenge.
//
// Only Base home accounts in the /ops flag `guardian_recovery` (default off), each on the site it was made on. While it names
// nobody (on app: while it is not on for everyone) no recovery is asked for: a 404 after the IP's budget and the flags, and no
// account and no chain is read. While it does, spec 018 RC-25: whoever has not shown the file of a named account gets, for any
// address, the same answers after the same reads. A challenge says nothing of the address; "not offered" comes after the
// file's text, the same for an address Mamoru does not know, an account that is not named, and a file that is not its guardian.

/** How long an issued challenge can be answered (the operator accepts a request text as old as this, no older). */
export const RECOVERY_CHALLENGE_TTL_MS = RECOVERY_PROOF_MAX_AGE_MS

type ChallengeRow = {
  nonce: string
  account_key: string
  issued_at: string
  expires_at: number
  used_at: number | null
  guardian: string | null
  new_owner: string | null
  credential_id: string | null
  passkey_x: string | null
  passkey_y: string | null
  prepare_id: string | null
  /** The wait the challenge said (otto/mamoru#615). Null: from before it was kept. */
  wait_seconds: number | null
}

function randomNonce(): string {
  const b = new Uint8Array(32)
  crypto.getRandomValues(b)
  let bin = ''
  for (const x of b) bin += String.fromCharCode(x)
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}

const CREDENTIAL = /^[A-Za-z0-9_-]{16,1024}$/
/** What `randomNonce` makes. */
const NONCE = /^[A-Za-z0-9_-]{43}$/

/** What the operator's prepare must be, rebuilt here: on `on`, the module two providers say the Safe has on, with its wait. Null when it is exactly that; otherwise why not. */
export function recoveryPreparedMismatch(row: Pick<AccountRow, 'address' | 'chain_id'>, guardian: Address, newOwner: Address, body: unknown, on: Address): string | null {
  if (typeof body !== 'object' || body === null) return 'no body'
  const b = body as { prepareId?: unknown; chainId?: unknown; safe?: unknown; guardian?: unknown; newOwner?: unknown; recoveryNonce?: unknown; recoveryHash?: unknown; module?: unknown; waitSeconds?: unknown }
  if (typeof b.prepareId !== 'string' || !/^[0-9a-f]{32}$/.test(b.prepareId)) return 'prepareId'
  if (b.chainId !== row.chain_id) return 'another chain'
  if (typeof b.safe !== 'string' || !isAddress(b.safe, { strict: false }) || !isAddressEqual(b.safe, row.address)) return 'another Safe'
  if (typeof b.guardian !== 'string' || !isAddress(b.guardian, { strict: false }) || !isAddressEqual(b.guardian, guardian)) return 'another guardian'
  if (typeof b.newOwner !== 'string' || !isAddress(b.newOwner, { strict: false }) || !isAddressEqual(b.newOwner, newOwner)) return 'another owner'
  if (typeof b.recoveryNonce !== 'string' || !/^[0-9]{1,30}$/.test(b.recoveryNonce)) return 'nonce'
  const module = preparedModule(b.module, registryFor(row.chain_id))
  if (!module) return 'not a recovery module'
  if (!isAddressEqual(module, on)) return 'another recovery module than the Safe has on'
  if (preparedWaitMismatch(b, registryFor(row.chain_id))) return 'another wait than its module has'
  const want = recoveryHash({ chainId: row.chain_id, safe: row.address, newOwners: [newOwner], nonce: BigInt(b.recoveryNonce), module })
  if (typeof b.recoveryHash !== 'string' || b.recoveryHash.toLowerCase() !== want.toLowerCase()) return 'recoveryHash'
  return null
}

const chainName = (chainId: number) => SUPPORTED_CHAINS.find((c) => c.chainId === chainId)?.name ?? `chain ${chainId}`
const STATES: readonly RecoveryProgressView['state'][] = ['staging', 'unsettled', 'waiting', 'home_ready', 'bound', 'split', 'ended', 'taken', 'dropped']
const TARGETS: readonly RecoveryProgressView['targets'][number]['state'][] = ['staged', 'sending', 'unsettled', 'waiting', 'done', 'cancelled', 'left-behind', 'taken', 'open']
const unix = (v: unknown): v is string | null => v === null || (typeof v === 'string' && /^[0-9]{1,12}$/.test(v))

/**
 * What the operator says of a recovery, for the page: null when it is not that shape. The new passkey signs in only once this
 * Worker was told and bound it (`bound`): until then the page is not told that it opens the account.
 */
export function recoveryProgressView(said: unknown, bound: boolean): RecoveryProgressView | null {
  const p = said as Partial<Record<keyof RecoveryProgressView, unknown>> | null | undefined
  if (typeof p !== 'object' || p === null || !STATES.includes(p.state as never) || typeof p.startedAt !== 'string' || !unix(p.readyAt) || !Array.isArray(p.targets) || !p.targets.length) return null
  const targets: RecoveryProgressView['targets'] = []
  for (const t of p.targets as Record<string, unknown>[]) {
    if (typeof t?.chainId !== 'number' || typeof t.safe !== 'string' || !isAddress(t.safe, { strict: false }) || !TARGETS.includes(t.state as never) || !unix(t.executeAfter) || typeof t.waitSeconds !== 'number') return null
    targets.push({ chainId: t.chainId, network: chainName(t.chainId), safe: getAddress(t.safe), state: t.state as (typeof TARGETS)[number], executeAfter: t.executeAfter, waitSeconds: t.waitSeconds })
  }
  const state = p.state as RecoveryProgressView['state']
  const opens = state === 'home_ready' || state === 'bound' || state === 'split'
  return { state: opens && !bound ? 'waiting' : state, startedAt: p.startedAt, readyAt: p.readyAt, targets, leftOut: [] }
}

/** The operator refused the request, by one of the codes that mean that nothing was sent. */
function refusedRequest(r: { status: number; text: string }): boolean {
  if (r.status < 400 || r.status >= 500) return false
  try {
    return RECOVERY_REQUEST_REFUSALS.includes((JSON.parse(r.text) as { code?: string } | null)?.code ?? '')
  } catch {
    return false
  }
}

export function recoveryRoutes(operatorFetch: OperatorFetch) {
  const routes = new Hono<AppEnv>()

  const readJson = async (c: Context<AppEnv>): Promise<Record<string, unknown> | Response> => {
    const declared = Number(c.req.header('content-length') ?? '0')
    if (declared > MAX_BODY_BYTES) return apiError(c, 413, 'Request body too large.', 'BODY_TOO_LARGE')
    const text = await c.req.text()
    if (new TextEncoder().encode(text).byteLength > MAX_BODY_BYTES) return apiError(c, 413, 'Request body too large.', 'BODY_TOO_LARGE')
    try {
      const v = JSON.parse(text || '{}') as unknown
      return typeof v === 'object' && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : apiError(c, 400, 'Bad request.', 'BAD_REQUEST')
    } catch {
      return apiError(c, 400, 'Bad request.', 'BAD_REQUEST')
    }
  }

  const notOffered = (c: Context<AppEnv>) => apiError(c, 404, 'No recovery with a recovery file is offered for this account.', 'RECOVERY_NOT_OFFERED')

  /**
   * The address the body names, asked on one of our two sites and within the IP bucket's budget; otherwise a response. Counts one
   * attempt for the IP bucket either way. `row`: its Base home account, when `guardian_recovery` covers it; whoever asks is not
   * told that it is missing until the file has signed. `key`: whose a nonce is, the account's or the address itself.
   */
  const named = async (c: Context<AppEnv>, body: Record<string, unknown>): Promise<{ safe: Address; key: string; row: AccountRow | null; domain: string } | Response> => {
    const host = new URL(c.req.url).host
    const env = envOfHostname(new URL(c.req.url).hostname)
    if (!env) return notOffered(c)
    const db = c.env.DB
    const ip = c.req.header('cf-connecting-ip') ?? 'unknown'
    if (!(await allow(db, await ipKey(c.var.settings.sessionSecret, ip, 'rcv'), RECOVERY_PER_IP, c.var.now()))) return apiError(c, 429, 'Too many recovery requests from this network. Wait a few minutes.', 'RECOVERY_RATE_LIMITED')
    const safe = addressOrNull(body.account)
    if (!safe) return apiError(c, 400, 'Name the account by its address.', 'BAD_REQUEST')
    const offered = await guardianRecoveryOffered(db, env)
    if (!offered) return notOffered(c)
    const row = await db.prepare('SELECT * FROM accounts WHERE lower(address) = ? AND chain_id = ? AND remote_json IS NULL').bind(safe.toLowerCase(), BASE).first<AccountRow>()
    return { safe, key: row?.account_key ?? safe.toLowerCase(), row: row && offered({ accountKey: row.account_key, address: row.address, env: row.env }) ? row : null, domain: host }
  }

  /** A signed POST of `/api/accounts/<key>/<what>` at the operator of the row's chain. */
  const operatorPost = async (c: Context<AppEnv>, row: AccountRow, what: string, body: string): Promise<{ status: number; text: string; type: string } | Response> => {
    const env = c.env
    const operatorUrl = operatorUrlFor(env, row.chain_id)
    if (!liveFunds(env) || !env.OPERATOR_SECRET || !operatorUrl) return apiError(c, 503, 'The operator is not reachable. Nothing was sent. Try again.', 'OPERATOR_UNAVAILABLE')
    const path = `/api/accounts/${row.account_key}/${what}`
    const header = base64url(JSON.stringify(accountContext(row)))
    const ts = Math.floor(Date.now() / 1000).toString()
    const sig = await operatorSignature(env.OPERATOR_SECRET, 'POST', path, header, body, ts)
    try {
      const res = await operatorFetch(operatorUrl + path, {
        method: 'POST',
        headers: { 'x-mamoru-account': header, 'x-mamoru-sig': sig, 'x-mamoru-ts': ts, accept: 'application/json', 'content-type': 'application/json' },
        body,
        signal: AbortSignal.timeout(OPERATOR_TIMEOUT_MS),
      })
      return { status: res.status, text: await res.text(), type: res.headers.get('content-type') ?? 'application/json' }
    } catch (e) {
      console.error('operator unreachable', e instanceof Error ? e.message : String(e))
      return apiError(c, 503, 'The operator is not reachable. Nothing was sent. Try again.', 'OPERATOR_UNAVAILABLE')
    }
  }

  const pass = (r: { status: number; text: string; type: string }) => new Response(r.text, { status: r.status, headers: { 'content-type': r.type, 'cache-control': 'no-store' } })

  routes.post('/challenge', async (c) => {
    const body = await readJson(c)
    if (body instanceof Response) return body
    const a = await named(c, body)
    if (a instanceof Response) return a
    // otto/mamoru#615: the text the file signs says how long the wait is: of the module this account has on, read here (anyone
    // can: it is public). With none on, or two, nothing recovers it: the wait of new set-ups, and the prepare says no.
    const on = await recoveryOnSafe(c, { chain_id: BASE, address: a.safe })
    if (on === 'unread') return apiError(c, 503, 'The account could not be read just now. Try again in a minute.', 'CHAIN_UNREADABLE')
    const waitSeconds = on === 'none' ? await recoveryWaitOf(c, BASE, recoveryModule(registryFor(BASE))) : on.waitSeconds
    if (waitSeconds === null) return apiError(c, 503, 'The account could not be read just now. Try again in a minute.', 'CHAIN_UNREADABLE')
    const now = c.var.now().getTime()
    const db = c.env.DB
    // Swept for every account: unspent challenges, and spent ones that never named a passkey (a refused or failed prepare).
    // One that named a passkey is kept (the sign-in after the recovery reads it, even when the request's answer never came), also
    // when a later one took the name over: its own request can still land, and the page may ask by it.
    await db.prepare('DELETE FROM guardian_recovery_challenges WHERE new_owner IS NULL AND credential_id IS NULL AND expires_at < ?').bind(now - RECOVERY_CHALLENGE_TTL_MS).run()
    // No cap per account: anyone can name an account, so a cap there would let a stranger lock its owner out of recovery.
    // The IP bucket above bounds how many challenges anyone can hold.
    const nonce = randomNonce()
    const issuedAt = new Date(now).toISOString()
    const expiresAt = now + RECOVERY_CHALLENGE_TTL_MS
    await db.prepare('INSERT INTO guardian_recovery_challenges (nonce, account_key, issued_at, expires_at, wait_seconds) VALUES (?, ?, ?, ?, ?)').bind(nonce, a.key, issuedAt, expiresAt, waitSeconds).run()
    // rpId: the one the new passkey is created and asked with, and the one prepare verifies its assertion against.
    return c.json({ account: a.safe, chainIds: [BASE], domain: a.domain, waitSeconds, rpId: site(c).rpId, nonce, issuedAt, expiresAt: new Date(expiresAt).toISOString() }, 200, { 'cache-control': 'no-store' })
  })

  routes.post('/prepare', async (c) => {
    const body = await readJson(c)
    if (body instanceof Response) return body
    const a = await named(c, body)
    if (a instanceof Response) return a
    const nonce = typeof body.nonce === 'string' ? body.nonce : ''
    const guardian = addressOrNull(body.guardian)
    const np = body.newPasskey as { credentialId?: unknown } | undefined
    const key = parsePasskeyKey(np)
    const proof = body.proof as { message?: unknown; signature?: unknown } | undefined
    if (!nonce || !guardian || !key || typeof np?.credentialId !== 'string' || !CREDENTIAL.test(np.credentialId) || !proof || typeof proof !== 'object') return apiError(c, 400, 'Bad request.', 'BAD_REQUEST')
    let newOwner: Address
    try {
      newOwner = recoveryPasskeyOwner(key.x, key.y).address
    } catch {
      return apiError(c, 400, 'The new passkey cannot sign for this account.', 'BAD_REQUEST')
    }
    const now = c.var.now().getTime()
    const db = c.env.DB
    // Spent before anything else is looked at: one answer per nonce, right or wrong; another account's nonce is not found.
    const ch = await db
      .prepare('UPDATE guardian_recovery_challenges SET used_at = ? WHERE nonce = ? AND account_key = ? AND used_at IS NULL RETURNING *')
      .bind(now, nonce, a.key)
      .first<ChallengeRow>()
    if (!ch) return apiError(c, 404, 'That request is not known or was already used. Start again.', 'RECOVERY_CHALLENGE_NOT_FOUND')
    if (ch.expires_at < now) return apiError(c, 410, 'That request expired. Start again.', 'RECOVERY_CHALLENGE_EXPIRED')
    // The text says the wait of its challenge, and no other; below it must still be the one of this account's module.
    const signedWait = ch.wait_seconds
    if (signedWait === null) return apiError(c, 410, 'That request expired. Start again.', 'RECOVERY_CHALLENGE_EXPIRED')
    try {
      await verifyRecoveryRequestProof({ message: proof.message, signature: proof.signature }, { domain: a.domain, account: a.safe, guardian, newOwner, chainIds: [BASE], waitSeconds: signedWait, nonce: ch.nonce, issuedAt: ch.issued_at }, now, RECOVERY_CHALLENGE_TTL_MS)
    } catch (e) {
      return apiError(c, 400, e instanceof Error ? e.message : 'The signature does not check out.', 'RECOVERY_PROOF_REFUSED')
    }
    // The new passkey proves it signs: an assertion over this nonce by the key it names. An owner nobody holds is never asked for.
    const xy = { x: toHex(key.x, { size: 32 }), y: toHex(key.y, { size: 32 }) }
    // The RP ID and origin are the sign-in's (auth/routes.ts `site`): the same one the challenge told the browser to use.
    const { origin, rpId } = site(c)
    // The id the authenticator answered with (rawId of the assertion) is the id named: the passkey that signs here is the one
    // that will sign in. WebAuthn does not sign the id; the file's holder is the only one who could name a wrong one.
    const asserted = (np as { assertion?: { credentialId?: unknown } }).assertion?.credentialId
    if (asserted !== np.credentialId || !(await newPasskeyProof((np as { assertion?: unknown }).assertion, xy, { challenge: ch.nonce, origin, rpId }))) {
      return apiError(c, 400, 'The new passkey did not sign this request. Start again.', 'RECOVERY_PASSKEY_REFUSED')
    }
    // The file must be a guardian of this Safe now, on the module it has on, as two providers say (not the column, which can be
    // stale or absent): nothing about the new passkey is written for a file that cannot recover this account.
    const on = await recoveryOnSafe(c, { chain_id: BASE, address: a.safe })
    if (on === 'unread') return apiError(c, 503, 'The account could not be read just now. Try again in a minute.', 'CHAIN_UNREADABLE')
    const { row } = a
    if (!row || on === 'none' || !on.guardians.some((g) => isAddressEqual(g, guardian))) return notOffered(c)
    // From here on whoever asks holds the file of this account.
    c.set('accountKey', row.account_key)
    // The account changed to a module with another wait since the challenge: the next one says it.
    if (on.waitSeconds !== signedWait) return apiError(c, 409, 'How long a recovery of this account waits has changed. Start again.', 'RECOVERY_STALE')
    // A finished recovery whose passkey is not bound yet comes first: its holder signs in (and can cancel what follows).
    const unbound = await unboundFinishedRecovery(c, row)
    if (unbound === 'unknown') return apiError(c, 503, 'The account could not be read just now. Try again in a minute.', 'CHAIN_UNREADABLE')
    if (unbound) return apiError(c, 409, 'This account was just recovered to a new passkey. Sign in with that passkey in a few minutes.', 'RECOVERY_UNBOUND')
    // A retry for the same new passkey keeps its credential id: one key, one id.
    const otherId = await db.prepare('SELECT 1 AS x FROM guardian_recovery_challenges WHERE account_key = ? AND new_owner = ? AND nonce != ? AND credential_id != ? LIMIT 1').bind(row.account_key, newOwner, ch.nonce, np.credentialId).first<{ x: number }>()
    if (otherId) return apiError(c, 409, 'This passkey was named with another id. Start again with the passkey you created.', 'RECOVERY_PASSKEY_REFUSED')
    // One credential, one account: never an account's own credential, never another account's recovery.
    if (!(await credentialFree(db, row.account_key, np.credentialId, ch.nonce)) || (await credentialOnSecondPasskey(db, np.credentialId))) return apiError(c, 409, 'This passkey cannot be used for this recovery. Create a new one and start again.', 'RECOVERY_PASSKEY_REFUSED')
    const forwarded = JSON.stringify({ guardian, newPasskey: xy, proof: { message: proof.message, signature: proof.signature }, nonce: ch.nonce, issuedAt: ch.issued_at, domain: a.domain })
    const r = await operatorPost(c, row, 'guardian-recovery/prepare', forwarded)
    if (r instanceof Response) return r
    if (r.status === 200) {
      let parsed: unknown
      try {
        parsed = JSON.parse(r.text)
      } catch {
        parsed = null
      }
      const why = recoveryPreparedMismatch(row, guardian, newOwner, parsed, on.module)
      if (why) {
        console.error(`guardian-recovery prepare refused for ${row.account_key}: ${why}`)
        return apiError(c, 502, 'Mamoru could not confirm what you are about to sign. The request was not signed.', 'BUILD_MISMATCH')
      }
      // Written only now, the operator having answered: the new passkey, and the prepare the request must name.
      const named = await nameNewPasskey(db, row.account_key, ch.nonce, { guardian, newOwner, credentialId: np.credentialId, x: xy.x, y: xy.y, prepareId: (parsed as { prepareId: string }).prepareId })
      if (!named) return apiError(c, 409, 'This passkey cannot be used for this recovery. Create a new one and start again.', 'RECOVERY_PASSKEY_REFUSED')
    }
    return pass(r)
  })

  routes.post('/request', async (c) => {
    const body = await readJson(c)
    if (body instanceof Response) return body
    const a = await named(c, body)
    if (a instanceof Response) return a
    const nonce = typeof body.nonce === 'string' ? body.nonce : ''
    if (!nonce || typeof body.prepareId !== 'string' || typeof body.signature !== 'string') return apiError(c, 400, 'Bad request.', 'BAD_REQUEST')
    const now = c.var.now().getTime()
    // The prepare this request follows: its nonce spent by a prepare that checked the file's text, recently.
    const ch = await c.env.DB.prepare('SELECT * FROM guardian_recovery_challenges WHERE nonce = ? AND account_key = ? AND used_at IS NOT NULL AND new_owner IS NOT NULL').bind(nonce, a.key).first<ChallengeRow>()
    if (!ch || !ch.prepare_id || ch.prepare_id !== body.prepareId || (ch.used_at ?? 0) < now - RECOVERY_CHALLENGE_TTL_MS) return apiError(c, 404, 'That request is not known or expired. Start again.', 'RECOVERY_CHALLENGE_NOT_FOUND')
    const { row } = a
    if (!row) return notOffered(c)
    c.set('accountKey', row.account_key)
    const r = await operatorPost(c, row, 'guardian-recovery', JSON.stringify({ prepareId: body.prepareId, signature: body.signature }))
    // No answer is not "nothing was sent": the operator may have sent the request after the wait gave up.
    const unknown = () => apiError(c, 504, 'No answer arrived. The recovery may have started: do not start another one, and check again in a few minutes.', 'RECOVERY_UNKNOWN')
    if (r instanceof Response) return r.status === 503 ? unknown() : r
    // Only one of our own refusals says that nothing was sent. An error of the operator without its code may come after the send,
    // and a gateway in between that gave up (502, 504, 52x, a 408) knows nothing: unknown.
    if (r.status !== 200 && !refusedRequest(r)) return unknown()
    if (r.status === 200) {
      let done: { state?: unknown; chainId?: unknown; safe?: unknown; newOwner?: unknown; executeAfter?: unknown; txHash?: unknown } | null
      try {
        done = JSON.parse(r.text) as typeof done
      } catch {
        done = null
      }
      const same = (a: unknown, b: string) => typeof a === 'string' && isAddress(a, { strict: false }) && isAddressEqual(a, b as Address)
      // Something was sent, and this answer does not say that it was this request: unknown, as no answer is.
      if (!done || done.state !== 'requested' || done.chainId !== row.chain_id || !same(done.safe, row.address) || !same(done.newOwner, ch.new_owner!) || typeof done.executeAfter !== 'string' || !/^[1-9][0-9]{0,11}$/.test(done.executeAfter)) {
        console.error(`guardian-recovery request answer for ${row.account_key} not recorded: it is not this request`)
        return unknown()
      }
      try {
        await c.env.DB.prepare(
          `INSERT INTO guardian_recoveries (account_key, chain_id, safe, guardian, new_owner, credential_id, passkey_x, passkey_y, execute_after, tx_hash, requested_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT DO NOTHING`,
        )
          .bind(row.account_key, row.chain_id, row.address, ch.guardian, ch.new_owner, ch.credential_id, ch.passkey_x, ch.passkey_y, Number(done.executeAfter), typeof done.txHash === 'string' ? (done.txHash as Hex) : null, c.var.now().toISOString())
          .run()
      } catch (e) {
        // A record, not a gate: the request is on chain either way, and the chain is what every reader trusts.
        console.error(`guardian-recovery not recorded for ${row.account_key}: ${e instanceof Error ? e.message : String(e)}`)
      }
    }
    return pass(r)
  })

  /**
   * otto/mamoru#613 (spec 018 RC-24): how a recovery stands. `attempt` is the nonce of the challenge it was asked with, 32 random
   * bytes that only that device and Mamoru have: whoever has it can read this and nothing more, and any other pair of address and
   * attempt gets one "not found". Behind no flag, so one that runs is never hidden. A page asks once a minute for days: what is
   * found is not counted, what is not is, by IP. The operator answers from its record, and is asked only for an attempt that is
   * known here, by that attempt's own passkey.
   */
  routes.post('/progress', async (c) => {
    const body = await readJson(c)
    if (body instanceof Response) return body
    const safe = addressOrNull(body.account)
    const attempt = typeof body.attempt === 'string' && NONCE.test(body.attempt) ? body.attempt : null
    if (!safe || !attempt) return apiError(c, 400, 'Bad request.', 'BAD_REQUEST')
    const gone = () => apiError(c, 404, 'Mamoru has no record of that recovery.', 'RECOVERY_NOT_FOUND')
    if (!envOfHostname(new URL(c.req.url).hostname)) return gone()
    const db = c.env.DB
    const at = await attemptOf(db, attempt)
    const row = at && (await db.prepare('SELECT * FROM accounts WHERE account_key = ? AND lower(address) = ? AND chain_id = ? AND remote_json IS NULL').bind(at.account_key, safe.toLowerCase(), BASE).first<AccountRow>())
    if (!row) {
      const ip = c.req.header('cf-connecting-ip') ?? 'unknown'
      if (await allow(db, await ipKey(c.var.settings.sessionSecret, ip, 'rcn'), RECOVERY_UNFOUND_PER_IP, c.var.now())) return gone()
      return apiError(c, 429, 'Too many recovery requests from this network. Wait a few minutes.', 'RECOVERY_RATE_LIMITED')
    }
    // Told from what this Worker keeps: the operator keeps the last recovery of an account, and this Worker was told how it ended.
    const known = async (state: 'bound' | 'taken') => {
      const asked = await db.prepare('SELECT requested_at, execute_after FROM guardian_recoveries WHERE account_key = ? AND lower(new_owner) = ? ORDER BY requested_at DESC LIMIT 1').bind(row.account_key, at.new_owner.toLowerCase()).first<{ requested_at: string; execute_after: number }>()
      const executeAfter = asked ? String(asked.execute_after) : null
      const target = { chainId: row.chain_id, safe: row.address, state: state === 'bound' ? 'done' : 'taken', executeAfter, waitSeconds: setUpWaitSeconds(registryFor(row.chain_id)) }
      return c.json(recoveryProgressView({ state, startedAt: asked?.requested_at ?? new Date(at.used_at).toISOString(), readyAt: executeAfter, targets: [target] }, true), 200, { 'cache-control': 'no-store' })
    }
    // A later recovery opened the account: this passkey does not any more, and nothing is told of that one.
    if (at.overtaken) return known('taken')
    const r = await operatorPost(c, row, 'guardian-recovery/progress', JSON.stringify({ newOwner: at.new_owner }))
    if (r instanceof Response) return r
    let said: unknown
    try {
      said = r.status === 200 ? JSON.parse(r.text) : undefined
    } catch {
      said = undefined
    }
    if (said === null) return at.bound_at ? known('bound') : gone()
    const view = recoveryProgressView(said, !!at.bound_at)
    if (!view) return apiError(c, 503, 'How the recovery stands could not be read just now. Try again in a minute.', 'RECOVERY_PROGRESS_UNAVAILABLE')
    return c.json(view, 200, { 'cache-control': 'no-store' })
  })

  /**
   * Ops lifts the block a finished, never-bound recovery puts on the next one (its passkey was lost before it signed in).
   * Signed with OPERATOR_SECRET over the path, the exact body and a unix time (verifyOpsRequest); body { account, reason }.
   * Marks the account's unbound requests as lifted; nothing else changes (the next recovery still waits).
   */
  routes.post('/ops/unblock', async (c) => {
    const text = await c.req.text()
    if (text.length > 4096) return apiError(c, 413, 'Request body too large.', 'BODY_TOO_LARGE')
    const secret = c.env.OPERATOR_SECRET
    if (!secret || !(await verifyOpsRequest(secret, new URL(c.req.url).pathname, text, c.req.header('x-mamoru-sig'), c.req.header('x-mamoru-ts'), c.var.now().getTime()))) return apiError(c, 401, 'Not allowed.', 'AUTH_REQUIRED')
    let body: { account?: unknown; reason?: unknown }
    try {
      body = JSON.parse(text) as typeof body
    } catch {
      return apiError(c, 400, 'Bad request.', 'BAD_REQUEST')
    }
    const safe = addressOrNull(body.account)
    const reason = typeof body.reason === 'string' ? body.reason.trim() : ''
    if (!safe || reason.length < 8) return apiError(c, 400, 'Name the account and say why.', 'BAD_REQUEST')
    const row = await c.env.DB.prepare('SELECT * FROM accounts WHERE lower(address) = ? AND chain_id = ? AND remote_json IS NULL').bind(safe.toLowerCase(), BASE).first<AccountRow>()
    if (!row) return apiError(c, 404, 'Account not found.')
    const lifted = (
      await c.env.DB.prepare('UPDATE guardian_recovery_challenges SET unblocked_at = ? WHERE account_key = ? AND new_owner IS NOT NULL AND bound_at IS NULL AND unblocked_at IS NULL RETURNING nonce')
        .bind(c.var.now().toISOString(), row.account_key)
        .all<{ nonce: string }>()
    ).results.length
    console.warn(`guardian-recovery: ops lifted the unbound-recovery block of ${row.account_key} (${lifted} request(s)): ${reason.slice(0, 200)}`)
    return c.json({ account: getAddress(row.address), lifted }, 200, { 'cache-control': 'no-store' })
  })

  return routes
}

