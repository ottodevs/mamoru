import { Hono, type Context } from 'hono'
import type { SessionView, SupportSignInChallenge } from '@mamoru/domain'
import { assertionShape } from '@mamoru/account/live'
import type { AppEnv } from '../context.ts'
import type { Db } from '../env.ts'
import { apiError } from '../errors.ts'
import { markPasskeyVerified, recordPasskeyFlags, type AccountRow } from '../accounts/store.ts'
import { envOfHostname } from '../accounts/env-of-host.ts'
import { issueChallenge, openChallenge, spendChallenge } from './challenge.ts'
import { LINK_MAX_ATTEMPTS, SIGNIN_LIMITS, allow, ipKey } from './rate-limit.ts'
import { assertionOf, readBody, verifyOwner } from './owner-assertion.ts'
import { refused, site, slowDown } from './routes.ts'
import { backupFlagsOf, constantTimeEqual, sha256 } from './webauthn.ts'
import { ownCredentialState } from '../recovery/binding.ts'
import { secondPasskeyLive } from '../accounts/approver.ts'
import { sessionEpochOf } from '../accounts/session-owners.ts'
import { epochFor, lookLater, recordSignIn, signerOf, signingKey, tryAgain } from './signer.ts'

// otto/mamoru#488: support sign-in link. A security key that keeps no resident passkey is invisible to the normal
// sign-in, which asks the browser for any passkey of this site (allowCredentials: []). /ops issues a one-time link for
// one account (migrations/d1/0035_support_signin_links.sql); this page asks the browser for that account's stored
// credential id only, and the assertion is verified exactly like a sign-in (owner-assertion.ts).
//
// Threat model:
// - Guessing: the token is 32 random bytes; only its SHA-256 (with a label) is stored, so a read of D1 gives no link.
// - Leaked link: it opens nothing by itself. The account still needs a fresh signature by its own passkey, with user
//   verification; the link only names which credential id to ask for. It lasts at most an hour (CHECK in the table),
//   works once, and dies after LINK_MAX_ATTEMPTS refused assertions. The token travels in the URL fragment, which the
//   browser never sends to a server or in a Referer, and the page removes it from the address bar on load.
// - Replay: the challenge is single use (spendChallenge), its MAC binds the purpose, the host and the link's hash, and
//   the link is spent in the same request that signs in.
// - Other account: the assertion must come from the link's credential id and verify against that account's key.
// - RP ID: the link works only on the host the account was created on (accounts.env), the only RP ID its passkey has.
// - Volume: both routes count against the same per-IP bucket as the normal sign-in.

export { LINK_MAX_ATTEMPTS }
/** The table's CHECK says the same; the app checks again so a row written around it is still refused. */
export const LINK_MAX_TTL_SECONDS = 60 * 60
const LINK_TOKEN = /^[A-Za-z0-9_-]{43}$/
const LINK_LABEL = 'mamoru:support-signin:v1'

type LinkRow = { token_hash: string; account_key: string; created_at: number; expires_at: number; used_at: number | null; attempts: number }

const hex = (b: Uint8Array) => Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('')

/** What /ops stores for a link token: lowercase hex SHA-256 of `mamoru:support-signin:v1\n<token>`. */
export async function linkHash(token: string): Promise<string> {
  return hex(await sha256(`${LINK_LABEL}\n${token}`))
}

const unix = (d: Date) => Math.floor(d.getTime() / 1000)

/** The link's hash, when `token` has the shape of one. */
async function hashOf(token: unknown): Promise<string | null> {
  return typeof token === 'string' && LINK_TOKEN.test(token) ? linkHash(token) : null
}

/**
 * The account a live link signs in to: unused, not expired, under the attempt cap, issued for at most an hour, for an
 * account on this chain that was created on this host. Null otherwise, with the reason for the log.
 */
async function liveLink(c: Context<AppEnv>, db: Db, hash: string, now: Date): Promise<{ link: LinkRow; account: AccountRow } | { why: string }> {
  let link: LinkRow | null
  try {
    link = await db.prepare('SELECT * FROM support_signin_links WHERE token_hash = ?').bind(hash).first<LinkRow>()
  } catch (e) {
    // Before the migration: no link exists, so every link reads as expired.
    if (/no such table/i.test(e instanceof Error ? e.message : String(e))) return { why: 'link table missing' }
    throw e
  }
  if (!link) return { why: 'link unknown' }
  if (link.used_at !== null) return { why: 'link used' }
  if (link.expires_at <= unix(now) || link.expires_at - link.created_at > LINK_MAX_TTL_SECONDS || link.created_at > unix(now)) return { why: 'link expired' }
  if (link.attempts >= LINK_MAX_ATTEMPTS) return { why: 'link exhausted' }
  const account = await db.prepare('SELECT * FROM accounts WHERE account_key = ?').bind(link.account_key).first<AccountRow>()
  if (!account || account.chain_id !== c.var.settings.chainId) return { why: 'link account' }
  // A passkey is scoped to the host it was created on; on the other host the browser could never find it.
  if (envOfHostname(site(c).rpId) !== account.env) return { why: 'link rp id' }
  return { link, account }
}

const linkInvalid = (c: Context, why: string) => {
  console.log(`support signin refused: ${why}`)
  return apiError(c, 404, 'This sign-in link has expired or was already used.', 'AUTH_LINK_INVALID')
}

/** The bucket the normal sign-in counts in: a support link gives no extra attempts. */
async function withinIpLimit(c: Context<AppEnv>, now: Date): Promise<boolean> {
  const ip = c.req.header('cf-connecting-ip') ?? 'unknown'
  return allow(c.env.DB, await ipKey(c.var.settings.sessionSecret, ip), SIGNIN_LIMITS.perIp, now)
}

export const supportSignIn = new Hono<AppEnv>()

supportSignIn.post('/challenge', async (c) => {
  const now = c.var.now()
  if (!(await withinIpLimit(c, now))) return slowDown(c)
  const body = await readBody(c)
  const hash = body ? await hashOf(body.link) : null
  if (!hash) return linkInvalid(c, 'link shape')
  const live = await liveLink(c, c.env.DB, hash, now)
  if ('why' in live) return linkInvalid(c, live.why)
  const { rpId } = site(c)
  const issued = await issueChallenge(c.var.settings.sessionSecret, `${rpId}\n${hash}`, now, 'support')
  // No transports are stored at registration today, so none are sent: the browser then offers every way a key can
  // connect (USB, NFC, Bluetooth, phone).
  const view: SupportSignInChallenge = { ...issued, rpId, credentialId: live.account.passkey_credential_id }
  return c.json(view)
})

supportSignIn.post('/signin', async (c) => {
  const now = c.var.now()
  const db = c.env.DB
  if (!(await withinIpLimit(c, now))) return slowDown(c)
  const { origin, rpId } = site(c)

  const body = await readBody(c)
  const a = body ? assertionOf(body) : null
  const hash = body ? await hashOf(body.link) : null
  if (!body || !a || !hash) return refused(c, 'support body')

  const opened = await openChallenge(c.var.settings.sessionSecret, `${rpId}\n${hash}`, body.token, now, 'support')
  if (!opened) return refused(c, 'support challenge token')
  if (!(await spendChallenge(db, opened.challenge, opened.exp, now))) return refused(c, 'support challenge replayed')

  const live = await liveLink(c, db, hash, now)
  const link = 'why' in live ? null : live.link
  // Only the link's own credential is a candidate; anything else verifies against the decoy key and is refused.
  const linked = 'why' in live ? null : constantTimeEqual(live.account.passkey_credential_id, a.credentialId) ? live.account : null
  // otto/mamoru#613 (spec 018 RC-09), behind second_passkey_live: the same rule as sign-in, read whatever the link says.
  const ownersDecide = await secondPasskeyLive(db)
  const read = ownersDecide ? await signerOf(c, a.credentialId, 'once changed') : null
  const signer = read?.signer && linked?.account_key === read.signer.row.account_key ? read.signer : null
  // otto/mamoru#497: the same eligibility as sign-in: a passkey a recovery replaced, or an id a recovery also names, never
  // signs in. One statement whatever the outcome, after the epoch its session gets: a home ready that lands in between ends it.
  const epochBefore = ownersDecide ? 0 : await sessionEpochOf(db, linked?.user_id ?? '')
  const state = ownersDecide ? null : await ownCredentialState(db, linked?.account_key ?? '', a.credentialId)
  const row = state ? (linked && !state.replaced && !state.ambiguous ? linked : null) : (signer?.row ?? null)
  const { account, why } = await verifyOwner(db, a, { challenge: opened.challenge, origin, rpId }, row, signer ? signingKey(db, signer, !read?.unread) : undefined)
  // The owners could not be read (signer.ts): the link keeps its attempts.
  if (read?.unread && !why) return tryAgain(c)

  // Spent in the same request that signs in: a second valid assertion for this link finds it used.
  const spent =
    !why && account && link
      ? await db
          .prepare('UPDATE support_signin_links SET used_at = ? WHERE token_hash = ? AND used_at IS NULL AND attempts < ? RETURNING token_hash')
          .bind(unix(now), link.token_hash, LINK_MAX_ATTEMPTS)
          .first<{ token_hash: string }>()
      : null
  if (!account || !spent) {
    if (link) await db.prepare('UPDATE support_signin_links SET attempts = attempts + 1 WHERE token_hash = ?').bind(link.token_hash).run()
    const reason = 'why' in live ? live.why : (why ?? 'link spent')
    return refused(c, `support ${reason} ${JSON.stringify(assertionShape(a))}`)
  }

  // After the link is spent: a signer found gone here ends every other open link, not the one that just signed in.
  const epoch = signer ? await epochFor(db, signer) : epochBefore
  if (epoch === null) {
    // No session was opened, so the link is not spent; unless the user's sessions ended meanwhile, and the links with them.
    // The epoch a sign-in reads is the user's highest, over all their accounts (signer.ts), so that is what it is held to.
    await db
      .prepare('UPDATE support_signin_links SET used_at = NULL WHERE token_hash = ? AND (SELECT MAX(session_epoch) FROM accounts WHERE user_id = ?) = ?')
      .bind(hash, account.user_id, signer?.epoch ?? 0)
      .run()
    return tryAgain(c)
  }
  if (signer) {
    await recordSignIn(db, signer, backupFlagsOf(a.authenticatorData), now.toISOString())
    lookLater(c, signer)
  } else {
    await markPasskeyVerified(db, account.passkey_credential_id, now.toISOString())
    await recordPasskeyFlags(db, account.passkey_credential_id, backupFlagsOf(a.authenticatorData))
  }
  const session = await c.var.auth.bind(c, account.user_id, epoch)
  c.set('accountKey', account.account_key)
  console.log(`support signin: link spent for account ${account.account_key}`)
  const view: SessionView = { ...session, accountKey: account.account_key }
  return c.json(view)
})
