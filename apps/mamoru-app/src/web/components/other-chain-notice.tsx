import type { BridgeOutRoute, BridgeOutToSign, BridgeOutView, EthConvert, EthConvertToSign, EthereumSiblingView, OtherChainFunds, OtherChainsView } from '@mamoru/domain'
import { useQueryClient } from '@tanstack/react-query'
import { useState, type ReactNode } from 'react'
import { useApi } from '../api/client.ts'
import { queryKeys, useBridgeOut, useEthereumSibling, useOtherChains } from '../api/queries.ts'
import { EthereumApprovalAction, ethereumCopy } from './one-approval.tsx'
import { BASE_SLEEVE, useChain } from '../lib/chain.tsx'
import { useBegin, type Begin } from '../lib/begin.ts'
import { approveOnce, beforeNext, lostCopy, lostSends, SearchOver, useLostMove, usePrompt, type LostSend, type MoveKind } from '../lib/lost-answer.ts'
import { errorText } from '../lib/owner-flow.ts'
import { askedFor, signOwnerTx, storedCredential } from '../lib/passkey-sign.ts'
import { usd } from '../lib/money.ts'
import { LASTS_MS } from '../lib/notices.ts'
import { localTime } from '../lib/time.ts'
import { signatureCopy } from '../lib/signature.ts'

type Found = Extract<OtherChainFunds, { status: 'observed' }>

/** Chains other than the account's own where the address holds something. Not observed is not zero: it shows nothing. */
export function fundsElsewhere(view: OtherChainsView | undefined): Found[] {
  if (!view) return []
  return view.chains.filter((c): c is Found => c.status === 'observed' && c.chainId !== view.accountChainId && (BigInt(c.usdc) > 0n || BigInt(c.eth) > 0n))
}

/** Base units as an exact decimal: every digit that is there, nothing rounded away. */
export function exact(raw: string, decimals: number): string {
  const padded = raw.padStart(decimals + 1, '0')
  const fraction = padded.slice(padded.length - decimals).replace(/0+$/, '')
  return `${BigInt(padded.slice(0, padded.length - decimals)).toLocaleString('en-US')}${fraction ? `.${fraction}` : ''}`
}

// The usual formats cut at cents and at 6 decimals, which would paint a small amount as zero. Whole cents read as money; anything finer is shown in full.
function amount(c: Found): string {
  const usdc = BigInt(c.usdc)
  const parts = [...(usdc > 0n ? [`${usdc % 10_000n === 0n ? usd(c.usdc) : exact(c.usdc, 6)} USDC`] : []), ...(BigInt(c.eth) > 0n ? [`${exact(c.eth, 18)} ETH`] : [])]
  return parts.join(' and ')
}

/** USDC on Ethereum from 1 USDC up can be moved to Base (#133). Below that, and ETH, stay where they are. */
export const BRIDGE_CHAIN_ID = 1
export const BRIDGE_MIN_USDC = 1_000_000n
export const movable = (c: Found) => c.chainId === BRIDGE_CHAIN_ID && BigInt(c.usdc) >= BRIDGE_MIN_USDC
/** #211: ETH on Ethereum from 0.002 up, with no USDC to move first, can be swapped to USDC there and then moved. */
export const CONVERT_MIN_WEI = 2_000_000_000_000_000n
export const convertible = (c: Found) => c.chainId === BRIDGE_CHAIN_ID && BigInt(c.eth) >= CONVERT_MIN_WEI && !movable(c)
/** Once it is set up there, Mamoru brings no less than these (the operator's SIBLING_MIN_BRIDGE_USDC and SIBLING_MIN_SWAP_WEI): a smaller rest stays. */
const brings = (c: Found) => movable(c) || convertible(c)

/**
 * otto/mamoru#692: with this much USDC there, one approval starts an account that has less than it takes on Base (the operator's MIN_SIBLING_DEPLOY_USDC).
 * ETH there counts for the operator too, by a price that this app does not have: with that alone, Start waits for the rest on Base.
 */
export const START_ETHEREUM_USDC = 20_000_000n
export const startsFromEthereum = (view: OtherChainsView | undefined): boolean => fundsElsewhere(view).some((c) => c.chainId === BRIDGE_CHAIN_ID && BigInt(c.usdc) >= START_ETHEREUM_USDC)

export const otherChainCopy = {
  title: (c: Found) => `${amount(c)} at your address on ${c.name}, not on Base`,
  body: (c: Found, canMove = false) =>
    canMove && convertible(c)
      ? `This is not part of your Mamoru balance and Mamoru has not moved it: when last checked it was at your address on ${c.name}. Mamoru works with USDC on Base. Two passkey approvals take it there: first the ETH becomes USDC in this same account on ${c.name}, then that USDC moves to Base. Mamoru pays the ${c.name} gas. Do not send more on ${c.name}.`
      : canMove && movable(c)
      ? `This is not part of your Mamoru balance and Mamoru has not moved it: when last checked it was at your address on ${c.name}. You can move the USDC to this same account on Base with one passkey approval, which shows what the move costs, ${c.name} gas included.${BigInt(c.eth) > 0n ? ` The ETH stays on ${c.name}.` : ''} Do not send more on ${c.name}.`
      : `Mamoru works on Base. This is not part of your Mamoru balance and Mamoru has not moved it: when last checked it was at your address on ${c.name}. It has to reach Base before Mamoru can use it, and Mamoru cannot move it from ${c.name} yet. Do not send more on ${c.name}.`,
  move: 'Move to Base',
  convert: 'Convert to USDC',
  convertState: {
    sending: 'Converting on Ethereum…',
    done: 'Converted. The USDC is at your address on Ethereum: move it to Base below.',
    failed: 'The conversion did not go through. The ETH is still at your address on Ethereum.',
    unconfirmed: 'Sent on Ethereum; Mamoru is checking the result. Do not send it again.',
  } satisfies Record<EthConvert['state'], string>,
  preparing: 'Preparing',
  signing: 'Waiting for passkey',
  approve: 'Approve with passkey',
  state: {
    sending: 'Sending from Ethereum…',
    deposited: 'On its way to Base. It usually takes seconds.',
    filled: 'Arrived on Base. It is part of your balance now.',
    failed: 'The move did not go through. The USDC is still at your address on Ethereum.',
    unconfirmed: 'Sent from Ethereum; Mamoru is checking where it is. Do not send it again.',
    expired: 'The bridge did not deliver it in time. It goes back to your address on Ethereum; this can take a few hours.',
    refunded: 'Returned to your address on Ethereum. You can move it again.',
  } satisfies Record<BridgeOutRoute['state'], string>,
  /** CCTP (#180): burned on Ethereum, Circle attests after Ethereum finality, then Mamoru receives it on Base. */
  cctp: {
    deposited: 'On its way to Base through Circle. Circle confirms transfers from Ethereum in about 15 to 20 minutes, then it arrives in this account.',
    minting: 'Circle confirmed it. Arriving in this account on Base…',
  },
}

type Takeover = { body: (c: Found) => string; action: ReactNode; /** Set up, or on its way: what is less than it brings is not part of this. */ underway?: true }

/** What is there, what can be done about it, and when that was read. */
function Place({ c, action, canMove, ethereum, plain = false }: { c: Found; action: ((c: Found) => ReactNode) | undefined; canMove: boolean; ethereum: Takeover | undefined; /** In its sheet it is no warning. */ plain?: boolean }) {
  const own = ethereum && c.chainId === BRIDGE_CHAIN_ID && !(ethereum.underway && !brings(c)) ? ethereum : null
  return (
    <span className="max-w-[40rem]">
      <span className={plain ? 'title' : 'title text-alert-ink'}>{otherChainCopy.title(c)}</span>
      <span className="sub">{own ? own.body(c) : otherChainCopy.body(c, canMove)}</span>
      <span className="mt-1 block font-mono text-[0.72rem] text-stone">
        {c.name} block {c.block} · Checked {localTime(c.observedAt)}
      </span>
      {own ? own.action : action && canMove && (movable(c) || convertible(c)) ? action(c) : null}
    </span>
  )
}

/** Money sent on the wrong network: where it is and that it is not in the balance. Renders nothing when there is none. */
export function OtherChainNotice({ view, action, canMove = false, ethereum }: { view: OtherChainsView | undefined; action?: (c: Found) => ReactNode; canMove?: boolean; /** #311: Mamoru takes over what is on Ethereum (one approval): its own body and action replace convert and move. */ ethereum?: Takeover | undefined }) {
  const found = fundsElsewhere(view)
  if (found.length === 0) return null
  return (
    <>
      {found.map((c) => (
        <section key={c.chainId} className="card" data-testid="other-chain" data-chain-id={c.chainId} role="status">
          <Place c={c} action={action} canMove={canMove} ethereum={ethereum} />
        </section>
      ))}
    </>
  )
}

const UNDERWAY: BridgeOutRoute['state'][] = ['sending', 'deposited', 'unconfirmed', 'expired']
export const moveUnderway = (route: Pick<BridgeOutRoute, 'state'>): boolean => UNDERWAY.includes(route.state)

/** The last move's state, as the owner reads it. */
export function BridgeStatus({ route }: { route: BridgeOutRoute }) {
  return (
    <span className="mt-2 block text-[0.88rem]" data-testid="bridge-status" data-state={route.state} role="status">
      {route.bridge === 'cctp' && route.state === 'deposited' ? (route.mintTx ? otherChainCopy.cctp.minting : otherChainCopy.cctp.deposited) : otherChainCopy.state[route.state]}
    </span>
  )
}

/**
 * Move to Base (#133): the operator prepares one Safe transaction on Ethereum (approve + Across deposit to this same
 * account on Base), the passkey signs it, the operator sends it (relayer path: it pays the gas; userOp path, #180: the
 * account pays its gas in USDC and the summary says how much). Two taps, so the passkey prompt runs
 * inside a user gesture.
 */
export function BridgeOutAction({ accountKey, begin }: { accountKey: string; begin?: Begin | undefined }) {
  const api = useApi()
  const qc = useQueryClient()
  const status = useBridgeOut(accountKey)
  const key = queryKeys.bridgeOut(accountKey)
  const [prepared, setPrepared] = useState<BridgeOutToSign | null>(null)
  const [busy, setBusy] = useState<null | 'preparing' | 'signing'>(null)
  const [error, setError] = useState<string | null>(null)
  const lost = useLostMove(accountKey, 'bridge', busy !== null)
  const prompt = usePrompt()
  const route = status.isError ? null : (status.data?.route ?? null)
  const underway = route !== null && UNDERWAY.includes(route.state)
  useBegin(begin, 'bridge', prepare)

  async function prepare() {
    lost.clear()
    setError(null)
    setBusy('preparing')
    try {
      const said = await beforeNext(api, qc, accountKey, 'bridge')
      if (said) setError(lostSends.checking(accountKey, 'bridge') ? null : said)
      else setPrepared(await api.bridgeOutPrepare(accountKey))
    } catch (e) {
      setError(errorText(e))
    } finally {
      setBusy(null)
    }
  }

  async function approve() {
    if (!prepared) return
    if (Date.parse(prepared.expiresAt) < Date.now()) {
      setPrepared(null)
      setError('That approval expired. Tap again to refresh it.')
      return
    }
    setError(null)
    setBusy('signing')
    try {
      const state = await approveOnce({
        api,
        qc,
        what: { id: prepared.prepareId, accountKey, kind: 'bridge' },
        sign: (signal) => signOwnerTx(prepared, askedFor(prepared, storedCredential(accountKey)), signal),
        send: async (sig) => qc.setQueryData<BridgeOutView>(key, await api.bridgeOut(accountKey, sig))?.route?.state,
        signal: prompt.next(),
      })
      setPrepared(null)
      if (state === 'failed' && qc.getQueryData<BridgeOutView>(key)?.route?.state !== state) setError(lostCopy.failed.bridge)
    } catch (e) {
      // It is spent; what is said of it is why it was refused, or what is kept.
      if (e instanceof SearchOver) setPrepared(null)
      const no = e instanceof SearchOver ? e.refusal : e
      if (no) setError(errorText(no))
    } finally {
      setBusy(null)
      await Promise.all([qc.invalidateQueries({ queryKey: key }), qc.invalidateQueries({ queryKey: queryKeys.otherChains(accountKey) })])
    }
  }

  return (
    <span className="mt-3 grid gap-2" data-testid="bridge-out">
      {route ? <BridgeStatus route={route} /> : null}
      {prepared ? (
        <span className="grid gap-2" data-testid="bridge-review">
          <span className="text-[0.95rem]" data-testid="sign-scope">
            {signatureCopy.move}
          </span>
          <ul className="m-0 grid gap-1 pl-5 text-[0.9rem]">
            {prepared.summary.map((l) => (
              <li key={l}>{l}</li>
            ))}
          </ul>
          <span className="flex justify-end">
            <button type="button" className="cta" onClick={() => void approve()} disabled={busy !== null || lost.checking}>
              {lost.checking ? lostCopy.busy : busy === 'signing' ? otherChainCopy.signing : otherChainCopy.approve}
            </button>
          </span>
        </span>
      ) : underway ? null : (
        <span className="flex justify-end">
          <button type="button" className="cta" onClick={() => void prepare()} disabled={busy !== null || lost.checking}>
            {lost.checking ? lostCopy.busy : busy === 'preparing' ? otherChainCopy.preparing : otherChainCopy.move}
          </button>
        </span>
      )}
      {(error ?? lost.said) ? <span className="err block">{error ?? lost.said}</span> : null}
    </span>
  )
}

/**
 * Convert to USDC (#211): the operator prepares one Safe transaction on Ethereum (a Uniswap swap of all the ETH to
 * USDC, to this same account, with a minimum it must pay or revert), the passkey signs it, the relayer sends it and
 * pays the gas. The USDC then shows in the notice with Move to Base. Two taps, so the passkey prompt runs inside a
 * user gesture.
 */
export function EthConvertAction({ accountKey, begin }: { accountKey: string; begin?: Begin | undefined }) {
  const api = useApi()
  const qc = useQueryClient()
  const status = useBridgeOut(accountKey)
  const key = queryKeys.bridgeOut(accountKey)
  const [prepared, setPrepared] = useState<EthConvertToSign | null>(null)
  const [busy, setBusy] = useState<null | 'preparing' | 'signing'>(null)
  const [error, setError] = useState<string | null>(null)
  const lost = useLostMove(accountKey, 'convert', busy !== null)
  const prompt = usePrompt()
  const convert = status.isError ? null : (status.data?.convert ?? null)
  const underway = convert !== null && (convert.state === 'sending' || convert.state === 'unconfirmed')
  useBegin(begin, 'convert', prepare)

  async function prepare() {
    lost.clear()
    setError(null)
    setBusy('preparing')
    try {
      const said = await beforeNext(api, qc, accountKey, 'convert')
      if (said) setError(lostSends.checking(accountKey, 'convert') ? null : said)
      else setPrepared(await api.ethConvertPrepare(accountKey))
    } catch (e) {
      setError(errorText(e))
    } finally {
      setBusy(null)
    }
  }

  async function approve() {
    if (!prepared) return
    if (Date.parse(prepared.expiresAt) < Date.now()) {
      setPrepared(null)
      setError('That approval expired. Tap again to refresh it.')
      return
    }
    setError(null)
    setBusy('signing')
    try {
      const state = await approveOnce({
        api,
        qc,
        what: { id: prepared.prepareId, accountKey, kind: 'convert' },
        sign: (signal) => signOwnerTx(prepared, askedFor(prepared, storedCredential(accountKey)), signal),
        send: async (sig) => qc.setQueryData<BridgeOutView>(key, await api.ethConvert(accountKey, sig))?.convert?.state,
        signal: prompt.next(),
      })
      setPrepared(null)
      if (state === 'failed' && qc.getQueryData<BridgeOutView>(key)?.convert?.state !== state) setError(lostCopy.failed.convert)
    } catch (e) {
      // It is spent; what is said of it is why it was refused, or what is kept.
      if (e instanceof SearchOver) setPrepared(null)
      const no = e instanceof SearchOver ? e.refusal : e
      if (no) setError(errorText(no))
    } finally {
      setBusy(null)
      await Promise.all([qc.invalidateQueries({ queryKey: key }), qc.invalidateQueries({ queryKey: queryKeys.otherChains(accountKey) })])
    }
  }

  return (
    <span className="mt-3 grid gap-2" data-testid="eth-convert">
      {convert && convert.state !== 'done' ? (
        <span className={convert.state === 'failed' ? 'err block' : 'sub block'} data-testid="eth-convert-state">
          {otherChainCopy.convertState[convert.state]}
        </span>
      ) : null}
      {prepared ? (
        <span className="grid gap-2" data-testid="convert-review">
          <span className="text-[0.95rem]" data-testid="sign-scope">
            {signatureCopy.convert}
          </span>
          <ul className="m-0 grid gap-1 pl-5 text-[0.9rem]">
            {prepared.summary.map((l) => (
              <li key={l}>{l}</li>
            ))}
          </ul>
          <span className="flex justify-end">
            <button type="button" className="cta" onClick={() => void approve()} disabled={busy !== null || lost.checking}>
              {lost.checking ? lostCopy.busy : busy === 'signing' ? otherChainCopy.signing : otherChainCopy.approve}
            </button>
          </span>
        </span>
      ) : underway ? null : (
        <span className="flex justify-end">
          <button type="button" className="cta" onClick={() => void prepare()} disabled={busy !== null || lost.checking}>
            {lost.checking ? lostCopy.busy : busy === 'preparing' ? otherChainCopy.preparing : otherChainCopy.convert}
          </button>
        </span>
      )}
      {(error ?? lost.said) ? <span className="err block">{error ?? lost.said}</span> : null}
    </span>
  )
}

/**
 * #311: what the Ethereum notice says and offers once Mamoru can take over the funds there (EthereumSiblingView). Offered:
 * one approval (or Start, when it is still to be approved, which covers it). Set up or on its way: its state, no button.
 * Neither: undefined, and the notice keeps convert and move.
 */
export function ethereumTakeover(view: EthereumSiblingView | undefined, startPending: boolean, accountKey: string, begin?: Begin): Takeover | undefined {
  if (!view) return undefined
  if (view.offered) {
    return startPending
      ? { body: (c) => ethereumCopy.withStart(c.name), action: null }
      : {
          body: (c) => ethereumCopy.offered(c.name),
          action: (
            <>
              {view.state === 'failed' ? <span className="err mt-2 block">{ethereumCopy.state.failed}</span> : null}
              <EthereumApprovalAction accountKey={accountKey} begin={begin} />
            </>
          ),
        }
  }
  if (view.state === 'sending' || view.state === 'unconfirmed' || view.state === 'done') {
    return {
      underway: true,
      body: (c) => ethereumCopy.underway(c.name),
      action: (
        <span className="mt-2 block text-[0.88rem]" data-testid="ethereum-state" data-state={view.state} role="status">
          {ethereumCopy.state[view.state]}
        </span>
      ),
    }
  }
  return undefined
}

/** The notice for the signed-in account. A check that failed shows nothing: an amount seen earlier is not claimed to be there now. */
export function WrongNetwork({ accountKey: sleeveKey, startPending = false }: { accountKey: string | undefined; /** #311: Start is still to be approved, and it covers Ethereum too. */ startPending?: boolean }) {
  // otto/mamoru#67: the notice and its move are about reaching Base; a Monad sleeve reads nothing here.
  const accountKey = useChain().chainId === BASE_SLEEVE.chainId ? sleeveKey : undefined
  const other = useOtherChains(accountKey)
  const status = useBridgeOut(accountKey)
  const sibling = useEthereumSibling(accountKey)
  // Review of #243 (GPT-6 P1): the last answer stands after a failed poll (react-query keeps it), so a setup on its way is
  // never traded back for convert and move because one read failed.
  const ethereum = accountKey ? ethereumTakeover(sibling.data, startPending, accountKey) : undefined
  // Off on /ops, or the operator has no Ethereum RPC (the route answers 404): the notice stays as it was, no button.
  const canMove = !status.isError && status.data?.enabled === true
  const route = status.isError ? null : (status.data?.route ?? null)
  const recent = route !== null && (UNDERWAY.includes(route.state) || (route.state === 'filled' && Date.now() - Date.parse(route.at) < 86_400_000))
  return (
    <>
      <OtherChainNotice view={other.isError ? undefined : other.data} canMove={canMove} ethereum={ethereum} action={accountKey ? (c) => (movable(c) ? <BridgeOutAction accountKey={accountKey} /> : <EthConvertAction accountKey={accountKey} />) : undefined} />
      {/* Once the USDC has left Ethereum the notice above is gone; the move's state stays in view until it lands. */}
      {route && recent && fundsElsewhere(other.data).every((c) => !movable(c)) ? (
        <section className="card" data-testid="bridge-route" role="status">
          <span className="max-w-[40rem]">
            <span className="title">Moving {usd(route.amountUsdc)} USDC from Ethereum to Base</span>
            <BridgeStatus route={route} />
          </span>
        </section>
      ) : null}
    </>
  )
}

/** In a line: cents, and ETH to its sixth decimal, and never more than there is. Less than that is shown in full, as it is not nothing. Its sheet has every digit. */
function short(c: Found): string {
  const cut = (raw: string, unit: bigint) => (BigInt(raw) < unit ? raw : (BigInt(raw) - (BigInt(raw) % unit)).toString())
  return amount({ ...c, usdc: cut(c.usdc, 10_000n), eth: cut(c.eth, 1_000_000_000_000n) })
}

export const elsewhereCopy = {
  at: (c: Found) => `${short(c)} at your address on ${c.name}, not on Base.`,
  stay: 'Do not send more there.',
  /** Beside the total. */
  total: (cs: readonly Found[]) => `${cs.map((c) => `${short(c)} on ${c.name}`).join(' and ')} ${cs.length > 1 || short(cs[0]!).includes(' and ') ? 'are' : 'is'} not in this total.`,
  coming: (what: string) => `${what} on its way from Ethereum.`,
  back: (what: string) => `${what} going back to Ethereum.`,
  converting: 'Converting your ETH to USDC.',
  /** In Positions, after the name of the network. */
  row: (c: Found) => `${short(c)}, not in your total`,
  sheet: (name: string) => `On ${name}`,
  ethereum: 'Ethereum',
  /** Its sheet, when what it was opened for is not there any more. */
  reading: 'Checking your address on Ethereum.',
}

/** otto/mamoru#692: what a notice asks about money on another network. `act`: what Mamoru can do with it, which its button begins. */
export type Ask = { c: Found; text: string; act: MoveKind | null }
export const askLabel: Record<MoveKind, string> = { bridge: otherChainCopy.move, convert: otherChainCopy.convert, sibling: ethereumCopy.approve }
export type Elsewhere = {
  /** Said beside the total: it is there, and not in it. */
  there: Found[]
  /** One at a time, the first that was not closed. */
  asks: Ask[]
  /** What goes from Ethereum, in one line. Meanwhile nothing is asked of what is there. */
  going: string | null
  /** That line says something else once it takes long. */
  checking: boolean
}

/** A move that came to nothing is said in the place of where the money is, for a week, as any other that failed. */
const FAILED_MS = 7 * 86_400_000

/**
 * otto/mamoru#692: what there is to say of the money on other networks. Where it is stays true read late: what left Ethereum after it was seen there is
 * not there any more, and what the total counts already, as it is on its way, is not said to be missing from it. `lost`: what left this browser and
 * whose answer is looked for.
 */
export function elsewhereNow(
  o: { view: OtherChainsView | undefined; move: BridgeOutView | undefined; canMove: boolean; sibling: EthereumSiblingView | undefined; startPending: boolean; lost: readonly Pick<LostSend, 'kind' | 'at'>[] },
  now: number = Date.now(),
): Elsewhere {
  const [route, convert, sibling] = [o.move?.route ?? null, o.move?.convert ?? null, o.sibling]
  const since = (at: string, c: Found) => Date.parse(at) > Date.parse(c.observedAt)
  const there = fundsElsewhere(o.view).flatMap((c) => {
    if (c.chainId !== BRIDGE_CHAIN_ID) return [c]
    const usdc = route && (['sending', 'deposited', 'unconfirmed'].includes(route.state) || (route.state === 'filled' && since(route.at, c))) ? '0' : c.usdc
    const eth = convert?.state === 'done' && since(convert.at, c) ? '0' : c.eth
    return BigInt(usdc) + BigInt(eth) > 0n ? [{ ...c, usdc, eth }] : []
  })
  const onEthereum = there.find((c) => c.chainId === BRIDGE_CHAIN_ID)
  const check = (kind: MoveKind, at: number): string => (now - at < LASTS_MS ? lostCopy.move : lostCopy.still)(kind)
  const lost = o.lost.find((l): l is { kind: MoveKind; at: number } => l.kind === 'bridge' || l.kind === 'convert' || l.kind === 'sibling')
  const checked: [MoveKind, number] | null = lost ? [lost.kind, lost.at] : route?.state === 'unconfirmed' ? ['bridge', Date.parse(route.at)] : convert?.state === 'unconfirmed' ? ['convert', Date.parse(convert.at)] : sibling?.state === 'unconfirmed' ? ['sibling', now] : null
  const going = checked
    ? check(...checked)
    : route?.state === 'sending' || route?.state === 'deposited'
      ? elsewhereCopy.coming(`${usd(route.amountUsdc)} USDC`)
      : route?.state === 'expired'
        ? elsewhereCopy.back(`${usd(route.amountUsdc)} USDC`)
        : convert?.state === 'sending'
          ? elsewhereCopy.converting
          : onEthereum && brings(onEthereum) && (sibling?.state === 'sending' || sibling?.state === 'done')
            ? elsewhereCopy.coming(short(onEthereum))
            : null
  const lately = (at: string) => now - Date.parse(at) < FAILED_MS
  const ask = (c: Found): Ask => {
    const act: MoveKind | null = c.chainId !== BRIDGE_CHAIN_ID ? null : sibling?.offered ? 'sibling' : !o.canMove ? null : movable(c) ? 'bridge' : convertible(c) ? 'convert' : null
    const failed =
      act === 'bridge' && route && (route.state === 'failed' || route.state === 'refunded') && lately(route.at)
        ? otherChainCopy.state[route.state]
        : act === 'convert' && convert?.state === 'failed' && lately(convert.at)
          ? otherChainCopy.convertState.failed
          : act === 'sibling' && sibling?.state === 'failed'
            ? ethereumCopy.state.failed
            : null
    return { c, act, text: failed ?? (act ? elsewhereCopy.at(c) : `${elsewhereCopy.at(c)} ${elsewhereCopy.stay}`) }
  }
  // While Start is still to be approved it covers Ethereum too, and is what is asked.
  const asks = there.filter((c) => c.chainId !== BRIDGE_CHAIN_ID || (going === null && !(sibling?.offered && o.startPending))).map(ask)
  return { there, asks, going, checking: checked !== null }
}

/** Where there is nothing to ask about any more, as it was seen there or it is on its way. What could not be read says nothing of it. */
export const goneFrom = (view: OtherChainsView | undefined, away: Pick<Elsewhere, 'there' | 'going'>): number[] =>
  (view?.chains ?? []).filter((c) => (c.status === 'observed' && !away.there.some((x) => x.chainId === c.chainId)) || (c.chainId === BRIDGE_CHAIN_ID && away.going !== null)).map((c) => c.chainId)

/** Opens what there is to know of it, and to do. */
export function ElsewhereRow({ name, text, onOpen }: { name: string; text: string; onOpen: () => void }) {
  return (
    <div className="wc-note" data-testid="elsewhere-row">
      <span className="wc-note-k">{name}</span>
      <button type="button" className="else-open" aria-haspopup="dialog" onClick={onOpen}>
        <span>{text}</span>
        <svg width="12" height="12" viewBox="0 0 12 12" fill="none" stroke="currentColor" strokeWidth="1.5" aria-hidden="true">
          <path d="M4.5 2.5 8 6l-3.5 3.5" />
        </svg>
      </button>
    </div>
  )
}

/**
 * otto/mamoru#692: where the money on another network is, when that was read, and what can be done with it: what its notice had. A read that fails
 * while it is open takes nothing away, as an approval may be under way in it: what it says is what was seen, and when.
 */
export function ElsewhereSheet({ accountKey, chainId, startPending, act, begin }: { accountKey: string; chainId: number; startPending: boolean; /** Not for somebody who only looks. */ act: boolean; begin: Begin }) {
  const other = useOtherChains(accountKey)
  const status = useBridgeOut(accountKey)
  const sibling = useEthereumSibling(accountKey)
  const c = fundsElsewhere(other.data).find((x) => x.chainId === chainId)
  const ethereum = ethereumTakeover(sibling.data, startPending, accountKey, begin)
  const route = chainId === BRIDGE_CHAIN_ID ? (status.data?.route ?? null) : null
  return (
    <div className="grid gap-5" data-testid="elsewhere-sheet">
      {c ? (
        <Place
          c={c}
          plain
          canMove={status.data?.enabled === true}
          ethereum={ethereum && !act && !ethereum.underway ? { ...ethereum, action: null } : ethereum}
          action={act ? (c) => (movable(c) ? <BridgeOutAction accountKey={accountKey} begin={begin} /> : <EthConvertAction accountKey={accountKey} begin={begin} />) : undefined}
        />
      ) : null}
      {/* A move says how it goes in the step that sent it, and here once the USDC has left. */}
      {route && !(c && movable(c)) && (!c || UNDERWAY.includes(route.state)) ? (
        <span className="max-w-[40rem]" data-testid="bridge-route">
          <span className="title">Moving {usd(route.amountUsdc)} USDC from Ethereum to Base</span>
          <BridgeStatus route={route} />
        </span>
      ) : c ? null : (
        <p className="m-0" role="status">
          {elsewhereCopy.reading}
        </p>
      )}
    </div>
  )
}
