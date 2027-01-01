import { Hono, type Context } from 'hono'
import type { OwnerResponse, SignInChallenge } from '@mamoru/domain'
import { conservadorV1 } from '@mamoru/policy'
import { recoveryKit } from '@mamoru/account/recovery'
import type { AppEnv } from '../context.ts'
import { accountNotFound, apiError } from '../errors.ts'
import { deleteCookie } from 'hono/cookie'
import { SESSION_COOKIE } from '../auth/device-session.ts'
import { acknowledgeRecovery, accountByCredential, accountOfUser, cleanTransports, insertAccount, ownersOf, recordPasskeyFlags, type AccountRow } from '../accounts/store.ts'
import { ownedSleeve } from '../sleeves.ts'
import { envOfHostname } from '../accounts/env-of-host.ts'
import { ACCOUNT_KEY, counterfactualAccount, passkeySigner } from './account.ts'
import { parsePasskey } from './passkey.ts'
import { issueChallenge, openChallenge, spendChallenge } from '../auth/challenge.ts'
import { ONBOARDING_PER_IP, allow, ipKey } from '../auth/rate-limit.ts'
import { checkPossession, checkRegistration } from '../auth/registration.ts'
import { backupFlagsOf, decodeB64url } from '../auth/webauthn.ts'
import { secondMethodRequired } from '../ops-flags.ts'
import { credentialOnRecovery, credentialOnSecondPasskey } from '../recovery/binding.ts'
import { signupsClosed } from './signups.ts'
import { PENDING_TTL_MS, insertPending, pendingByCredential, pendingOfUser, pendingView, secondMethod } from './second-method.ts'

async function jsonBody(c: Context): Promise<Record<string, unknown> | null> {
  if (!c.req.header('content-type')?.toLowerCase().startsWith('application/json')) return null
  const body: unknown = await c.req.json().catch(() => null)
  return typeof body === 'object' && body !== null && !Array.isArray(body) ? (body as Record<string, unknown>) : null
}

function ownerResponse(row: AccountRow): OwnerResponse {
  return { accountKey: row.account_key, chainId: row.chain_id, address: row.address, owners: ownersOf(row), ...(row.guardian ? { guardian: row.guardian } : {}), deployed: false }
}

export const onboarding = new Hono<AppEnv>()

/** One answer when the passkey cannot be registered, whatever the reason: bad proof, spent challenge, or a credential id that already owns an account. */
const notRegistered = (c: Context, why: string) => {
  console.log(`onboarding refused: ${why}`)
  return apiError(c, 400, 'This passkey could not be registered. If you already have an account, sign in with it.', 'ONB_PASSKEY_REFUSED')
}

// The challenge navigator.credentials.create() must carry: single use, 5 minutes, bound to this host. Stores nothing.
// otto/mamoru#667: none while sign-ups are closed, so no passkey is made for an account that cannot be opened. One given
// out before they closed still works for its 5 minutes: the gate keeps room for it (SIGNUPS_KEPT).
onboarding.post('/challenge', async (c) => {
  const rpId = new URL(c.req.url).hostname
  const env = envOfHostname(rpId)
  if (env && (await signupsClosed(c.env.DB, env, c.var.now()))) return apiError(c, 503, 'Sign-ups are closed for now.', 'ONB_SIGNUPS_CLOSED')
  const body: SignInChallenge = { ...(await issueChallenge(c.var.settings.sessionSecret, rpId, c.var.now(), 'register')), rpId }
  return c.json(body)
})

// otto/mamoru#462: the challenge the new passkey signs with navigator.credentials.get() right after create(), to show the
// authenticator kept the private key. Same shape and lifetime as the registration challenge, its own purpose. Stores nothing.
onboarding.post('/possession-challenge', async (c) => {
  const rpId = new URL(c.req.url).hostname
  const body: SignInChallenge = { ...(await issueChallenge(c.var.settings.sessionSecret, rpId, c.var.now(), 'possess')), rpId }
  return c.json(body)
})

// FR-ONB-003/005: the passkey becomes the owner of a counterfactual Safe on Base. Nothing is signed or sent.
// The request carries the registration data the browser produced for a challenge from this server (see auth/registration.ts)
// and, otto/mamoru#462, an assertion by the new passkey over a 'possess' challenge: no account (and no deposit address)
// exists for a passkey that has not signed once. A credential id owns at most one account per chain, so sign-in finds exactly one row.
onboarding.post('/owner', async (c) => {
  const body = await jsonBody(c)
  if (!body) return apiError(c, 400, 'Send a JSON body with the passkey.')
  const passkey = parsePasskey(body.passkey)
  if (!passkey) return apiError(c, 400, 'The passkey is not a valid P-256 public key with a credential id.')
  // FR-ONB-004: a backup owner needs a signature over an API challenge, which this contract does not carry yet.
  if (body.backupOwner !== undefined) return apiError(c, 400, 'A backup owner needs a signed challenge first.', 'ONB_BACKUP_UNPROVEN')
  // otto/mamoru#495: the client proves a second method next (second-method.ts); no account and no address until then.
  const wantsSecond = body.secondMethod === true

  const db = c.env.DB
  const now = c.var.now()
  const url = new URL(c.req.url)
  // A session that already has an account: the same passkey is answered again, another one is refused. No proof needed to see your own account.
  const current = await c.var.auth.current(c)
  const existing = current ? await accountOfUser(db, current.userId) : null
  if (existing) {
    c.set('accountKey', existing.account_key)
    if (existing.passkey_credential_id === passkey.credentialId) return c.json(ownerResponse(existing))
    return apiError(c, 409, 'This session already has an account with another passkey.', 'INTENT_REJECTED_STATE')
  }
  const waiting = current ? await pendingOfUser(db, current.userId) : null
  if (waiting && waiting.passkey_credential_id === passkey.credentialId) return c.json(pendingView(waiting), 202)
  // otto/mamoru#495: a session whose passkey waits for its second way in keeps that passkey. One that was lost is left to
  // expire; the app signs out and starts a new session instead (no account and no address existed for it).
  if (waiting) return apiError(c, 409, 'This session already has an account with another passkey.', 'INTENT_REJECTED_STATE')

  // Fail-closed (otto/mamoru#130): a host that is neither app.mamoru.lol nor beta.mamoru.lol is refused
  // before anything is written. There is no default env to fall back to, and the origin middleware alone
  // is not enough — it only proves the Origin header matches this request's own host, not that the host
  // is one of the two this Worker is meant to onboard against (a preview or mirror domain would still
  // pass that check against itself).
  const env = envOfHostname(url.hostname)
  if (!env) return notRegistered(c, 'unrecognized host')
  // otto/mamoru#495: with the /ops flag second_method_required on for this environment, no account exists without a second
  // way in (owner's rule, 7 Dec): the signup screen asks for it (config.secondMethodRequired) and sends secondMethod; a
  // client that does not is refused before anything is written (#498 audit P1-2, closed with the screen).
  if (!wantsSecond && (await secondMethodRequired(db, env))) {
    return apiError(c, 400, 'This account needs a second way in. Reload the page and start again.', 'ONB_SECOND_METHOD_REQUIRED')
  }

  // Anonymous from here: bounded per client IP, and nothing is written before the registration data checks out.
  const secret = c.var.settings.sessionSecret
  const ip = c.req.header('cf-connecting-ip') ?? 'unknown'
  if (!(await allow(db, await ipKey(secret, ip, 'onb'), ONBOARDING_PER_IP, now))) {
    return apiError(c, 429, 'Too many accounts from this network. Wait a few minutes and try again.', 'AUTH_RATE_LIMITED')
  }
  const proof = typeof body.proof === 'object' && body.proof !== null ? (body.proof as Record<string, unknown>) : null
  const clientDataJSON = decodeB64url(proof?.clientDataJSON, 4096)
  const authenticatorData = decodeB64url(proof?.authenticatorData, 4096)
  if (!proof || !clientDataJSON || !authenticatorData) return notRegistered(c, 'no proof')
  const possession = typeof body.possession === 'object' && body.possession !== null ? (body.possession as Record<string, unknown>) : null
  const signed = {
    authenticatorData: decodeB64url(possession?.authenticatorData, 2048),
    clientDataJSON: decodeB64url(possession?.clientDataJSON, 4096),
    signature: decodeB64url(possession?.signature, 256),
  }
  if (!possession || !signed.authenticatorData || !signed.clientDataJSON || !signed.signature) return notRegistered(c, 'no possession proof')
  const opened = await openChallenge(secret, url.hostname, proof.token, now, 'register')
  if (!opened) return notRegistered(c, 'challenge token')
  const openedPossess = await openChallenge(secret, url.hostname, possession.token, now, 'possess')
  if (!openedPossess) return notRegistered(c, 'possession challenge token')
  // Both spent before anything is verified: one pair of challenges is one attempt.
  if (!(await spendChallenge(db, opened.challenge, opened.exp, now))) return notRegistered(c, 'challenge replayed')
  if (!(await spendChallenge(db, openedPossess.challenge, openedPossess.exp, now))) return notRegistered(c, 'possession challenge replayed')
  const site = { origin: url.origin, rpId: url.hostname }
  const refusal = await checkRegistration({ clientDataJSON, authenticatorData }, { ...site, challenge: opened.challenge }, passkey)
  if (refusal) return notRegistered(c, refusal)
  const possessed = await checkPossession({ authenticatorData: signed.authenticatorData, clientDataJSON: signed.clientDataJSON, signature: signed.signature }, { ...site, challenge: openedPossess.challenge }, passkey)
  if (possessed) return notRegistered(c, possessed)
  // One credential id, one account. Checked before a user row or a cookie exists; the unique index settles a race.
  if (await accountByCredential(db, c.var.settings.chainId, passkey.credentialId)) return notRegistered(c, 'credential id already registered')
  if (await pendingByCredential(db, passkey.credentialId)) return notRegistered(c, 'credential id already waiting for a second method')
  // otto/mamoru#497: a passkey a recovery names belongs to that recovery's account: one credential, one account.
  if (await credentialOnRecovery(db, passkey.credentialId)) return notRegistered(c, 'credential id named by a recovery')
  if (await credentialOnSecondPasskey(db, passkey.credentialId)) return notRegistered(c, 'credential id is an account\'s second passkey')

  const session = await c.var.auth.ensure(c)
  const accountKey = crypto.randomUUID()
  if (wantsSecond) {
    const flags = backupFlagsOf(signed.authenticatorData)
    const pending = {
      user_id: session.userId,
      account_key: accountKey,
      passkey_credential_id: passkey.credentialId,
      passkey_x: passkey.x,
      passkey_y: passkey.y,
      env,
      passkey_backup_eligible: flags ? (flags.backupEligible ? 1 : 0) : null,
      passkey_backed_up: flags ? (flags.backedUp ? 1 : 0) : null,
      passkey_transports: Array.isArray(body.transports) ? JSON.stringify(cleanTransports(body.transports)) : null,
      verified_at: now.toISOString(),
      expires_at: new Date(now.getTime() + PENDING_TTL_MS).toISOString(),
    }
    if (!(await insertPending(db, pending))) {
      if (!current) {
        await db.prepare('DELETE FROM users WHERE user_id = ?').bind(session.userId).run()
        deleteCookie(c, SESSION_COOKIE, { prefix: 'host', path: '/', secure: true })
      }
      return notRegistered(c, 'credential id already waiting (race)')
    }
    return c.json(pendingView(pending), 202)
  }
  const account = counterfactualAccount(accountKey, passkey)
  const row: AccountRow = {
    account_key: accountKey,
    user_id: session.userId,
    chain_id: c.var.settings.chainId,
    address: account.address,
    owners_json: JSON.stringify(account.owners),
    passkey_credential_id: passkey.credentialId,
    passkey_x: passkey.x,
    passkey_y: passkey.y,
    salt_nonce: account.saltNonce.toString(),
    preset: conservadorV1.preset,
    policy_version: conservadorV1.version,
    recovery_ack_at: null,
    created_at: now.toISOString(),
    env,
    is_test: 0,
    passkey_verified_at: now.toISOString(),
  }
  if (!(await insertAccount(db, row))) {
    // Lost a race for the same credential id: take back the user row and the cookie this request just made.
    if (!current) {
      await db.prepare('DELETE FROM users WHERE user_id = ?').bind(session.userId).run()
      deleteCookie(c, SESSION_COOKIE, { prefix: 'host', path: '/', secure: true })
    }
    return notRegistered(c, 'credential id already registered (race)')
  }
  // otto/mamoru#489: BE/BS of the possession assertion (the current state of the authenticator) and the transports create() reported.
  await recordPasskeyFlags(db, passkey.credentialId, backupFlagsOf(signed.authenticatorData), Array.isArray(body.transports) ? cleanTransports(body.transports) : undefined)
  c.set('accountKey', row.account_key)
  return c.json(ownerResponse(row), 201)
})

onboarding.route('/second-method', secondMethod)

onboarding.post('/recovery-ack', async (c) => {
  const session = await c.var.auth.current(c)
  if (!session) return apiError(c, 401, 'Sign in first.', 'AUTH_REQUIRED')
  const body = await jsonBody(c)
  const accountKey = body?.accountKey
  if (typeof accountKey !== 'string' || !ACCOUNT_KEY.test(accountKey)) return accountNotFound(c)
  const row = await ownedSleeve(c, session.userId, accountKey)
  if (!row) return accountNotFound(c)
  c.set('accountKey', row.account_key)
  await acknowledgeRecovery(c.env.DB, accountKey, c.var.now().toISOString())
  return c.json({ ok: true as const })
})

// FR-ONB-006: public data only, rebuilt from the stored owners, saltNonce and passkey, and checked against the stored address.
onboarding.get('/kit', async (c) => {
  const session = await c.var.auth.current(c)
  if (!session) return apiError(c, 401, 'Sign in first.', 'AUTH_REQUIRED')
  const accountKey = c.req.query('accountKey')
  if (!accountKey || !ACCOUNT_KEY.test(accountKey)) return accountNotFound(c)
  const row = await ownedSleeve(c, session.userId, accountKey)
  if (!row) return accountNotFound(c)
  c.set('accountKey', row.account_key)
  const kit = recoveryKit({ chainId: row.chain_id, owners: ownersOf(row), saltNonce: BigInt(row.salt_nonce), webauthn: passkeySigner(row.passkey_x, row.passkey_y), permissionIds: [], tokenIds: [], ...(row.guardian ? { guardian: row.guardian } : {}) })
  if (kit.address.toLowerCase() !== row.address.toLowerCase()) return apiError(c, 500, 'The recovery kit does not match the stored account address.')
  c.header('content-disposition', `attachment; filename="mamoru-recovery-kit-${row.address}.json"`)
  c.header('cache-control', 'no-store')
  return c.json(kit)
})
