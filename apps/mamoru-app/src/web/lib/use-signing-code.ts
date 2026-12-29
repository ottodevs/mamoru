import { useEffect, useState } from 'react'
import { loaded, loadAccountSecurityLib, loadGuardianLib } from './signing-code.ts'

/**
 * otto/mamoru#632: the account-security and guardian code a screen's buttons run. While `on`, it is asked for (a screen that
 * opens before the idle preload landed asks itself); `ready` once both are here: the screen shows a loading line until then,
 * so no button is drawn off and wakes by itself. A failed load says so (`failed`).
 */
export function useSigningCode(on: boolean): { ready: boolean; failed: boolean } {
  const have = () => !!loaded().account && !!loaded().guardian
  const [ready, setReady] = useState(have)
  const [failed, setFailed] = useState(false)
  useEffect(() => {
    if (!on || have()) {
      if (have()) setReady(true)
      return
    }
    let live = true
    setFailed(false)
    Promise.all([loadAccountSecurityLib(), loadGuardianLib()]).then(
      () => live && setReady(true),
      () => live && setFailed(true),
    )
    return () => {
      live = false
    }
  }, [on])
  return { ready: ready || have(), failed }
}
