import { describe, expect, test, setDefaultTimeout } from 'bun:test'
import {
  createRecoveryFile,
  encryptKeystore,
  MIN_PASSWORD_LENGTH,
  NEW_FILE_SCRYPT,
  parseKeystore,
  proveRecoveryFile,
  recoveryChallenge,
  RecoveryFileError,
  verifyPossessionProof,
  withDecryptedKey,
  type KeystoreV3,
} from '../../src/web/lib/recovery-file.ts'

// A limit is here to catch a test that hangs: these take seconds of their own, and several times that on a loaded machine.
setDefaultTimeout(30_000)

// The Web3 Secret Storage test vectors as go-ethereum tests them (accounts/keystore/testdata/v3_test_vector.json,
// "wikipage_test_vector_*"). The scrypt vector now on ethereum.org (salt 2571…) does not reproduce its own derived key with
// any scrypt implementation (checked against OpenSSL), so the one Geth keeps is used.
const PASSWORD = 'testpassword'
const SECRET = '7a28b5ba57c53603b0b07b56bba752f7784bf506fa95edc395f5cf6c7514fe9d'
const ADDRESS = '0x008AeEda4D805471dF9b2A5B0f38A0C3bCBA786b'
const PBKDF2_VECTOR = {
  crypto: {
    cipher: 'aes-128-ctr',
    cipherparams: { iv: '6087dab2f9fdbbfaddc31a909735c1e6' },
    ciphertext: '5318b4d5bcd28de64ee5559e671353e16f075ecae9f99c7a79a38af5f869aa46',
    kdf: 'pbkdf2',
    kdfparams: { c: 262144, dklen: 32, prf: 'hmac-sha256', salt: 'ae3cd4e7013836a3df6bd7241b12db061dbe2c6785853cce422d148a624ce0bd' },
    mac: '517ead924a9d0dc3124507e3393d175ce3ff7c1e96529c6c555ce9e51205e9b2',
  },
  id: '3198bc9c-6672-5ab3-d995-4942343ae5b6',
  version: 3,
}
const SCRYPT_VECTOR = {
  crypto: {
    cipher: 'aes-128-ctr',
    cipherparams: { iv: '83dbcc02d8ccb40e466191a123791e0e' },
    ciphertext: 'd172bf743a674da9cdad04534d56926ef8358534d458fffccd4e6ad2fbde479c',
    kdf: 'scrypt',
    kdfparams: { dklen: 32, n: 262144, r: 1, p: 8, salt: 'ab0c7876052600dd703518d6fc3fe8984592145b591fc8fb5c6d43190334ba19' },
    mac: '2103ac29920d71da29f15d75b4a16dbe95cfd7ff8faea1056c33131d846e3097',
  },
  id: '3198bc9c-6672-5ab3-d995-4942343ae5b6',
  version: 3,
}

const hex = (b: Uint8Array) => Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('')
const unhex = (h: string) => Uint8Array.from(h.match(/../g)!, (x) => parseInt(x, 16))
const SLOW = 30_000
// Cheap scrypt for round trips; the cost of real files is checked once, below.
const FAST = { n: 2 ** 10 }

async function code(p: Promise<unknown>): Promise<string> {
  try {
    await p
    return 'resolved'
  } catch (e) {
    return e instanceof RecoveryFileError ? e.code : `other: ${String(e)}`
  }
}

describe('official keystore v3 vectors', () => {
  test('pbkdf2 vector opens to the spec key', async () => {
    expect(await withDecryptedKey(PBKDF2_VECTOR, PASSWORD, hex)).toBe(SECRET)
  })
  test(
    'scrypt vector opens to the spec key',
    async () => {
      expect(await withDecryptedKey(SCRYPT_VECTOR, PASSWORD, hex)).toBe(SECRET)
    },
    SLOW,
  )
  test(
    'encrypting the spec key with the spec salt and iv gives the spec ciphertext and mac',
    async () => {
      const ks = await encryptKeystore(unhex(SECRET), PASSWORD, {
        n: 262144,
        r: 1,
        p: 8,
        salt: unhex(SCRYPT_VECTOR.crypto.kdfparams.salt),
        iv: unhex(SCRYPT_VECTOR.crypto.cipherparams.iv),
        id: SCRYPT_VECTOR.id,
      })
      expect(ks.crypto.ciphertext).toBe(SCRYPT_VECTOR.crypto.ciphertext)
      expect(ks.crypto.mac).toBe(SCRYPT_VECTOR.crypto.mac)
      expect(ks.address).toBe(ADDRESS.slice(2).toLowerCase())
      expect(ks.crypto.kdfparams as object).toEqual(SCRYPT_VECTOR.crypto.kdfparams)
    },
    SLOW,
  )
})

describe('wrong password and corrupted files', () => {
  test('wrong password fails on the MAC and never reaches `use`', async () => {
    let called = false
    expect(await code(withDecryptedKey(PBKDF2_VECTOR, 'testpassworD', () => (called = true)))).toBe('wrong-password')
    expect(called).toBe(false)
  })
  test('a flipped ciphertext byte or mac byte reads as a wrong password', async () => {
    const flip = (s: string) => (s[0] === '0' ? '1' : '0') + s.slice(1)
    const ct = structuredClone(PBKDF2_VECTOR)
    ct.crypto.ciphertext = flip(ct.crypto.ciphertext)
    expect(await code(withDecryptedKey(ct, PASSWORD, hex))).toBe('wrong-password')
    const mac = structuredClone(PBKDF2_VECTOR)
    mac.crypto.mac = flip(mac.crypto.mac)
    expect(await code(withDecryptedKey(mac, PASSWORD, hex))).toBe('wrong-password')
  })
  test('an address field that does not match the key', async () => {
    const f = { ...structuredClone(PBKDF2_VECTOR), address: '1111111111111111111111111111111111111111' }
    expect(await code(withDecryptedKey(f, PASSWORD, hex))).toBe('address-mismatch')
    expect(await withDecryptedKey({ ...PBKDF2_VECTOR, address: ADDRESS.slice(2) }, PASSWORD, hex)).toBe(SECRET)
  })
  test('truncated, empty or non-keystore input', () => {
    const json = JSON.stringify(SCRYPT_VECTOR)
    const shape = (v: unknown) => {
      try {
        parseKeystore(v)
        return 'ok'
      } catch (e) {
        return (e as RecoveryFileError).code
      }
    }
    expect(shape(json)).toBe('ok')
    expect(shape(json.slice(0, json.length - 10))).toBe('not-a-keystore')
    expect(shape('')).toBe('not-a-keystore')
    expect(shape('[]')).toBe('not-a-keystore')
    expect(shape({ version: 3 })).toBe('not-a-keystore')
    const short = structuredClone(SCRYPT_VECTOR)
    short.crypto.ciphertext = short.crypto.ciphertext.slice(0, 40)
    expect(shape(short)).toBe('not-a-keystore')
    const noSalt = structuredClone(SCRYPT_VECTOR) as { crypto: { kdfparams: Record<string, unknown> } }
    delete noSalt.crypto.kdfparams.salt
    expect(shape(noSalt)).toBe('not-a-keystore')
    expect(shape({ ...SCRYPT_VECTOR, version: 1 })).toBe('unsupported')
    expect(shape({ ...SCRYPT_VECTOR, crypto: { ...SCRYPT_VECTOR.crypto, cipher: 'aes-128-cbc' } })).toBe('unsupported')
    expect(shape({ ...SCRYPT_VECTOR, crypto: { ...SCRYPT_VECTOR.crypto, kdf: 'argon2' } })).toBe('unsupported')
    // Geth 1.x wrote "Crypto"; still a v3 file.
    const { crypto, ...rest } = SCRYPT_VECTOR
    expect(shape({ ...rest, Crypto: crypto })).toBe('ok')
  })
  test('a file asking for too much memory or time is refused before any work', () => {
    const big = (kdfparams: object) => {
      try {
        parseKeystore({ ...SCRYPT_VECTOR, crypto: { ...SCRYPT_VECTOR.crypto, kdfparams: { ...SCRYPT_VECTOR.crypto.kdfparams, ...kdfparams } } })
        return 'ok'
      } catch (e) {
        return (e as RecoveryFileError).code
      }
    }
    expect(big({ n: 2 ** 18, r: 8, p: 1 })).toBe('ok') // Geth's standard cost still opens
    expect(big({ n: 2 ** 19, r: 8 })).toBe('too-costly')
    expect(big({ n: 2 ** 18, r: 16 })).toBe('too-costly')
    expect(big({ p: 64 })).toBe('too-costly')
    // Each factor alone: a tiny N with a huge r or p would still make the library allocate gigabytes up front.
    expect(big({ n: 2, r: 2 ** 20, p: 16 })).toBe('too-costly')
    expect(big({ n: 2, r: 17, p: 1 })).toBe('too-costly')
    expect(big({ n: 2 ** 18, r: 8, p: 2 })).toBe('too-costly')
    expect(big({ n: 1000 })).toBe('not-a-keystore')
    const pb = { ...PBKDF2_VECTOR, crypto: { ...PBKDF2_VECTOR.crypto, kdfparams: { ...PBKDF2_VECTOR.crypto.kdfparams, c: 2 ** 30 } } }
    expect(() => parseKeystore(pb)).toThrow(RecoveryFileError)
  })
})

describe('non-ASCII passwords', () => {
  const key = unhex(SECRET)
  test('new files use the bytes as typed (Geth), so the NFKC look-alike does not open them', async () => {
    const ks = await encryptKeystore(key, 'recovery-①-password', FAST)
    expect(await withDecryptedKey(ks, 'recovery-①-password', hex)).toBe(SECRET)
    expect(await code(withDecryptedKey(ks, 'recovery-1-password', hex))).toBe('wrong-password')
  })
  test('a new recovery file refuses a password other wallets would read differently, accepts one they read the same', async () => {
    expect(await code(createRecoveryFile('recovery-①-password', FAST))).toBe('password-not-portable')
    expect(await code(createRecoveryFile('ﬁle-password-long', FAST))).toBe('password-not-portable') // ligature
    const ok = await createRecoveryFile('contraseña-segura-ü-7391', FAST) // precomposed accents are NFKC-stable
    const msg = recoveryChallenge(ok.address, 'n', 't')
    expect((await proveRecoveryFile(ok.keystore, 'contraseña-segura-ü-7391', ok.address, msg)).address).toBe(ok.address)
  })
  test('a file written from the NFKC form (ethers) still opens with the password as typed', async () => {
    const ks = await encryptKeystore(key, 'recovery-①-password'.normalize('NFKC'), FAST)
    expect(await withDecryptedKey(ks, 'recovery-①-password', hex)).toBe(SECRET)
    expect(await code(withDecryptedKey(ks, 'recovery-②-password', hex))).toBe('wrong-password')
  })
})

describe('recovery file: create, then prove possession', () => {
  test('round trip: the file opens with the password, signs the challenge, the proof verifies', async () => {
    const pw = 'correct horse battery staple'
    const file = await createRecoveryFile(pw, FAST)
    expect(file.filename).toBe(`mamoru-recovery-file-${file.address.toLowerCase()}.json`)
    // What gets saved: standard fields, no key, no password.
    const text = JSON.stringify(file.keystore)
    expect(text).not.toContain(pw)
    expect(Object.keys(file.keystore).sort()).toEqual(['address', 'crypto', 'id', 'version'])
    const message = recoveryChallenge(file.address, 'n-123', '2026-12-02T10:00:00Z')
    const proof = await proveRecoveryFile(text, pw, file.address, message)
    expect(proof.address).toBe(file.address)
    expect(proof.signature).toMatch(/^0x[0-9a-f]{128}(1b|1c)$/)
    expect(await verifyPossessionProof(proof)).toBe(true)
    expect(await verifyPossessionProof({ ...proof, message: `${message}!` })).toBe(false)
    expect(await verifyPossessionProof({ ...proof, signature: '0x00' })).toBe(false)
  })
  test('wrong password, another file, or a short password does not count', async () => {
    const a = await createRecoveryFile('first river candle ok 7391', FAST)
    const b = await createRecoveryFile('second river candle ok 7391', FAST)
    const msg = recoveryChallenge(a.address, 'n', 't')
    expect(await code(proveRecoveryFile(a.keystore, 'first river candle OK 7391', a.address, msg))).toBe('wrong-password')
    expect(await code(proveRecoveryFile(b.keystore, 'second river candle ok 7391', a.address, msg))).toBe('address-mismatch')
    expect(await code(createRecoveryFile('x'.repeat(MIN_PASSWORD_LENGTH - 1), FAST))).toBe('weak-password')
  })
  test('the key is wiped after use, also when use throws', async () => {
    const file = await createRecoveryFile('wipe me after use 7391', FAST)
    let seen: Uint8Array | undefined
    await withDecryptedKey(file.keystore, 'wipe me after use 7391', (k) => {
      seen = k
      expect(k.some((x) => x !== 0)).toBe(true)
    })
    expect(seen!.every((x) => x === 0)).toBe(true)
    seen = undefined
    expect(
      await code(
        withDecryptedKey(file.keystore, 'wipe me after use 7391', (k) => {
          seen = k
          throw new Error('boom')
        }),
      ),
    ).toContain('boom')
    expect(seen!.every((x) => x === 0)).toBe(true)
  })
  test(
    'a new file uses the production cost (N = 2^17, r = 8, p = 1) and the vector address format',
    async () => {
      const file = await createRecoveryFile('production cost check 7391')
      const kp = (file.keystore as KeystoreV3).crypto.kdfparams
      expect(kp).toMatchObject({ dklen: 32, n: NEW_FILE_SCRYPT.n, r: NEW_FILE_SCRYPT.r, p: NEW_FILE_SCRYPT.p })
      expect(file.keystore.address).toMatch(/^[0-9a-f]{40}$/)
      expect(file.keystore.crypto.ciphertext).toMatch(/^[0-9a-f]{64}$/)
    },
    SLOW,
  )
})
