import type { EthereumSiblingToSign, EthereumSiblingView, OpView, OwnerSignature, OwnerTxToSign } from '@mamoru/domain'
import { useQueryClient } from '@tanstack/react-query'
import { useCallback, useEffect, useRef, useState } from 'react'
import { ApiRequestError, useApi, type ApiClient } from '../api/client.ts'
import { queryKeys } from '../api/queries.ts'
import { knownOps, landed, lostCopy, NotSent, sendOrFind } from './lost-answer.ts'
import { errorText } from './owner-flow.ts'
import { askedFor, signOwnerTx, storedCredential } from './passkey-sign.ts'
import { promptProblemOf, usePasskeyReporter } from './passkey-problem.ts'

/**
 * otto/mamoru#311 (#333): one approval screen for everything an account needs, one passkey prompt per chain. A passkey
 * assertion signs one Safe transaction, and a Safe's transaction hash names its chain, so Base and Ethereum each take
 * their own prompt: the screen shows both parts before the first one, and each prompt runs on its own tap (a passkey
 * prompt must run inside a user gesture).
 *
 * Base first: it is what starts Mamoru. When the Ethereum part cannot be prepared (nothing there any more, already set
 * up, the operator has no Ethereum), the approval is Base alone and says nothing about Ethereum.
 */
export type ApprovalPart = 'base' | 'ethereum'
/** `at`: when `tx` got here, by this device's clock. */
export type PreparedPart = { part: ApprovalPart; tx: OwnerTxToSign; at?: number; signed: boolean }

/** Codes for which the Ethereum part is simply not needed now: the approval goes on with Base alone, silently. */
const NOT_NEEDED = new Set(['SIBLING_NOTHING', 'SIBLING_IN_PROGRESS', 'SIBLING_NOT_OFFERED', 'NOT_FOUND'])

export const oneApprovalCopy = {
  lead: 'One approval for Base and Ethereum. Your passkey asks once for each.',
  base: 'On Base',
  ethereum: 'On Ethereum',
  approveOn: (p: ApprovalPart) => (p === 'base' ? 'Approve on Base' : 'Approve on Ethereum'),
  approved: 'Approved',
  next: 'Next',
  ethereumFile: 'Mamoru starts on Base. It does not start on Ethereum yet: a recovery file that you removed may still work on your Safe there.',
  ethereumLater: 'The Ethereum part could not be prepared just now. Mamoru starts on Base; the notice about Ethereum offers it again.',
  ethereumStopped: 'The Ethereum part was not signed. Base is approved and Mamoru runs there.',
  expired: 'That approval expired. Tap again to refresh it.',
  done: 'Done. Mamoru starts on Base and brings what is on Ethereum to Base by itself.',
  doneBase: 'Done. Mamoru starts on Base.',
}

/** What the approval says when the Ethereum part could not be prepared. Null: it is not needed now. */
export function ethereumNote(e: unknown): string | null {
  const code = e instanceof ApiRequestError ? e.code : undefined
  if (code && NOT_NEEDED.has(code)) return null
  return code === 'SIBLING_FILE_THERE' ? oneApprovalCopy.ethereumFile : oneApprovalCopy.ethereumLater
}

/** Sends the Ethereum approval; when its answer is lost, what Ethereum says of it is the answer (otto/mamoru#680). */
export const sendSibling = (api: ApiClient, accountKey: string, sig: OwnerSignature, before: EthereumSiblingView | undefined, preparedAt: number, onLost: () => void): Promise<EthereumSiblingView> =>
  sendOrFind({
    send: () => api.ethereumSibling(accountKey, sig),
    find: async () => {
      const now = await api.ethereumSiblingStatus(accountKey)
      return now.state !== 'none' && (now.state !== before?.state || now.l1Tx !== before.l1Tx) ? now : null
    },
    preparedAt,
    gone: lostCopy.goneMove,
    onLost,
  })

export function nextPart(parts: PreparedPart[] | null): PreparedPart | null {
  return parts?.find((p) => !p.signed) ?? null
}

/**
 * `withEthereum`: the operator offers the Ethereum part (EthereumSiblingView.offered) and the account holds something
 * there. Without it this is the plain Start (`activate`) with one prompt.
 */
export function useOneApproval(accountKey: string | undefined, withEthereum: boolean) {
  const api = useApi()
  const qc = useQueryClient()
  const [parts, setParts] = useState<PreparedPart[] | null>(null)
  const [busy, setBusy] = useState<null | 'preparing' | 'signing' | 'checking'>(null)
  const [error, setError] = useState<string | null>(null)
  const [note, setNote] = useState<string | null>(null)
  const [result, setResult] = useState<OpView | null>(null)
  const [finished, setFinished] = useState(false)
  // otto/mamoru#587: the passkey dialog goes with this approval: unmounted, or its parts moved on.
  const { report, forget } = usePasskeyReporter()
  const latest = useRef({ accountKey, parts })
  latest.current = { accountKey, parts }
  useEffect(() => forget, [accountKey, parts, forget])

  const prepareEthereum = useCallback(async (): Promise<EthereumSiblingToSign | null> => {
    if (!accountKey) return null
    try {
      return await api.ethereumSiblingPrepare(accountKey)
    } catch (e) {
      const why = ethereumNote(e)
      if (why) setNote(why)
      return null
    }
  }, [accountKey, api])

  const prepare = useCallback(async () => {
    if (!accountKey) return null
    setError(null)
    setNote(null)
    setBusy('preparing')
    setParts(null)
    try {
      const [base, eth] = await Promise.all([api.activatePrepare(accountKey), withEthereum ? prepareEthereum() : Promise.resolve(null)])
      const at = Date.now()
      const next: PreparedPart[] = [{ part: 'base', tx: base, at, signed: false }, ...(eth ? [{ part: 'ethereum' as const, tx: eth, at, signed: false }] : [])]
      setParts(next)
      return next
    } catch (e) {
      setError(errorText(e))
      return null
    } finally {
      setBusy(null)
    }
  }, [accountKey, api, prepareEthereum, withEthereum])

  const refresh = useCallback(() => {
    if (!accountKey) return
    void Promise.all([
      qc.invalidateQueries({ queryKey: queryKeys.funding(accountKey) }),
      qc.invalidateQueries({ queryKey: queryKeys.ops(accountKey) }),
      qc.invalidateQueries({ queryKey: queryKeys.ethereumSibling(accountKey) }),
      qc.invalidateQueries({ queryKey: queryKeys.bridgeOut(accountKey) }),
      qc.invalidateQueries({ queryKey: queryKeys.otherChains(accountKey) }),
    ])
  }, [accountKey, qc])

  /** Signs and sends the next part. An expired part is prepared again and waits for another tap. */
  const approve = useCallback(async () => {
    const cur = nextPart(parts)
    if (!accountKey || !parts || !cur) return
    setError(null)
    if (Date.parse(cur.tx.expiresAt) < Date.now()) {
      setBusy('preparing')
      try {
        const tx = cur.part === 'base' ? await api.activatePrepare(accountKey) : await prepareEthereum()
        if (!tx) {
          // The Ethereum part is no longer needed or not available: Base is already done, so the approval is done.
          setParts(parts.filter((p) => p !== cur))
          setFinished(true)
          refresh()
          return
        }
        setParts(parts.map((p) => (p === cur ? { ...p, tx, at: Date.now() } : p)))
        setError(oneApprovalCopy.expired)
      } catch (e) {
        setError(errorText(e))
      } finally {
        setBusy(null)
      }
      return
    }
    setBusy('signing')
    try {
      // Only the prompt may open the passkey dialog; the submits below have their own error (never "nothing was signed").
      let sig: OwnerSignature
      try {
        sig = await signOwnerTx(cur.tx, askedFor(cur.tx, storedCredential(accountKey)))
      } catch (e) {
        const problem = promptProblemOf(e)
        if (!problem) throw e
        // Base already went through when the Ethereum prompt is the one that stopped: say what is true.
        const baseDone = cur.part === 'ethereum' && parts.some((p) => p.part === 'base' && p.signed)
        report(
          { problem, step: 'sign', retry: () => void approveRef.current?.(), ...(baseDone ? { lead: oneApprovalCopy.ethereumStopped } : {}) },
          () => latest.current.accountKey === accountKey && latest.current.parts === parts,
        )
        return
      }
      const since = Date.now()
      const preparedAt = cur.at ?? since
      const onLost = () => setBusy('checking')
      if (cur.part === 'base') {
        const known = knownOps(qc.getQueryData<{ ops: OpView[] }>(queryKeys.ops(accountKey))?.ops)
        const find = async () => landed((await api.ops(accountKey)).ops, { kind: 'activate', known, since })
        setResult(await sendOrFind({ send: () => api.activate(accountKey, sig), find, preparedAt, gone: lostCopy.gone.activate(), onLost }))
      } else {
        const before = qc.getQueryData<EthereumSiblingView>(queryKeys.ethereumSibling(accountKey))
        qc.setQueryData(queryKeys.ethereumSibling(accountKey), await sendSibling(api, accountKey, sig, before, preparedAt, onLost))
      }
      const next = parts.map((p) => (p === cur ? { ...p, signed: true } : p))
      setParts(next)
      if (!nextPart(next)) setFinished(true)
      refresh()
    } catch (e) {
      // What ran out is prepared again by the next tap.
      if (e instanceof NotSent) setParts(parts.some((p) => p.signed) ? parts.map((p) => (p === cur ? { ...p, tx: { ...p.tx, expiresAt: new Date(0).toISOString() } } : p)) : null)
      setError(errorText(e))
    } finally {
      setBusy(null)
    }
  }, [accountKey, api, parts, prepareEthereum, qc, refresh])

  const approveRef = useRef<typeof approve | null>(null)
  approveRef.current = approve

  /** Leaves the Ethereum part for later (the notice offers it again): Base is signed, so Mamoru runs. */
  const skipRest = useCallback(() => {
    setParts((ps) => ps?.filter((p) => p.signed) ?? null)
    setFinished(true)
  }, [])

  return { parts, busy, error, note, result, finished, prepare, approve, skipRest }
}

export type OneApproval = ReturnType<typeof useOneApproval>
