// otto/mamoru#497: the recovery screens' real client (lib/recovery-flow.ts RecoveryClient), its own chunk: the passkey, the
// file's key and the Worker's /api/recovery routes, none of it before somebody asks to recover an account.
import { SUPPORTED_CHAINS, type Address } from '@mamoru/domain'
import { RECOVERS_EVERY_SAFE } from '@mamoru/account/guardian/recovery-every'
import { askChallenge, post, recoverOneSafe, RecoveryRequestError, startEveryRecovery, startRecoveryWithFile, type NewPasskey, type RecoveryChallenge } from './guardian-recovery.ts'
import { base64url, createOwnerPasskey, labelPasskey, PasskeyError } from './passkey.ts'
import { isPasskeyCancel } from './passkey-sign.ts'
import { withDecryptedKey } from './recovery-file.ts'
import { forgetAttempt, isSpent, keepEnd, saveAttempt, savedAttempt, stillOut, type RecoveryClient, type RecoveryProgress, type RecoveryStart, type SavedAttempt } from './recovery-flow.ts'

const chainName = (chainId: number) => SUPPORTED_CHAINS.find((c) => c.chainId === chainId)?.name ?? `chain ${chainId}`

/**
 * The passkey that takes over. The challenge is the browser's own: nothing here proves the passkey to Mamoru, the request
 * does that when it signs the Worker's nonce. Named as the account it will open.
 */
async function createPasskey(account: Address): Promise<NewPasskey> {
  try {
    const c = await createOwnerPasskey({ challenge: base64url(crypto.getRandomValues(new Uint8Array(32))), token: 'recovery', rpId: location.hostname, expiresAt: new Date(Date.now() + 300_000).toISOString() })
    try {
      labelPasskey(c.userId, account, location.hostname === 'beta.mamoru.lol')
    } catch {
      // Only its name in the password manager: the passkey is saved.
    }
    return { credentialId: c.passkey.credentialId, x: c.passkey.x, y: c.passkey.y }
  } catch (e) {
    if (isPasskeyCancel(e)) throw new RecoveryRequestError('PASSKEY_CANCELLED', 'No passkey was made.')
    if (e instanceof PasskeyError && e.unsupported) throw new RecoveryRequestError('PASSKEY_UNSUPPORTED', e.message)
    throw new RecoveryRequestError('PASSKEY_FAILED', 'The new passkey could not be made. Try again.')
  }
}

/** Of the ten minutes the text of a challenge is good, how long one is still used: the prompt and the file come after it. */
const GOOD_MS = 5 * 60_000
const good = (e: { at: number } | undefined | null) => !!e && Date.now() - e.at < GOOD_MS

// What the prompt needs first is kept until it is used. A browser may refuse a prompt that did not come straight from the tap:
// whatever one tap had to ask for, the next one has.
const early = new Map<Address, { at: number; challenge: Promise<RecoveryChallenge> }>()
function ahead(account: Address): Promise<RecoveryChallenge> {
  const kept = early.get(account)
  if (kept && good(kept)) return kept.challenge
  const asked = { at: Date.now(), challenge: askChallenge(account) }
  early.set(account, asked)
  asked.challenge.catch(() => void (early.get(account) === asked && early.delete(account)))
  return asked.challenge
}
async function challengeOf(account: Address): Promise<RecoveryChallenge> {
  const had = good(early.get(account))
  try {
    return await ahead(account)
  } catch (e) {
    // The one asked for before the tap failed: once more, to say what is wrong now.
    if (!had) throw e
    return ahead(account)
  }
}

/** The attempt that `p` was last sent with from this device: when its answer was lost, the next start finds it by this. */
function sentWith(account: Address, p: NewPasskey): string | null {
  const a = savedAttempt()
  return a?.passkey?.credentialId === p.credentialId && a.account === account ? a.attempt : null
}
/** Over, or never on chain as far as Mamoru knows: the same passkey may ask again. */
const AGAIN: readonly RecoveryProgress['state'][] = ['ended', 'dropped', 'unsettled']
/** That attempt let another request be made: the next tap does not ask it first. `out`: its request can still arrive. */
let cleared: { attempt: string; at: number; out: boolean } | null = null

async function progress(account: Address, attempt: string): Promise<RecoveryProgress | null> {
  try {
    const p = (await post('/api/recovery/progress', { account, attempt })) as RecoveryProgress
    if (typeof p.state !== 'string' || !Array.isArray(p.targets)) throw new RecoveryRequestError('RECOVERY_UNAVAILABLE', 'Mamoru did not answer.')
    return p
  } catch (e) {
    if (e instanceof RecoveryRequestError && e.code === 'RECOVERY_NOT_FOUND') return null
    throw e
  }
}

type StartWith = Parameters<typeof startRecoveryWithFile>[0]
/** An account with one Safe, on Base: no Safe is ever left out, so `leaveOut` is not asked. */
async function startOne(o: StartWith): Promise<RecoveryStart> {
  const s = await startRecoveryWithFile(o)
  return {
    attempt: s.attempt,
    progress: {
      state: 'waiting',
      startedAt: new Date().toISOString(),
      readyAt: s.executeAfter,
      targets: [{ chainId: s.chainId, network: chainName(s.chainId), safe: s.safe, state: 'waiting', executeAfter: s.executeAfter, waitSeconds: s.waitSeconds }],
      leftOut: [],
    },
  }
}

async function start({ account, file, password, newPasskey }: Parameters<RecoveryClient['start']>[0], send: (o: StartWith) => Promise<RecoveryStart>): Promise<RecoveryStart> {
  const before = sentWith(account, newPasskey)
  if (before && !(cleared?.attempt === before && good(cleared))) {
    // Not known is not "nothing was sent": nothing is asked for again until Mamoru says how that one stands.
    const p = await progress(account, before).catch(() => {
      throw new RecoveryRequestError('RECOVERY_UNKNOWN', 'The recovery may have started.')
    })
    if (p) keepEnd({ account, attempt: before }, p)
    if (p && !AGAIN.includes(p.state)) return { attempt: before, progress: p }
    cleared = { attempt: before, at: Date.now(), out: !isSpent(p) }
  }
  let out = !!before && cleared!.out
  const left: { now?: SavedAttempt; was?: SavedAttempt | null } = {}
  try {
    const challenge = await challengeOf(account)
    const s = await send({
      account,
      file,
      password,
      newPasskey,
      challenge,
      preparing: () => void early.delete(account),
      // Before it leaves, in what outlives this tab: whatever becomes of the answer, the page finds it, and its passkey.
      sending: (attempt) => {
        left.was = savedAttempt()
        left.now = { account, attempt, passkey: newPasskey }
        saveAttempt(left.now)
      },
    })
    // It was running already, from before: that is the one to ask about.
    if (left.now && s.attempt !== left.now.attempt) saveAttempt({ ...left.now, attempt: s.attempt })
    return s
  } catch (failed) {
    let e = failed
    const code = (e as { code?: unknown } | null)?.code
    if (code === 'RECOVERY_UNKNOWN') throw e
    // Refused: it never happens. What was saved before it left still can, of another account too; what was saved since stays.
    if (left.now) forgetAttempt(left.now, left.was)
    if (before && (code === 'RECOVERY_PENDING' || code === 'RECOVERY_BUSY')) {
      // It may have arrived meanwhile: it is this same recovery. Unless Mamoru says so, what waits can be somebody else's.
      const waits = code === 'RECOVERY_PENDING'
      const p = await progress(account, before).catch(() => null)
      if (p) keepEnd({ account, attempt: before }, p)
      if (p && !AGAIN.includes(p.state) && !(waits && p.state === 'taken')) return { attempt: before, progress: p }
      // By this answer and not by the one from before the try: with none, it can still arrive. The next try says the same.
      out = !isSpent(p)
      if (cleared?.attempt === before) cleared.out = out
      if (waits && p?.state === 'unsettled') e = new RecoveryRequestError('RECOVERY_ON_ITS_WAY', 'The first request is still on its way.')
    }
    if (code !== 'RECOVERY_RATE_LIMITED') ahead(account).catch(() => undefined)
    throw out ? stillOut(e) : e
  }
}

/** One Safe that was left behind. What this device saved stays: it is the same attempt that is asked about. */
async function one({ account, ...o }: Parameters<RecoveryClient['one']>[0]): Promise<RecoveryStart> {
  try {
    return await recoverOneSafe({ ...o, account, challenge: await challengeOf(account), preparing: () => void early.delete(account) })
  } catch (e) {
    // There is no new passkey to keep, and how it stands is on this same page.
    if ((e as { code?: unknown } | null)?.code === 'RECOVERY_UNKNOWN') throw new RecoveryRequestError('RECOVERY_ONE_UNKNOWN', 'The recovery may have started.')
    throw e
  }
}

/** `every`: a recovery of every Safe of the account; otherwise only one with one Safe is recovered, and the server refuses the others. */
export const recoveryClientOf = (every: boolean): RecoveryClient => ({
  createPasskey,
  check: ({ file, password }) => withDecryptedKey(file, password, () => undefined),
  ahead: (account) => void ahead(account).catch(() => undefined),
  start: (o) => start(o, every ? (w) => startEveryRecovery({ ...w, leaveOut: o.leaveOut }) : startOne),
  one,
  progress,
})
export const recoveryClient: RecoveryClient = recoveryClientOf(RECOVERS_EVERY_SAFE)
