import { describe, expect, test } from 'bun:test'
import { KitBand } from '../../src/web/components/site-footer.tsx'
import { kitCopyNew, kitCopyOf, kitCopyOld } from '../../src/web/lib/kit-copy.ts'
import { CreateAccount } from '../../src/web/routes/onboarding.tsx'
import { SignInCard } from '../../src/web/routes/signin.tsx'
import { render } from './render.ts'

// otto/mamoru#490: the recovery kit texts, behind the /ops flag recovery_kit_copy. Off = the old texts, on = what the kit is and is not.

const noop = () => {}
const signIn = (kitCopy = kitCopyOld) => render(<SignInCard busy={false} problem={{ kind: 'refused', message: 'x' }} remembered={false} onSignIn={noop} onRemembered={noop} onCreate={noop} kitCopy={kitCopy} />)

describe('recovery kit copy (otto/mamoru#490)', () => {
  test('off: the old sentences, nothing new on the screens', () => {
    expect(kitCopyOf(false)).toBe(kitCopyOld)
    expect(signIn().text).toContain('your passkey with your recovery kit can withdraw them without Mamoru')
    expect(render(<KitBand onSave={noop} busy={false} disabled={false} error={null} />).text).toContain('Keep a copy of your account.')
    expect(render(<CreateAccount phase="idle" error={null} summary={null} onStart={noop} onSignIn={noop} kit={{ saved: false, pending: false, onSave: noop }} />).html).not.toContain('kit-note')
  })

  test('on: sign-in says the kit alone cannot sign', () => {
    const { text } = signIn(kitCopyNew)
    expect(text).toContain('The recovery kit alone cannot sign.')
    expect(text).not.toContain('with your recovery kit can withdraw')
  })

  test('on: band and onboarding say what the kit is and is not', () => {
    expect(render(<KitBand lead={kitCopyNew.bandLead} onSave={noop} busy={false} disabled={false} error={null} />).text).toContain('cannot sign or restore access')
    const { text } = render(<CreateAccount phase="idle" error={null} summary={null} onStart={noop} onSignIn={noop} kit={{ saved: false, pending: false, onSave: noop }} kitNote={kitCopyNew.note} />)
    expect(text).toContain('account address, its chains and how to find the account again')
    expect(text).toContain('cannot sign or restore access')
  })

  test('no new text names a recovery it does not give', () => {
    for (const s of Object.values(kitCopyNew)) expect(s).not.toMatch(/recovers? your account|restores? your account/i)
  })
})
