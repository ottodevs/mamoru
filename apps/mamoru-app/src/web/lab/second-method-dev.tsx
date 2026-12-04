import { useState } from 'react'
import { hexToBigInt, type EIP1193Provider } from 'viem'
import { privateKeyToAccount, generatePrivateKey } from 'viem/accounts'
import type { Address } from '@mamoru/domain'
import { address, baseRegistry } from '@mamoru/registry'
import { accountSetup, counterfactualAddress } from '@mamoru/account/recovery'
import { webAuthnSigner } from '@mamoru/account/safe'
import { backupOwnerChallenge, verifyBackupProof, type BackupProof } from '@mamoru/account/backup-owner'
import { createRecoveryFile, MIN_PASSWORD_LENGTH, RecoveryFileError, type RecoveryFile } from '../lib/recovery-file.ts'
import { recoveryFileProof, walletProof, type Challenge } from '../lib/backup-owner.ts'

// otto/mamoru#495: a bench for the new onboarding step, mounted at /dev/second-method only with VITE_FIXTURES=1 (the
// router leaves the route out otherwise). The passkey is a fixture; the server's side (the pending passkey, the
// challenge naming the Safe, the proof check, owners [passkey signer, backup]) runs here with the same functions the
// Worker uses. Nothing is sent anywhere. Not product UI: no copy here is final, the screen waits for an agreed mockup.

const SIGNER = address('SafeWebAuthnSharedSigner', baseRegistry)
// Public key of the fixed test scalar a1 (packages/scenarios/webauthn), test material only.
const PASSKEY = { x: '0x984225585d2285c138033d6140e3cef8b91859704e53c313f8b636ba4f967649', y: '0x9734144f46fd19a767a545287c4396b97b69dd38faaea8981adc1a4fed9b401e' } as const
const SALT = 0x495n

/**
 * The Worker's derivation (api/onboarding/account.ts), threshold 1: a wallet is a second owner [passkey signer, wallet];
 * a recovery file (otto/mamoru#512) is the guardian of the 7-day recovery module set in the setup, owners [passkey signer].
 */
function derive(backup?: Address, kind: BackupProof['kind'] = 'wallet') {
  const guardian = backup && kind === 'recovery-file' ? backup : undefined
  const owners = backup && !guardian ? [SIGNER, backup] : [SIGNER]
  return { owners, guardian, address: counterfactualAddress(accountSetup(owners, SALT, webAuthnSigner(hexToBigInt(PASSKEY.x), hexToBigInt(PASSKEY.y)), baseRegistry, [], guardian)) }
}

type Status = { kind: 'idle' } | { kind: 'busy'; what: string } | { kind: 'error'; message: string }
type Created = { owners: Address[]; guardian?: Address | undefined; address: Address; kind: BackupProof['kind'] | null }

export function SecondMethodDevPage() {
  const [required, setRequired] = useState(true)
  const [registered, setRegistered] = useState(false)
  const [pw, setPw] = useState('')
  const [file, setFile] = useState<RecoveryFile | null>(null)
  const [again, setAgain] = useState('')
  const [created, setCreated] = useState<Created | null>(null)
  const [status, setStatus] = useState<Status>({ kind: 'idle' })
  const busy = status.kind === 'busy'
  const eth = (globalThis as { ethereum?: EIP1193Provider }).ethereum
  const fail = (e: unknown) => setStatus({ kind: 'error', message: e instanceof RecoveryFileError ? `${e.code}: ${e.message}` : e instanceof Error ? e.message : String(e) })

  /** What POST /second-method/challenge answers for this backup: the text names the Safe the backup will own. */
  const challengeFor = (backup: Address, kind: BackupProof['kind']): Challenge => ({ account: derive(backup, kind).address, nonce: crypto.randomUUID().replace(/-/g, ''), issuedAt: new Date().toISOString() })

  /** What POST /second-method checks before the account exists. */
  async function finish(proof: BackupProof, c: Challenge) {
    const ok = await verifyBackupProof(proof, { account: c.account, nonce: c.nonce, issuedAt: c.issuedAt })
    const d = derive(ok.address, ok.kind)
    if (proof.message !== backupOwnerChallenge({ account: d.address, backup: ok.address, nonce: c.nonce, issuedAt: c.issuedAt })) throw new Error('the text does not name this Safe')
    setCreated({ ...d, kind: ok.kind })
    setStatus({ kind: 'idle' })
  }

  async function makeFile() {
    setStatus({ kind: 'busy', what: 'Encrypting the recovery file' })
    try {
      setFile(await createRecoveryFile(pw))
      setPw('')
      setStatus({ kind: 'idle' })
    } catch (e) {
      fail(e)
    }
  }

  async function proveFile() {
    if (!file) return
    setStatus({ kind: 'busy', what: 'Opening the file to sign' })
    try {
      const c = challengeFor(file.address, 'recovery-file')
      await finish(await recoveryFileProof(file.keystore, again, c), c)
      setAgain('')
    } catch (e) {
      fail(e)
    }
  }

  async function proveWallet(throwaway: boolean) {
    setStatus({ kind: 'busy', what: 'Waiting for the wallet' })
    try {
      if (throwaway || !eth) {
        const key = privateKeyToAccount(generatePrivateKey())
        const c = challengeFor(key.address, 'wallet')
        const message = backupOwnerChallenge({ account: c.account, backup: key.address, nonce: c.nonce, issuedAt: c.issuedAt })
        return await finish({ kind: 'wallet', address: key.address, message, signature: await key.signMessage({ message }) }, c)
      }
      const [first] = await eth.request({ method: 'eth_requestAccounts' })
      if (!first) throw new Error('The wallet shared no address.')
      const c = challengeFor(first as Address, 'wallet')
      await finish(await walletProof(eth, c), c)
    } catch (e) {
      fail(e)
    }
  }

  function skip() {
    setCreated({ ...derive(), kind: null })
  }

  const reset = () => {
    setRegistered(false)
    setFile(null)
    setCreated(null)
    setStatus({ kind: 'idle' })
  }

  return (
    <main className="page">
      <h1 className="m-0 text-[1.6rem] font-normal">Second method bench</h1>
      <p className="mt-2 text-[0.85rem]">Dev only. The passkey is a fixture and the server runs in this tab; nothing is sent anywhere.</p>

      <section className="mt-6" aria-label="Flag">
        <label className="block">
          <input type="checkbox" checked={required} onChange={(e) => setRequired(e.target.checked)} disabled={registered} /> Flag second_method_required on for this env
        </label>
      </section>

      <section className="mt-6" aria-label="Passkey">
        <h2 className="text-[1.1rem] font-normal">1. Passkey created and proven</h2>
        <button type="button" className="act mt-3" onClick={() => setRegistered(true)} disabled={registered}>
          Register the fixture passkey
        </button>
        {registered && !created && (
          <p className="mt-2 text-[0.85rem]" data-testid="held">
            No deposit address yet: the account is created once a second method has signed.
          </p>
        )}
      </section>

      {registered && !created && (
        <section className="mt-6" aria-label="Second method">
          <h2 className="text-[1.1rem] font-normal">2. Second method</h2>
          {!file ? (
            <>
              <label className="mt-2 block">
                Recovery file password (at least {MIN_PASSWORD_LENGTH} characters)
                <input className="mt-1 block w-full border border-ink px-2 py-1" type="password" autoComplete="new-password" value={pw} onChange={(e) => setPw(e.target.value)} disabled={busy} />
              </label>
              <button type="button" className="act mt-3" onClick={makeFile} disabled={busy || pw.length < MIN_PASSWORD_LENGTH}>
                Make a recovery file
              </button>
            </>
          ) : (
            <>
              <p className="mt-2 text-[0.85rem]">Recovery file for {file.address}. Type the password again to sign with it.</p>
              <input className="mt-1 block w-full border border-ink px-2 py-1" type="password" autoComplete="current-password" value={again} onChange={(e) => setAgain(e.target.value)} disabled={busy} />
              <button type="button" className="act mt-3" onClick={proveFile} disabled={busy || !again}>
                Sign with the recovery file
              </button>
            </>
          )}
          <div className="mt-3">
            <button type="button" className="act" onClick={() => proveWallet(false)} disabled={busy || !eth}>
              Use my own wallet
            </button>{' '}
            <button type="button" className="act" onClick={() => proveWallet(true)} disabled={busy}>
              Throwaway dev wallet
            </button>
          </div>
          {!required && (
            <button type="button" className="act mt-3" onClick={skip} disabled={busy}>
              Skip (flag off: one owner, as today)
            </button>
          )}
        </section>
      )}

      {status.kind !== 'idle' && (
        <p className="mt-4 text-[0.85rem]" role="status">
          {status.kind === 'busy' ? `${status.what}…` : status.message}
        </p>
      )}

      {created && (
        <section className="mt-6" aria-label="Account">
          <h2 className="text-[1.1rem] font-normal">3. Account created</h2>
          <pre className="mt-2 whitespace-pre-wrap break-all text-[0.75rem]" data-testid="account">
            {JSON.stringify({ address: created.address, owners: created.owners, guardian: created.guardian ?? null, threshold: 1, second: created.kind ?? 'none (one owner)' }, null, 2)}
          </pre>
          <button type="button" className="act mt-3" onClick={reset}>
            Start again
          </button>
        </section>
      )}
    </main>
  )
}
