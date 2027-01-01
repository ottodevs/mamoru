import { useState } from 'react'
import { getAddress } from 'viem'
import type { Address, Hex } from '@mamoru/domain'
import { address, baseRegistry } from '@mamoru/registry'
import { safeTxHashOf, verifyBackupProof } from '@mamoru/account/backup-owner'
import { cancelRecoveryTx, guardianStatusJson, planGuardian, RECOVERY_MODULE, setUpWaitSeconds, type GuardianRead } from '@mamoru/account/guardian'
import { createRecoveryFile, MIN_PASSWORD_LENGTH, RecoveryFileError } from '../lib/recovery-file.ts'
import { recoveryFileProof, type Challenge } from '../lib/backup-owner.ts'
import { checkCancelPrepared } from '../lib/account-security.ts'
import { checkPrepared, passkeyApprove, type GuardianToSign } from '../lib/guardian.ts'

// otto/mamoru#512: a bench for the recovery file as guardian on an existing account, mounted at /dev/guardian only with
// VITE_FIXTURES=1 (the router leaves the route out otherwise). The Safe and the recovery module are fixtures in this
// tab; the plan, the checks and the status are the library's, as the operator and the Worker run them. Nothing is sent
// anywhere. Not product UI: no copy here is final, the recovery screen waits for an agreed mockup.

const SIGNER = address('SafeWebAuthnSharedSigner', baseRegistry)
const SAFE7579 = address('Safe7579', baseRegistry)
const SAFE = getAddress('0x5262a1b0c0ffee00000000000000000000025ed0')
const TARGET = { chainId: 8453, safe: SAFE, role: 'home' as const }

const fresh = (): Extract<GuardianRead, { kind: 'safe' }> => ({
  kind: 'safe',
  owners: [SIGNER],
  threshold: 1n,
  nonce: 4n,
  modules: [SAFE7579],
  moreModules: false,
  guard: '0x0000000000000000000000000000000000000000',
  module: RECOVERY_MODULE,
  recoveryModulesOn: [],
  moduleEnabled: false,
  guardians: [],
  guardianThreshold: 0n,
  recoveryNonce: 0n,
  request: null,
  requests: [],
})
const json = (v: unknown) => JSON.stringify(v, (_k, x) => (typeof x === 'bigint' ? x.toString() : x), 2)

type Status = { kind: 'idle' } | { kind: 'busy'; what: string } | { kind: 'error'; message: string }

export function GuardianDevPage() {
  const [chain, setChain] = useState(fresh)
  const [pw, setPw] = useState('')
  const [guardian, setGuardian] = useState<Address | null>(null)
  const [prepared, setPrepared] = useState<GuardianToSign | null>(null)
  const [realPasskey, setRealPasskey] = useState(false)
  const [status, setStatus] = useState<Status>({ kind: 'idle' })
  const busy = status.kind === 'busy'
  const fail = (e: unknown) => setStatus({ kind: 'error', message: e instanceof RecoveryFileError ? `${e.code}: ${e.message}` : e instanceof Error ? e.message : String(e) })

  /** As the operator holds it: the planned transaction, its hash for the passkey. */
  const hold = (action: 'setup' | 'cancel', tx: { to: Address; data: Hex; operation: 0 | 1; nonce: bigint }, g?: Address): GuardianToSign => ({
    prepareId: crypto.randomUUID(),
    action,
    safe: SAFE,
    chainId: 8453,
    safeTxHash: safeTxHashOf(SAFE, 8453, { ...tx, value: 0n }),
    tx: { to: tx.to, value: '0', data: tx.data, operation: tx.operation, nonce: tx.nonce.toString() },
    module: RECOVERY_MODULE,
    ...(g ? { guardian: g, waitSeconds: setUpWaitSeconds() } : {}),
    expiresAt: new Date(Date.now() + 5 * 60_000).toISOString(),
  })

  async function newFile() {
    setStatus({ kind: 'busy', what: 'Creating the recovery file and proving it' })
    try {
      const f = await createRecoveryFile(pw, { n: 2 ** 14 })
      const c: Challenge = { account: SAFE, nonce: crypto.randomUUID().replace(/-/g, ''), issuedAt: new Date().toISOString() }
      const proof = await recoveryFileProof(f.keystore, pw, c)
      const ok = await verifyBackupProof(proof, c)
      setGuardian(ok.address)
      setPw('')
      setStatus({ kind: 'idle' })
    } catch (e) {
      fail(e)
    }
  }

  function prepareSetup() {
    if (!guardian) return
    const [step] = planGuardian([TARGET], [chain], guardian, baseRegistry)
    if (step?.kind !== 'setup') return fail(new Error(`nothing to set up: ${step?.kind}${step?.kind === 'blocked' ? ` (${step.reason})` : ''}`))
    setPrepared(hold('setup', step.tx, guardian))
  }

  function prepareCancel() {
    if (!chain.request) return fail(new Error('no recovery is waiting'))
    setPrepared(hold('cancel', cancelRecoveryTx(chain.nonce, RECOVERY_MODULE)))
  }

  async function approve() {
    if (!prepared) return
    setStatus({ kind: 'busy', what: 'Checking, then asking the passkey' })
    try {
      if (prepared.action === 'setup') checkPrepared(prepared, SAFE, prepared.guardian!)
      else checkCancelPrepared(prepared, SAFE, RECOVERY_MODULE)
      if (realPasskey) await passkeyApprove(prepared, undefined)
      const next = { ...chain, nonce: chain.nonce + 1n }
      if (prepared.action === 'setup') Object.assign(next, { moduleEnabled: true, recoveryModulesOn: [RECOVERY_MODULE], modules: [RECOVERY_MODULE, ...chain.modules.filter((m) => m !== RECOVERY_MODULE)], guardians: [prepared.guardian!], guardianThreshold: 1n })
      else Object.assign(next, { request: null, requests: [], recoveryNonce: chain.recoveryNonce + 1n })
      setChain(next)
      setPrepared(null)
      setStatus({ kind: 'idle' })
    } catch (e) {
      fail(e)
    }
  }

  /** What the file's signed request (relayed, multiConfirmRecovery) starts: the module's wait. Fixture only. */
  function simulateRequest() {
    if (!chain.guardians.length) return fail(new Error('no guardian to ask for a recovery'))
    const newOwner = getAddress(`0x${'9e'.repeat(20)}`)
    const request = { approvals: 1n, newThreshold: 1n, executeAfter: BigInt(Math.floor(Date.now() / 1000)) + BigInt(setUpWaitSeconds()), newOwners: [newOwner] }
    setChain({ ...chain, recoveryNonce: chain.recoveryNonce + 1n, request, requests: [{ ...request, module: RECOVERY_MODULE }] })
  }

  return (
    <main className="page">
      <title>Mamoru · Guardian bench</title>
      <h1 className="m-0 text-[1.6rem] font-normal">Recovery file as guardian bench</h1>
      <p className="mt-2 text-[0.85rem]">Dev only. The Safe and the module are fixtures in this tab; nothing is sent anywhere.</p>

      <section className="mt-6" aria-label="Status">
        <h2 className="text-[1.1rem] font-normal">1. The Safe and its recovery module, as the status route reads them</h2>
        <pre className="mt-2 whitespace-pre-wrap break-all text-[0.75rem]" data-testid="status">
          {json(guardianStatusJson(8453, SAFE, chain))}
        </pre>
      </section>

      <section className="mt-6" aria-label="File">
        <h2 className="text-[1.1rem] font-normal">2. A recovery file proves it holds its key</h2>
        <label className="mt-2 block">
          Password (at least {MIN_PASSWORD_LENGTH} characters; low scrypt cost on this bench)
          <input className="mt-1 block w-full border border-ink px-2 py-1" type="password" autoComplete="new-password" value={pw} onChange={(e) => setPw(e.target.value)} disabled={busy} />
        </label>
        <button type="button" className="act mt-3" onClick={newFile} disabled={busy || pw.length < MIN_PASSWORD_LENGTH}>
          New recovery file
        </button>
        {guardian ? <p className="mt-2 text-[0.85rem]" data-testid="guardian">{guardian}</p> : null}
      </section>

      <section className="mt-6" aria-label="Approve">
        <h2 className="text-[1.1rem] font-normal">3. Set it up, ask for a recovery, cancel it</h2>
        <label className="mt-1 block">
          <input type="checkbox" checked={realPasskey} onChange={(e) => setRealPasskey(e.target.checked)} disabled={busy} /> Ask this browser's passkey (otherwise no signature)
        </label>
        <button type="button" className="act mt-3" onClick={prepareSetup} disabled={busy || !guardian}>
          Prepare the setup
        </button>{' '}
        <button type="button" className="act mt-3" onClick={simulateRequest} disabled={busy || !chain.guardians.length || !!chain.request}>
          Simulate the file asking for a recovery
        </button>{' '}
        <button type="button" className="act mt-3" onClick={prepareCancel} disabled={busy || !chain.request}>
          Prepare the cancel
        </button>{' '}
        <button type="button" className="act mt-3" onClick={approve} disabled={busy || !prepared}>
          Approve with the passkey
        </button>{' '}
        <button
          type="button"
          className="act mt-3"
          onClick={() => {
            setChain(fresh())
            setPrepared(null)
          }}
          disabled={busy}
        >
          Reset
        </button>
        {prepared ? (
          <pre className="mt-3 whitespace-pre-wrap break-all text-[0.75rem]" data-testid="prepared">
            {json(prepared)}
          </pre>
        ) : null}
      </section>

      <p className="mt-6 text-[0.85rem]" role="status">
        {status.kind === 'busy' ? `${status.what}…` : status.kind === 'error' ? status.message : ''}
      </p>
    </main>
  )
}
