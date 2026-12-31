import { useEffect, useState } from 'react'
import { inTime, loaded, loadAccountSecurityLib, loadSignersLib } from './signing-code.ts'

/**
 * otto/mamoru#632: the account-security code and the signers' one (a removal can go on there), which the Security panel's buttons run. While `on`, it is asked for (a screen that
 * opens before the idle preload landed asks itself); `ready` once it is here: the screen shows a loading line until then, so no
 * button is drawn off and wakes by itself. A load that failed, or takes too long, says so (`failed`); if it lands after all, the
 * screen opens.
 */
export function useSigningCode(on: boolean): { ready: boolean; failed: boolean } {
  const have = () => !!loaded().account && !!loaded().signers
  const [ready, setReady] = useState(have)
  const [failed, setFailed] = useState(false)
  useEffect(() => {
    if (!on || have()) {
      if (have()) setReady(true)
      return
    }
    let live = true
    const load = Promise.all([loadAccountSecurityLib(), loadSignersLib()])
    load.then(
      () => live && setReady(true),
      () => undefined,
    )
    inTime(load).catch(() => live && setFailed(true))
    return () => {
      live = false
      // Closed: the next opening starts from the loading line, not from this one's failure.
      setFailed(false)
    }
  }, [on])
  return { ready: ready || have(), failed }
}
