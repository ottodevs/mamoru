import type { FundingView, OtherChainsView, WhatsNew } from '@mamoru/domain'
import { useState } from 'react'
import { ActionPlan, PlanSteps } from '../components/action-plan.tsx'
import { detailHead, EntryDetail, MoveDetail, OpDetail, Sheet } from '../components/activity-detail.tsx'
import { ApprovalBody, ApprovalDialog } from '../components/approval-dialog.tsx'
import { AssetPicker } from '../components/asset-picker.tsx'
import { InfoTip } from '../components/info-tip.tsx'
import { ConnectWallet } from '../components/connect-wallet.tsx'
import { DepositFirst, EmptyPointer } from '../components/deposit-first.tsx'
import { ExampleNotice } from '../components/example-account.tsx'
import { FeedbackForm } from '../components/feedback-dialog.tsx'
import { HowItWorks } from '../components/how-it-works.tsx'
import { LeaveMonadFlow } from '../components/leave-monad.tsx'
import { StuckNote } from '../components/money-map.tsx'
import { MonadConsentDialog, SplitTable, splitRows } from '../components/monad-consent.tsx'
import { BottomBar, EngineLine, MainTabs, TabHead, TabSkeleton } from '../components/tabs.tsx'
import { LogOut, TopNav } from '../components/nav.tsx'
import { OneApprovalStart } from '../components/one-approval.tsx'
import { ElsewhereRow, OtherChainNotice } from '../components/other-chain-notice.tsx'
import { PositionSheet } from '../components/position-sheet.tsx'
import { PriceDivergenceNotice } from '../components/price-divergence-notice.tsx'
import { ReportCard } from '../components/report-dialog.tsx'
import { ChainBadge, SafeRef } from '../components/safe-ref.tsx'
import { SignBanner } from '../components/sign-banner.tsx'
import { KitBand, SiteFooter } from '../components/site-footer.tsx'
import { TopRow } from '../components/top-row.tsx'
import { TransferRow, TransferSteps } from '../components/transfer-row.tsx'
import { WithdrawReview } from '../components/withdraw-review.tsx'
import { fixtureDivergence, fixtureFunding, vsIdleFixture } from '../fixtures/client.ts'
import { FIXTURE_ACCOUNT_KEY, FIXTURE_ADDRESS } from '../fixtures/empty-account.ts'
import { dashboardV23, strategyOps, v23Ops, v23PlanOps, V23_POOLS, V23_SAVINGS_USD, withStuckTransfer } from '../fixtures/money.ts'
import { fixtureStats } from '../fixtures/stats.ts'
import { rowanFlight } from '../fixtures/transfer.ts'
import { wholeMoney } from '../lib/money.ts'
import { historyEntries, type Move } from '../lib/moves.ts'
import { activePlan } from '../lib/plan.ts'
import { History, IdleNote, Working } from '../routes/home.tsx'
import { StatsBody } from '../routes/stats.tsx'
import { Key } from '../components/key.tsx'
import { Section, Spec, States } from './kitchen-kit.tsx'
import { StrategiesBench } from './strategies-dev.tsx'

// otto/mamoru#544: the component sections of the kitchen sink. Real components, fixture props (the same fixtures the e2e
// tests and `VITE_FIXTURES=1` use). No copy of any markup or style lives here.

const NOW = Date.now()
const noop = () => undefined

const APPROVAL_LINES = [
  'Renew Mamoru\'s approval on your Safe 0x967f0e9f4d7aF2F65fCfbdE7b3CcDEe4F320D2dF and move it to on-chain limits',
  'Mamoru can now trade only near the market price, and only the positions it opened',
  'The approval it replaces is revoked in the same transaction',
  'Nothing is moved: your positions stay as they are',
  'Whatever it collects, mints or swaps is paid to your Safe, never to anyone else',
]

function Buttons() {
  const [busy, setBusy] = useState(false)
  return (
    <Section id="buttons" title="Buttons and links" note="Every button family the app ships, side by side. Each family has its own size, case, radius and hover. Hover and press them: the pointer is the state.">
      <Spec name=".act" file="styles.css · 34 uses (28 in dev benches)" note="Square, 12px mono caps. No hover rule.">
        <States
          rows={[
            ['default', <button key="a" type="button" className="act">Start</button>],
            ['quiet', <button key="b" type="button" className="act quiet">Cancel</button>],
            ['disabled', <button key="c" type="button" className="act" disabled>Start</button>],
          ]}
        />
      </Spec>
      <Spec name=".tr-btn" file="top-row.css · ink-sweep hover" note="44px, 4px bottom border, ink (light) or emerald (dark) rises from below on hover, icon nudges, presses 2px.">
        <States
          rows={[
            ['light', <button key="a" type="button" className="tr-btn">Withdraw</button>],
            ['dark', <button key="b" type="button" className="tr-btn dark">Add capital</button>],
            ['disabled', <button key="c" type="button" className="tr-btn dark" disabled>Add capital</button>],
          ]}
        />
      </Spec>
      <Spec name=".ob-btn" file="styles.css · sign-in, onboarding" note="Square, serif 0.95rem. Hover: ink to emerald.">
        <States
          rows={[
            ['solid', <button key="a" type="button" className="ob-btn solid">Create account</button>],
            ['ghost', <button key="b" type="button" className="ob-btn ghost">Sign in</button>],
            ['disabled', <button key="c" type="button" className="ob-btn solid" disabled>Create account</button>],
          ]}
        />
      </Spec>
      <Spec name=".cta" file="styles.css · approval dialogs" note="12px mono caps, ink. No hover rule.">
        <States
          rows={[
            ['default', <button key="a" type="button" className="cta">Review</button>],
            ['disabled', <button key="b" type="button" className="cta" disabled>Preparing</button>],
          ]}
        />
      </Spec>
      <Spec name=".k" file="key.css · Key (otto/mamoru#634)" note="The ink key: 52px over a 4px edge, down in 90 ms, back in 420 ms with 8% of its own weight. At work it stays down.">
        <States
          rows={[
            ['default', <Key key="a">Sign</Key>],
            ['at work', <Key key="b" run disabled>Preparing</Key>],
            ['disabled', <Key key="c" disabled>Sign</Key>],
          ]}
        />
      </Spec>
      <Spec name=".rep-go" file="report.css · report card" note="13px mono caps 0.2em, hover to emerald, aria-busy state.">
        <States
          rows={[
            ['default', <button key="a" type="button" className="rep-go">Download</button>],
            ['busy', <button key="b" type="button" className="rep-go" aria-busy="true">Preparing</button>],
            ['disabled', <button key="c" type="button" className="rep-go" disabled>Download</button>],
          ]}
        />
      </Spec>
      <Spec name=".chipbtn" file="styles.css · Copy, example exit, small actions" note="11px mono caps, no radius, no hover rule.">
        <States
          rows={[
            ['default', <button key="a" type="button" className="chipbtn">Copy</button>],
            ['disabled', <button key="b" type="button" className="chipbtn" disabled>Copy</button>],
          ]}
        />
      </Spec>
      <Spec name=".btn .btn-primary .btn-ghost" file="styles.css · no use in the app" note="Pill buttons used by the landing's mockup pages. Defined here, rendered nowhere in the app.">
        <States
          rows={[
            ['primary', <button key="a" type="button" className="btn btn-primary">Continue</button>],
            ['ghost', <button key="b" type="button" className="btn btn-ghost">Back</button>],
            ['disabled', <button key="c" type="button" className="btn btn-primary" disabled>Continue</button>],
          ]}
        />
      </Spec>
      <Spec name="Text buttons" file=".kit-band-save, .approve-later, .wc-link, .hist-lk" note="Underlined text actions; each with its own colour and underline offset.">
        <States
          rows={[
            ['kit-band-save', <button key="a" type="button" className="kit-band-save">Save recovery kit</button>],
            ['approve-later', <button key="b" type="button" className="approve-later">Later</button>],
          ]}
        />
      </Spec>
      <Spec name="Icon buttons" file=".xfer-close, .infotip-btn, .tr-x, .tr-eye">
        <States
          rows={[
            ['xfer-close', <button key="a" type="button" className="xfer-close" aria-label="Close">×</button>],
            ['infotip-btn', <InfoTip key="b" label="About">The (i) of every note: components/info-tip.tsx.</InfoTip>],
          ]}
        />
      </Spec>
      <Spec name="Busy states in use" file="state wording differs per family" note="Preparing / Waiting for passkey / aria-busy: every family words and styles it on its own.">
        <div className="grid gap-2">
          <button type="button" className="act w-fit" onClick={() => { setBusy(true); setTimeout(() => setBusy(false), 1500) }} disabled={busy}>
            {busy ? 'Working' : 'Click me'}
          </button>
        </div>
      </Spec>
    </Section>
  )
}

function Inputs() {
  const [asset, setAsset] = useState<'USDC' | 'EURC' | 'ETH' | 'JPYC'>('USDC')
  const [accepted, setAccepted] = useState(false)
  return (
    <Section id="inputs" title="Inputs" note="Fields, selects, the token picker and the price-divergence check.">
      <Spec name=".field" file="styles.css">
        <div className="grid gap-3">
          <input className="field" placeholder="0.00" inputMode="decimal" aria-label="Amount" />
          <input className="field mono" placeholder="0x… or name.eth" aria-label="Address" />
          <input className="field" defaultValue="With a value" aria-label="Filled" />
          <input className="field" disabled defaultValue="Disabled" aria-label="Disabled" />
          <textarea className="field" rows={3} placeholder="Textarea (feedback)" aria-label="Textarea" />
        </div>
      </Spec>
      <Spec name="Date, checkbox, select (unstyled)" file="report-dialog.tsx, feedback-dialog.tsx, lab.tsx" note="Browser defaults: no class.">
        <div className="grid gap-3">
          <input type="date" aria-label="From" />
          <label className="flex items-center gap-2">
            <input type="checkbox" /> A checkbox
          </label>
          <select aria-label="Select">
            <option>Option one</option>
            <option>Option two</option>
          </select>
        </div>
      </Spec>
      <Spec name="AssetPicker" file="components/asset-picker.tsx">
        <AssetPicker
          value={asset}
          onChange={setAsset}
          options={[
            { asset: 'USDC', available: true },
            { asset: 'EURC', available: true },
            { asset: 'ETH', available: true },
            { asset: 'JPYC', available: false, reason: 'Not available' },
          ]}
        />
      </Spec>
      <Spec name="PriceDivergenceNotice" file="components/price-divergence-notice.tsx">
        <PriceDivergenceNotice warning={fixtureDivergence(1_000_000n)} accepted={accepted} onAcceptedChange={setAccepted} locale="en" />
      </Spec>
    </Section>
  )
}

function Pills() {
  return (
    <Section id="pills" title="Pills, chips, tags, badges" note="Small labelled things. Several families make the same object.">
      <Spec name="ChainBadge" file="components/safe-ref.tsx">
        <div className="flex gap-2">
          <ChainBadge chainId={8453} />
          <ChainBadge chainId={143} />
          <ChainBadge chainId={1} />
        </div>
      </Spec>
      <Spec name=".hist-tag (Stable, Pools, Savings, Networks)" file="styles.css">
        <div className="flex flex-wrap gap-2">
          {['stable', 'pools', 'savings', 'networks'].map((k) => (
            <span key={k} className={`hist-tag hist-tag-${k}`}>
              {k}
            </span>
          ))}
        </div>
      </Spec>
      <Spec name=".chip" file="styles.css · lab only (10.5px)">
        <span className="chip">Dry run</span>
      </Spec>
      <Spec name="SafeRef" file="components/safe-ref.tsx">
        <SafeRef chainId={8453} safe={FIXTURE_ADDRESS} />
      </Spec>
      <Spec name=".tr-pill (up, down, n/a)" file="top-row.css · inside TopRow" note="Rendered by TopRow below: the 46px serif delta pill with a 44px chevron.">
        <p className="m-0 text-[0.85rem] text-muted">See TopRow under Rows.</p>
      </Spec>
    </Section>
  )
}

function Dialogs() {
  const [sheet, setSheet] = useState(false)
  const [pos, setPos] = useState(false)
  const [apr, setApr] = useState(false)
  const [monad, setMonad] = useState(false)
  const { f } = wholeMoney(dashboardV23(NOW))
  const p = f.positions.find((x) => x.vault) ?? f.positions[0]!
  const info = { p, bucket: 'Stable', desc: 'USDC vault', chain: { chainId: 8453 } as never, chainName: 'Base', known: true, address: null, sharePct: 48, earn: { pool: 'x', earnedUsd: 4.12, aprPct: 5.6 }, savingsUsd: 6.38 }
  const move = (historyEntries(v23PlanOps('done', NOW))[0] as { type: 'move'; move: Move } | undefined)?.move
  const [change, setChange] = useState<'running' | 'done' | 'left' | null>(null)
  const changed = change ? historyEntries(strategyOps(change, NOW)).find((e) => e.type === 'strategy') : undefined
  const ops = v23Ops(NOW)
  return (
    <Section id="dialogs" title="Dialogs, drawers, sheets" note="Native <dialog> modals and side sheets. Opened by the buttons; each also shows its content inline where it is a card.">
      <Spec name="Sheet (drawer)" file="components/activity-detail.tsx">
        <div className="flex gap-2">
          <button type="button" className="act" onClick={() => setSheet(true)}>Open sheet</button>
        </div>
        <Sheet open={sheet} onClose={() => setSheet(false)} kicker="Move" title="Moved WETH / USDC">
          {move ? <MoveDetail move={move} /> : <p>No move in the fixture.</p>}
        </Sheet>
      </Spec>
      <Spec name="StrategyDetail (inside Sheet)" file="components/activity-detail.tsx" note="A change of strategy: while it runs, done, and left before the end.">
        <div className="flex gap-2">
          {(['running', 'done', 'left'] as const).map((s) => (
            <button key={s} type="button" className="act" data-testid={`change-${s}`} onClick={() => setChange(s)}>{s}</button>
          ))}
        </div>
        <Sheet open={!!changed} onClose={() => setChange(null)} {...(changed ? detailHead(changed) : { kicker: '', title: '' })}>
          {changed ? <EntryDetail entry={changed} /> : null}
        </Sheet>
      </Spec>
      <Spec name="OpDetail (inside Sheet)" file="components/activity-detail.tsx" note="An op's detail, inline.">
        {ops[0] ? <OpDetail op={ops[0]} /> : null}
      </Spec>
      <Spec name="PositionSheet" file="components/position-sheet.tsx">
        <button type="button" className="act w-fit" onClick={() => setPos(true)}>Open position sheet</button>
        <PositionSheet info={pos ? info : null} onClose={() => setPos(false)} />
      </Spec>
      <Spec name="ApprovalDialog + ApprovalBody" file="components/approval-dialog.tsx" note="Not prepared, then prepared with the signed lines.">
        <button type="button" className="act w-fit" onClick={() => setApr(true)}>Open approval</button>
        <ApprovalDialog title="Renew approval" open={apr} onClose={() => setApr(false)}>
          <ApprovalBody lead="Mamoru's approval on your account ends soon." summary={APPROVAL_LINES} busy={null} error={null} onPrepare={noop} onApprove={noop} onLater={() => setApr(false)} />
        </ApprovalDialog>
      </Spec>
      <Spec name="ApprovalBody (inline)" file="components/approval-dialog.tsx" wide>
        <div className="grid grid-cols-[repeat(auto-fill,minmax(20rem,1fr))] gap-6">
          <ApprovalBody lead="Review what Mamoru may do." summary={null} busy={null} error={null} onPrepare={noop} onApprove={noop} onLater={noop} />
          <ApprovalBody lead="Prepared." summary={APPROVAL_LINES} busy={null} error={null} onPrepare={noop} onApprove={noop} onLater={noop} />
          <ApprovalBody lead="Signing." summary={APPROVAL_LINES} busy="signing" error="The passkey was cancelled." onPrepare={noop} onApprove={noop} onLater={noop} />
        </div>
      </Spec>
      <Spec name="MonadConsentDialog" file="components/monad-consent.tsx">
        <button type="button" className="act w-fit" onClick={() => setMonad(true)}>Open consent</button>
        <MonadConsentDialog open={monad} rows={splitRows('conservador-live-v5', 'conservador-live-v6')} flow={{ busy: null, error: null, summary: null, prepare: noop, approve: noop }} onClose={() => setMonad(false)} />
      </Spec>
      <Spec name="WithdrawReview" file="components/withdraw-review.tsx" wide>
        <div className="grid grid-cols-[repeat(auto-fill,minmax(22rem,1fr))] gap-6">
          <WithdrawReview amount="25.00" asset="USDC" address={FIXTURE_ADDRESS} chain="Base" scope="Your passkey signs this withdrawal." busy={null} error={null} cancelLabel="Back" confirmLabel="Withdraw" onApprove={noop} onCancel={noop} />
          <WithdrawReview amount="25.00" asset="USDC" address={FIXTURE_ADDRESS} chain="Base" scope="Your passkey signs this withdrawal." busy="signing" error="Could not reach the operator." cancelLabel="Back" confirmLabel="Withdraw" confirmDisabled onApprove={noop} onCancel={noop} />
        </div>
      </Spec>
      <Spec name="FeedbackForm" file="components/feedback-dialog.tsx" wide>
        <div className="grid grid-cols-[repeat(auto-fill,minmax(22rem,1fr))] gap-6">
          <FeedbackForm path="bug" accountKey={FIXTURE_ACCOUNT_KEY} busy={false} error={null} onBack={noop} onSend={noop} />
          <FeedbackForm path="idea" accountKey={FIXTURE_ACCOUNT_KEY} busy error="Could not send." onBack={noop} onSend={noop} />
        </div>
      </Spec>
      <Spec name="ReportCard" file="components/report-dialog.tsx" wide>
        <div className="grid grid-cols-[repeat(auto-fill,minmax(22rem,1fr))] gap-6">
          {/* The card is an absolutely placed popover beside the Total value; here it is only put in flow. */}
          <div className="[&_.tr-card]:static! [&_.tr-card]:w-auto! [&_.tr-card]:translate-y-0! [&_.tr-card]:left-auto!">
            <ReportCard id="r1" since="2026-10-18" status={{ kind: 'idle' }} onDownload={noop} onClose={noop} now={() => NOW} />
          </div>
          <div className="[&_.tr-card]:static! [&_.tr-card]:w-auto! [&_.tr-card]:translate-y-0! [&_.tr-card]:left-auto!">
            <ReportCard id="r2" since="2026-10-18" status={{ kind: 'busy' } as never} onDownload={noop} onClose={noop} now={() => NOW} />
          </div>
        </div>
      </Spec>
    </Section>
  )
}

const leaveView: WhatsNew = {
  policy: 'base-v8',
  points: ['Your USDC on Monad comes back to your Safe on Base, through Circle (about 15-20 minutes, no fee)', 'Two confirmations with your passkey, one per network'],
  signatures: 2,
  currentStep: 0,
  steps: [
    { chain: 'monad', kind: 'return-home', summary: ['Send 449.55 USDC from your Safe on Monad to your Safe on Base'] },
    { chain: 'base', kind: 'renew', summary: ['Mamoru stops sending money to Monad'] },
  ],
} as WhatsNew

const otherChains: OtherChainsView = {
  address: FIXTURE_ADDRESS,
  accountChainId: 8453,
  chains: [{ chainId: 1, name: 'Ethereum', status: 'observed', block: 21_000_000, usdc: '150000000', eth: '0', observedAt: '2026-12-04T09:00:00.000Z' }],
}

function Bands() {
  const [open, setOpen] = useState(false)
  const stuck = withStuckTransfer('mint_budget', NOW).money?.inFlight[0]
  return (
    <Section id="bands" title="Bands, notices, cards" note="Page-level notices and the cards that sit in the flow.">
      <Spec name="SignBanner" file="components/sign-banner.tsx" wide>
        <div className="grid gap-4">
          <SignBanner sentence="Renew Mamoru's approval before 12 Dec." sub="One tap with your passkey. Nothing moves." onSign={noop} />
          <SignBanner sentence="Start working on 120.00 USDC." sub="One tap with your passkey." onSign={noop} pos={{ i: 1, n: 2 }} />
          <SignBanner sentence="Preparing the signature." onSign={noop} busy="Preparing" />
        </div>
      </Spec>
      <Spec name="KitBand" file="components/site-footer.tsx" wide>
        <div className="grid gap-4">
          <KitBand onSave={noop} busy={false} disabled={false} error={null} />
          <KitBand onSave={noop} busy disabled error={null} />
          <KitBand onSave={noop} busy={false} disabled={false} error="Could not make the file." />
        </div>
      </Spec>
      <Spec name="ExampleNotice" file="components/example-account.tsx" wide>
        <ExampleNotice onAdd={noop} onExit={noop} />
      </Spec>
      <Spec name="OtherChainNotice (wrong network)" file="components/other-chain-notice.tsx" wide>
        <OtherChainNotice view={otherChains} />
      </Spec>
      <Spec name="ElsewhereRow (money on another network, in Positions)" file="components/other-chain-notice.tsx" wide>
        <ElsewhereRow name="Ethereum" text="150.00 USDC, not in your total" onOpen={noop} />
      </Spec>
      <Spec name="StuckNote" file="components/money-map.tsx" wide>
        {stuck ? <StuckNote reason={stuck.stuckReason} from={stuck.from} to={stuck.to} burnTx={stuck.burnTx} landed /> : <span>no fixture</span>}
      </Spec>
      <Spec name="DepositFirst (empty account)" file="components/deposit-first.tsx" wide>
        <div className="grid gap-6">
          <DepositFirst kind="never" address={FIXTURE_ADDRESS} capUsdc="1000000000" minUsdc={10_000_000n} active={false} onConfirmed={noop} onExample={noop} />
          <EmptyPointer line="No positions yet. Mamoru opens them after your first deposit." testid="kitchen-pointer" />
        </div>
      </Spec>
      <Spec name="ActionPlan" file="components/action-plan.tsx" wide>
        {(() => {
          const plan = activePlan(v23PlanOps('running', NOW), undefined, NOW)
          return plan ? <ActionPlan plan={plan} /> : <span>no plan</span>
        })()}
      </Spec>
      <Spec name="LeaveMonadFlow" file="components/leave-monad.tsx" wide>
        <button type="button" className="act w-fit" onClick={() => setOpen(true)}>Open flow</button>
        <LeaveMonadFlow baseKey={FIXTURE_ACCOUNT_KEY} monadKey="acct_fixture_monad" home={FIXTURE_ADDRESS} view={leaveView} steps={[{ chain: 'monad', kind: 'return-home', summary: [] }] as never} open={open} setOpen={setOpen} />
      </Spec>
      <Spec name="OneApprovalStart" file="components/one-approval.tsx" wide>
        <OneApprovalStart
          title="Start working on 120.00 USDC."
          startLabel="Start"
          flow={{ finished: false, parts: null, busy: null, error: null, note: null, prepare: noop, approve: noop, skipRest: noop } as never}
        />
      </Spec>
      <Spec name="ConnectWallet" file="components/connect-wallet.tsx" wide>
        <ConnectWallet to={FIXTURE_ADDRESS} wallets={[{ id: 'fixture', name: 'Fixture wallet', icon: '', provider: { request: async () => [] } as never }]} />
      </Spec>
      <Spec name="HowItWorks" file="components/how-it-works.tsx" wide>
        <HowItWorks />
      </Spec>
    </Section>
  )
}

function Rows() {
  const { f, s } = wholeMoney(dashboardV23(NOW))
  const plan = activePlan(v23PlanOps('running', NOW), undefined, NOW)
  const flight = rowanFlight('minted', NOW).money?.inFlight[0]
  return (
    <Section id="rows" title="Tables, rows, panels" note="The Portfolio, Positions and History pieces exported from routes/home.tsx, the transfer row and the split table.">
      <Spec name="TopRow" file="components/top-row.tsx · Total value, APR, pill, chart" wide>
        <TopRow v={vsIdleFixture()} total={<span>12,345.67</span>} mamoruAprPct={5.6} />
      </Spec>
      <Spec name="Working (Positions panel)" file="routes/home.tsx" wide>
        <Working f={f} s={s} pools={V23_POOLS} savingsUsd={V23_SAVINGS_USD} plan={plan} />
      </Spec>
      <Spec name="IdleNote" file="routes/home.tsx" wide>
        <IdleNote s={s} />
      </Spec>
      <Spec name="History" file="routes/home.tsx" wide>
        <History ops={[...v23PlanOps('done', NOW), ...v23Ops(NOW)]} />
      </Spec>
      <Spec name="History (empty / loading)" file="routes/home.tsx">
        <div className="grid gap-4">
          <History ops={[]} />
          <TabSkeleton />
        </div>
      </Spec>
      <Spec name="TransferRow + TransferSteps" file="components/transfer-row.tsx" wide>
        {flight ? (
          <div className="grid gap-4">
            <TransferRow flight={flight} now={NOW} />
            <TransferSteps t={flight as never} now={NOW} />
          </div>
        ) : null}
      </Spec>
      <Spec name="SplitTable" file="components/monad-consent.tsx">
        <SplitTable rows={splitRows('conservador-live-v5', 'conservador-live-v6')} />
      </Spec>
      <Spec name="PlanSteps" file="components/action-plan.tsx">
        <PlanSteps steps={['Take the position out of the old range', 'Swap 41.20 USDC for 0.0115 WETH', 'Put it back in a new range']} />
      </Spec>
      <Spec name="Stats (StatsBody)" file="routes/stats.tsx" wide>
        <StatsBody v={fixtureStats} />
      </Spec>
    </Section>
  )
}

function Nav() {
  return (
    <Section id="nav" title="Navigation, footer" note="TopNav and its tabs; the phone tab bar is fixed to the bottom of the screen under 760 px.">
      <Spec name="TopNav" file="components/nav.tsx" wide>
        <TopNav dots={{ positions: true, history: true }} />
      </Spec>
      <Spec name="MainTabs" file="components/tabs.tsx">
        <MainTabs tabs={['portfolio', 'positions', 'history', 'stats']} dots={{ history: true }} />
      </Spec>
      <Spec name="TabHead" file="components/tabs.tsx" wide>
        <div className="grid gap-4">
          <TabHead tab="portfolio" actions={{ onAdd: noop, onWithdraw: noop, addOff: false, withdrawOff: false }} />
          <TabHead tab="portfolio" doing="50.00 USDC on its way." />
          <TabHead tab="history" />
        </div>
      </Spec>
      <Spec name="EngineLine / LogOut" file="components/tabs.tsx, components/nav.tsx">
        <div className="grid gap-3">
          <EngineLine line="Mamoru is watching 3 positions." />
          <LogOut />
        </div>
      </Spec>
      <Spec name="BottomBar (phone, under 760px)" file="components/tabs.tsx">
        <span className="text-[0.85rem] text-muted">Rendered into the body, fixed at the bottom; visible on a phone width only.</span>
        <BottomBar tabs={['portfolio', 'positions', 'history', 'stats']} dots={{ history: true }} />
      </Spec>
      <Spec name="SiteFooter" file="components/site-footer.tsx" wide>
        <SiteFooter />
      </Spec>
    </Section>
  )
}

function Strategies() {
  return (
    <Section id="strategies" title="Mamoru Strategies" note="The notice and the full-screen stage: introduction, choice, review and close (spec 019). Nothing is signed or sent from here.">
      <Spec name="Strategies" file="components/strategies.tsx" wide>
        <StrategiesBench />
      </Spec>
    </Section>
  )
}

export function KitchenComponents() {
  return (
    <>
      <Buttons />
      <Inputs />
      <Pills />
      <Dialogs />
      <Bands />
      <Strategies />
      <Rows />
      <Nav />
    </>
  )
}

export { fixtureFunding }
export type { FundingView }
