// otto/mamoru#593: a wallet on a phone (or any browser without an injected wallet) over WalletConnect. Loaded only when the
// owner taps "Add a wallet" with no injected wallet found: its code (and the Reown picker it opens) never reaches the main
// bundle. The picker lists the wallets installed on the phone (deep links) and shows a QR code on a computer.
import { EthereumProvider } from '@walletconnect/ethereum-provider'
import type { EIP1193Provider } from 'viem'

const BASE = 8453

type Wc = Awaited<ReturnType<typeof EthereumProvider.init>>
let shared: { projectId: string; provider: Promise<Wc> } | null = null

/**
 * The Security panel is a modal <dialog> (top layer, the rest of the page inert): the picker element is placed inside the
 * open dialog, or it would sit behind it and take no taps. The picker looks for an existing `w3m-modal` before making its own.
 */
function hostPicker(): HTMLDialogElement | null {
  const dialog = document.querySelector<HTMLDialogElement>('dialog[open]')
  const host = dialog ?? document.body
  const el = document.querySelector('w3m-modal') ?? document.createElement('w3m-modal')
  if (el.parentElement !== host) host.appendChild(el)
  return dialog
}

/** Esc closes the picker (it listens for it itself) and not the dialog around it: the dialog's cancel is held while it is open. */
const holdCancel = (e: Event) => e.preventDefault()

function providerFor(projectId: string): Promise<Wc> {
  if (shared?.projectId === projectId) return shared.provider
  const provider = EthereumProvider.init({
    projectId,
    optionalChains: [BASE],
    showQrModal: true,
    metadata: {
      name: 'Mamoru',
      description: 'Your Mamoru account',
      url: location.origin,
      icons: [`${location.origin}/icon-192.png`],
    },
  })
  shared = { projectId, provider }
  // A failed start is not kept: the next tap tries again.
  provider.catch(() => {
    if (shared?.provider === provider) shared = null
  })
  return provider
}

/** Opens the wallet picker and resolves once a wallet is connected; rejects when the owner closes the picker. */
export async function connectWalletConnect(projectId: string): Promise<EIP1193Provider> {
  hostPicker()
  const p = await providerFor(projectId)
  // Each add starts from the picker: a session left from an earlier add (another wallet perhaps) is ended first.
  if (p.session) {
    try {
      await p.disconnect()
    } catch {
      // Checked below.
    }
    // Still connected (the relay did not answer): never go on with the old wallet, and never wait on a picker that cannot
    // report its close. The next tap starts a fresh provider.
    if (p.session) {
      shared = null
      throw new Error('Could not reset the wallet connection. Try again.')
    }
  }
  const dialog = hostPicker()
  dialog?.addEventListener('cancel', holdCancel)
  try {
    await p.connect()
  } finally {
    // Esc reaches the picker (its keydown handler closes it, which ends connect()) before the browser sends the dialog its
    // cancel: the hold is dropped a task later, after that cancel.
    setTimeout(() => dialog?.removeEventListener('cancel', holdCancel), 0)
  }
  return p as unknown as EIP1193Provider
}

/** The picker closed without a wallet: the provider's own wording for it. */
export const isPickerClosed = (e: unknown) => /connection request reset/i.test((e as { message?: string })?.message ?? '')
