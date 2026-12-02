import { useState } from 'react'
import type { Address } from 'viem'
import {
  createRecoveryFile,
  MIN_PASSWORD_LENGTH,
  parseKeystore,
  proveRecoveryFile,
  recoveryChallenge,
  RecoveryFileError,
  saveRecoveryFile,
  verifyPossessionProof,
  type PossessionProof,
  type RecoveryFile,
} from '../lib/recovery-file.ts'

// otto/mamoru#492: a bench for the recovery-file module, mounted at /dev/recovery-file only with VITE_FIXTURES=1 (the router
// leaves the route out otherwise, and the build refuses fixtures mode). Not product UI: no copy here is final.

// ?n=16 tries another scrypt cost (log2 N) to measure it on a device; the module's default otherwise.
const benchN = (): { n?: number } => {
  const v = Number(new URLSearchParams(location.search).get('n'))
  return Number.isInteger(v) && v >= 10 && v <= 18 ? { n: 2 ** v } : {}
}

type Step = { kind: 'idle' } | { kind: 'busy'; what: string; progress: number } | { kind: 'error'; message: string }

export function RecoveryFileDevPage() {
  const [pw, setPw] = useState('')
  const [pw2, setPw2] = useState('')
  const [file, setFile] = useState<RecoveryFile | null>(null)
  const [loaded, setLoaded] = useState<{ text: string; address: Address } | null>(null)
  const [again, setAgain] = useState('')
  const [proof, setProof] = useState<(PossessionProof & { ok: boolean }) | null>(null)
  const [timing, setTiming] = useState<string[]>([])
  const [step, setStep] = useState<Step>({ kind: 'idle' })
  const busy = step.kind === 'busy'
  const onProgress = (what: string) => (progress: number) => setStep({ kind: 'busy', what, progress })
  const fail = (e: unknown) => setStep({ kind: 'error', message: e instanceof RecoveryFileError ? `${e.code}: ${e.message}` : String(e) })

  async function create() {
    if (pw !== pw2) return setStep({ kind: 'error', message: 'The two passwords differ.' })
    setProof(null)
    const t = performance.now()
    try {
      const f = await createRecoveryFile(pw, { ...benchN(), onProgress: onProgress('Encrypting') })
      setTiming((x) => [...x, `create: ${Math.round(performance.now() - t)} ms`])
      setFile(f)
      setLoaded({ text: JSON.stringify(f.keystore), address: f.address })
      setPw('')
      setPw2('')
      setStep({ kind: 'idle' })
    } catch (e) {
      fail(e)
    }
  }

  async function load(input: File | undefined) {
    if (!input) return
    setProof(null)
    try {
      const text = await input.text()
      const ks = parseKeystore(text)
      if (!ks.address) throw new RecoveryFileError('not-a-keystore', 'This bench needs a file that names its address.')
      setLoaded({ text, address: `0x${ks.address.replace(/^0x/i, '')}` as Address })
      setStep({ kind: 'idle' })
    } catch (e) {
      fail(e)
    }
  }

  async function prove() {
    if (!loaded) return
    const t = performance.now()
    try {
      const message = recoveryChallenge(loaded.address, crypto.randomUUID(), new Date().toISOString())
      const p = await proveRecoveryFile(loaded.text, again, loaded.address, message, { onProgress: onProgress('Opening') })
      setTiming((x) => [...x, `prove: ${Math.round(performance.now() - t)} ms`])
      setProof({ ...p, ok: await verifyPossessionProof(p) })
      setAgain('')
      setStep({ kind: 'idle' })
    } catch (e) {
      fail(e)
    }
  }

  return (
    <main className="page">
      <title>Mamoru · Recovery file bench</title>
      <h1 className="m-0 text-[1.6rem] font-normal">Recovery file bench</h1>
      <p className="mt-2 text-[0.85rem]">Dev only. The key is made and opened in this tab; nothing is sent anywhere.</p>

      <section className="mt-6" aria-label="Create">
        <h2 className="text-[1.1rem] font-normal">1. Create</h2>
        <label className="mt-2 block">
          Password (at least {MIN_PASSWORD_LENGTH} characters)
          <input className="mt-1 block w-full border border-ink px-2 py-1" type="password" autoComplete="new-password" value={pw} onChange={(e) => setPw(e.target.value)} disabled={busy} />
        </label>
        <label className="mt-2 block">
          Same password again
          <input className="mt-1 block w-full border border-ink px-2 py-1" type="password" autoComplete="new-password" value={pw2} onChange={(e) => setPw2(e.target.value)} disabled={busy} />
        </label>
        <button type="button" className="act mt-3" onClick={create} disabled={busy || pw.length < MIN_PASSWORD_LENGTH}>
          Create recovery file
        </button>
        {file ? (
          <p className="mt-3 font-mono text-[0.8rem]">
            {file.address}{' '}
            <button type="button" className="act" onClick={() => void saveRecoveryFile(file).then((r) => setTiming((x) => [...x, `save: ${r}`]))}>
              Save file
            </button>
          </p>
        ) : null}
      </section>

      <section className="mt-6" aria-label="Prove">
        <h2 className="text-[1.1rem] font-normal">2. Prove you can open it</h2>
        <label className="mt-2 block">
          Or load a keystore file
          <input className="block" type="file" accept="application/json,.json" onChange={(e) => void load(e.target.files?.[0])} disabled={busy} />
        </label>
        {loaded ? <p className="mt-2 font-mono text-[0.8rem]">File for {loaded.address}</p> : null}
        <label className="mt-2 block">
          Password
          <input className="mt-1 block w-full border border-ink px-2 py-1" type="password" autoComplete="current-password" value={again} onChange={(e) => setAgain(e.target.value)} disabled={busy || !loaded} />
        </label>
        <button type="button" className="act mt-3" onClick={prove} disabled={busy || !loaded || again.length === 0}>
          Open and sign
        </button>
        {proof ? (
          <pre className="mt-3 whitespace-pre-wrap break-all text-[0.75rem]" data-testid="proof">
            {`verified: ${proof.ok}\naddress: ${proof.address}\nsignature: ${proof.signature}\n\n${proof.message}`}
          </pre>
        ) : null}
      </section>

      <p className="mt-6 text-[0.85rem]" role="status">
        {step.kind === 'busy' ? `${step.what}… ${Math.round(step.progress * 100)}%` : step.kind === 'error' ? step.message : ''}
      </p>
      {timing.length ? <pre className="mt-2 text-[0.75rem]" data-testid="timing">{timing.join('\n')}</pre> : null}
    </main>
  )
}
