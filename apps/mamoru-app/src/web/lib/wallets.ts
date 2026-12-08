import { useEffect, useState } from 'react'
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
