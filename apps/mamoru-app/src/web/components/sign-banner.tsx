// otto/mamoru#470 (Rowan, 30 Nov; mockups v20 «firma»): anything that needs the owner's passkey is set apart, above
// everything: a sand band under the nav with a lock, NEEDS YOUR SIGNATURE, the sentence of the case, one line under it
// and one black SIGN button. It goes away when the case is signed; only one that a person may leave as it is has a Close
// (otto/mamoru#692). One at a time; with more than one
// waiting, "1 of 2", the most urgent first (the page decides the order). No green or red here: on this screen they mean
// gain and loss.
import type { ReactNode } from 'react'
import { Key } from './key.tsx'
import '../sign-banner.css'

export const signBannerCopy = {
  kicker: 'Needs your signature',
  sign: 'Sign',
  /** The line under the sentence when the signature changes a permission and moves no money (Rowan, v20). */
  nothingMoves: 'One tap with your passkey. Nothing moves.',
  /** Under Start's sentence: Start puts money to work, so it does not say "nothing moves". */
  oneTap: 'One tap with your passkey.',
  of: (i: number, n: number) => `${i} of ${n}`,
  close: 'Close',
}

export type BannerPos = { i: number; n: number }

export function SignBanner({ sentence, sub, onSign, busy = null, disabled = false, pos, testid, btnTestid, btnPart, approval, children, kicker = signBannerCopy.kicker, label = signBannerCopy.sign, icon, opens = false, onClose }: { /** otto/mamoru#634: its button only opens a screen, so the whole band is that button. */ opens?: boolean; /** Another drawing in place of the lock, for a notice that asks for no signature (otto/mamoru#617). */ icon?: ReactNode; /** otto/mamoru#520: the example account's banner names itself and its action. */ kicker?: string; label?: string; sentence: ReactNode; btnTestid?: string; btnPart?: string; /** Which flow it is (`one`: Start as the one approval). */ approval?: string; sub?: ReactNode; onSign?: () => void; /** It can be left as it is (otto/mamoru#692). */ onClose?: () => void; /** The button's label while it works ("Preparing", "Waiting for passkey"). */ busy?: string | null; disabled?: boolean; pos?: BannerPos | null; testid?: string; /** What the case shows once prepared: the scope line, the parts, an error. */ children?: ReactNode }) {
  return (
    <section className="sign-band" data-testid={testid ?? 'sign-banner'} data-approval={approval} role="region" aria-label={kicker} data-opens={opens || undefined}>
      <div className="sign-face">
        <span className="sign-lock" aria-hidden="true">
          <svg width="22" height="22" viewBox="0 0 22 22" fill="none" stroke="currentColor" strokeWidth="1.6">
            {icon ?? (
              <>
                <rect x="5" y="10" width="12" height="9" rx="1.5" />
                <path d="M8 10V7a3 3 0 0 1 6 0v3" />
              </>
            )}
          </svg>
        </span>
        <div className="sign-text">
          <p className="sign-kicker">
            <span>{kicker}</span>
            {pos && pos.n > 1 ? (
              <span className="sign-of" data-testid="sign-of">
                {signBannerCopy.of(pos.i, pos.n)}
              </span>
            ) : null}
          </p>
          <p className="sign-sentence">{sentence}</p>
          {sub ? <p className="sign-sub">{sub}</p> : null}
          {children ? <div className="sign-more">{children}</div> : null}
        </div>
        {onSign ? (
          <Key className="sign-btn" hit={opens} onClick={onSign} disabled={disabled || busy !== null} run={busy !== null} data-testid={btnTestid ?? 'sign-button'} data-part={btnPart}>
            {busy ?? label}
          </Key>
        ) : null}
        {onClose ? (
          <button type="button" className="chipbtn sign-close" onClick={onClose}>
            {signBannerCopy.close}
          </button>
        ) : null}
      </div>
    </section>
  )
}
