import { useMemo, useState } from 'react'
import { decodeFunctionData, getAddress, type EIP1193Provider } from 'viem'
import type { Address, Hex } from '@mamoru/domain'
import { address, baseRegistry, safeAbi } from '@mamoru/registry'
import {
  ownerReport,
  ownerReportJson,
  planBackupOwner,
  runBackupPlan,
  verifyBackupProof,
  type BackupDeps,
  type BackupPlan,
  type BackupProof,
  type BackupResult,
  type SafeRead,
  type SafeTarget,
} from '@mamoru/account/backup-owner'
import { createRecoveryFile, MIN_PASSWORD_LENGTH, RecoveryFileError } from '../lib/recovery-file.ts'
import { passkeySign, recoveryFileProof, walletProof, type Challenge } from '../lib/backup-owner.ts'

// otto/mamoru#493: a bench for the backup-owner flow, mounted at /dev/backup-owner only with VITE_FIXTURES=1 (the router
// leaves the route out otherwise). Chains are in memory: a Base home and a Monad remote deployed with the passkey as the
// one owner, an Ethereum sibling not deployed. Nothing is sent anywhere. Not product UI: no copy here is final.

const SIGNER = address('SafeWebAuthnSharedSigner', baseRegistry)
const SAFE7579 = getAddress('0x7579EE8307284F293B1927136486880611F20002')
const HOME = getAddress('0x5262a1b0c0ffee00000000000000000000025ed0')
const REMOTE = getAddress('0x9a1c0ffee0000000000000000000000000000143')

const TARGETS: SafeTarget[] = [
  { chainId: 8453, safe: HOME, role: 'home' },
  { chainId: 143, safe: REMOTE, role: 'remote' },
  { chainId: 1, safe: HOME, role: 'sibling', deployOwners: [SIGNER] },
]

const fresh = (): Map<string, SafeRead> =>
  new Map<string, SafeRead>([
    [`8453:${HOME}`, { kind: 'safe', owners: [SIGNER], threshold: 1n, nonce: 4n, modules: [SAFE7579], moreModules: false, guard: '0x0000000000000000000000000000000000000000' }],
    [`143:${REMOTE}`, { kind: 'safe', owners: [SIGNER], threshold: 1n, nonce: 0n, modules: [SAFE7579], moreModules: false, guard: '0x0000000000000000000000000000000000000000' }],
  ])

const key = (t: SafeTarget) => `${t.chainId}:${t.safe}`
const json = (v: unknown) => JSON.stringify(v, (_k, x) => (typeof x === 'bigint' ? x.toString() : x), 2)

type Status = { kind: 'idle' } | { kind: 'busy'; what: string } | { kind: 'error'; message: string }

export function BackupOwnerDevPage() {
  const [chains, setChains] = useState(fresh)
  const reads = useMemo(() => TARGETS.map((t) => chains.get(key(t)) ?? ({ kind: 'none' } as const)), [chains])
  const [challenge] = useState<Challenge>(() => ({ account: HOME, nonce: crypto.randomUUID().replace(/-/g, ''), issuedAt: new Date().toISOString() }))
  const [pw, setPw] = useState('')
  const [proof, setProof] = useState<BackupProof | null>(null)
  const [plan, setPlan] = useState<BackupPlan | null>(null)
  const [result, setResult] = useState<BackupResult | null>(null)
  const [failMonad, setFailMonad] = useState(true)
  const [realPasskey, setRealPasskey] = useState(false)
  const [status, setStatus] = useState<Status>({ kind: 'idle' })
  const busy = status.kind === 'busy'
  const fail = (e: unknown) => setStatus({ kind: 'error', message: e instanceof RecoveryFileError ? `${e.code}: ${e.message}` : e instanceof Error ? e.message : String(e) })
  const eth = (globalThis as { ethereum?: EIP1193Provider }).ethereum

  async function fromRecoveryFile() {
    setStatus({ kind: 'busy', what: 'Creating and opening the recovery file' })
    try {
      const f = await createRecoveryFile(pw, { n: 2 ** 14 })
      setProof(await recoveryFileProof(f.keystore, pw, challenge))
      setPw('')
      setStatus({ kind: 'idle' })
    } catch (e) {
      fail(e)
    }
  }

  async function fromWallet() {
    if (!eth) return
    setStatus({ kind: 'busy', what: 'Waiting for the wallet' })
    try {
      setProof(await walletProof(eth, challenge))
      setStatus({ kind: 'idle' })
    } catch (e) {
      fail(e)
    }
  }

  async function makePlan() {
    if (!proof) return
    try {
      const backup = await verifyBackupProof(proof, challenge)
      setPlan(planBackupOwner(TARGETS, reads, backup))
      setResult(null)
      setStatus({ kind: 'idle' })
    } catch (e) {
      fail(e)
    }
  }

  async function run() {
    if (!plan) return
    setStatus({ kind: 'busy', what: 'Signing and sending, one chain at a time' })
    let failOnce = failMonad
    const state = new Map(chains)
    const deps: BackupDeps = {
      ...(realPasskey ? passkeySign(undefined) : { sign: async () => `0x${'00'.repeat(65)}` as Hex }),
      submit: async (step) => {
        await new Promise((r) => setTimeout(r, 400))
        if (step.target.chainId === 143 && failOnce) {
          failOnce = false
          throw new Error('fixture: the Monad relayer did not answer')
        }
        const s = state.get(key(step.target))
        if (s?.kind !== 'safe' || s.nonce !== step.tx.nonce) throw new Error('fixture: GS026 (stale nonce)')
        const { args } = decodeFunctionData({ abi: safeAbi, data: step.tx.data }) as unknown as { args: [Address, bigint] }
        state.set(key(step.target), { ...s, owners: [args[0], ...s.owners], nonce: s.nonce + 1n })
        return `0x${'ee'.repeat(32)}` as Hex
      },
      reread: async (t) => state.get(key(t)) ?? { kind: 'none' },
    }
    try {
      const r = await runBackupPlan(plan, deps)
      setChains(state)
      setResult(r)
      setPlan(null)
      setFailMonad(false)
      setStatus({ kind: 'idle' })
    } catch (e) {
      fail(e)
    }
  }

  const before = ownerReportJson(ownerReport(TARGETS, reads))

  return (
    <main className="page">
      <title>Mamoru · Backup owner bench</title>
      <h1 className="m-0 text-[1.6rem] font-normal">Backup owner bench</h1>
      <p className="mt-2 text-[0.85rem]">Dev only. Chains are fixtures in this tab; nothing is sent anywhere.</p>

      <section className="mt-6" aria-label="Owners now">
        <h2 className="text-[1.1rem] font-normal">1. Owners now, per chain</h2>
        <pre className="mt-2 whitespace-pre-wrap break-all text-[0.75rem]" data-testid="report">
          {json(before)}
        </pre>
      </section>

      <section className="mt-6" aria-label="Backup">
        <h2 className="text-[1.1rem] font-normal">2. The backup proves it holds its key</h2>
        <label className="mt-2 block">
          Recovery file password (at least {MIN_PASSWORD_LENGTH} characters; low scrypt cost on this bench)
          <input className="mt-1 block w-full border border-ink px-2 py-1" type="password" autoComplete="new-password" value={pw} onChange={(e) => setPw(e.target.value)} disabled={busy} />
        </label>
        <button type="button" className="act mt-3" onClick={fromRecoveryFile} disabled={busy || pw.length < MIN_PASSWORD_LENGTH}>
          New recovery file as backup
        </button>{' '}
        <button type="button" className="act mt-3" onClick={fromWallet} disabled={busy || !eth}>
          My wallet as backup
        </button>
        {proof ? (
          <pre className="mt-3 whitespace-pre-wrap break-all text-[0.75rem]" data-testid="proof">
            {`${proof.kind} ${proof.address}\n\n${proof.message}`}
          </pre>
        ) : null}
      </section>

      <section className="mt-6" aria-label="Plan">
        <h2 className="text-[1.1rem] font-normal">3. Plan and run</h2>
        <label className="mt-2 block">
          <input type="checkbox" checked={failMonad} onChange={(e) => setFailMonad(e.target.checked)} disabled={busy} /> Monad send fails once
        </label>
        <label className="mt-1 block">
          <input type="checkbox" checked={realPasskey} onChange={(e) => setRealPasskey(e.target.checked)} disabled={busy} /> Ask this browser's passkey (otherwise a fixture signature)
        </label>
        <button type="button" className="act mt-3" onClick={makePlan} disabled={busy || !proof}>
          Plan
        </button>{' '}
        <button type="button" className="act mt-3" onClick={run} disabled={busy || !plan}>
          Sign and send
        </button>{' '}
        <button
          type="button"
          className="act mt-3"
          onClick={() => {
            setChains(fresh())
            setPlan(null)
            setResult(null)
            setFailMonad(true)
          }}
          disabled={busy}
        >
          Reset chains
        </button>
        {plan ? (
          <pre className="mt-3 whitespace-pre-wrap break-all text-[0.75rem]" data-testid="plan">
            {json(plan.steps.map((s) => ({ chainId: s.target.chainId, role: s.target.role, kind: s.kind, ...(s.kind === 'add' ? { nonce: s.tx.nonce, safeTxHash: s.safeTxHash, expectedOwners: s.expectedOwners } : s.kind === 'record' ? { intendedOwners: s.intendedOwners } : s.kind === 'blocked' ? { reason: s.reason } : {}) })))}
          </pre>
        ) : null}
        {result ? (
          <pre className="mt-3 whitespace-pre-wrap break-all text-[0.75rem]" data-testid="result">
            {json({ outcomes: result.outcomes, complete: result.complete, intents: result.intents, after: ownerReportJson(result.report) })}
          </pre>
        ) : null}
      </section>

      <p className="mt-6 text-[0.85rem]" role="status">
        {status.kind === 'busy' ? `${status.what}…` : status.kind === 'error' ? status.message : ''}
      </p>
    </main>
  )
}
