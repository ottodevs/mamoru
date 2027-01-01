import { useEffect, useState } from 'react'
import { useConfig } from '../api/queries.ts'
import type { EIP1193Provider } from 'viem'

// EIP-6963 discovery of injected wallets, with window.ethereum as the fallback. No viem at runtime here.
export type InjectedWallet = {
  id: string
  name: string
  icon: string
  provider: EIP1193Provider
}

type Announce = CustomEvent<{
  info: { uuid: string; name: string; icon: string; rdns: string }
  provider: EIP1193Provider
}>

export function useInjectedWallets(): InjectedWallet[] {
  const [wallets, setWallets] = useState<InjectedWallet[]>([])
  useEffect(() => {
    if (typeof window === 'undefined') return
    const found = new Map<string, InjectedWallet>()
    const onAnnounce = (e: Event) => {
      const d = (e as Announce).detail
      if (!d?.info || !d.provider) return
      found.set(d.info.rdns || d.info.uuid, {
        id: d.info.rdns || d.info.uuid,
        name: d.info.name,
        icon: d.info.icon,
        provider: d.provider,
      })
      setWallets([...found.values()])
    }
    window.addEventListener('eip6963:announceProvider', onAnnounce)
    window.dispatchEvent(new Event('eip6963:requestProvider'))
    const t = setTimeout(() => {
      const eth = (window as unknown as { ethereum?: EIP1193Provider }).ethereum
      if (found.size === 0 && eth) setWallets([{ id: 'injected', name: 'Browser wallet', icon: '', provider: eth }])
    }, 400)
    return () => {
      clearTimeout(t)
      window.removeEventListener('eip6963:announceProvider', onAnnounce)
    }
  }, [])
  return wallets
}

/**
 * otto/mamoru#593: what "Add a wallet" offers. Injected wallets (an extension, a wallet's own browser) as before; with none
 * (a phone's Safari or Chrome), WalletConnect when the app has a project id; with neither, nothing (the button stays off).
 */
export type WalletChoice = { kind: 'injected'; wallet: InjectedWallet } | { kind: 'walletconnect'; projectId: string }

const PROJECT_ID = /^[0-9a-f]{32}$/i

/** The project id from /api/config, else the build's VITE_WALLETCONNECT_PROJECT_ID; anything not 32 hex characters is none. */
export function walletConnectId(fromConfig: string | undefined, fromBuild: string | undefined): string | undefined {
  for (const v of [fromConfig, fromBuild]) {
    const id = v?.trim()
    if (id && PROJECT_ID.test(id)) return id
  }
  return undefined
}

export function walletChoices(injected: InjectedWallet[], projectId: string | undefined): WalletChoice[] {
  if (injected.length > 0) return injected.map((wallet) => ({ kind: 'injected', wallet }))
  return projectId ? [{ kind: 'walletconnect', projectId }] : []
}

/** The project id this app has: /api/config, else the build's. */
export function useWalletConnectId(): string | undefined {
  return walletConnectId(useConfig().data?.walletConnectProjectId, import.meta.env.VITE_WALLETCONNECT_PROJECT_ID)
}

/**
 * The WalletConnect code. In a build it is its own bundle (vite.config.ts walletConnectBundle), outside the app's chunks, and
 * its entry keeps one name across releases (its chunks are hashed): the build's commit keeps an older cached copy out. The dev
 * server serves the module itself.
 */
type WalletConnectLib = typeof import('./wallet-connect.ts')
const WALLET_CONNECT_URL = `/wc/wallet-connect.js?v=${import.meta.env.VITE_APP_COMMIT ?? ''}`
const loadWalletConnect = (): Promise<WalletConnectLib> => (import.meta.env.DEV ? import('./wallet-connect.ts') : import(/* @vite-ignore */ WALLET_CONNECT_URL))

export const NO_WALLET_CONNECTED = 'No wallet connected.'

/** Opens the WalletConnect picker (its code loads now) and resolves with the connected wallet; the picker closed: NO_WALLET_CONNECTED. */
export async function connectWithWalletConnect(projectId: string): Promise<EIP1193Provider> {
  // A dialog that closes while the code loads: no picker comes up on the page behind it (otto/mamoru#634 holds that from there on).
  const asked = document.querySelector<HTMLDialogElement>('dialog[open]')
  const wc = await loadWalletConnect()
  if (asked && !asked.open) throw new Error(NO_WALLET_CONNECTED)
  try {
    return await wc.connectWalletConnect(projectId)
  } catch (e) {
    throw wc.isPickerClosed(e) ? new Error(NO_WALLET_CONNECTED) : e
  }
}
