// Security panel round 2: how a passkey is backed up on each platform, with the owner's own platform first (from the
// browser's user agent; a guess only orders the list, it never hides a line).
import { useId, useState } from 'react'

export type Platform = 'apple' | 'google' | 'windows' | 'manager'

export const backupHelpCopy: { title: string; lines: Record<Platform, { name: string; text: string }> } = {
  title: 'How passkeys are backed up',
  lines: {
    apple: { name: 'Apple', text: 'On iPhone, iPad and Mac, passkeys saved in iCloud Keychain sync to your other Apple devices. Check that Passwords and Keychain is on in iCloud settings.' },
    google: { name: 'Google and Android', text: 'Passkeys saved in Google Password Manager sync to every device signed in to the same Google account. Check that sync is on.' },
    windows: { name: 'Windows', text: 'A passkey saved with Windows Hello stays on this computer and is not backed up. Add a second passkey on your phone or in a password manager.' },
    manager: { name: 'Password managers', text: '1Password, Bitwarden and similar keep the passkey in your vault and sync it to your other devices.' },
  },
}

/** The platform the user agent names, or null when it names none of them (Linux, unknown). */
export function platformOf(ua: string): Platform | null {
  if (/iPhone|iPad|iPod|Macintosh|Mac OS X/i.test(ua)) return 'apple'
  if (/Android|CrOS/i.test(ua)) return 'google'
  if (/Windows/i.test(ua)) return 'windows'
  return null
}

/** Every platform, the detected one first; with none detected, password managers lead. */
export function platformOrder(first: Platform | null): Platform[] {
  const all: Platform[] = ['apple', 'google', 'windows', 'manager']
  const lead = first ?? 'manager'
  return [lead, ...all.filter((p) => p !== lead)]
}

export function PasskeyBackupHelp({ label, ua }: { label: string; ua?: string }) {
  const [open, setOpen] = useState(false)
  const id = useId()
  const order = platformOrder(platformOf(ua ?? (typeof navigator !== 'undefined' ? navigator.userAgent : '')))
  return (
    <>
      <button type="button" className="sec-help" aria-expanded={open} aria-controls={id} onClick={() => setOpen((o) => !o)} data-testid="security-backup-help">
        <span aria-hidden="true">?</span> {label}
      </button>
      {open ? (
        <div id={id} className="sec-help-body" data-testid="security-backup-help-body" data-first={order[0]}>
          <p className="sec-help-title">{backupHelpCopy.title}</p>
          <ul>
            {order.map((p) => (
              <li key={p} data-platform={p}>
                <strong>{backupHelpCopy.lines[p].name}.</strong> {backupHelpCopy.lines[p].text}
              </li>
            ))}
          </ul>
        </div>
      ) : null}
    </>
  )
}
