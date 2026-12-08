// otto/mamoru#492: the recovery file. A key generated in this browser, saved as a standard Web3 Secret Storage v3 keystore
// (scrypt + AES-128-CTR + Keccak MAC, the format Geth, MetaMask and ethers open), and counted as a method only after the
// owner proves they can open it: the password is typed again, the file is decrypted and signs a challenge.
//
// The private key is never written to storage, never sent anywhere and never returned: what leaves this module is the
// encrypted file, the address and a signature. The buffers this module owns (key, derived key, MAC body, encoded password)
// are overwritten with zeros before each call returns. That is best effort, not a guarantee: JavaScript cannot wipe memory it
// does not own. The secp256k1 library copies the key internally (as a bigint, a hex string and the RFC 6979 seed) and those
// copies live until the garbage collector reclaims them; WebCrypto keeps its own copy of the AES key inside the engine;
// that copy is out of reach and is released with the CryptoKey.
//
// Primitives: scrypt and Keccak from @noble/hashes and secp256k1 from @noble/curves, the same audited packages and versions
// viem already ships with (no new code in the bundle); AES-CTR and PBKDF2 from WebCrypto.
import { secp256k1 } from '@noble/curves/secp256k1'
import { scryptAsync } from '@noble/hashes/scrypt'
import { keccak_256 } from '@noble/hashes/sha3'
import { getAddress, hashMessage, recoverMessageAddress, type Address, type Hex } from 'viem'

/** Web3 Secret Storage v3, as written by this module (scrypt) or read from another wallet (scrypt or pbkdf2). */
export interface KeystoreV3 {
  version: 3
  id: string
  address?: string
  crypto: {
    cipher: 'aes-128-ctr'
    cipherparams: { iv: string }
    ciphertext: string
    kdf: 'scrypt' | 'pbkdf2'
    kdfparams: ScryptParams | Pbkdf2Params
    mac: string
  }
}
export interface ScryptParams {
  dklen: 32
  n: number
  r: number
  p: number
  salt: string
}
export interface Pbkdf2Params {
  dklen: 32
  c: number
  prf: 'hmac-sha256'
  salt: string
}

/**
 * Cost of a new file. N = 2^17, r = 8, p = 1 is ethers' default for keystores: 128 MiB of memory and, measured with this
 * pure-JS scrypt, about 1.2 s on a desktop CPU and a few seconds on a phone (numbers in the pull request). Geth's "standard"
 * N = 2^18 doubles both and is too slow on low-end phones; below 2^16 the password carries too much of the weight.
 */
export const NEW_FILE_SCRYPT = { n: 2 ** 17, r: 8, p: 1 } as const
export const MIN_PASSWORD_LENGTH = 12

/** otto/mamoru#498 (audit P2): the estimated strength a new recovery file's password needs, in bits. */
export const MIN_PASSWORD_BITS = 55

export type PasswordStrength = { bits: number; level: 0 | 1 | 2 | 3; label: 'Too short' | 'Weak' | 'Fair' | 'Strong'; ok: boolean }

// The shifted number row ('!@#$%^&*()') counts as a run like the digits under it.
const SEQUENCES = ['abcdefghijklmnopqrstuvwxyz', '0123456789', 'qwertyuiopasdfghjklzxcvbnm', 'zyxwvutsrqponmlkjihgfedcba', '9876543210', 'mnbvcxzlkjhgfdsapoiuytrewq', '!@#$%^&*()', ')(*&^%$#@!']
const COMMON = ['password', 'mamoru', 'qwerty', 'letmein', 'welcome', 'iloveyou', 'admin', 'monkey', 'dragon', 'sunshine', 'princess', 'football', 'baseball', 'shadow', 'master', 'bitcoin', 'ethereum', 'wallet', 'secret', 'recovery']
const LEET: Record<string, string> = { '@': 'a', '4': 'a', '0': 'o', '1': 'i', '!': 'i', '3': 'e', '$': 's', '5': 's', '7': 't', '+': 't' }

/** Shifted number-row keys, read as the digits under them when looking for runs. */
const SHIFTED: Record<string, string> = { '!': '1', '@': '2', '#': '3', $: '4', '%': '5', '^': '6', '&': '7', '*': '8', '(': '9', ')': '0' }

/** User-perceived characters (grapheme clusters); code points where Intl.Segmenter is missing. */
function graphemes(s: string): string[] {
  const Seg = (Intl as unknown as { Segmenter?: new (l?: string, o?: { granularity: 'grapheme' }) => { segment(t: string): Iterable<{ segment: string }> } }).Segmenter
  return Seg ? [...new Seg(undefined, { granularity: 'grapheme' }).segment(s)].map((x) => x.segment) : [...s]
}

/** Two ASCII characters next to each other in a known sequence (alphabet, digits, keyboard rows, either way). */
function isAsciiStep(a: string, b: string): boolean {
  return SEQUENCES.some((q) => q.includes(a + b))
}

/**
 * One step of a run, or 0: an ASCII sequence step (direction 1), or, between two non-ASCII characters (emoji, flags, any
 * script), the next one in code-point order (1 up, -1 down): flags or emoji typed in order are a run, not independent picks.
 */
function runStep(a: string, b: string): number {
  if (isAsciiStep(a, b)) return 1
  const ascii = (c: string) => /^[\x00-\x7f]$/.test(c)
  if (ascii(a) || ascii(b)) return 0
  const ka = [...a].map((c) => c.codePointAt(0)!)
  const kb = [...b].map((c) => c.codePointAt(0)!)
  if (ka.length !== kb.length) return 0
  // Exactly one code point moves, by at most 3 (AD to AE to AF, or 😀 to 😁): the next key of an ordered list.
  const moved = ka.map((c, k) => kb[k]! - c).filter((d) => d !== 0)
  return moved.length === 1 && Math.abs(moved[0]!) <= 3 ? Math.sign(moved[0]!) : 0
}

/**
 * A conservative estimate of a password's strength, for a file that is kept in mail or a cloud drive and can be attacked
 * offline. The password is read one code point at a time, each folded to lowercase with look-alike digits and symbols as
 * letters; a common word there (any spelling: P@ssw0rd, PASSWORD) becomes one token, and a run like "abcd", "4321", "!@#$", "1@3$",
 * "112233", "0011-2233" or flags and emoji typed in code-point order one token (a run stops where a common word starts).
 * Characters are graphemes: a flag or an emoji with its modifiers is one character. A stretch of 3 or more tokens seen earlier anywhere costs 4 bits (LZ77), so a pattern repeated anywhere earns
 * credit once. Any other token is worth the bits of the character classes the password
 * uses for a symbol, the letters' pool for a letter in a short run, 3.3 for a digit, and 2.5 for a separator or a letter
 * inside a word-like run (4+ letters). Not a guarantee: it refuses the
 * obvious and the repeated, and the file's scrypt cost does the rest.
 */
export function passwordStrength(password: string): PasswordStrength {
  const chars = graphemes(password.normalize('NFKC'))
  if (chars.length < MIN_PASSWORD_LENGTH) return { bits: 0, level: 0, label: 'Too short', ok: false }
  // One visible character each (a flag or an emoji with its modifiers is one character, never its halves).
  const raw = chars.map((c) => c.toLowerCase())
  // For runs only: a shifted number-row key reads as its digit ("1@3$" walks the row like "1234").
  const run = raw.map((c) => SHIFTED[c] ?? c)
  const fold = chars.map((c, i) => LEET[c] ?? raw[i]!)
  let pool = 0
  if (chars.some((c) => /[a-z]/.test(c))) pool += 26
  if (chars.some((c) => /[A-Z]/.test(c))) pool += 26
  if (chars.some((c) => /[0-9]/.test(c))) pool += 10
  if (chars.some((c) => /[^a-zA-Z0-9]/.test(c))) pool += 33
  const perChar = Math.log2(Math.max(pool, 2))
  const letters = Math.max((chars.some((c) => /[a-z]/.test(c)) ? 26 : 0) + (chars.some((c) => /[A-Z]/.test(c)) ? 26 : 0), 26)
  // Tokens over the folded text; each records whether it is a letter inside a word-like run in the password as typed.
  const letter = (i: number) => /\p{L}/u.test(chars[i]!)
  const wordy = chars.map((_, i) => {
    let lo = i
    let hi = i
    while (lo > 0 && letter(lo - 1)) lo--
    while (hi < chars.length - 1 && letter(hi + 1)) hi++
    return letter(i) && hi - lo + 1 >= 4
  })
  const tokens: { key: string; bits: number }[] = []
  for (let i = 0; i < fold.length; ) {
    const w = COMMON.find((x) => fold.slice(i, i + x.length).join('') === x)
    if (w) {
      tokens.push({ key: `#${w}`, bits: 2.5 })
      i += w.length
      continue
    }
    // A run: each step goes on along a sequence or repeats the character before it ("112233" is "123" typed twice), and
    // it stops where a common word starts, so the word is still read as a word ("opassword" is "op" + password).
    const wordAt = (k: number) => COMMON.some((x) => fold.slice(k, k + x.length).join('') === x)
    // A separator inside a run does not end it ("0011-2233" is still 0123 counted in pairs).
    let j = i + 1
    let steps = 0
    let dir = 0
    while (j < run.length && !wordAt(j)) {
      const sep = /^[\s\-_.]$/.test(run[j]!) && j + 1 < run.length && !wordAt(j + 1)
      const next = sep ? j + 1 : j
      const prev = run[j - 1]!
      const cur = run[next]!
      if (cur === prev) {
        j = next + 1
        continue
      }
      const d = runStep(prev, cur)
      if (d === 0 || (dir !== 0 && d !== dir && !isAsciiStep(prev, cur))) break
      if (!isAsciiStep(prev, cur)) dir = d
      steps++
      j = next + 1
    }
    if (j - i >= 3 && steps >= 2) {
      tokens.push({ key: `~${run[i]}${j - i}`, bits: 2.5 })
      i = j
      continue
    }
    const c = chars[i]!
    // Per character: a letter in a word-like run 2.5; a separator 2.5; a digit 3.3; another letter the letters' pool; a symbol the whole pool.
    const cost = wordy[i] || /[\s\-_.]/.test(c) ? 2.5 : /[0-9]/.test(c) ? Math.log2(10) : /\p{L}/u.test(c) ? Math.min(perChar, Math.log2(letters)) : perChar
    tokens.push({ key: fold[i]!, bits: cost })
    i++
  }
  // LZ77 over the tokens: a stretch of 3+ tokens already seen earlier costs 4 bits (where it was copied from), not its length.
  let bits = 0
  for (let i = 0; i < tokens.length; ) {
    let best = 0
    for (let start = 0; start < i; start++) {
      let k = 0
      while (i + k < tokens.length && tokens[start + k]!.key === tokens[i + k]!.key) k++
      if (k > best) best = k
    }
    if (best >= 3) {
      bits += 4
      i += best
      continue
    }
    bits += tokens[i]!.bits
    i++
  }
  bits = Math.round(bits)
  const ok = bits >= MIN_PASSWORD_BITS
  return { bits, level: ok ? 3 : bits >= 40 ? 2 : 1, label: ok ? 'Strong' : bits >= 40 ? 'Fair' : 'Weak', ok }
}

// Ceilings for files read from outside: enough for Geth's standard parameters (N = 2^18, r = 8) and the spec's vectors, low
// enough that a crafted file cannot ask the tab for gigabytes or minutes.
// Every factor is capped on its own (a product check alone lets n = 2, r = 2^20 through, and the library allocates p * r
// blocks up front), then memory and total work are capped together.
const MAX_SCRYPT_N = 2 ** 18
const MAX_SCRYPT_R = 16
const MAX_SCRYPT_P = 16
const MAX_SCRYPT_MEM = 128 * 2 ** 18 * 8 // 256 MiB: the V array, 128 * N * r
const MAX_SCRYPT_WORK = 2 ** 18 * 8 // N * r * p: Geth's standard (2^18, 8, 1) and the spec vector (2^18, 1, 8)
const SCRYPT_MAXMEM = MAX_SCRYPT_MEM + 128 * MAX_SCRYPT_R * MAX_SCRYPT_P + 1024
const MAX_PBKDF2_C = 2 ** 21

export type RecoveryFileErrorCode = 'weak-password' | 'password-not-portable' | 'not-a-keystore' | 'unsupported' | 'too-costly' | 'wrong-password' | 'address-mismatch'

export class RecoveryFileError extends Error {
  constructor(
    readonly code: RecoveryFileErrorCode,
    message: string,
  ) {
    super(message)
    this.name = 'RecoveryFileError'
  }
}

export interface Progress {
  onProgress?: (fraction: number) => void
}

/**
 * Encrypt a 32-byte private key, deriving from the password's bytes as typed. Does not wipe `privateKey`: the caller owns it.
 * `salt`, `iv`, `id` only for tests. New recovery files go through createRecoveryFile, which also refuses passwords whose
 * NFKC form differs (so Geth and ethers both open the file).
 */
export async function encryptKeystore(
  privateKey: Uint8Array,
  password: string,
  opts: Progress & { n?: number; r?: number; p?: number; salt?: Uint8Array; iv?: Uint8Array; id?: string } = {},
): Promise<KeystoreV3> {
  if (privateKey.length !== 32) throw new RecoveryFileError('unsupported', 'A private key is 32 bytes.')
  const n = opts.n ?? NEW_FILE_SCRYPT.n
  const r = opts.r ?? NEW_FILE_SCRYPT.r
  const p = opts.p ?? NEW_FILE_SCRYPT.p
  const salt = opts.salt ?? crypto.getRandomValues(new Uint8Array(32))
  const iv = opts.iv ?? crypto.getRandomValues(new Uint8Array(16))
  const dk = await scrypt(password, salt, n, r, p, opts.onProgress)
  try {
    const ciphertext = await aesCtr(dk.subarray(0, 16), iv, privateKey)
    return {
      version: 3,
      id: opts.id ?? crypto.randomUUID(),
      address: addressOf(privateKey).slice(2).toLowerCase(),
      crypto: {
        cipher: 'aes-128-ctr',
        cipherparams: { iv: bare(iv) },
        ciphertext: bare(ciphertext),
        kdf: 'scrypt',
        kdfparams: { dklen: 32, n, r, p, salt: bare(salt) },
        mac: bare(mac(dk, ciphertext)),
      },
    }
  } finally {
    dk.fill(0)
  }
}

/** Parse a file's text (or an already-parsed object) into a keystore, or say why it is not one. Checks shape, not password. */
export function parseKeystore(input: unknown): KeystoreV3 {
  let v: unknown = input
  if (typeof input === 'string') {
    try {
      v = JSON.parse(input)
    } catch {
      throw new RecoveryFileError('not-a-keystore', 'This file is not JSON.')
    }
  }
  const bad = (why: string): never => {
    throw new RecoveryFileError('not-a-keystore', `Not a keystore file: ${why}.`)
  }
  if (!isObj(v)) bad('not an object')
  const o = v as Record<string, unknown>
  if (o.version !== 3) throw new RecoveryFileError('unsupported', 'Only keystore version 3 is supported.')
  const c = (o.crypto ?? o.Crypto) as unknown
  if (!isObj(c)) bad('no crypto section')
  const cr = c as Record<string, unknown>
  if (cr.cipher !== 'aes-128-ctr') throw new RecoveryFileError('unsupported', 'Only the aes-128-ctr cipher is supported.')
  const iv = isObj(cr.cipherparams) ? (cr.cipherparams as Record<string, unknown>).iv : undefined
  if (!isHex(iv, 16)) bad('iv')
  if (!isHex(cr.ciphertext, 32)) bad('ciphertext')
  if (!isHex(cr.mac, 32)) bad('mac')
  if (!isObj(cr.kdfparams)) bad('kdfparams')
  const kp = cr.kdfparams as Record<string, unknown>
  if (kp.dklen !== 32) throw new RecoveryFileError('unsupported', 'Only a 32-byte derived key is supported.')
  if (!isHex(kp.salt) || (kp.salt as string).length < 32) bad('salt')
  let kdfparams: ScryptParams | Pbkdf2Params
  if (cr.kdf === 'scrypt') {
    if (!isPosInt(kp.n) || !isPosInt(kp.r) || !isPosInt(kp.p)) bad('scrypt parameters')
    const [n, r, p] = [kp.n as number, kp.r as number, kp.p as number]
    if (n < 2 || (n & (n - 1)) !== 0) bad('scrypt N is not a power of two')
    if (n > MAX_SCRYPT_N || r > MAX_SCRYPT_R || p > MAX_SCRYPT_P || 128 * n * r > MAX_SCRYPT_MEM || n * r * p > MAX_SCRYPT_WORK) {
      throw new RecoveryFileError('too-costly', 'This file asks for more memory or time than a browser tab should spend.')
    }
    kdfparams = { dklen: 32, n, r, p, salt: (kp.salt as string).toLowerCase() }
  } else if (cr.kdf === 'pbkdf2') {
    if (kp.prf !== 'hmac-sha256') throw new RecoveryFileError('unsupported', 'Only pbkdf2 with hmac-sha256 is supported.')
    if (!isPosInt(kp.c)) bad('pbkdf2 iterations')
    if ((kp.c as number) > MAX_PBKDF2_C) throw new RecoveryFileError('too-costly', 'This file asks for more time than a browser tab should spend.')
    kdfparams = { dklen: 32, c: kp.c as number, prf: 'hmac-sha256', salt: (kp.salt as string).toLowerCase() }
  } else {
    throw new RecoveryFileError('unsupported', 'Only scrypt and pbkdf2 keystores are supported.')
  }
  const address = o.address
  if (address !== undefined && !/^(0x)?[0-9a-fA-F]{40}$/.test(String(address))) bad('address')
  return {
    version: 3,
    id: typeof o.id === 'string' ? o.id : '',
    ...(address !== undefined ? { address: String(address) } : {}),
    crypto: {
      cipher: 'aes-128-ctr',
      cipherparams: { iv: (iv as string).toLowerCase() },
      ciphertext: (cr.ciphertext as string).toLowerCase(),
      kdf: cr.kdf,
      kdfparams,
      mac: (cr.mac as string).toLowerCase(),
    },
  }
}

/**
 * Decrypt and hand the private key to `use`, then wipe it, whatever `use` does. The only way to reach the key: there is no
 * function that returns it. A wrong password fails on the MAC, before anything is decrypted.
 */
export async function withDecryptedKey<T>(file: unknown, password: string, use: (privateKey: Uint8Array) => T | Promise<T>, opts: Progress = {}): Promise<T> {
  const ks = parseKeystore(file)
  const kp = ks.crypto.kdfparams
  const salt = fromHex(kp.salt)
  const ciphertext = fromHex(ks.crypto.ciphertext)
  const derive = (pw: string) => ('n' in kp ? scrypt(pw, salt, kp.n, kp.r, kp.p, opts.onProgress) : pbkdf2(pw, salt, kp.c))
  // Geth derives from the password's bytes as typed; ethers normalizes to NFKC first. Try the bytes as typed, and the NFKC form
  // only when it differs (non-ASCII passwords), so a file from either opens.
  let dk = await derive(password)
  let key: Uint8Array | undefined
  try {
    if (!constantTimeEqual(mac(dk, ciphertext), fromHex(ks.crypto.mac))) {
      const nfkc = password.normalize('NFKC')
      if (nfkc !== password) {
        dk.fill(0)
        dk = await derive(nfkc)
      }
      if (nfkc === password || !constantTimeEqual(mac(dk, ciphertext), fromHex(ks.crypto.mac))) {
        throw new RecoveryFileError('wrong-password', 'The password does not open this file, or the file was changed.')
      }
    }
    key = await aesCtr(dk.subarray(0, 16), fromHex(ks.crypto.cipherparams.iv), ciphertext)
    if (ks.address !== undefined && addressOf(key).toLowerCase() !== `0x${ks.address.replace(/^0x/i, '').toLowerCase()}`) {
      throw new RecoveryFileError('address-mismatch', 'The file opens, but its key is not the address it names.')
    }
    return await use(key)
  } finally {
    dk.fill(0)
    key?.fill(0)
  }
}

export interface RecoveryFile {
  address: Address
  keystore: KeystoreV3
  filename: string
}

/** Generate a fresh key in this browser and return only its encrypted file and address. The key is wiped before returning. */
export async function createRecoveryFile(password: string, opts: Progress & { n?: number } = {}): Promise<RecoveryFile> {
  if (password.length < MIN_PASSWORD_LENGTH) {
    throw new RecoveryFileError('weak-password', `Use at least ${MIN_PASSWORD_LENGTH} characters.`)
  }
  // Geth derives from the bytes as typed and ethers from the NFKC form. A password equal to its own NFKC form gives the same
  // key in both, so the file opens in any standard wallet; one that is not (e.g. "①", ligatures, full-width letters) would
  // open in one and not the other, so it is refused here rather than discovered on the day the file is needed.
  if (password.normalize('NFKC') !== password) {
    throw new RecoveryFileError('password-not-portable', 'This password has characters other wallets read differently. Use plain letters, digits and symbols.')
  }
  if (!passwordStrength(password).ok) {
    throw new RecoveryFileError('weak-password', 'This password is easy to guess. Make it longer, or mix words, digits and symbols.')
  }
  const key = secp256k1.utils.randomPrivateKey()
  try {
    const keystore = await encryptKeystore(key, password, opts)
    const address = addressOf(key)
    return { address, keystore, filename: recoveryFilename(address) }
  } finally {
    key.fill(0)
  }
}

export function recoveryFilename(address: string): string {
  return `mamoru-recovery-file-${address.toLowerCase()}.json`
}

/** The text a recovery file signs to prove possession. `nonce` comes from whoever checks the proof (the server, in #493). */
export function recoveryChallenge(address: string, nonce: string, issuedAt: string): string {
  return `Mamoru recovery file\nAddress: ${getAddress(address)}\nNonce: ${nonce}\nIssued at: ${issuedAt}`
}

export interface PossessionProof {
  address: Address
  message: string
  signature: Hex
}

/**
 * Proof of possession: open the file with the password typed again, check it is the expected address, sign `message`
 * (EIP-191 personal_sign, so any wallet can check it), wipe the key. Returns what the next step needs and nothing secret.
 */
export async function proveRecoveryFile(file: unknown, password: string, expected: Address, message: string, opts: Progress = {}): Promise<PossessionProof> {
  return withDecryptedKey(
    file,
    password,
    (key) => {
      const address = addressOf(key)
      if (address !== getAddress(expected)) throw new RecoveryFileError('address-mismatch', 'This is a different recovery file.')
      const sig = secp256k1.sign(fromHex(hashMessage(message)), key)
      const signature = `0x${sig.r.toString(16).padStart(64, '0')}${sig.s.toString(16).padStart(64, '0')}${(27 + sig.recovery).toString(16)}` as Hex
      return { address, message, signature }
    },
    opts,
  )
}

/** Check a proof without any key: the signature recovers to the address. */
export async function verifyPossessionProof(proof: PossessionProof): Promise<boolean> {
  try {
    return (await recoverMessageAddress({ message: proof.message, signature: proof.signature })) === getAddress(proof.address)
  } catch {
    return false
  }
}

/**
 * Hand the file to the system share sheet (mail it to oneself, save it to a cloud drive or a USB stick) where the browser
 * can share files; otherwise download it. Returns which one happened; a cancelled share sheet returns 'cancelled'.
 */
export async function saveRecoveryFile(file: RecoveryFile): Promise<'shared' | 'downloaded' | 'cancelled'> {
  const text = `${JSON.stringify(file.keystore)}\n`
  const blob = new File([text], file.filename, { type: 'application/json' })
  const nav = globalThis.navigator as Navigator | undefined
  if (nav?.canShare?.({ files: [blob] })) {
    try {
      await nav.share({ files: [blob] })
      return 'shared'
    } catch (e) {
      if (e instanceof DOMException && e.name === 'AbortError') return 'cancelled'
      // NotAllowedError (no user gesture) and the like: fall through to a download.
    }
  }
  const url = URL.createObjectURL(blob)
  const a = document.createElement('a')
  a.href = url
  a.download = file.filename
  document.body.append(a)
  a.click()
  a.remove()
  URL.revokeObjectURL(url)
  return 'downloaded'
}

// --- internals ---------------------------------------------------------------------------------------------------------

function addressOf(privateKey: Uint8Array): Address {
  const pub = secp256k1.getPublicKey(privateKey, false)
  const hash = keccak_256(pub.subarray(1))
  return getAddress(toHex(hash.subarray(12)))
}

async function scrypt(password: string, salt: Uint8Array, N: number, r: number, p: number, onProgress?: (f: number) => void): Promise<Uint8Array> {
  // The password's UTF-8 bytes as typed, as Geth does (see withDecryptedKey for files written by ethers).
  const pw = new TextEncoder().encode(password)
  try {
    return await scryptAsync(pw, salt, { N, r, p, dkLen: 32, maxmem: SCRYPT_MAXMEM, ...(onProgress ? { onProgress } : {}) })
  } finally {
    pw.fill(0)
  }
}

async function pbkdf2(password: string, salt: Uint8Array, iterations: number): Promise<Uint8Array> {
  const pw = new TextEncoder().encode(password)
  try {
    const base = await crypto.subtle.importKey('raw', buf(pw), 'PBKDF2', false, ['deriveBits'])
    return new Uint8Array(await crypto.subtle.deriveBits({ name: 'PBKDF2', hash: 'SHA-256', salt: buf(salt), iterations }, base, 256))
  } finally {
    pw.fill(0)
  }
}

async function aesCtr(key16: Uint8Array, iv: Uint8Array, data: Uint8Array): Promise<Uint8Array> {
  const key = await crypto.subtle.importKey('raw', buf(key16), { name: 'AES-CTR' }, false, ['encrypt'])
  return new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-CTR', counter: buf(iv), length: 128 }, key, buf(data)))
}

function mac(dk: Uint8Array, ciphertext: Uint8Array): Uint8Array {
  const body = new Uint8Array(16 + ciphertext.length)
  body.set(dk.subarray(16, 32))
  body.set(ciphertext, 16)
  try {
    return keccak_256(body)
  } finally {
    body.fill(0)
  }
}

function constantTimeEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false
  let d = 0
  for (let i = 0; i < a.length; i++) d |= a[i]! ^ b[i]!
  return d === 0
}

function isObj(v: unknown): boolean {
  return typeof v === 'object' && v !== null && !Array.isArray(v)
}
function isPosInt(v: unknown): boolean {
  return typeof v === 'number' && Number.isSafeInteger(v) && v > 0
}
function isHex(v: unknown, bytes?: number): boolean {
  return typeof v === 'string' && /^(0x)?([0-9a-fA-F]{2})+$/.test(v) && (bytes === undefined || v.replace(/^0x/i, '').length === bytes * 2)
}
function toHex(b: Uint8Array): Hex {
  return `0x${Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('')}`
}
function fromHex(h: string): Uint8Array {
  const s = h.replace(/^0x/i, '')
  const out = new Uint8Array(s.length / 2)
  for (let i = 0; i < out.length; i++) out[i] = parseInt(s.slice(i * 2, i * 2 + 2), 16)
  return out
}
/** Keystore files write hex without the 0x prefix. */
function bare(b: Uint8Array): string {
  return toHex(b).slice(2)
}
/** WebCrypto's types want an ArrayBuffer-backed view; ours always are. A cast, not a copy: a copy would be one more buffer to wipe. */
function buf(b: Uint8Array): Uint8Array<ArrayBuffer> {
  return b as Uint8Array<ArrayBuffer>
}
