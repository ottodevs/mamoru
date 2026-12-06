// otto/mamoru#490 (behind the /ops flag recovery_kit_copy): the recovery kit holds public data only, so no text may read as
// if it recovered anything. `old` is what the app said before; `next` is the same places with what the kit is (the account
// address, its chains, how to find the account again) and what it is not (it cannot sign, and it cannot restore access
// without the passkey, a wallet or the recovery file). Every pair is listed in the pull request for review.
import { useConfig, useSession } from '../api/queries.ts'

export type KitCopy = {
  /** Kit band on Home. */
  bandLead: string
  /** Under the kit link on onboarding and on Add money; empty = nothing shown. */
  note: string
  /** Sign-in card. */
  signInRefusedFunds: string
  signInRefusedLink: string
  signInHelpTitle: string
  signInKitLink: string
  /** How Mamoru works, step 4. */
  howLeave: string
  /** Security panel. */
  secNoKit: string
  secKitMissing: string
  secKitDone: string
}

export const kitCopyOld: KitCopy = {
  bandLead: 'Keep a copy of your account.',
  note: '',
  signInRefusedFunds: 'Your funds are not affected. They are in your account on Base, and your passkey with your recovery kit can withdraw them without Mamoru.',
  signInRefusedLink: 'How to withdraw with the recovery kit',
  signInHelpTitle: 'No passkey on this device?',
  signInKitLink: 'How the recovery kit works',
  howLeave: 'Withdraw or stop with your passkey at any time. Stop closes every position and swaps what they held back to USDC, which stays in your account. The recovery kit lets you reach your account without Mamoru.',
  secNoKit: 'Two ways to sign and a recovery file. Save the recovery kit too.',
  secKitMissing: 'Lets you reach your account without Mamoru.',
  secKitDone: 'Saved.',
}

export const kitCopyNew: KitCopy = {
  bandLead: 'Save your account details. The kit cannot sign or restore access.',
  note: 'The recovery kit holds your account address, its chains and how to find the account again. It cannot sign or restore access.',
  signInRefusedFunds: 'Your funds are not affected. They are in your account on Base. To withdraw without Mamoru you need your passkey, a wallet or the recovery file. The recovery kit alone cannot sign.',
  signInRefusedLink: 'How to withdraw without Mamoru',
  signInHelpTitle: 'No passkey on this device? The recovery kit cannot open your account.',
  signInKitLink: 'What the recovery kit is, and what it is not',
  howLeave: 'Withdraw or stop with your passkey at any time. Stop closes every position and swaps what they held back to USDC, which stays in your account. The recovery kit holds your account address and chains, so you can find the account without Mamoru. It cannot sign: you also need your passkey, a wallet or the recovery file.',
  secNoKit: 'Two ways to sign and a recovery file. Save the recovery kit too, to find the account again.',
  secKitMissing: 'Your account address, its chains and how to find it again. It cannot sign or restore access.',
  secKitDone: 'Saved. It cannot sign or restore access.',
}

export const kitCopyOf = (on: boolean): KitCopy => (on ? kitCopyNew : kitCopyOld)

/** The flag as the config (environment scope: before an account) or the session (account scope) says it. */
export function useKitCopy(): KitCopy {
  const config = useConfig().data
  const session = useSession().data
  return kitCopyOf(config?.recoveryKitCopy === true || session?.recoveryKitCopy === true)
}

/** For components under a provider that must not start a session read: the session cache only. */
export function useKitCopyCached(): KitCopy {
  const config = useConfig().data
  const session = useSession(false).data
  return kitCopyOf(config?.recoveryKitCopy === true || session?.recoveryKitCopy === true)
}
