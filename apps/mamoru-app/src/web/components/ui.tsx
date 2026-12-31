import { Link } from '@tanstack/react-router'
import { useEffect, useId, useMemo, useRef, useState, type ReactNode } from 'react'
import { encodeQr, qrPath } from '../lib/qr.ts'
import { explorerTx, useChain } from '../lib/chain.tsx'
import { useScrollLock } from '../lib/scroll-lock.ts'
import { useDialog, useIsoLayoutEffect, useOverKeyboard, useSheetPull, whatIsOver } from '../lib/sheet.ts'
import { useBrowserBack } from '../lib/use-back.ts'

/** The mark and name. `site`: the Portfolio sends it to the website instead of back to the app (otto/mamoru#380). */
export function Brand({ site }: { site?: string }) {
  const inner = (
    <>
      <img src="/mark-two-stones.png" width={36} height={36} alt="" />
      <span>Mamoru</span>
    </>
  )
  const link = site ? (
    <a href={site} className="brand" data-testid="brand-site">
      {inner}
    </a>
  ) : (
    <Link to="/" className="brand">
      {inner}
    </Link>
  )
  // otto/mamoru#631: the beta build's stamp on a phone, beside the mark and outside its link (styles.css `.beta-tag`).
  // otto/mamoru#631: the same build condition as the ribbon (routes/root.tsx), written inline in both: a bundle without it holds neither mark.
  if (import.meta.env.VITE_BETA !== '1') return link
  return (
    <span className="brand-wrap">
      {link}
      <BetaStamp />
    </span>
  )
}

/** otto/mamoru#631: the beta build's mark on a phone, one component with its CSS (`.beta-tag`, styles.css): to change it, change these two. */
export function BetaStamp() {
  return (
    <span className="beta-tag" data-testid="beta-tag" aria-hidden="true">
      Beta
    </span>
  )
}

export function Qr({ text, size = 176 }: { text: string; size?: number }) {
  const m = useMemo(() => encodeQr(text), [text])
  return (
    <div className="qr w-fit" data-testid="qr">
      <svg width={size} height={size} viewBox={`0 0 ${m.length} ${m.length}`} shapeRendering="crispEdges" role="img" aria-label="QR code of your address">
        <path d={qrPath(m)} fill="var(--color-ink)" />
      </svg>
    </div>
  )
}

export function Copy({ text, label = 'Copy' }: { text: string; label?: string }) {
  const [done, setDone] = useState(false)
  useEffect(() => {
    if (!done) return
    const t = setTimeout(() => setDone(false), 1600)
    return () => clearTimeout(t)
  }, [done])
  return (
    <button
      type="button"
      className="chipbtn"
      onClick={() => {
        navigator.clipboard?.writeText(text).then(
          () => setDone(true),
          () => undefined,
        )
      }}
    >
      {done ? 'Copied' : label}
    </button>
  )
}

/** Address in groups of four, so it can be read back and compared. */
export function AddressBlock({ address }: { address: string }) {
  const groups = address.slice(2).match(/.{1,4}/g) ?? []
  return (
    <p className="m-0 font-mono text-[1.02rem] leading-[1.6] tracking-[0.02em] break-all sm:text-[1.15rem]" data-testid="address">
      <span className="text-stone">0x</span>
      {groups.map((g, i) => (
        <span key={i} className={i % 2 ? 'text-stone' : undefined}>
          {g}
        </span>
      ))}
    </p>
  )
}

/** The tx on the explorer of the sleeve's chain (Basescan on Base, Monadscan on Monad; otto/mamoru#67). */
export function BasescanLink({ tx }: { tx: string }) {
  const chain = useChain()
  return (
    <a
      href={explorerTx(chain, tx)}
      target="_blank"
      rel="noreferrer"
      className="inline-flex h-6 w-6 shrink-0 items-center justify-center text-stone hover:text-emerald"
      aria-label={`View on ${chain.explorer.name}`}
      title={`View on ${chain.explorer.name}`}
    >
      <svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" aria-hidden="true">
        <path d="M9 2h5v5M14 2 7 9M12 10v4H2V4h4" />
      </svg>
    </a>
  )
}

/**
 * Native modal dialog driven by React state. Closes on Escape and on a backdrop click. It opens with the focus on its
 * title (otto/mamoru#176), not on its first control: the reader starts at the top, and Enter or Space confirms
 * nothing by accident; Tab reaches the close button and the actions from there.
 */
/** `plain` hides the visible title (it still names the dialog): the content brings its own eyebrow, as the signature cards do. */
export function Modal({ open, onClose, title, plain = false, sheet = false, children }: { open: boolean; onClose: () => void; title: string; plain?: boolean; /** otto/mamoru#616: an ink sheet: its own head (title, close) and its own scroll; the element with `data-title` takes the focus. */ sheet?: boolean; children: ReactNode }) {
  const ref = useRef<HTMLDialogElement>(null)
  const titleRef = useRef<HTMLHeadingElement>(null)
  const titleId = useId()
  // otto/mamoru#546: navigating away (browser Back) closes it, so no hold outlives a visible drawer.
  useScrollLock(open, onClose)
  useDialog(ref, open)
  useBrowserBack(() => (whatIsOver(ref.current) ?? onClose)(), open)
  useSheetPull(ref, open, onClose)
  useOverKeyboard(ref, open && !sheet)
  useEffect(() => {
    if (open) (titleRef.current ?? ref.current?.querySelector<HTMLElement>('[data-title]'))?.focus({ preventScroll: true })
  }, [open])
  // What it shows changed while it was open (the account was read after the tap; a form became what is signed): it is read from the top,
  // and the focus, if it was on something that went, is on the title.
  useIsoLayoutEffect(() => {
    if (open && ref.current) ref.current.scrollTop = 0
  }, [sheet, plain])
  useEffect(() => {
    if (open && document.activeElement === document.body) (titleRef.current ?? ref.current?.querySelector<HTMLElement>('[data-title]'))?.focus({ preventScroll: true })
  }, [sheet, plain])
  return (
    <dialog
      ref={ref}
      className={`xfer ${sheet ? 'ink-dialog' : plain ? 'xfer-card' : ''}`}
      {...(sheet ? { 'aria-label': title } : { 'aria-labelledby': titleId })}
      // React hands a dialog's close to the ones around it too: only this one's own (a passkey prompt that was closed leaves the panel under it).
      // Not one that is open again by the time the browser says that it closed.
      onClose={(e) => {
        if (e.target === ref.current && !ref.current.open) onClose()
      }}
      // Escape: closed by the app, so that it leaves like with any other way out.
      onCancel={(e) => {
        if (e.target !== ref.current) return
        e.preventDefault()
        // What is over it listens for Escape itself.
        if (!whatIsOver(ref.current)) onClose()
      }}
      onClick={(e) => {
        if (e.target === ref.current) onClose()
      }}
    >
      {open && sheet ? (
        children
      ) : open ? (
        <div className={`relative ${plain ? 'px-[1.6rem] pt-7 pb-[1.6rem]' : 'px-[1.35rem] pt-5 pb-[1.4rem]'}`}>
          <header className={`flex items-start justify-between gap-4 ${plain ? 'absolute top-3 right-3 z-10' : 'mb-4'}`}>
            <h2 id={titleId} ref={titleRef} tabIndex={-1} className={`title heavy xfer-title ${plain ? 'sr-only' : ''}`}>
              {title}
            </h2>
            <button type="button" className="xfer-close" onClick={onClose} aria-label="Close">
              <svg width="14" height="14" viewBox="0 0 14 14" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" aria-hidden="true">
                <path d="M3 3l8 8M11 3l-8 8" />
              </svg>
            </button>
          </header>
          {children}
        </div>
      ) : null}
    </dialog>
  )
}

export function Waiting({ children }: { children: ReactNode }) {
  return (
    <p className="m-0 flex items-center gap-2.5 text-[0.95rem]" role="status">
      <span className="pulse" aria-hidden="true" />
      {children}
    </p>
  )
}

/** LOG OUT's mark, in the top bar and in Settings. */
export const LogOutIcon = () => (
  <svg viewBox="0 0 16 16" width="16" height="16" fill="none" stroke="currentColor" strokeWidth="1.5" aria-hidden="true">
    <path d="M6 2.5H3v11h3M10.5 5 13.5 8l-3 3M13.5 8H6" />
  </svg>
)

/**
 * otto/mamoru#587: the passkey mark of the first screen, in the app's icon drawing (16 box, 1.4 stroke, round ends, like the
 * approval points and the Settings marks), in its emerald circle. It replaces the older key drawn with a longer stroke.
 */
export function PasskeyMark() {
  return (
    <span className="mb-5 grid size-[3.4rem] place-items-center rounded-full bg-[color-mix(in_srgb,var(--color-emerald)_16%,transparent)] text-emerald" aria-hidden="true">
      <svg width="26" height="26" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round">
        <circle cx="8" cy="5.5" r="2.5" />
        <path d="M2.5 13.5c0-2.5 2.4-4 5.5-4s5.5 1.5 5.5 4" />
      </svg>
    </span>
  )
}
