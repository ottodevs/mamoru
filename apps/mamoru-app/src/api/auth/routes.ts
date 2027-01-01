import { Hono, type Context } from 'hono'
import { deleteCookie } from 'hono/cookie'
import type { Hex0x, SessionView, SignInChallenge } from '@mamoru/domain'
import type { AppEnv } from '../context.ts'
import { apiError } from '../errors.ts'
import { accountByCredential, markPasskeyVerified, passkeyFlagsView, recordPasskeyFlags, type AccountRow } from '../accounts/store.ts'
import { issueChallenge, openChallenge, spendChallenge } from './challenge.ts'
import { SIGNIN_LIMITS, allow, count, countNothing, credentialKey, ipKey } from './rate-limit.ts'
import { assertionShape } from '@mamoru/account/live'
import { SESSION_COOKIE } from './device-session.ts'
import { assertionOf, readBody, verifyOwner, type AssertionBody } from './owner-assertion.ts'
import { backupFlagsOf } from './webauthn.ts'
import { ownCredentialState, recoveredAccount } from '../recovery/binding.ts'
import { secondPasskeyLive } from '../accounts/approver.ts'
import { sessionEpochOf } from '../accounts/session-owners.ts'
import { epochFor, lookLater, recordSignIn, signerOf, signingKey, tryAgain, type Signer } from './signer.ts'

// Returning owner (otto/mamoru#6): a device without a session proves it holds the passkey that owns an account, and
// gets the same device session onboarding gives. No new authority: owner transactions still need a passkey signature each.

/** One answer for every refusal: the caller never learns which check failed, or whether the credential exists. */
export const refused = (c: Context, why: string) => {
  console.log(`signin refused: ${why}`)
  return apiError(c, 401, 'Sign-in failed.', 'AUTH_SIGNIN_FAILED')
}
export const slowDown = (c: Context) => apiError(c, 429, 'Too many sign-in attempts. Wait a few minutes and try again.', 'AUTH_RATE_LIMITED')

/** The site this request was served on. app.mamoru.lol and beta.mamoru.lol are different RP IDs and stay separate identities. */
export function site(c: Context): { origin: string; rpId: string } {
  const url = new URL(c.req.url)
  return { origin: url.origin, rpId: url.hostname }
}

export const signIn = new Hono<AppEnv>()

signIn.post('/challenge', async (c) => {
  const { rpId } = site(c)
  const issued = await issueChallenge(c.var.settings.sessionSecret, rpId, c.var.now())
  const body: SignInChallenge = { ...issued, rpId }
  return c.json(body)
})

signIn.post('/signin', async (c) => {
  const now = c.var.now()
  const db = c.env.DB
  const secret = c.var.settings.sessionSecret
  const { origin, rpId } = site(c)

  // Cloudflare sets cf-connecting-ip; without it (tests, local dev) every caller shares one bucket.
  const ip = c.req.header('cf-connecting-ip') ?? 'unknown'
  if (!(await allow(db, await ipKey(secret, ip), SIGNIN_LIMITS.perIp, now))) return slowDown(c)

  const body = await readBody(c)
  const a = body ? assertionOf(body) : null
  if (!body || !a) return refused(c, 'body')
  const { credentialId, authenticatorData } = a

  const opened = await openChallenge(secret, rpId, body.token, now)
  if (!opened) return refused(c, 'challenge token')
  // Spent before anything is verified: one challenge is one attempt, and a captured assertion cannot be sent again.
  if (!(await spendChallenge(db, opened.challenge, opened.exp, now))) return refused(c, 'challenge replayed')

  // From here on every request does the same work whatever is wrong with it (owner-assertion.ts): the account row is
  // read and verifyOwner runs, and the outcome is decided at the end.
  // otto/mamoru#613 (spec 018 RC-09), behind the /ops flag second_passkey_live: the home's owners decide, for every passkey (signer.ts: once they changed).
  if (await secondPasskeyLive(db)) {
    const { signer, unread } = await signerOf(c, credentialId, 'once changed')
    const { account, why } = await verifyOwner(db, a, { challenge: opened.challenge, origin, rpId }, signer?.row ?? null, signingKey(db, signer, !unread))
    // The owners cannot be read (signer.ts): only whoever holds the passkey is told, and anyone else is refused as always.
    if (unread && !why) return tryAgain(c)
    if (why || !account) return signInRefused(c, a, !!signer, why)
    return signedIn(c, signer!, backupFlagsOf(authenticatorData))
  }

  // otto/mamoru#497: a passkey a recovery made the owner signs in to that account (the chain shows the recovery done); the
  // passkey the account was created with no longer does once that happened.
  const own = await accountByCredential(db, c.var.settings.chainId, credentialId)
  // The epoch this session gets, read before the passkey is found to count and whoever it is of: a home ready that lands
  // after that ends this session too (otto/mamoru#613, spec 018 RC-33).
  const epoch = await sessionEpochOf(db, own?.user_id ?? '')
  // An id that is both an account's and a recovery's new passkey is ambiguous: it signs in to neither. One statement here,
  // as the unknown-credential path makes one (recoveredAccount's lookup), so both cost the same.
  const { replaced, ambiguous } = own ? await ownCredentialState(db, own.account_key, credentialId) : { replaced: false, ambiguous: false }
  const recovered = own ? null : await recoveredAccount(c, c.var.settings.chainId, credentialId)
  const row = recovered ? recovered.account : own && !replaced && !ambiguous ? own : null
  if (replaced) console.log(`signin: account ${own!.account_key} was recovered to another passkey; its first passkey no longer signs in`)
  if (ambiguous) console.warn(`signin: credential of account ${own!.account_key} is also named by a recovery: refused as ambiguous`)
  const { account, why } = await verifyOwner(db, a, { challenge: opened.challenge, origin, rpId }, row, recovered?.key)
  if (why || !account) return signInRefused(c, a, !!row, why)

  // otto/mamoru#462: this passkey just signed, so it exists. Every sleeve it owns (Base and any remote) is marked.
  await markPasskeyVerified(db, credentialId, now.toISOString())
  // otto/mamoru#489: BE and BS come with every assertion; accounts that predate the columns fill in here.
  const flags = backupFlagsOf(authenticatorData)
  await recordPasskeyFlags(db, credentialId, flags)
  const session = await c.var.auth.bind(c, account.user_id, recovered?.epoch ?? epoch)
  c.set('accountKey', account.account_key)
  const passkey = passkeyFlagsView(seenWith(account, !recovered, flags))
  const view: SessionView = { ...session, accountKey: account.account_key, address: account.address as Hex0x, ...(passkey ? { passkey } : {}) }
  return c.json(view)
})

/** The row with the copy flags of the passkey that just signed. What it keeps about its own (`creation`) says nothing about another one. */
const seenWith = (row: AccountRow, creation: boolean, flags: ReturnType<typeof backupFlagsOf>): AccountRow => ({
  ...row,
  ...(creation ? {} : { passkey_backup_eligible: null, passkey_backed_up: null, passkey_transports: null }),
  ...(flags ? { passkey_backup_eligible: Number(flags.backupEligible), passkey_backed_up: Number(flags.backedUp) } : {}),
})

/** The refusal of a complete assertion over a valid challenge. `known`: some account's own credential failed; never told, only counted. */
async function signInRefused(c: Context<AppEnv>, a: AssertionBody, known: boolean, why: string | null): Promise<Response> {
  const db = c.env.DB
  const now = c.var.now()
  // Failures are counted per credential only here (complete assertion, valid challenge) and only for credentials that
  // exist; the count is for the log and never refuses anyone. An unknown credential runs the same statements on no row.
  const key = await credentialKey(a.credentialId)
  if (known) {
    const failures = await count(db, key, now)
    if (failures === SIGNIN_LIMITS.credentialFailuresLogged) console.warn(`signin: ${failures} failed attempts on one credential in ${SIGNIN_LIMITS.windowSeconds / 60} minutes`)
  } else await countNothing(db, key, now)
  // This check has no chain to overrule it, so it stays strict; a false refusal blocks sign-in, never funds. The
  // non-secret shape of the assertion is logged so a real device that is refused can be diagnosed.
  return refused(c, `${why ?? 'credential'} ${JSON.stringify(assertionShape(a))}`)
}

/** otto/mamoru#613: this device's session, once the signer's passkey proved itself. */
async function signedIn(c: Context<AppEnv>, s: Signer, flags: ReturnType<typeof backupFlagsOf>): Promise<Response> {
  const epoch = await epochFor(c.env.DB, s)
  if (epoch === null) return tryAgain(c)
  await recordSignIn(c.env.DB, s, flags, c.var.now().toISOString())
  lookLater(c, s)
  const session = await c.var.auth.bind(c, s.row.user_id, epoch)
  c.set('accountKey', s.row.account_key)
  const passkey = passkeyFlagsView(seenWith(s.row, s.kind === 'creation', flags))
  const view: SessionView = { ...session, accountKey: s.row.account_key, address: s.row.address as Hex0x, ...(passkey ? { passkey } : {}) }
  return c.json(view)
}

// otto/mamoru#473: Log out. The session cookie is HttpOnly, so only the server can take it off this device. The cookie is
// signed and stateless: logging out ends the session on this device; it does not revoke a copy taken elsewhere, which
// still lapses at its 30-day expiry. Answers the same with or without a session, and the origin check (sameOrigin)
// keeps another site from logging the owner out.
signIn.post('/signout', (c) => {
  deleteCookie(c, SESSION_COOKIE, { prefix: 'host', path: '/', secure: true })
  return c.json({ ok: true as const })
})
