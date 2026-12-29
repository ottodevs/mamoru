import { useEffect, useState } from 'react'
import { loaded, loadAccountSecurityLib } from './signing-code.ts'

/** A load that takes longer than this offers the reload too; if it lands after all, the screen opens. */
export const SLOW_CODE_MS = 15_000

/**
 * otto/mamoru#632: the account-security code, which the Security panel's buttons run. While `on`, it is asked for (a screen that
 * opens before the idle preload landed asks itself); `ready` once it is here: the screen shows a loading line until then, so no
 * button is drawn off and wakes by itself. A load that failed, or takes too long, says so (`failed`).
 */
export function useSigningCode(on: boolean): { ready: boolean; failed: boolean } {
  const have = () => !!loaded().account
  const [ready, setReady] = useState(have)
  const [failed, setFailed] = useState(false)
  useEffect(() => {
    if (!on || have()) {
      if (have()) setReady(true)
      return
    }
    let live = true
    setFailed(false)
    const slow = setTimeout(() => setFailed(true), SLOW_CODE_MS)
    loadAccountSecurityLib()
      .then(
        () => live && setReady(true),
        () => live && setFailed(true),
      )
      .finally(() => clearTimeout(slow))
    return () => {
      live = false
      clearTimeout(slow)
    }
  }, [on])
  return { ready: ready || have(), failed }
}
