import { useMemo, useState } from 'react'
import { decodeFunctionData, getAddress } from 'viem'
import type { Address, Hex } from '@mamoru/domain'
import { address, baseRegistry, ethereumRegistry, monadRegistry, safeAbi } from '@mamoru/registry'
import { ownerReport, ownerReportJson, planBackupOwner, runBackupPlan, verifyBackupProof, type BackupDeps, type BackupPlan, type BackupProof, type BackupResult, type SafeRead, type SafeTarget } from '@mamoru/account/backup-owner'
import { decodeContractSignature, passkeyOwner, safeSignatures, signerFactoryDeployed, verifyPasskeyOwnerSignature } from '@mamoru/account/passkey-owner'
import { base64url, createOwnerPasskey } from '../lib/passkey.ts'
import { passkeySign, type Challenge } from '../lib/backup-owner.ts'
import { secondPasskey, secondPasskeyProof, signWithSecondPasskey, type SecondPasskey } from '../lib/second-passkey.ts'

// otto/mamoru#496: a bench for a second passkey as owner (SafeWebAuthnSignerProxy), mounted at /dev/second-passkey only
// with VITE_FIXTURES=1 (the router leaves the route out otherwise). The passkey prompts are real; the chains are fixtures
// in this tab (a Base home and a Monad remote, the first passkey their one owner) and nothing is sent anywhere. The add
// runs through the same #493 plan the relay (#507) prepares. Not product UI: no copy here is final.

const SIGNER = address('SafeWebAuthnSharedSigner', baseRegistry)
const SAFE7579 = getAddress('0x7579EE8307284F293B1927136486880611F20002')
const HOME = getAddress('0x5262a1b0c0ffee00000000000000000000025ed0')
const REMOTE = getAddress('0x9a1c0ffee0000000000000000000000000000143')
const ZERO = '0x0000000000000000000000000000000000000000' as Address

const TARGETS: SafeTarget[] = [
  { chainId: 8453, safe: HOME, role: 'home' },
  { chainId: 143, safe: REMOTE, role: 'remote' },
]
const fresh = (): Map<string, SafeRead> =>
  new Map<string, SafeRead>([
    [`8453:${HOME}`, { kind: 'safe', owners: [SIGNER], threshold: 1n, nonce: 4n, modules: [SAFE7579], moreModules: false, guard: ZERO }],
    [`143:${REMOTE}`, { kind: 'safe', owners: [SIGNER], threshold: 1n, nonce: 0n, modules: [SAFE7579], moreModules: false, guard: ZERO }],
  ])
const key = (t: SafeTarget) => `${t.chainId}:${t.safe}`
const json = (v: unknown) => JSON.stringify(v, (_k, x) => (typeof x === 'bigint' ? x.toString() : x), 2)
/** Any 32 bytes stand for an owner userOp's SafeOp hash here: the proxy signs the hash, whatever it covers. */
const randomHash = (): Hex => `0x${Array.from(crypto.getRandomValues(new Uint8Array(32)), (b) => b.toString(16).padStart(2, '0')).join('')}` as Hex

type Status = { kind: 'idle' } | { kind: 'busy'; what: string } | { kind: 'error'; message: string }

export function SecondPasskeyDevPage() {
  const [chains, setChains] = useState(fresh)
  const reads = useMemo(() => TARGETS.map((t) => chains.get(key(t)) ?? ({ kind: 'none' } as const)), [chains])
  const [challenge] = useState<Challenge>(() => ({ account: HOME, nonce: crypto.randomUUID().replace(/-/g, ''), issuedAt: new Date().toISOString() }))
  const [second, setSecond] = useState<SecondPasskey | null>(null)
  const [proof, setProof] = useState<BackupProof | null>(null)
  const [plan, setPlan] = useState<BackupPlan | null>(null)
  const [result, setResult] = useState<BackupResult | null>(null)
  const [realFirst, setRealFirst] = useState(false)
  const [signed, setSigned] = useState<{ hash: Hex; signature: Hex; valid: boolean; both?: Hex } | null>(null)
  const [status, setStatus] = useState<Status>({ kind: 'idle' })
  const busy = status.kind === 'busy'
  const fail = (e: unknown) => setStatus({ kind: 'error', message: e instanceof Error ? e.message : String(e) })
  const step = async (what: string, fn: () => Promise<void>) => {
    setStatus({ kind: 'busy', what })
    try {
      await fn()
      setStatus({ kind: 'idle' })
    } catch (e) {
      fail(e)
    }
  }

  const create = () =>
    step('Creating the second passkey', async () => {
      // A local challenge: this bench registers nothing with the API.
      const c = await createOwnerPasskey({ challenge: base64url(crypto.getRandomValues(new Uint8Array(32))), token: 'dev', rpId: location.hostname, expiresAt: new Date(Date.now() + 300_000).toISOString() })
      setSecond(secondPasskey(c.passkey.credentialId, c.passkey.x, c.passkey.y))
      setProof(null)
      setPlan(null)
      setResult(null)
      setSigned(null)
    })

  const prove = () =>
    step('The second passkey signs the backup challenge', async () => {
      if (!second) return
      const p = await secondPasskeyProof(second, challenge)
      setProof(p)
      setPlan(planBackupOwner(TARGETS, reads, await verifyBackupProof(p, challenge)))
    })

  const run = () =>
    step('The first passkey signs the add, one chain at a time', async () => {
      if (!plan) return
      const state = new Map(chains)
      const deps: BackupDeps = {
        ...(realFirst ? passkeySign(undefined) : { sign: async () => `0x${'00'.repeat(65)}` as Hex }),
        submit: async (s) => {
          const cur = state.get(key(s.target))
          if (cur?.kind !== 'safe' || cur.nonce !== s.tx.nonce) throw new Error('fixture: GS026 (stale nonce)')
          const { args } = decodeFunctionData({ abi: safeAbi, data: s.tx.data }) as unknown as { args: [Address, bigint] }
          state.set(key(s.target), { ...cur, owners: [args[0], ...cur.owners], nonce: cur.nonce + 1n })
          return `0x${'ee'.repeat(32)}` as Hex
        },
        reread: async (t) => state.get(key(t)) ?? { kind: 'none' },
      }
      const r = await runBackupPlan(plan, deps)
      setChains(state)
      setResult(r)
      setPlan(null)
    })

  const signHash = () =>
    step('The second passkey signs an owner userOp hash', async () => {
      if (!second) return
      const hash = randomHash()
      const signature = await signWithSecondPasskey(second, hash)
      const valid = await verifyPasskeyOwnerSignature(signature, hash, second.owner)
      let both: Hex | undefined
      if (realFirst) {
        // Both passkeys in one blob, as a threshold-2 Safe needs it: owners ascending, data after the static parts.
        const first = passkeySign(undefined)
        const a = await first.sign({ kind: 'add', target: TARGETS[0]!, tx: { to: HOME, value: 0n, data: '0x', operation: 0, nonce: 0n }, safeTxHash: hash, expectedOwners: [] })
        both = safeSignatures([
          { signer: SIGNER, kind: 'contract', data: decodeContractSignature(a).data },
          { signer: second.owner.address, kind: 'contract', data: decodeContractSignature(signature).data },
        ])
      }
      setSigned({ hash, signature, valid, ...(both ? { both } : {}) })
    })

  const report = ownerReportJson(ownerReport(TARGETS, reads))
  const perChain = second
    ? [baseRegistry, monadRegistry, ethereumRegistry].map((r) => ({ chain: r.chain, owner: passkeyOwner(BigInt(second.x), BigInt(second.y), r).address, factoryPinned: signerFactoryDeployed(r) }))
    : null

  return (
    <main className="page">
      <title>Mamoru · Second passkey bench</title>
      <h1 className="m-0 text-[1.6rem] font-normal">Second passkey bench</h1>
      <p className="mt-2 text-[0.85rem]">Dev only. The passkey prompts are real; the chains are fixtures in this tab and nothing is sent anywhere.</p>

      <section className="mt-6" aria-label="Second passkey">
        <h2 className="text-[1.1rem] font-normal">1. A second passkey and the owner it becomes</h2>
        <button type="button" className="act mt-3" onClick={create} disabled={busy}>
          Create a second passkey
        </button>
        {perChain ? (
          <pre className="mt-3 whitespace-pre-wrap break-all text-[0.75rem]" data-testid="owner">
            {json({ credentialId: second!.credentialId, perChain })}
          </pre>
        ) : null}
      </section>

      <section className="mt-6" aria-label="Add">
        <h2 className="text-[1.1rem] font-normal">2. Prove it, then add it on every chain</h2>
        <pre className="mt-2 whitespace-pre-wrap break-all text-[0.75rem]" data-testid="report">
          {json(report)}
        </pre>
        <label className="mt-2 block">
          <input type="checkbox" checked={realFirst} onChange={(e) => setRealFirst(e.target.checked)} disabled={busy} /> Ask this browser's first passkey too (otherwise a fixture signature)
        </label>
        <button type="button" className="act mt-3" onClick={prove} disabled={busy || !second}>
          Prove and plan
        </button>{' '}
        <button type="button" className="act mt-3" onClick={run} disabled={busy || !plan}>
          Sign and add
        </button>{' '}
        <button
          type="button"
          className="act mt-3"
          onClick={() => {
            setChains(fresh())
            setPlan(null)
            setResult(null)
          }}
          disabled={busy}
        >
          Reset chains
        </button>
        {proof ? (
          <pre className="mt-3 whitespace-pre-wrap break-all text-[0.75rem]" data-testid="proof">
            {`${proof.kind} ${proof.address}\n\n${proof.message}`}
          </pre>
        ) : null}
        {plan ? (
          <pre className="mt-3 whitespace-pre-wrap break-all text-[0.75rem]" data-testid="plan">
            {json(plan.steps.map((s) => ({ chainId: s.target.chainId, kind: s.kind, ...(s.kind === 'add' ? { nonce: s.tx.nonce, safeTxHash: s.safeTxHash, expectedOwners: s.expectedOwners } : {}) })))}
          </pre>
        ) : null}
        {result ? (
          <pre className="mt-3 whitespace-pre-wrap break-all text-[0.75rem]" data-testid="result">
            {json({ outcomes: result.outcomes, complete: result.complete, after: ownerReportJson(result.report) })}
          </pre>
        ) : null}
      </section>

      <section className="mt-6" aria-label="Sign">
        <h2 className="text-[1.1rem] font-normal">3. The second passkey signs an owner hash</h2>
        <button type="button" className="act mt-3" onClick={signHash} disabled={busy || !second}>
          Sign a userOp hash
        </button>
        {signed ? (
          <pre className="mt-3 whitespace-pre-wrap break-all text-[0.75rem]" data-testid="signed">
            {json(signed)}
          </pre>
        ) : null}
      </section>

      <p className="mt-6 text-[0.85rem]" role="status">
        {status.kind === 'busy' ? `${status.what}…` : status.kind === 'error' ? status.message : ''}
      </p>
    </main>
  )
}
