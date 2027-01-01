// otto/mamoru#497: what the recovery screens need, with no key, no prompt and no request of their own: the shape of an
// attempt, which screen it shows, what a failure says and where, and the attempt this device started (an account address, the
// public key of its new passkey, and an id: whoever has that id can read how the recovery stands, and nothing more). The work
// is in lib/guardian-recovery.ts, loaded when the owner starts.
import { getAddress, isAddress } from 'viem'
import type { Address } from '@mamoru/domain'
import type { OwnerSet } from '@mamoru/account/guardian/recovery-alone'
import type { LeftOutWhy } from '@mamoru/account/guardian/recovery-every'
import type { NewPasskey } from './guardian-recovery.ts'

export type RecoveryTarget = {
  chainId: number
  network: string
  safe: Address
  state: 'staged' | 'sending' | 'unsettled' | 'waiting' | 'done' | 'cancelled' | 'left-behind' | 'taken' | 'open'
  /** Unix seconds, once the request is on chain. */
  executeAfter: string | null
  waitSeconds: number
  /** A signer cancelled it (`waiting`) or closed it (`open`) a moment ago, and that is not final yet. */
  confirming?: true
  /** Only of one that waits, and Mamoru does not finish it: the account has had other owners since it was asked for, or a signer closed it. */
  held?: 'home-changed' | 'closed'
}

export type RecoveryProgress = {
  /** `unsettled`: signed and not known to be on chain. It can still be: nothing has ended. */
  state: 'staging' | 'unsettled' | 'waiting' | 'home_ready' | 'bound' | 'split' | 'ended' | 'taken' | 'dropped'
  startedAt: string
  /** The one date for the person: the latest of every wait, unix seconds. Null until every request is on chain. */
  readyAt: string | null
  /** The account's Safes, home first. */
  targets: RecoveryTarget[]
  leftOut: { chainId: number; network: string; safe: Address }[]
}

export type LeftOutSafe = { chainId: number; network: string; safe: Address; reason: LeftOutWhy; hasMoney: boolean; /** Its network did not say whether the reason is so. */ unread?: true; /** Mamoru read money there. Without it, it may have some. */ moneyRead?: true }
/** The person is asked about one of these. What was set up can hold something that Mamoru does not read; where nothing was, only what it did read counts, unless nobody could check that. */
export const mayHoldMoney = (s: Pick<LeftOutSafe, 'reason' | 'hasMoney' | 'unread'>): boolean => s.hasMoney || s.reason !== 'not-deployed' || !!s.unread
/** Why one stays behind, in the question about it. */
export const whyBehind = (s: Pick<LeftOutSafe, 'reason' | 'unread'>): string => (s.unread ? recoveryCopy.leaveUnread : recoveryCopy.leaveWhy[s.reason])
/** What the question says of the money on those that stay behind. Null: there is none to speak of. */
export function moneyBehind(safes: readonly LeftOutSafe[]): string | null {
  const known = safes.filter((s) => s.hasMoney && s.moneyRead && !s.unread)
  const may = safes.filter((s) => mayHoldMoney(s) && !known.includes(s))
  return known.length + may.length ? recoveryCopy.leaveMoney(listOf(known.map((s) => s.network)), listOf(may.map((s) => s.network))) : null
}

export type RecoveryStart = { attempt: string; progress: RecoveryProgress }

/** The steps that need a key, a prompt or the server. The fixture client has its own. */
export type RecoveryClient = {
  createPasskey: (account: Address) => Promise<NewPasskey>
  /** Opens the file in the browser and forgets it: a wrong password is told before a passkey is made. */
  check: (o: { file: unknown; password: string }) => Promise<void>
  /** The passkey step is on screen: what `start` needs from the server first, so its prompt comes straight from the tap. */
  ahead?: (account: Address) => void
  start: (o: { account: Address; file: unknown; password: string; newPasskey: NewPasskey; leaveOut: (safes: LeftOutSafe[]) => Promise<boolean> }) => Promise<RecoveryStart>
  /**
   * One Safe left behind, alone: no new passkey, the home's owners. It answers with the whole recovery, under the same attempt.
   * `owners`: asked with those owners, as the browser read them from Base, before anything is asked of Mamoru or the file is opened; false stops it.
   */
  one: (o: { account: Address; target: { chainId: number; safe: Address }; file: unknown; password: string; owners: (set: OwnerSet) => Promise<boolean> }) => Promise<RecoveryStart>
  progress: (account: Address, attempt: string) => Promise<RecoveryProgress | null>
}

const COULD_NOT_CHECK = 'It could not be checked just now.'
export const recoveryCopy = {
  title: 'Recover your account',
  ask: 'Lost your passkey?',
  link: 'Recover your account',
  resume: 'See your recovery',
  noOpen: 'The recovery page did not load. Try again.',
  steps: { account: 'Account', file: 'File', passkey: 'Passkey', wait: 'Wait' },
  done: 'done',
  back: 'Back',
  close: 'Close',
  continue: 'Continue',
  tryAgain: 'Try again',
  signIn: 'Sign in with passkey',
  noSignIn: 'No sign-in needed.',
  account: (short: string) => `Account ${short}`,

  whichAccount: 'Which account?',
  whichAccountWhy: 'Choose your recovery kit, or paste the address.',
  kit: 'Recovery kit',
  kitNone: 'It holds your address, no secrets.',
  chooseFile: 'Choose file',
  change: 'Change',
  or: 'or',
  address: 'Account address',
  addressWrong: 'Enter the full account address: 0x and 40 characters.',
  kitWrong: 'This is not a Mamoru recovery kit. Choose another file, or paste the address.',
  kitIsFile: 'That is your recovery file. It goes in the next step. Here, paste the account address.',

  file: 'Your recovery file',
  fileWhy: 'The file and its password are enough. No old passkey is needed.',
  fileName: 'Recovery file',
  fileNone: 'The one you saved in Security.',
  password: 'Its password',
  show: 'Show',
  hide: 'Hide',
  showPassword: 'Show password',
  hidePassword: 'Hide password',
  noFile: 'Choose your recovery file.',
  noPassword: 'Type the password of the file.',
  opening: 'Opening the file',
  notAFile: 'This is not a recovery file. Choose the one you saved in Security.',

  passkey: 'A new passkey',
  passkeyWhy: 'It opens your account when the wait is over.',
  passkeyBody: 'This device will ask you to save it.',
  create: 'Create new passkey',
  createOther: 'Create another passkey',
  creating: 'Waiting for passkey',
  made: 'Your new passkey is saved. Use it once to start the recovery. Your file is opened in this browser, to sign the request.',
  start: 'Start the recovery',
  starting: 'Starting the recovery',
  kept: 'Your new passkey is kept.',
  stillOut: 'Your first request can still arrive, so keep your new passkey.',
  onItsWay: 'Your first request is still on its way. Wait a few minutes and ask again. Keep your new passkey.',
  notYours: 'If it is not yours, whoever still has a signer of the account signs in and cancels it, in Home or in Security, before the wait ends.',

  leaveTitle: (names: readonly string[]) => `${listOf(names)} ${names.length > 1 ? 'stay' : 'stays'} behind`,
  leaveWhy: { 'no-file': 'Your recovery file is not active there.', 'no-passkey-signer': 'A new passkey cannot sign there yet.', 'not-deployed': 'Your account is not set up there yet.', 'other-guardians': 'Recovery was changed there outside Mamoru.', 'another-home': 'It belongs with another account on Base.', unread: COULD_NOT_CHECK } satisfies Record<LeftOutWhy, string>,
  /** The reason is Mamoru's word alone. */
  leaveUnread: COULD_NOT_CHECK,
  /** More than one network, each for its own reason. */
  leaveWhyOn: (network: string, why: string) => `${network}: ${why}`,
  /** `known`: where Mamoru read some. `may`: where nobody could read it, or it reads as empty and can hold what Mamoru does not read. */
  leaveMoney: (known: string, may: string) => `${known ? `You have money on ${known}${may ? `, and you may have some on ${may}` : ''}` : `You may have money on ${may}`}. This recovery does not reach it.`,
  leaveGo: (names: string) => `Go on without ${names}`,
  leaveStop: 'Stop here',

  ownersTitle: (network: string, one: boolean) => `${network} will have ${one ? 'this signer' : 'these signers'}`,
  ownersWhy: (of: number, sign: number) => `The same as your account has on Base, read from Base itself.${of < 2 ? '' : sign > 1 ? ` ${sign} of them sign together.` : ' Any one of them signs alone.'} After the wait, only ${of < 2 ? 'this one signs' : 'these sign'} there.`,
  /** Before the Safe's whole address: what the file signs for. */
  ownersOf: (network: string) => `Your account on ${network}`,
  yourPasskey: 'Your new passkey',
  ownersGo: (network: string) => `Recover ${network}`,

  sending: 'Sending the request',
  sendingWhy: 'The wait starts when it is on every network. Stay on this page for the minute or two it takes.',
  waitWhy: 'Your new passkey works by this day. A passkey or signer the account has now can cancel before.',
  dayWhy: (day: number, days: number) => `Day ${day} of ${days}. A passkey or signer the account has now can cancel before.`,
  unsettled: 'Not confirmed',
  unsettledWhy: 'The request was sent and has not arrived yet. It still can, so keep your new passkey.',
  askAgain: 'Ask for it again',
  waitNote: 'You can close this page: Mamoru finishes the recovery by itself. Nothing else changes meanwhile.',
  until: (when: string) => `Until ${when}`,
  net: { staged: 'Not sent yet', sending: 'Sending', unsettled: 'May still start', waiting: 'Waiting', done: 'New passkey in', cancelled: 'Cancelled', 'left-behind': 'Left behind', taken: 'Other signers', open: 'Never sent' },
  someReady: (n: number, of: number) => `${n} of ${of} networks`,
  readyWhy: 'Your new passkey opens your account. The other networks are finishing.',
  splitWhy: 'Your new passkey opens your account. The rest still needs you.',
  behind: (days: number) => `It still has the old signers. Recover it alone with your file: no new passkey, its own ${days} days. Mamoru offers no deposits there until then.`,
  recoverOne: (network: string) => `Recover ${network}`,
  recovered: 'Recovered',
  recoveredWhy: 'Your new passkey is on every network. Next, add a second signer in Security.',
  recoveredSomeWhy: (names: readonly string[]) => `Your new passkey opens your account. ${listOf(names)} still ${names.length > 1 ? 'have' : 'has'} the old signers.`,
  stopped: 'Stopped',
  stoppedWhy: 'A signer of this account cancelled the recovery. Mamoru sends nothing more for it.',
  stillWaiting: 'Still waiting',
  /** `day`: when its wait ends. */
  stillWaitingText: (day: string | null) => `Mamoru will not finish it, but ${day ? `from ${day}` : 'after its waiting period'} anyone can, until a signer cancels it here too.`,
  closed: 'Closed',
  confirmingText: 'The network is confirming it, which can take half an hour. Nothing else to do here.',
  openText: 'The signed request stays valid until a signer closes it. Closing it also cancels a recovery that another recovery method of the account started there.',
  held: 'On hold',
  heldText: (network: string) =>
    `Your account changed its signers after this was asked, so Mamoru does not finish it. A signer that ${network} has now can cancel it. Until then anyone can finish it after its wait, and ${network} gets the signers that were asked then. Once it is cancelled or finished, you can recover ${network} again. If no signer is left there, contact support.`,
  taken: 'Other signers',
  takenWhy: 'The account has signers this recovery did not ask for.',
  support: 'Contact support',
  dropped: 'Not started',
  droppedWhy: 'One network could not take the request, so nothing was sent anywhere.',
  again: 'Start again',
  forget: 'Forget it on this device',
  forgetWhy: 'Forgetting it does not stop it. If it arrives later, only that passkey opens your account.',
  noAnswer: 'No answer',
  unread: 'Mamoru did not answer. This page asks again in a minute.',
  notFound: 'Not found',
  gone: 'Mamoru has no record of the recovery this device started. It may still arrive, so keep your new passkey.',
}

/** What went wrong, and which screen can fix it. `anew`: only with another passkey, so this one is let go. `signsIn`: this one opens the account already. `help`: the text names support. */
export type RecoveryProblem = { at: 'account' | 'file' | 'password' | 'passkey'; text: string; anew?: true; signsIn?: true; help?: true }

const codeOf = (e: unknown): string => (typeof e === 'object' && e !== null && 'code' in e && typeof e.code === 'string' ? e.code : '')

/** This try failed, and a request from before with the same passkey can still arrive. */
export const stillOut = (e: unknown): Error => Object.assign(e instanceof Error ? e : new Error('unknown'), { out: true })
export const mayArrive = (e: unknown): boolean => codeOf(e) === 'RECOVERY_UNKNOWN' || (e as { out?: unknown } | null)?.out === true

/**
 * `made`: a new passkey is on this device already, so the text says it is kept. `out`: an earlier request can still arrive, so the
 * text says why this try failed, and never that nothing was sent.
 */
export function recoveryProblem(e: unknown, made: boolean, out = mayArrive(e)): RecoveryProblem {
  const code = codeOf(e)
  // The lost answer says all of it already.
  if (code === 'RECOVERY_UNKNOWN') return { at: 'passkey', text: 'The answer was lost, so the request may have arrived. Try again with the same passkey: only one can start.' }
  // Refused because of a request that waits, and Mamoru said that it is this one: only then is it nobody else's.
  if (code === 'RECOVERY_ON_ITS_WAY') return { at: 'passkey', text: recoveryCopy.onItsWay }
  const p = problemOf(code, made, (nothing, why) => (out ? why : nothing))
  const kept = made && ['file', 'password'].includes(p.at)
  if (out) return { at: p.at, text: `${p.text} ${recoveryCopy.stillOut}`, ...(p.signsIn ? { signsIn: true } : {}), ...(p.help ? { help: true } : {}) }
  return { ...p, text: `${p.text}${kept ? ` ${recoveryCopy.kept}` : ''}` }
}

/** `say`: the text when nothing was sent, and the one when an earlier request can still arrive. */
function problemOf(code: string, made: boolean, say: (nothing: string, why: string) => string): RecoveryProblem {
  if (code === 'wrong-password') return { at: 'password', text: 'The password does not open this file, or the file was changed.' }
  if (['not-a-keystore', 'unsupported', 'too-costly', 'address-mismatch'].includes(code)) return { at: 'file', text: recoveryCopy.notAFile }
  if (code === 'RECOVERY_NOT_OFFERED' || code === 'RECOVERY_NOT_GUARDIAN') return { at: 'file', text: say('Mamoru cannot recover this account with a file now. Nothing was sent.', 'Mamoru cannot recover this account with a file now.') }
  if (code === 'RECOVERY_LEFT_OUT') return { at: 'passkey', text: say('Nothing was sent.', 'You stopped here.') }
  if (code === 'PASSKEY_CANCELLED') return { at: 'passkey', text: made ? say('The passkey was not used, so nothing was started. Try again.', 'The passkey was not used. Try again.') : 'No passkey was made and nothing was started. Try again.' }
  if (code === 'RECOVERY_RATE_LIMITED') return { at: 'passkey', text: say('Too many attempts from this network. Wait a few minutes and try again. Nothing was sent.', 'Too many attempts from this network. Wait a few minutes and try again.') }
  if (code === 'RECOVERY_UNAVAILABLE' || code === 'OPERATOR_UNAVAILABLE') return { at: 'passkey', text: say('Mamoru did not answer, so nothing was sent. Try again.', 'Mamoru did not answer. Try again.') }
  if (code === 'RECOVERY_EXPIRED' || code === 'RECOVERY_CHALLENGE_EXPIRED') return { at: 'passkey', text: say('The request took too long, so nothing was sent. Try again.', 'This try took too long. Try again.') }
  if (code === 'PASSKEY_UNSUPPORTED') return { at: 'passkey', text: made ? 'This browser cannot use your new passkey. Try another browser or another passkey manager.' : 'No passkey Mamoru can use was made. Try another browser or another passkey manager.' }
  if (code === 'PASSKEY_FAILED') return { at: 'passkey', text: made ? say('The new passkey could not sign, so nothing was started. Try again.', 'The new passkey could not sign. Try again.') : 'The new passkey could not be made. Try again.' }
  if (code === 'BUILD_MISMATCH') return { at: 'passkey', text: say('Mamoru prepared something other than this recovery, so the request was not signed. Reload the page and try again.', 'Mamoru prepared something other than this recovery, so this try was not signed. Reload the page and try again.') }
  if (code === 'RECOVERY_TARGET_REFUSED') return { at: 'passkey', text: say('One network could not take the request, so nothing was sent. Try again later.', 'One network could not take the request. Try again later.') }
  if (code === 'RECOVERY_OTHER_GUARDIANS') return { at: 'passkey', help: true, text: say('The recovery of this account was changed outside Mamoru, so it cannot be started here. Nothing was sent. Contact support.', 'The recovery of this account was changed outside Mamoru, so it cannot be started here. Contact support.') }
  if (code === 'RECOVERY_OTHER_HOME') return { at: 'passkey', help: true, text: say('That account belongs with another account on Base, so your file cannot recover it from here. Nothing was sent. Contact support.', 'That account belongs with another account on Base, so your file cannot recover it from here. Contact support.') }
  if (code === 'RECOVERY_STALE') return { at: 'passkey', text: say('The account changed meanwhile, so nothing was sent. Try again.', 'The account changed meanwhile. Try again.') }
  if (code === 'RECOVERY_PENDING') return { at: 'passkey', text: `${say('A recovery of this account already waits, with another passkey.', 'A recovery of this account already waits, and it may be with another passkey.')} ${recoveryCopy.notYours}` }
  if (code === 'RECOVERY_NOT_OFFERED_MULTICHAIN') return { at: 'passkey', text: say('This account is on another network too, and Mamoru cannot recover all of it yet. Nothing was sent.', 'This account is on another network too, and Mamoru cannot recover all of it yet.') }
  if (code === 'RECOVERY_ALREADY_OWNER') return { at: 'passkey', signsIn: true, text: say('This passkey already signs for your account, so nothing was sent. Sign in with it. If you cannot, create another one.', 'This passkey already signs for your account. Sign in with it. If you cannot, try again in a few minutes.') }
  if (code === 'RECOVERY_PASSKEY_REFUSED') return { at: 'passkey', anew: true, text: say('Mamoru cannot use this passkey for a recovery, so nothing was sent. Create a new one.', 'Mamoru cannot use this passkey for another request.') }
  if (code === 'RECOVERY_UNBOUND') return { at: 'passkey', text: 'This account was just recovered with a new passkey. Sign in with that one in a few minutes.' }
  if (code === 'RECOVERY_BUSY') return { at: 'passkey', text: say('The account is being updated, so nothing was sent. Try again in a few minutes.', 'The account is being updated. Try again in a few minutes.') }
  if (code === 'CHAIN_UNREADABLE' || code === 'RECOVERY_READ_UNAVAILABLE') return { at: 'passkey', text: say('The account could not be read, so nothing was sent. Try again in a minute.', 'The account could not be read. Try again in a minute.') }
  // Which of them is wrong is not known: a node can be behind, and so can Mamoru.
  if (code === 'RECOVERY_NETWORKS_DIFFER') return { at: 'passkey', help: true, text: `${say('Mamoru and a network do not say the same of your account, so nothing was sent.', 'Mamoru and a network do not say the same of your account.')} If it was changed just now, try again in a minute. If it happens again, contact support.` }
  // Of one Safe alone.
  if (code === 'RECOVERY_ONE_UNKNOWN') return { at: 'passkey', text: 'The answer was lost, so the request may have arrived. If it did, this page shows it in a few minutes.' }
  if (code === 'RECOVERY_HOME_FIRST') return { at: 'passkey', text: 'Your account on Base is not recovered yet, so nothing was sent. Try again when it is.' }
  if (code === 'RECOVERY_NOT_BEHIND') return { at: 'passkey', text: 'This account has the new owners already, or a recovery of it runs. Nothing was sent.' }
  if (code === 'RECOVERY_OWNERS_DIFFER') return { at: 'passkey', help: true, text: 'Mamoru named other signers than your account has now, so nothing was sent. If they were changed just now, try again in half an hour. If it happens again, contact support.' }
  if (code === 'RECOVERY_TOO_MANY_OWNERS') return { at: 'passkey', text: 'Your account has more than 10 signers on Base, and one network alone can be given 10 at most, so nothing was sent. Remove some of them on Base first.' }
  // Never the message of an error: it may carry what it was given, the password included.
  return { at: 'passkey', text: say('The recovery could not be started. Try again.', 'This try failed. Try again.') }
}

/** An account address as typed; null when it is not a full one. A checksum that does not match is a typing error. */
export function accountOf(text: string): Address | null {
  const t = text.trim()
  const mixed = /[a-f]/.test(t.slice(2)) && /[A-F]/.test(t.slice(2))
  return isAddress(t, { strict: mixed }) ? (getAddress(t) as Address) : null
}

/** The account a recovery kit names; 'recovery-file' for the file of the next step, null for anything else. */
export function accountOfKit(json: unknown): Address | 'recovery-file' | null {
  if (typeof json !== 'object' || json === null || Array.isArray(json)) return null
  const k = json as Record<string, unknown>
  if ('crypto' in k || 'Crypto' in k) return 'recovery-file'
  // A recovery file names an address too, its own: only a kit has the account's chain and set-up beside it.
  return typeof k.chainId === 'number' && typeof k.setup === 'object' && typeof k.address === 'string' ? accountOf(k.address) : null
}

/** The day of a date of a recovery, unix seconds. */
export const dayText = (unix: string) => new Date(Number(unix) * 1000).toLocaleDateString('en-GB', { day: 'numeric', month: 'long' })

/** Its wait has an end that is known: 0 is none. */
export const dated = (t: Pick<RecoveryTarget, 'executeAfter'>): boolean => Number(t.executeAfter) > 0

/** What the line of a network says beside its name when the state alone does not say it. `risk`: a signer, or the file, has something to do. */
export function networkSays(t: RecoveryTarget, ended: boolean): { state?: string; text: string; risk: boolean } | null {
  if (t.confirming) return { state: t.state === 'open' ? recoveryCopy.closed : recoveryCopy.net.cancelled, text: recoveryCopy.confirmingText, risk: false }
  if ((ended && t.state === 'waiting') || t.held === 'closed') return { state: recoveryCopy.stillWaiting, text: recoveryCopy.stillWaitingText(dated(t) ? dayText(t.executeAfter!) : null), risk: true }
  if (t.held) return { state: recoveryCopy.held, text: recoveryCopy.heldText(t.network), risk: true }
  if (t.state === 'open') return { text: recoveryCopy.openText, risk: false }
  return t.state === 'left-behind' ? { text: recoveryCopy.behind(Math.round(t.waitSeconds / 86_400)), risk: true } : null
}

const FOUR = [1, 1, 1] as const
/** How full the four steps are: the wait fills as its days go by, never empty once it runs. */
export function strokeOf(p: RecoveryProgress | null, now: number): [number, number, number, number] {
  if (!p) return [...FOUR, 0.04]
  if (p.state === 'bound' || p.state === 'home_ready' || p.state === 'split') return [...FOUR, 1]
  if (p.state === 'dropped') return [1, 1, 0, 0]
  const from = Date.parse(p.startedAt)
  const to = p.readyAt === null ? NaN : Number(p.readyAt) * 1000
  const run = to > from ? (now - from) / (to - from) : 0
  return [...FOUR, Math.min(0.97, Math.max(0.07, run))]
}

/** Which day of the wait it is, from 1, and how many there are; null when there is no date yet. */
export function dayOf(p: RecoveryProgress, now: number): { day: number; days: number } | null {
  if (p.readyAt === null) return null
  const from = Date.parse(p.startedAt)
  const days = Math.round((Number(p.readyAt) * 1000 - from) / 86_400_000)
  if (!(days >= 1)) return null
  return { day: Math.min(days, Math.max(1, Math.floor((now - from) / 86_400_000) + 1)), days }
}

/** A recovery file by its shape, before its password: a kit or any other JSON is told apart when it is chosen. */
export const isRecoveryFile = (json: unknown): boolean => typeof json === 'object' && json !== null && ('crypto' in json || 'Crypto' in json)

/** Names in a sentence: "Monad", "Ethereum and Monad". */
export const listOf = (names: readonly string[]): string => (names.length < 2 ? (names[0] ?? '') : `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}`)

/** A passkey as it was kept: whole, or none. */
function passkeyOf(v: Partial<NewPasskey> | null | undefined): NewPasskey | null {
  return typeof v?.credentialId === 'string' && typeof v.x === 'string' && typeof v.y === 'string' ? { credentialId: v.credentialId, x: v.x, y: v.y } : null
}

// ---- the attempt this device started: opens the waiting screen again with no session. Kept from before its request leaves, with
// the passkey it asks for, until it is refused, it opens the account, or the person forgets it.
// `ended`: Mamoru said that it was cancelled. It keeps only the last recovery of an account, so once another one starts it has no
// record of this one, which cannot arrive any more.
export type SavedAttempt = { account: Address; attempt: string; passkey?: NewPasskey; ended?: true }
const KEY = 'mamoru.recovery'
/** Private mode: the page that is open still has it. */
let unkept: SavedAttempt | null = null
export function savedAttempt(): SavedAttempt | null {
  try {
    const v = JSON.parse(localStorage.getItem(KEY) ?? 'null') as Partial<SavedAttempt> | null
    const account = typeof v?.account === 'string' ? accountOf(v.account) : null
    const passkey = passkeyOf(v?.passkey)
    return account && typeof v?.attempt === 'string' && v.attempt ? { account, attempt: v.attempt, ...(passkey ? { passkey } : {}), ...(v.ended === true ? { ended: true as const } : {}) } : unkept
  } catch {
    return unkept
  }
}
const isSaved = (a: SavedAttempt): SavedAttempt | null => {
  const now = savedAttempt()
  return now && now.attempt === a.attempt && now.account === a.account ? now : null
}
/** What is left to show of one that ended, in a page opened after Mamoru lost its record. */
const ENDED: RecoveryProgress = { state: 'ended', startedAt: '', readyAt: null, targets: [], leftOut: [] }
export const endOf = (a: SavedAttempt): RecoveryProgress | null => (isSaved(a)?.ended ? ENDED : null)
const STILL: readonly RecoveryTarget['state'][] = ['waiting', 'open', 'sending', 'unsettled']
/** Cancelled, on every network: where it waits, or may, it can still be finished. */
export const isEnd = (p: RecoveryProgress | null): boolean => p?.state === 'ended' && !p.targets.some((t) => STILL.includes(t.state))
/** Its request cannot arrive any more: cancelled, never sent, or the account went to another. */
export const isSpent = (p: RecoveryProgress | null): boolean => isEnd(p) || p?.state === 'dropped' || p?.state === 'taken'
/** How it stands now, as Mamoru says: a block that did not stay can take an end back. */
export function keepEnd(a: SavedAttempt, p: RecoveryProgress): void {
  const now = isSaved(a)
  const ended = isEnd(p)
  if (!now || !!now.ended === ended) return
  const { ended: _, ...rest } = now
  saveAttempt(ended ? { ...rest, ended: true } : rest)
}
/** Forgets this one, and not another that a second tab started since. `back`: what was saved before it, put back. */
export function forgetAttempt(a: SavedAttempt, back: SavedAttempt | null = null): void {
  if (isSaved(a)) saveAttempt(back)
}
export function saveAttempt(a: SavedAttempt | null): void {
  unkept = null
  try {
    if (a) localStorage.setItem(KEY, JSON.stringify(a))
    else localStorage.removeItem(KEY)
  } catch {
    unkept = a
  }
}

// ---- the passkey made for an account and not used yet: a reload, or the sheet closed, does not ask for another. Public keys
// only, and only for this tab.
const PASSKEY = 'mamoru.recovery.passkey:'
export function keptPasskey(account: Address): NewPasskey | null {
  try {
    return passkeyOf(JSON.parse(sessionStorage.getItem(PASSKEY + account) ?? 'null') as Partial<NewPasskey> | null)
  } catch {
    return null
  }
}
export function keepPasskey(account: Address, p: NewPasskey | null): void {
  try {
    if (p) sessionStorage.setItem(PASSKEY + account, JSON.stringify(p))
    else sessionStorage.removeItem(PASSKEY + account)
  } catch {
    // No storage: the open sheet still has it.
  }
}
