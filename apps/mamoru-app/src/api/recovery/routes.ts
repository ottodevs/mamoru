import { Hono, type Context } from 'hono'
import { getAddress, isAddress, isAddressEqual, recoverAddress, toHex, type Hex } from 'viem'
import { RECOVERY_ALONE_REFUSALS, RECOVERY_REQUEST_REFUSALS, RECOVERY_START_REFUSALS, type Address, type RecoveryProgressView } from '@mamoru/domain'
import { preparedModule, preparedWaitMismatch, recoveryHash, recoveryModule, setUpWaitSeconds } from '@mamoru/account/guardian'
import { registryFor } from '@mamoru/registry'
import { addressOrNull, parsePasskeyKey, RECOVERY_PROOF_MAX_AGE_MS, recoveryPasskeyOwner, recoveryRequestSigner, verifyRecoveryRequestProof } from '@mamoru/account/guardian/recovery'
import { SAFE_NETWORKS, type SafeChainId } from '@mamoru/account/guardian/every-safe'
import { aloneRecoveryOf, aloneRequestHash, askedAloneOf, MOST_OWNERS, sameOwnerSet, verifyAloneRecovery, type AloneRecovery, type OwnerSet } from '@mamoru/account/guardian/recovery-alone'
import { recoveryTargetsOf, verifyEveryRecovery, verifyFileProof, type RecoveryTargets } from '@mamoru/account/guardian/recovery-every'
import type { AppEnv } from '../context.ts'
import { liveFunds, operatorUrlFor } from '../env.ts'
import { apiError } from '../errors.ts'
import { envOfHostname } from '../accounts/env-of-host.ts'
import { passkeysOf } from '../accounts/approver.ts'
import type { AccountRow } from '../accounts/store.ts'
import { designCRow, MONAD } from '../accounts/backup-owner.ts'
import { accountContext, base64url, MAX_BODY_BYTES, OPERATOR_TIMEOUT_MS, operatorSignature, type OperatorFetch } from '../accounts/operator.ts'
import { allow, ipKey, RECOVERY_PER_IP, RECOVERY_UNFOUND_PER_IP } from '../auth/rate-limit.ts'
import { site } from '../auth/routes.ts'
import { guardianRecoveryOffered, missingSchema } from '../ops-flags.ts'
import { verifyOpsRequest } from '@mamoru/operator-auth'
import { BASE } from '../sleeves.ts'
import { attemptOf, credentialFree, credentialOnSecondPasskey, homeOwnerSet, nameNewPasskey, newPasskeyProof, notAsListed, ownsHome, recoveryOnSafe, targetsKept, unboundFinishedRecovery } from './binding.ts'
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
// Of every Safe of the account (spec 018 RC-20 to RC-23), from one opening of the file, 2 and 3 are:
//
// 2. targets: the file signs that it is held here, over the nonce. Then the operator of the home lists the Safes it recovers and those
//    it leaves out, and the list is kept with the challenge.
// 3. start: the file's text, which names every one of them, its request for each target, and the new passkey's proof. All of it is
//    checked here against that list and by the operator against its own; it starts on every Safe, or on none.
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
  /** When the file was shown for the list of Safes. Absent: the table has no such column yet. */
  asked_at?: number | null
  /** The Safes the operator listed once the file was shown. */
  targets_json: string | null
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

const chainName = (chainId: number) => SAFE_NETWORKS[chainId as SafeChainId] ?? `chain ${chainId}`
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
    targets.push({ chainId: t.chainId, network: chainName(t.chainId), safe: getAddress(t.safe), state: t.state as (typeof TARGETS)[number], executeAfter: t.executeAfter, waitSeconds: t.waitSeconds, ...(t.confirming === true && (t.state === 'waiting' || t.state === 'open') ? { confirming: true } : {}), ...(t.state === 'waiting' && (t.held === 'home-changed' || t.held === 'closed') ? { held: t.held } : {}) })
  }
  const state = p.state as RecoveryProgressView['state']
  const opens = state === 'home_ready' || state === 'bound' || state === 'split'
  const leftOut: RecoveryProgressView['leftOut'] = []
  for (const t of (Array.isArray(p.leftOut) ? p.leftOut : []) as Record<string, unknown>[]) {
    if (typeof t?.chainId !== 'number' || typeof t.safe !== 'string' || !isAddress(t.safe, { strict: false })) return null
    leftOut.push({ chainId: t.chainId, network: chainName(t.chainId), safe: getAddress(t.safe) })
  }
  return { state: opens && !bound ? 'waiting' : state, startedAt: p.startedAt, readyAt: p.readyAt, targets, leftOut }
}

const parsed = (text: string): unknown => {
  try {
    return JSON.parse(text) as unknown
  } catch {
    return null
  }
}

/** The operator refused, by one of the codes that mean that nothing was sent. */
const refusedBy = (r: { text: string }, codes: readonly string[]): boolean => codes.includes((parsed(r.text) as { code?: string } | null)?.code ?? '')
const refusedRequest = (r: { status: number; text: string }): boolean => r.status >= 400 && r.status < 500 && refusedBy(r, RECOVERY_REQUEST_REFUSALS)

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

  type Asked = { nonce: string; key: { x: Hex; y: Hex }; credentialId: string; assertion: unknown; proof: { message: unknown; signature: unknown }; newOwner: Address }
  /** The nonce, the new passkey and the text the file signed, as a prepare and a start send them; otherwise a response. */
  const askedWith = (c: Context<AppEnv>, body: Record<string, unknown>): Asked | Response => {
    const np = body.newPasskey as { credentialId?: unknown; assertion?: unknown } | undefined
    const key = parsePasskeyKey(np)
    const proof = body.proof as { message?: unknown; signature?: unknown } | undefined
    if (typeof body.nonce !== 'string' || !body.nonce || !key || typeof np?.credentialId !== 'string' || !CREDENTIAL.test(np.credentialId) || !proof || typeof proof !== 'object') return apiError(c, 400, 'Bad request.', 'BAD_REQUEST')
    try {
      const newOwner = recoveryPasskeyOwner(key.x, key.y).address
      return { nonce: body.nonce, key: { x: toHex(key.x, { size: 32 }), y: toHex(key.y, { size: 32 }) }, credentialId: np.credentialId, assertion: np.assertion, proof: { message: proof.message, signature: proof.signature }, newOwner }
    } catch {
      return apiError(c, 400, 'The new passkey cannot sign for this account.', 'BAD_REQUEST')
    }
  }

  /** The new passkey proves it signs: an assertion over the nonce by the key it names. An owner nobody holds is never asked for. */
  const passkeySigned = async (c: Context<AppEnv>, a: Asked): Promise<boolean> => {
    // The RP ID and origin are the sign-in's (auth/routes.ts `site`): the same one the challenge told the browser to use.
    const { origin, rpId } = site(c)
    // The id the authenticator answered with (rawId of the assertion) is the id named: the passkey that signs here is the one
    // that will sign in. WebAuthn does not sign the id; the file's holder is the only one who could name a wrong one.
    const asserted = (a.assertion as { credentialId?: unknown } | undefined)?.credentialId
    return asserted === a.credentialId && (await newPasskeyProof(a.assertion, a.key, { challenge: a.nonce, origin, rpId }))
  }

  /** Why this passkey cannot be the new one of the account, for whoever holds its file; null when it can. */
  const passkeyRefused = async (c: Context<AppEnv>, row: AccountRow, a: Asked): Promise<Response | null> => {
    const db = c.env.DB
    // A retry for the same new passkey keeps its credential id: one key, one id.
    const otherId = await db.prepare('SELECT 1 AS x FROM guardian_recovery_challenges WHERE account_key = ? AND new_owner = ? AND nonce != ? AND credential_id != ? LIMIT 1').bind(row.account_key, a.newOwner, a.nonce, a.credentialId).first<{ x: number }>()
    if (otherId) return notThisPasskey(c)
    // One credential, one account: never an account's own credential, never another account's recovery.
    if (!(await credentialFree(db, row.account_key, a.credentialId, a.nonce)) || (await credentialOnSecondPasskey(db, a.credentialId))) return notThisPasskey(c)
    return null
  }
  // As the page says them (recovery-flow.ts).
  const notThisPasskey = (c: Context<AppEnv>, status: 400 | 409 = 409) => apiError(c, status, 'Mamoru cannot use this passkey for a recovery, so nothing was sent. Create a new one.', 'RECOVERY_PASSKEY_REFUSED')
  const alreadyOwner = (c: Context<AppEnv>) => apiError(c, 409, 'This passkey already signs for your account, so nothing was sent. Sign in with it. If you cannot, create another one.', 'RECOVERY_ALREADY_OWNER')

  /** A finished recovery whose passkey is not bound yet comes first: its holder signs in (and can cancel what follows). */
  const unboundFirst = async (c: Context<AppEnv>, row: AccountRow): Promise<Response | null> => {
    const unbound = await unboundFinishedRecovery(c, row)
    if (unbound === 'unknown') return unreadable(c)
    return unbound ? apiError(c, 409, 'This account was just recovered to a new passkey. Sign in with that passkey in a few minutes.', 'RECOVERY_UNBOUND') : null
  }
  /** Told once the challenge is used: the same request again is never answered with this. */
  const unreadable = (c: Context<AppEnv>) => apiError(c, 503, 'The account could not be read just now, and nothing was sent. Start again in a minute.', 'CHAIN_UNREADABLE')
  // The owners that one Safe alone would get are not those of the home now. Before the operator has the request, signed or not.
  const ownersDiffer = (c: Context<AppEnv>, row: AccountRow, than: string) => {
    // For half an hour after a change of them it is nothing; for longer, the operator or a provider is behind or wrong.
    console.warn(`guardian-recovery alone for ${row.account_key}: its home has other owners now than ${than}`)
    return apiError(c, 503, 'Mamoru named other signers than your account has now, so nothing was sent. If they were changed just now, try again in half an hour.', 'RECOVERY_OWNERS_DIFFER')
  }
  const notKnown = (c: Context<AppEnv>) => apiError(c, 404, 'That request is not known or was already used. Start again.', 'RECOVERY_CHALLENGE_NOT_FOUND')
  const expired = (c: Context<AppEnv>) => apiError(c, 410, 'That request expired. Start again.', 'RECOVERY_CHALLENGE_EXPIRED')
  const proofRefused = (c: Context<AppEnv>, e: unknown) => apiError(c, 400, e instanceof Error ? e.message : 'The signature does not check out.', 'RECOVERY_PROOF_REFUSED')
  // No answer is not "nothing was sent": the operator may have sent the request after the wait gave up.
  const unknown = (c: Context<AppEnv>) => apiError(c, 504, 'No answer arrived. The recovery may have started: do not start another one, and check again in a few minutes.', 'RECOVERY_UNKNOWN')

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
    const guardian = addressOrNull(body.guardian)
    if (!guardian) return apiError(c, 400, 'Bad request.', 'BAD_REQUEST')
    const asked = askedWith(c, body)
    if (asked instanceof Response) return asked
    const { nonce, newOwner, proof } = asked
    const now = c.var.now().getTime()
    const db = c.env.DB
    // Spent before anything else is looked at: one answer per nonce, right or wrong; another account's nonce is not found.
    // One that a list was asked for is of every Safe of the account: only a start goes on from it, and this leaves it as it is.
    const spend = (and: string) => db.prepare(`UPDATE guardian_recovery_challenges SET used_at = ? WHERE nonce = ? AND account_key = ? AND used_at IS NULL${and} RETURNING *`).bind(now, nonce, a.key).first<ChallengeRow>()
    const ch = await spend(' AND asked_at IS NULL').catch((e: unknown) => {
      // Before the column there is no list.
      if (!missingSchema(e)) throw e
      return spend('')
    })
    if (!ch) return notKnown(c)
    if (ch.expires_at < now) return expired(c)
    // The text says the wait of its challenge, and no other; below it must still be the one of this account's module.
    const signedWait = ch.wait_seconds
    if (signedWait === null) return expired(c)
    try {
      await verifyRecoveryRequestProof(proof, { domain: a.domain, account: a.safe, guardian, newOwner, chainIds: [BASE], waitSeconds: signedWait, nonce: ch.nonce, issuedAt: ch.issued_at }, now, RECOVERY_CHALLENGE_TTL_MS)
    } catch (e) {
      return proofRefused(c, e)
    }
    if (!(await passkeySigned(c, asked))) return notThisPasskey(c, 400)
    // The file must be a guardian of this Safe now, on the module it has on, as two providers say (not the column, which can be
    // stale or absent): nothing about the new passkey is written for a file that cannot recover this account.
    const on = await recoveryOnSafe(c, { chain_id: BASE, address: a.safe })
    if (on === 'unread') return unreadable(c)
    const { row } = a
    if (!row || on === 'none' || !on.guardians.some((g) => isAddressEqual(g, guardian))) return notOffered(c)
    // From here on whoever asks holds the file of this account.
    c.set('accountKey', row.account_key)
    // The account changed to a module with another wait since the challenge: the next one says it.
    if (on.waitSeconds !== signedWait) return apiError(c, 409, 'How long a recovery of this account waits has changed. Start again.', 'RECOVERY_STALE')
    const no = (await unboundFirst(c, row)) ?? (await passkeyRefused(c, row, asked))
    if (no) return no
    const forwarded = JSON.stringify({ guardian, newPasskey: asked.key, proof, nonce: ch.nonce, issuedAt: ch.issued_at, domain: a.domain })
    const r = await operatorPost(c, row, 'guardian-recovery/prepare', forwarded)
    if (r instanceof Response) return r
    if (r.status === 200) {
      const prepared = parsed(r.text)
      const why = recoveryPreparedMismatch(row, guardian, newOwner, prepared, on.module)
      if (why) {
        console.error(`guardian-recovery prepare refused for ${row.account_key}: ${why}`)
        return apiError(c, 502, 'Mamoru could not confirm what you are about to sign. The request was not signed.', 'BUILD_MISMATCH')
      }
      // Written only now, the operator having answered: the new passkey, and the prepare the request must name.
      const named = await nameNewPasskey(db, row.account_key, ch.nonce, { guardian, newOwner, credentialId: asked.credentialId, ...asked.key, prepareId: (prepared as { prepareId: string }).prepareId })
      if (!named) return notThisPasskey(c)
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
    if (r instanceof Response) return r.status === 503 ? unknown(c) : r
    // Only one of our own refusals says that nothing was sent. An error of the operator without its code may come after the send,
    // and a gateway in between that gave up (502, 504, 52x, a 408) knows nothing: unknown.
    if (r.status !== 200 && !refusedRequest(r)) return unknown(c)
    if (r.status === 200) {
      const done = parsed(r.text) as { state?: unknown; chainId?: unknown; safe?: unknown; newOwner?: unknown; executeAfter?: unknown; txHash?: unknown } | null
      const same = (a: unknown, b: string) => typeof a === 'string' && isAddress(a, { strict: false }) && isAddressEqual(a, b as Address)
      // Something was sent, and this answer does not say that it was this request: unknown, as no answer is.
      if (!done || done.state !== 'requested' || done.chainId !== row.chain_id || !same(done.safe, row.address) || !same(done.newOwner, ch.new_owner!) || typeof done.executeAfter !== 'string' || !/^[1-9][0-9]{0,11}$/.test(done.executeAfter)) {
        console.error(`guardian-recovery request answer for ${row.account_key} not recorded: it is not this request`)
        return unknown(c)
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
   * RC-25: whose file it is, before anything is said of the account. The file signs that it is held here, and two providers say that it is
   * a guardian of the home now: until then any address gets the same answers after the same reads. Answered once for each challenge.
   * `asks`: whether the rest of the body names something of that account.
   */
  const fileHeld = async (c: Context<AppEnv>, body: Record<string, unknown>, asks: (safe: Address) => boolean = () => true) => {
    const a = await named(c, body)
    if (a instanceof Response) return a
    const guardian = addressOrNull(body.guardian)
    const proof = body.proof as { message?: unknown; signature?: unknown } | undefined
    if (typeof body.nonce !== 'string' || !body.nonce || !guardian || !proof || typeof proof !== 'object' || !asks(a.safe)) return apiError(c, 400, 'Bad request.', 'BAD_REQUEST')
    const now = c.var.now().getTime()
    const db = c.env.DB
    const ch = await db.prepare('UPDATE guardian_recovery_challenges SET asked_at = ? WHERE nonce = ? AND account_key = ? AND asked_at IS NULL AND used_at IS NULL RETURNING *').bind(now, body.nonce, a.key).first<ChallengeRow>()
    if (!ch) return notKnown(c)
    if (ch.expires_at < now) return expired(c)
    try {
      await verifyFileProof({ message: proof.message, signature: proof.signature }, { domain: a.domain, account: a.safe, guardian, nonce: ch.nonce, issuedAt: ch.issued_at }, now)
    } catch (e) {
      return proofRefused(c, e)
    }
    const on = await recoveryOnSafe(c, { chain_id: BASE, address: a.safe })
    if (on === 'unread') return unreadable(c)
    const { row } = a
    if (!row || on === 'none' || !on.guardians.some((g) => isAddressEqual(g, guardian))) return notOffered(c)
    // From here on whoever asks holds the file of this account.
    c.set('accountKey', row.account_key)
    const unbound = await unboundFirst(c, row)
    return unbound ?? { safe: a.safe, row, ch, guardian, on }
  }

  /** otto/mamoru#613 (spec 018 RC-20): the Safes a recovery by this file covers, and those it leaves out. */
  routes.post('/targets', async (c) => {
    const body = await readJson(c)
    if (body instanceof Response) return body
    const a = await fileHeld(c, body)
    if (a instanceof Response) return a
    const { row, ch, guardian, on } = a
    const db = c.env.DB
    const r = await operatorPost(c, row, 'guardian-recovery/targets', JSON.stringify({ guardian }))
    if (r instanceof Response || r.status !== 200) return r instanceof Response ? r : pass(r)
    const list = recoveryTargetsOf(parsed(r.text), a.safe)
    if (!list || !isAddressEqual(list.targets[0]!.module, on.module)) {
      console.error(`[alert] guardian-recovery targets refused for ${row.account_key}: ${list ? 'another recovery module than the home has on' : 'not a list of its Safes'}`)
      return notTheList(c)
    }
    // The browser asks Monad if the file is a guardian of that Safe, and cannot tell whose it is.
    const why = (await notOnMonad(db, row, list)) ?? (await notAsListed(c, list.targets, guardian))
    if (why === 'unread') return unreadable(c)
    if (why) {
      console.error(`[alert] guardian-recovery targets refused for ${row.account_key}: ${why}`)
      return notTheList(c)
    }
    // The home ends last, after the longest wait of them all: until then its passkey is not the account's.
    const wait = Math.max(...list.targets.map((t) => t.waitSeconds))
    const kept = await db.prepare('UPDATE guardian_recovery_challenges SET guardian = ?, wait_seconds = ?, targets_json = ? WHERE nonce = ? AND used_at IS NULL RETURNING nonce').bind(guardian, wait, JSON.stringify(list), ch.nonce).first<{ nonce: string }>()
    if (!kept) return notKnown(c)
    return c.json(list, 200, { 'cache-control': 'no-store' })
  })

  const notTheList = (c: Context<AppEnv>) => apiError(c, 502, 'Mamoru could not confirm which networks this recovery covers. The request was not signed.', 'BUILD_MISMATCH')
  /**
   * RC-10: the account's own Safe on Monad has a row here, by the key that its home gives. The list names that one, as a target or left out, and
   * no other. A V4 remote (RC-35) is not one of the list, and has no row or one whose policy says it (designCRow). Null when it is so.
   */
  const notOnMonad = async (db: AppEnv['Bindings']['DB'], row: AccountRow, list: RecoveryTargets): Promise<string | null> => {
    const own = await designCRow(db, row)
    const said = [...list.targets, ...list.leftOut].find((s) => s.chainId === MONAD)
    if (own ? said && isAddressEqual(said.safe, getAddress(own.address)) : !said) return null
    return said ? `it names ${own ? 'another Safe on Monad than the account\'s' : 'a Safe on Monad, and the account has none here'}` : "the account's Safe on Monad is not in it"
  }

  /** A start of the same kind used this challenge already: of every Safe, or of one alone. */
  const takenBefore = async (db: AppEnv['Bindings']['DB'], nonce: string, key: string, alone: 0 | 1) => !!(await db.prepare("SELECT 1 AS x FROM guardian_recovery_challenges WHERE nonce = ? AND account_key = ? AND used_at IS NOT NULL AND targets_json IS NOT NULL AND (json_extract(targets_json, '$.alone') IS NOT NULL) = ?").bind(nonce, key, alone).first<{ x: number }>())

  /** Spec 018 RC-21 to RC-23: starts the recovery on every Safe of the list the file was shown, or on none. */
  routes.post('/start', async (c) => {
    const body = await readJson(c)
    if (body instanceof Response) return body
    const a = await named(c, body)
    if (a instanceof Response) return a
    const asked = askedWith(c, body)
    if (asked instanceof Response) return asked
    const { nonce, newOwner, proof } = asked
    const now = c.var.now().getTime()
    const db = c.env.DB
    // One start for each list, right or wrong. Without a list the file was never shown for this challenge; one of a Safe alone stays as it was.
    const ch = await db.prepare("UPDATE guardian_recovery_challenges SET used_at = ? WHERE nonce = ? AND account_key = ? AND used_at IS NULL AND targets_json IS NOT NULL AND json_extract(targets_json, '$.alone') IS NULL RETURNING *").bind(now, nonce, a.key).first<ChallengeRow>()
    const { row } = a
    // Taken by a start of before, which may be under way: the same request can come twice.
    if (!ch && (await takenBefore(db, nonce, a.key, 0))) return unknown(c)
    if (!ch || !row) return notKnown(c)
    c.set('accountKey', row.account_key)
    if (ch.expires_at < now) return expired(c)
    const guardian = getAddress(ch.guardian!) as Address
    const list = recoveryTargetsOf(parsed(ch.targets_json!), a.safe)
    if (!list) return notKnown(c)
    try {
      await verifyEveryRecovery(proof, { domain: a.domain, account: a.safe, guardian, newOwner, nonce, issuedAt: ch.issued_at, ...list }, now)
    } catch (e) {
      return proofRefused(c, e)
    }
    // RC-21: a request for each target of the text, for this passkey and by this file. The operator checks them again on their chains.
    const given = Array.isArray(body.requests) ? (body.requests as ({ chainId?: unknown; safe?: unknown; signature?: unknown } | null)[]) : []
    const requests = await Promise.all(
      list.targets.map(async (t) => {
        const signature = given.find((r) => r?.chainId === t.chainId && addressOrNull(r.safe) === t.safe)?.signature
        const signer = typeof signature === 'string' ? await recoveryRequestSigner({ chainId: t.chainId, safe: t.safe, newOwner, nonce: BigInt(t.recoveryNonce), module: t.module }, signature as Hex) : null
        return signer && isAddressEqual(signer, guardian) ? { chainId: t.chainId, safe: t.safe, module: t.module, recoveryNonce: t.recoveryNonce, signature } : null
      }),
    )
    if (given.length !== requests.length || requests.includes(null)) return apiError(c, 400, 'The recovery file did not sign the request of every network.', 'RECOVERY_PROOF_REFUSED')
    if (!(await passkeySigned(c, asked))) return notThisPasskey(c, 400)
    const on = await recoveryOnSafe(c, { chain_id: BASE, address: a.safe })
    if (on === 'unread') return unreadable(c)
    if (on === 'none' || !on.guardians.some((g) => isAddressEqual(g, guardian))) return notOffered(c)
    if (!isAddressEqual(on.module, list.targets[0]!.module)) return apiError(c, 409, 'The recovery of this account has changed. Start again.', 'RECOVERY_STALE')
    const no = (await unboundFirst(c, row)) ?? (await passkeyRefused(c, row, asked))
    if (no) return no
    // One that is an owner already is refused by the operator too, but named by then: with nobody it opens an account for here, it would be
    // taken for a recovery that ended and is not bound, and hold back every other one (unboundFirst).
    const owns = await ownsHome(c, row, newOwner)
    if (owns === null) return unreadable(c)
    if (owns) return alreadyOwner(c)
    // Before the operator is asked: whatever becomes of its answer, the passkey of a recovery that starts is known here. A refusal leaves it
    // named: an earlier attempt with this passkey gave its name up for this one, and can be the one that lands.
    if (!(await nameNewPasskey(db, row.account_key, nonce, { guardian, newOwner, credentialId: asked.credentialId, ...asked.key, prepareId: '' }))) return notThisPasskey(c)
    const r = await operatorPost(c, row, 'guardian-recovery/start', JSON.stringify({ guardian, newPasskey: asked.key, proof, nonce, issuedAt: ch.issued_at, domain: a.domain, requests }))
    if (r instanceof Response) return unknown(c)
    if (r.status !== 200) return refusedBy(r, RECOVERY_START_REFUSALS) ? pass(r) : unknown(c)
    const said = parsed(r.text) as { attempt?: unknown; progress?: unknown } | null
    // The same recovery asked for again goes on as the one it was: by the challenge of that one, of this account and this passkey.
    const mine = typeof said?.attempt === 'string' && (await db.prepare('SELECT 1 AS x FROM guardian_recovery_challenges WHERE nonce = ? AND account_key = ? AND credential_id = ? AND passkey_x = ? AND passkey_y = ?').bind(said.attempt, row.account_key, asked.credentialId, asked.key.x, asked.key.y).first<{ x: number }>())
    const progress = recoveryProgressView(said?.progress, false)
    if (!mine || !progress) {
      console.error(`guardian-recovery start answer for ${row.account_key} is not of this recovery`)
      return unknown(c)
    }
    return c.json({ attempt: said!.attempt, progress }, 200, { 'cache-control': 'no-store' })
  })

  /**
   * The home's owners now, as two providers say, and the keys of the account's passkeys that are among them: each has its signer made where that Safe is, by the
   * address that the operator works out. No other one: the operator refuses a key that is no owner. As many as it takes at most: a home with more
   * owners is refused by it, for that and not for the keys. Null when that is not known.
   */
  const homeNow = async (c: Context<AppEnv>, row: AccountRow): Promise<{ home: OwnerSet; passkeys: { x: Hex; y: Hex }[] } | null> => {
    const home = await homeOwnerSet(c, row)
    if (!home) return null
    const keys = new Map<string, { x: Hex; y: Hex }>()
    for (const { x, y } of await passkeysOf(c.env.DB, row)) {
      const { address } = recoveryPasskeyOwner(BigInt(x), BigInt(y))
      if (home.owners.some((o) => isAddressEqual(o, address))) keys.set(address, { x, y })
    }
    return { home, passkeys: [...keys.values()].slice(0, MOST_OWNERS) }
  }

  /**
   * Spec 018 RC-37: one Safe that a recovery left behind, for the same file: what its request is signed for, and the owners that the home
   * has now, which will be its own. The browser reads those from the chain itself and signs nothing for others.
   */
  routes.post('/alone', async (c) => {
    const body = await readJson(c)
    if (body instanceof Response) return body
    const a = await fileHeld(c, body, (safe) => !!askedAloneOf(body.target, safe))
    if (a instanceof Response) return a
    const { row, ch, guardian } = a
    const db = c.env.DB
    const asked = askedAloneOf(body.target, a.safe)!
    const notThat = () => apiError(c, 502, 'Mamoru could not confirm what this recovery changes. The request was not signed.', 'BUILD_MISMATCH')
    const refused = (why: string) => {
      console.error(`[alert] guardian-recovery alone refused for ${row.account_key}: ${why}`)
      return notThat()
    }
    // RC-20, as for a list: the Safe is the account's, the file is its guardian now, and its module is at that nonce.
    const own = asked.chainId === MONAD ? await designCRow(db, row) : row
    if (!own || !isAddressEqual(getAddress(own.address), asked.safe)) {
      // By what was asked alone, before the operator said anything: nobody is called for it.
      console.log(`guardian-recovery alone for ${row.account_key}: what was asked for on chain ${asked.chainId} is no Safe of it`)
      return notThat()
    }
    const now = await homeNow(c, row)
    if (!now) return unreadable(c)
    const r = await operatorPost(c, row, 'guardian-recovery/alone', JSON.stringify({ guardian, target: asked, passkeys: now.passkeys }))
    if (r instanceof Response || r.status !== 200) return r instanceof Response ? r : pass(r)
    const alone = aloneRecoveryOf(parsed(r.text), asked)
    if (!alone) return refused('not that Safe and the owners of its home')
    // The operator reads them in a final block and this Worker now: after a change they differ until that block is final.
    if (!sameOwnerSet(alone, now.home)) return ownersDiffer(c, row, 'the operator names')
    const why = await notAsListed(c, [alone.target], guardian)
    if (why === 'unread') return unreadable(c)
    if (why) return refused(why)
    const kept = await db.prepare('UPDATE guardian_recovery_challenges SET guardian = ?, wait_seconds = ?, targets_json = ? WHERE nonce = ? AND used_at IS NULL RETURNING nonce').bind(guardian, alone.target.waitSeconds, JSON.stringify({ alone }), ch.nonce).first<{ nonce: string }>()
    if (!kept) return notKnown(c)
    return c.json(alone, 200, { 'cache-control': 'no-store' })
  })

  /** Starts it. No passkey is made or named: the answer is the whole recovery, under the attempt that left this Safe behind. */
  routes.post('/alone/start', async (c) => {
    const body = await readJson(c)
    if (body instanceof Response) return body
    const a = await named(c, body)
    if (a instanceof Response) return a
    const p = body.proof as { message?: unknown; signature?: unknown } | undefined
    if (typeof body.nonce !== 'string' || !body.nonce || typeof body.signature !== 'string' || !/^0x[0-9a-fA-F]{130}$/.test(body.signature) || !p || typeof p !== 'object') return apiError(c, 400, 'Bad request.', 'BAD_REQUEST')
    const proof = { message: p.message, signature: p.signature }
    const now = c.var.now().getTime()
    const db = c.env.DB
    // The list of a whole recovery stays as it was.
    const ch = await db.prepare("UPDATE guardian_recovery_challenges SET used_at = ? WHERE nonce = ? AND account_key = ? AND used_at IS NULL AND json_extract(targets_json, '$.alone') IS NOT NULL RETURNING *").bind(now, body.nonce, a.key).first<ChallengeRow>()
    const { row } = a
    // As it was checked when it was kept.
    const alone = (parsed(ch?.targets_json ?? '') as { alone?: AloneRecovery } | null)?.alone
    // Taken by a start of before, which may be under way: the same request can come twice.
    if (!ch && (await takenBefore(db, body.nonce, a.key, 1))) return unknown(c)
    if (!ch || !row || !alone) return notKnown(c)
    c.set('accountKey', row.account_key)
    if (ch.expires_at < now) return expired(c)
    const guardian = getAddress(ch.guardian!) as Address
    try {
      await verifyAloneRecovery(proof, { ...alone, domain: a.domain, account: a.safe, guardian, nonce: ch.nonce, issuedAt: ch.issued_at }, now)
    } catch (e) {
      return proofRefused(c, e)
    }
    const signer = await recoverAddress({ hash: aloneRequestHash(alone), signature: body.signature as Hex }).catch(() => null)
    if (!signer || !isAddressEqual(signer, guardian)) return apiError(c, 400, 'The recovery file did not sign this request.', 'RECOVERY_PROOF_REFUSED')
    const on = await recoveryOnSafe(c, { chain_id: BASE, address: a.safe })
    if (on === 'unread') return unreadable(c)
    if (on === 'none' || !on.guardians.some((g) => isAddressEqual(g, guardian))) return notOffered(c)
    const home = await homeNow(c, row)
    if (!home) return unreadable(c)
    // Changed since they were named, whatever the operator makes of it.
    if (!sameOwnerSet(alone, home.home)) return ownersDiffer(c, row, 'the file signed for')
    const r = await operatorPost(c, row, 'guardian-recovery/alone/start', JSON.stringify({ ...alone, guardian, proof, nonce: ch.nonce, issuedAt: ch.issued_at, domain: a.domain, signature: body.signature, passkeys: home.passkeys }))
    if (r instanceof Response) return unknown(c)
    if (r.status !== 200) return refusedBy(r, RECOVERY_ALONE_REFUSALS) ? pass(r) : unknown(c)
    const said = parsed(r.text) as { attempt?: unknown; progress?: unknown } | null
    // The one that left it behind, which named its passkey: a challenge that named none is no attempt.
    const at = typeof said?.attempt === 'string' ? await attemptOf(db, said.attempt) : null
    const progress = at?.account_key === row.account_key ? recoveryProgressView(said!.progress, !!at.bound_at) : null
    if (!progress) {
      console.error(`guardian-recovery alone answer for ${row.account_key} is not of a recovery of this account`)
      return unknown(c)
    }
    return c.json({ attempt: said!.attempt, progress }, 200, { 'cache-control': 'no-store' })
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
      const { targets, leftOut } = (await targetsKept(db, at.nonce, safe)) ?? { targets: [{ chainId: row.chain_id, safe: row.address, waitSeconds: setUpWaitSeconds(registryFor(row.chain_id)) }], leftOut: [] }
      // Only the home's end is known here. Of the others nobody says it: not that they have the new passkey, and not that they never will.
      const ends = targets.map((t, i) => ({ ...t, ...(i ? { state: 'unsettled', executeAfter: null } : { state: state === 'bound' ? 'done' : 'taken', executeAfter }) }))
      return c.json(recoveryProgressView({ state: state === 'bound' && ends.length > 1 ? 'home_ready' : state, startedAt: asked?.requested_at ?? new Date(at.used_at).toISOString(), readyAt: executeAfter, targets: ends, leftOut }, true), 200, { 'cache-control': 'no-store' })
    }
    // A later recovery opened the account: this passkey does not any more, and nothing is told of that one.
    if (at.overtaken) return known('taken')
    const r = await operatorPost(c, row, 'guardian-recovery/progress', JSON.stringify({ newOwner: at.new_owner }))
    if (r instanceof Response) return r
    // `null` is its answer, and not one that could not be read.
    const said = r.status !== 200 ? undefined : r.text.trim() === 'null' ? null : (parsed(r.text) ?? undefined)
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

