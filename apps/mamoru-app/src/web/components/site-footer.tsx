// otto/mamoru#473 (v23 / stats v4, footer agreed 2-nov): three plain links, centred, each to its own page; under them the
// seal with "Mamoru" as in the top logo. The recovery kit is not here: it is the band at the top of Portfolio.
import { Link } from '@tanstack/react-router'
import { feedbackCopy } from './feedback-dialog.tsx'
import { howCopy } from './how-it-works.tsx'

export const FOOTER_LINKS = [
  { to: '/how-it-works' as const, label: howCopy.trigger },
  { to: '/help' as const, label: feedbackCopy.help },
  { to: '/feedback' as const, label: feedbackCopy.feedback },
]

export function SiteFooter() {
  return (
    <footer className="foot">
      <nav className="foot-links" aria-label="Help">
        {FOOTER_LINKS.map((l) => (
          <Link key={l.to} to={l.to} className="foot-link">
            {l.label}
          </Link>
        ))}
      </nav>
      {/* otto/mamoru#198: the seal signs the page, the only red besides Stop. */}
      <div className="foot-sign">
        <span className="seal" aria-hidden="true">
          <img src="/seal-mamoru.png" width={36} height={36} alt="" />
          <span className="seal-word">Mamoru</span>
        </span>
      </div>
    </footer>
  )
}

export const kitBandCopy = {
  lead: 'Keep a copy of your account.',
  save: 'Save recovery kit',
  saving: 'Saving recovery kit',
}

/** Security panel round 2 (coordinator, 8 Dec): the band that replaced the recovery kit's on Home. */
export const securityBandCopy = {
  lead: 'Back up your passkey so losing this device does not lock you out.',
  open: 'Open Security',
}

/** Same band as the kit's, at the top of Portfolio until the owner ticks the passkey backup; it opens Settings > Security. */
export function SecurityBand({ onOpen }: { onOpen: () => void }) {
  return (
    <aside className="kit-band" aria-label="Passkey backup" data-testid="security-band">
      <span>{securityBandCopy.lead}</span>
      <button type="button" className="kit-band-save" onClick={onOpen}>
        {securityBandCopy.open}
      </button>
    </aside>
  )
}

/** Thin washed-green band at the very top of Portfolio until the kit is saved. No "Later": it goes when the kit is saved. */
export function KitBand({ onSave, busy, disabled, error, lead = kitBandCopy.lead }: { onSave: () => void; busy: boolean; disabled: boolean; error: string | null; /** otto/mamoru#490 (recovery_kit_copy): the band's sentence. */ lead?: string }) {
  return (
    <aside className="kit-band" aria-label="Recovery kit" data-testid="kit-band">
      <span>{lead}</span>
      <button type="button" className="kit-band-save" onClick={onSave} disabled={disabled || busy} aria-busy={busy || undefined}>
        {busy ? kitBandCopy.saving : kitBandCopy.save}
      </button>
      {error ? (
        <span className="kit-band-err" role="alert">
          {error}
        </span>
      ) : null}
    </aside>
  )
}
