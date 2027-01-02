import type { EthereumSiblingToSign, EthereumSiblingView, OpView, OwnerTxToSign } from '@mamoru/domain'
import { useQueryClient, type QueryClient } from '@tanstack/react-query'
import { useCallback, useEffect, useRef, useState } from 'react'
import { ApiRequestError, useApi, type ApiClient } from '../api/client.ts'
import { queryKeys } from '../api/queries.ts'
import { approveOnce, beforeNext, isOver, lostLine, lostSends, SearchOver, useLostHere, usePrompt, useSaidHere } from './lost-answer.ts'
import { opLine } from './ops.ts'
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
export type PreparedPart = { part: ApprovalPart; tx: OwnerTxToSign; signed: boolean }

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
  ethereumFailed: 'The Ethereum part did not go through. Nothing moved there. Base is approved and Mamoru runs there.',
  ethereumStopped: 'The Ethereum part was not signed. Base is approved and Mamoru runs there.',
  expired: 'That approval expired. Tap again to refresh it.',
}

/** What the approval says when the Ethereum part could not be prepared. Null: it is not needed now. */
export function ethereumNote(e: unknown): string | null {
  const code = e instanceof ApiRequestError ? e.code : undefined
  if (code && NOT_NEEDED.has(code)) return null
  return code === 'SIBLING_FILE_THERE' ? oneApprovalCopy.ethereumFile : oneApprovalCopy.ethereumLater
}

/** The Ethereum approval: its passkey prompt, and what became of this one (otto/mamoru#680). */
export const approveSibling = (d: { api: ApiClient; qc: QueryClient; accountKey: string; tx: OwnerTxToSign; signal: AbortSignal; onLost?: () => void }): Promise<EthereumSiblingView['state']> =>
  approveOnce({
    api: d.api,
    qc: d.qc,
    what: { id: d.tx.prepareId, accountKey: d.accountKey, kind: 'sibling' },
    sign: (signal) => signOwnerTx(d.tx, askedFor(d.tx, storedCredential(d.accountKey)), signal),
    send: async (sig) => {
      const view = await d.api.ethereumSibling(d.accountKey, sig)
      d.qc.setQueryData(queryKeys.ethereumSibling(d.accountKey), view)
      return view.state
    },
    signal: d.signal,
    onLost: d.onLost,
  })

/** A part whose approval is spent: the next tap prepares it again. */
const expire = (parts: PreparedPart[], part: PreparedPart): PreparedPart[] => parts.map((p) => (p === part ? { ...p, tx: { ...p.tx, expiresAt: new Date(0).toISOString() } } : p))

export function nextPart(parts: PreparedPart[] | null): PreparedPart | null {
  return parts?.find((p) => !p.signed) ?? null
}

/** otto/mamoru#692: prepared, and not approved whole. Where Start is not offered (`heldBack`), only one that is half approved goes on. */
export const halfWay = (flow: { parts: PreparedPart[] | null; finished: boolean }, heldBack: boolean): boolean => !!flow.parts && !flow.finished && (!heldBack || flow.parts.some((p) => p.signed))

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
  // otto/mamoru#680: the approval whose answer this screen lost. What it says of it is what is known by now.
  const [lostId, setLostId] = useState<string | null>(null)
  const prompt = usePrompt()
  const lost = useLostHere(accountKey, lostId)
  const [failed, setFailed] = useState<OpView | null>(null)
  useSaidHere([failed?.opId])
  // otto/mamoru#587: the passkey dialog goes with this approval: unmounted, or its parts moved on.
  const { report, forget } = usePasskeyReporter()
  const latest = useRef({ accountKey, parts })
  latest.current = { accountKey, parts }
  useEffect(() => forget, [accountKey, parts, forget])

  const prepareEthereum = useCallback(async (): Promise<EthereumSiblingToSign | null> => {
    if (!accountKey) return null
    try {
      const said = await beforeNext(api, qc, accountKey, 'sibling')
      if (!said) return await api.ethereumSiblingPrepare(accountKey)
      setNote(said)
      return null
    } catch (e) {
      const why = ethereumNote(e)
      if (why) setNote(why)
      return null
    }
  }, [accountKey, api, qc])

  const prepare = useCallback(async () => {
    if (!accountKey) return null
    const other = lostSends.open(accountKey, 'activate')
    if (other) {
      setError(lostLine(other))
      return null
    }
    setError(null)
    setNote(null)
    setLostId(null)
    setFailed(null)
    lostSends.dropNever(accountKey, 'activate')
    setBusy('preparing')
    setParts(null)
    setFinished(false)
    try {
      const said = await beforeNext(api, qc, accountKey, 'activate')
      if (said) {
        setError(said)
        return null
      }
      const [base, eth] = await Promise.all([api.activatePrepare(accountKey), withEthereum ? prepareEthereum() : Promise.resolve(null)])
      const next: PreparedPart[] = [{ part: 'base', tx: base, signed: false }, ...(eth ? [{ part: 'ethereum' as const, tx: eth, signed: false }] : [])]
      setParts(next)
      return next
    } catch (e) {
      setError(errorText(e))
      return null
    } finally {
      setBusy(null)
    }
  }, [accountKey, api, prepareEthereum, qc, withEthereum])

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
    // Nobody knows yet what came of the last one.
    const other = lostSends.open(accountKey, cur.part === 'base' ? 'activate' : 'sibling')
    if (other) return setError(lostLine(other))
    setError(null)
    setLostId(null)
    setFailed(null)
    lostSends.dropNever(accountKey, cur.part === 'base' ? 'activate' : 'sibling')
    if (Date.parse(cur.tx.expiresAt) < Date.now()) {
      setBusy('preparing')
      try {
        const said = cur.part === 'base' ? await beforeNext(api, qc, accountKey, 'activate') : null
        if (said) return setError(said)
        const tx = cur.part === 'base' ? await api.activatePrepare(accountKey) : await prepareEthereum()
        if (!tx) {
          // The Ethereum part is no longer needed or not available: Base is already done, so the approval is done.
          setParts(parts.filter((p) => p !== cur))
          setFinished(true)
          refresh()
          return
        }
        setParts(parts.map((p) => (p === cur ? { ...p, tx } : p)))
        setError(oneApprovalCopy.expired)
      } catch (e) {
        setError(errorText(e))
      } finally {
        setBusy(null)
      }
      return
    }
    setBusy('signing')
    const onLost = () => {
      setLostId(cur.tx.prepareId)
      setBusy('checking')
    }
    try {
      if (cur.part === 'base') {
        const op = await approveOnce({
          api,
          qc,
          what: { id: cur.tx.prepareId, accountKey, kind: 'activate' },
          sign: (signal) => signOwnerTx(cur.tx, askedFor(cur.tx, storedCredential(accountKey)), signal),
          send: (sig) => api.activate(accountKey, sig),
          signal: prompt.next(),
          onLost,
        })
        // It was taken and did not go through: nothing starts, and both parts are approved again.
        if (op.state === 'failed') {
          setParts(null)
          setFailed(op)
          refresh()
          return
        }
        setResult(op)
      } else {
        if ((await approveSibling({ api, qc, accountKey, tx: cur.tx, signal: prompt.next(), onLost })) === 'failed') {
          setParts(expire(parts, cur))
          setError(oneApprovalCopy.ethereumFailed)
          refresh()
          return
        }
      }
      const next = parts.map((p) => (p === cur ? { ...p, signed: true } : p))
      setParts(next)
      if (!nextPart(next)) setFinished(true)
      refresh()
    } catch (e) {
      // Only the prompt may open the passkey dialog; the submits have their own error (never "nothing was signed").
      const problem = promptProblemOf(e)
      if (problem) {
        // Base already went through when the Ethereum prompt is the one that stopped: say what is true.
        const baseDone = cur.part === 'ethereum' && parts.some((p) => p.part === 'base' && p.signed)
        report(
          { problem, step: 'sign', retry: () => void approveRef.current?.(), ...(baseDone ? { lead: oneApprovalCopy.ethereumStopped } : {}) },
          () => latest.current.accountKey === accountKey && latest.current.parts === parts,
        )
        return
      }
      // It is spent: the next tap prepares it again. What is said of it is why it was refused, or what is kept.
      if (e instanceof SearchOver) setParts(parts.some((p) => p.signed) ? expire(parts, cur) : null)
      const no = e instanceof SearchOver ? e.refusal : e
      if (no) setError(errorText(no))
    } finally {
      setBusy(null)
    }
  }, [accountKey, api, parts, prepareEthereum, prompt, qc, refresh])

  const approveRef = useRef<typeof approve | null>(null)
  approveRef.current = approve

  /** Leaves the Ethereum part for later (the notice offers it again): Base is signed, so Mamoru runs. */
  const skipRest = useCallback(() => {
    setParts((ps) => ps?.filter((p) => p.signed) ?? null)
    setFinished(true)
  }, [])

  return { parts, busy, error: error ?? (failed ? opLine(failed) : lost && isOver(lost) ? lostLine(lost) : null), note, result, finished, prepare, approve, skipRest }
}

export type OneApproval = ReturnType<typeof useOneApproval>
