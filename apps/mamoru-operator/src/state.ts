import type { StoredHistoryCursor } from '@mamoru/rpc'
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { AccountContext, Hex, MonadSellInput, OpView, RemoteSpec, ReturnHomeInput } from '@mamoru/domain'
import type { SessionGrant } from '@mamoru/policy'
import type { SafeTx } from '@mamoru/account/live'
import type { Execution } from '@mamoru/account/safe'
import type { OpRecord } from '@mamoru/scenarios/driver/journal.ts'
import type { BackupInFlight } from './backup-owner.ts'
import type { DepositRow } from './deposits.ts'
import type { FlowBackfillJob, FlowCover, MintRow } from './flow-cover.ts'
import type { RecoveryRecord } from './guardian-recovery.ts'
import type { RecoveryAttempt } from './recovery-attempt.ts'
import type { SignedRecovery } from './recovery-signed.ts'
import type { EndedRecovery } from './recovery-progress.ts'
import type { WatchedRecovery } from './recovery-watch.ts'
import type { SponsorEntry } from './sponsorship.ts'
import type { OpFacts } from './yield-receipts.ts'
import type { PrincipalScan } from './principal-scan.ts'
import type { OneAuthState } from './one-auth.ts'
import type { RemoteGuardianSignature } from './remote-guardian.ts'
import type { ReleaseState } from './release.ts'
import type { Counters, HoldBook, HoldOut } from './hold-book.ts'
import type { HarvestedCut } from './harvested.ts'
import type { SavingsCuts, SavingsOut, SavingsUnsplit } from './savings.ts'
import type { Stranded } from './stranded.ts'
import type { AnnounceRecord } from './readiness.ts'

/** An op as GET /ops serves it, plus what the operator keeps: repeat count of an identical failure, and for a confirmed engine op the session and calls it used (ledger replay on restart). */
export type StoredOp = OpView & {
  /**
   * otto/mamoru#371: the account was in the yield fee's scope when this op was recorded (before its transaction). Its
   * facts are the fee's base only if it is also in scope when they are read (yield-receipts `feeable`): any disagreement
   * undercharges, never overcharges.
   */
  feeScoped?: true
  /** otto/mamoru#433: of a withdrawal's `feeUsdc`, the part charged for vault growth (the rest was for collected fees). */
  feeVaultUsdc?: string
  count?: number
  /** An engine op settled failed whose signed bytes were included later: its session uses replay like a confirmed one. */
  lateIncluded?: boolean
  /** With `lateIncluded`: it reverted there (a priced op past its expiry always does). It spent its nonce and moved nothing. */
  lateReverted?: true
  permissionId?: Hex
  calls?: Execution[]
  /** Owner activate: the grants its tx enables, so a late receipt can still start the engine. */
  ownerGrants?: StoredGrant[]
  /** activate/renew (otto/mamoru#251): the account's own Safe on another chain the approval provisions, so a receipt only reconciliation sees still records and provisions it. */
  ownerRemote?: RemoteSafeRecord
  /** activate/renew (spec 006): the cap, in base units, its grants were sized for and its summary named. */
  capUsdc?: string
  /** Owner stop: the permissionIds its tx revokes. */
  revokes?: Hex[]
  /**
   * otto/mamoru#428: a Stop that also burns the Safe's USDC home (return-home): its builder input, kept so the burn is
   * recorded from its own receipt whichever path settles the Stop; `returnRecorded` once that receipt was read
   * ('burned', or why no release was recorded).
   */
  returnHome?: ReturnHomeInput
  returnRecorded?: string
  /** otto/mamoru#428 (spec 014 RH-07): the owner sale before a return home (step A0): its builder input. Changes no grant; the account stays active. */
  monadSell?: MonadSellInput
  /** otto/mamoru#428: reads of its receipt that showed no burn log yet (a provider's incomplete answer is read again). */
  returnReads?: number
  /**
   * otto/mamoru#428 (spec 014, plan "Session found after settle"): how many sessions SmartSession still lists on the Safe once the
   * return home confirmed (0: none, the expected outcome). Above 0 it was alerted and the Monad step is offered again.
   */
  returnLeft?: number
  /** otto/mamoru#293, migrate-v4: the old ids it removed (revokes: every id it revoked; OpView.migrateStep its step). */
  removes?: Hex[]
  /** migrate-v4: the C the signed InitV4 carries (applied by a late receipt). */
  v4CapUsd?: string
  /** Owner op: the Safe transaction hash it was signed for (ExecutionSuccess carries it) and its Safe nonce. */
  safeTxHash?: Hex
  safeNonce?: string
  /** When (ms) the op was created, before its transaction was sent: where its ExecutionSuccess is searched from. */
  sentAt?: number
  /** When (ms) a copy of its transaction was first, and last, handed to a provider (an armed Start: maybe days after sentAt). */
  broadcastAt?: number
  lastBroadcastAt?: number
  /**
   * otto/mamoru#441, enter_swap: the input size its quote was taken for (OpView.amountOut is that quote's output). It can
   * be under `amountIn` (a V4 swap sized down to fill within its price limit). yield-receipts prices the slippage with it.
   */
  quotedIn?: string
  /** otto/mamoru#129: an engine op's userOp hash, so its facts count that userOp only (yield-receipts.ts). */
  userOpHash?: Hex
  /**
   * otto/mamoru#530: an engine row left `submitted` whose outcome the chain could not prove (Operator.settleStranded).
   * Not terminal: the row keeps its state and is asked again until evidence settles it. Sets no restart floor.
   */
  outcome?: 'unknown'
  /** otto/mamoru#624: how far the search for that row's outcome went, and what a first pass said of it (stranded.ts). */
  stranded?: Stranded
  /** otto/mamoru#129: an op's gas and collected fees, read once from its receipt (yield-receipts.ts). */
  facts?: OpFacts
  /**
   * otto/mamoru#413 (spec 012 savings-layer.md), engine ops stored by the savings code: `savingsIn` on a harvest or a
   * harvest sale (its USDC is savings), `savings` on a savings deposit (its shares are tagged savings). Owner withdrawal:
   * `savingsOut`, what it takes from the savings books when it confirms (computed at prepare), or `savingsUnsplit`. savings.ts reads them.
   */
  savingsIn?: true
  savings?: true
  savingsOut?: SavingsOut
  savingsUnsplit?: SavingsUnsplit
  /**
   * otto/mamoru#618 (spec 020, hold-book.ts): `hold` on an engine op of the held layer (OpView). `holdOut` on a withdrawal: what it takes from what was left to buy. `holdFrom` on the approval of a policy with
   * `hold`: the account's operation counters before it was sent. `nonce`: an engine op's place on its nonce lane (the low
   * 64 bits), `nonceKey` that lane (the rest, #624), and `nonces` the places of the identical failures this row stands for.
   * `prepareBlock` (#624): the block it was prepared at, which no later change of the row moves.
   */
  holdOut?: HoldOut
  holdFrom?: Counters
  nonce?: string
  nonceKey?: string
  prepareBlock?: string
  nonces?: string[]
  /**
   * Owner op that failed (otto/mamoru#618): the Safe ran it and counted its nonce, and its calls failed. Without it the whole
   * transaction reverted and the nonce was left for another. `pastAt`: when (ms) the Safe was first seen past the nonce of
   * one whose outcome was not read.
   */
  nonceSpent?: true
  pastAt?: number
  /** spec 012 (#305 review): how many times its receipt was not found, and since when (ms); cleared once read (yield-receipts.ts gaveUp). */
  factsMisses?: { txHash: string; count: number; first: number }
  /** otto/mamoru#626: since when (ms) the reviews place nothing for what this harvest brought is not known; `told` once alerted (harvest-reads.ts). */
  harvestUnread?: { since: number; told?: true }
  /**
   * otto/mamoru#163: an owner activation or renewal, every signed copy of its execTransaction (relayer tx hash and
   * nonce), kept before it left; `reverted` once its receipt says so. A revert leaves the Safe nonce unspent and the
   * owner's signature relayable by anyone: only the Safe nonce moving settles the op.
   */
  signedTxs?: { hash: Hex; nonce: number; reverted?: true }[]
  /** otto/mamoru#163: the Safe tx hash whose execution spent this op's Safe nonce, read from that block's own log. */
  spentBy?: Hex
  /** otto/mamoru#163: the last block the bounded range search for its ExecutionSuccess has covered (checkpoint). */
  scannedTo?: string
  /**
   * otto/mamoru#528: findOwnerTx's checkpoint. From `from` to `to` (both at or below a finalized block when read) the
   * Safe logged no ExecutionSuccess of `safeTxHash`: a later search starts past `to`. Never set from blocks above finalized.
   */
  ownerLogScan?: { safeTxHash: Hex; from: string; to: string }
  /**
   * otto/mamoru#218: an engine op that closed a position to re-range it (`kind` is `reduce` for it, as for a harvest),
   * and the block timestamp (unix seconds, decimal) it was included at. Both are set once it is confirmed; the operator
   * seeds a new engine's cooldown and weekly count from the confirmed ones.
   */
  rerange?: true
  rerangeAt?: string
  /** otto/mamoru#15: an activation whose batch buys its own gas reserve: the unix time its swap reverts after. */
  reserveDeadline?: string
}

/** A grant the owner enabled on chain (enter-swap, enter-mint). */
export type StoredGrant = {
  name: string
  grant: SessionGrant
  permissionId: Hex
  /** Spec 007 T7: tokenIds this session's owner-signed `Init.admit` admitted at enable (v4 only), for the engine's precheck mirror. */
  admit?: string[]
  /**
   * otto/mamoru#356: on a V4 home grant (one-auth-v4, home salt), the one remote its session may register, as the owner
   * signed it (null: none). Absent on a V4 home grant: built before #356, a fallback-only session whose key may register
   * any remote (Operator.retireUnpinnedV4Home never runs it). Remote grants never carry it.
   */
  remote?: { domain: number; sessionKey: Hex } | null
}

/** An activation the owner signed before any USDC arrived; the operator executes it when the deposit lands. */
export type ArmedActivation = {
  opId: string
  tx: SafeTx
  safeTxHash: Hex
  /** Owner signature (contract signature of the passkey's Safe owner: the shared signer, or `signer`'s proxy) over safeTxHash. */
  signature: Hex
  /** otto/mamoru#613: the key that approved it and what it signed as; absent: the creation passkey, as the shared signer. Checked against the Safe's owners again when it runs. */
  signer?: { x: Hex; y: Hex; kind: 'shared' | 'proxy' }
  /** The grants this tx enables, with their permissionIds. */
  grants: StoredGrant[]
  /** otto/mamoru#231: the account's own Safe on another chain this activation provisions (a v6 Start armed for its deposit). */
  remote?: RemoteSafeRecord
  armedAt: string
  /** Failed execution attempts so far; the watcher retries until ARM_MAX_TRIES. */
  tries?: number
  /** Not before this time (ms): the wait after a failed attempt grows with the tries. */
  retryAt?: number
  /** A failed attempt got as far as sending the execTransaction: it may have landed although the reply said no. */
  execSent?: boolean
  /** When (ms) the execTransaction was first handed to a provider: nothing of it can be on chain before. */
  sentAt?: number
  /** Spec 006: the cap (base units) the signed summary named; the activation never takes in more under this signature. */
  capUsdc?: string
  /** otto/mamoru#140 (part2 #3): the account's owner generation it was prepared at. Absent: armed before generations were kept. */
  gen?: number
  /** otto/mamoru#15: wei of gas reserve the signed batch buys into the Safe at least (USDC -> ETH swap); absent: none. */
  reserveWei?: string
  /** otto/mamoru#15: unix time after which that swap reverts: an approval never sent is dropped near it. */
  reserveDeadline?: string
}

/**
 * What a recovery leaves of one Safe of an account: the attempt that runs, the last finished one while a newer attempt runs, and how
 * the last one that ended did. An account has them itself, for its Safe on the chain of the operator that keeps it.
 */
export type RecoverySlot = {
  /**
   * otto/mamoru#497: a recovery this operator relayed (the recovery file, guardian of the 7-day module, for a new passkey
   * owner): kept until the chain shows it cancelled. Until it is `bound` the owner set is locked (ownerSetLock): no Safe on
   * another chain is set up and no owner is added, so every chain keeps one owner set.
   */
  guardianRecovery?: RecoveryRecord
  /**
   * otto/mamoru#497: the account's last finished recovery while a newer attempt runs in `guardianRecovery`. Kept apart so
   * the attempt being cancelled never takes the finished one (and what the Worker is still to be told of it) with it.
   */
  guardianRecoveryDone?: RecoveryRecord
  /** otto/mamoru#613: how the last one ended, for the device that asked for it. Nothing is decided from it. */
  guardianRecoveryEnded?: EndedRecovery
}

export type AccountState = RecoverySlot & {
  /** otto/mamoru#617 (spec 019 ST-08): the id of the last choice of strategy the account got to (`vaultMoveDone`, `holdMoveDone`). */
  strategyDone?: number
  /** otto/mamoru#618 (spec 020 HB-19): since when what is left to buy or to sell of the held token waits, under which choice, and why now. */
  holdWait?: { row: number; since: string; code: string; told?: true }
  /**
   * otto/mamoru#107 (spec 012 HRV-R1): what the Safe held of a token, at a block, where the harvested-unsold derived from the
   * ops was more. Stored, so a dip (the owner moving tokens out outside Mamoru) lowers the counter for good and principal
   * sent back later is never sold (harvested.ts). `harvestedCut`: as it was kept before otto/mamoru#626, read once.
   */
  harvestedCuts?: HarvestedCut[]
  harvestedCut?: Record<string, { since: number; cut: string }>
  /** otto/mamoru#413: what reads with a balance below the savings books took off (savings.ts clampSavings). */
  savingsCuts?: SavingsCuts
  /** otto/mamoru#626 (harvest-reads.ts): the first block both books can be made at, since a cut or a cap was dropped, and since when (ms) none could be, `told` when it was last an alert. */
  booksFloor?: number
  booksUnmade?: { since: number; told?: number }
  /** otto/mamoru#618 (spec 020): what is left to buy of the token its policy holds (hold-book.ts). Absent: never on such a policy. */
  holdBook?: HoldBook
  /** Spec 006: the cap (base units) the account's current grants were sized for, from its last confirmed activation or renewal. Absent: LIVE_CAP_USDC. */
  signedCapUsdc?: string
  /**
   * otto/mamoru#613 (spec 018, T5): the same for the account's Safe on another chain that this operator sends on, by chain id: the one on
   * Ethereum, kept by the home's operator. Apart from the account's own, so a version from before this reads the home's as it always did.
   */
  recoveryElsewhere?: Record<number, RecoverySlot>
  /** otto/mamoru#613 (spec 018 RC-23): the last recovery of every Safe of the account that was started here, on the home's operator. Its requests are in the slots. */
  recoveryAttempt?: RecoveryAttempt
  /** otto/mamoru#648 (spec 018 RC-28): requests a file signed that never landed and are on no record above, each until its nonce is spent (recovery-signed.ts). */
  recoverySigned?: SignedRecovery[]
  /**
   * otto/mamoru#512: recovery requests the watch saw on chain for this Safe (relayed by Mamoru or not), pending and recently
   * ended (recovery-watch.ts). Read by the Worker (GET /recoveries) for the ops alert and the owner's banner.
   */
  recoveryWatch?: WatchedRecovery[]
  /** otto/mamoru#615: what the watch reported of the modules this Safe has on (recovery-watch.ts moduleProblem); kept so it is said once. */
  moduleProblem?: string
  /** otto/mamoru#652: the same two of the account's Safe on another chain that this operator watches, by chain id: the one on Ethereum. */
  recoveryWatchElsewhere?: Record<number, Pick<AccountState, 'recoveryWatch' | 'moduleProblem'>>
  accountKey: string
  ctx: AccountContext
  /**
   * otto/mamoru#512: the recovery file this operator set as guardian of the home Safe's recovery module (relayed, after
   * creation), or a guardian it found on that Safe. From then on no Safe of the account on another chain is set up (sibling,
   * remote): it would hold no guardian. `proof` (otto/mamoru#615): what Mamoru checked before it sent the setup at this Safe nonce,
   * the file's own signature or a Safe of people the owner trusts; it counts while its address is on the Safe. Without it the
   * guardian was found there, by an operator or before this was kept: nobody has shown Mamoru whose it is. An account created with
   * its file has a record only for the team's Safe beside it.
   */
  /** With every Safe in reach, one that is not on the home any more goes from here when two providers say so, and one that Mamoru did not set up comes here so too. */
  guardian?: { address: string; at: string; pending?: { nonce: string }; proof?: { kind: 'file' | 'safe'; nonce: string } }
  /**
   * otto/mamoru#613 (spec 018 RC-14): the guardians that came on a Safe of the account or left it, each with the nonce that Safe has to be past for
   * a read to be from after that, and when it was noted. A read of two providers that is not past one of the last two minutes says nothing
   * (Operator.pastEveryMove). `by`: a removal that is about to be sent, with the nonce it spends, which holds at that very nonce for as long as it
   * can still run, until two providers show the Safe past it; a set-up of ours that is there now, with the nonce it spent; what this operator's own
   * node did not show any more in a look; what two providers agreed on. These say nothing after the two minutes, and there is one of each kind
   * for a guardian. With every Safe in reach, also one that this node shows and that no record names (`found`), which keeps a Safe
   * elsewhere from being made until two providers say whether it is there, however long that takes: then it is off the list, or `settled`, not there,
   * for as long as this node shows it.
   */
  guardianMoves?: { chainId: number; safe: string; address: string; nonce: string; at: string; by: 'removal' | 'setup' | 'look' | 'found' | 'two'; settled?: true }[]
  /**
   * otto/mamoru#615: the guardians on the home that are, or were when they were first seen, a Safe of the team. What says at the start
   * that one of them is in no MAMORU_TEAM_SAFE* any more (`teamSafesLost`).
   */
  teamGuardians?: string[]
  /** otto/mamoru#615: the file it was created with (`ctx.guardian`) left the home, by two providers: that key there again is one that was found. */
  creationFileLeft?: true
  /**
   * otto/mamoru#613 (spec 018 RC-14): whether that file is still on the home is not known: two recovery modules are on there, and it is not
   * among the guardians of the one that is read. Not `creationFileLeft`, which stays for good: it goes with that mark, or when two providers
   * read the file there after that. `nonce`: of the home, when it was last read so (absent: written before this was kept). What an older read
   * shows does not end it.
   */
  creationFileUnsure?: { nonce?: string }
  /**
   * otto/mamoru#613 (spec 018 RC-14): the recovery files that each Safe of the account has had. Only added to. One that is here and is not
   * on that Safe now has left it: it may have signed a recovery that anybody who has it can send once the file is a guardian again, so it
   * is never set up again. `found`: nobody had shown Mamoru whose it was when it was taken off. `gone`: it was not there, or its module was
   * off, when that Safe was last read, for what is shown while it cannot be read; what may be set up never depends on it. `sent`: nobody has
   * seen it there, and its set-up was sent with this nonce of the Safe: it was there once the Safe is past it, and never before.
   */
  filesHad?: { address: string; chainId: number; safe: string; found?: true; gone?: true; sent?: string }[]
  /** otto/mamoru#613: the changes of guardians that the relayer paid for on Ethereum on one day (UTC). */
  ethereumGuardianSends?: { day: string; sent: number }
  /** Registry trust calls already ran on this Safe (first activation). */
  trusted: boolean
  active: boolean
  /** Policy of the last activation (absent: activated before it was stored, conservador-live-v1). */
  policyId?: string
  /** Engine session key. Private, 0600 state file only, never logged. */
  sessionKey?: Hex
  grants: StoredGrant[]
  revoked: Hex[]
  /**
   * Permission ids still enabled on the Safe that the engine no longer uses: the grants a renewal replaced when it
   * could not revoke them in its own transaction. A stop revokes them with the rest.
   */
  superseded?: Hex[]
  /**
   * otto/mamoru#140: why the account stopped running without an owner op of its own confirmed (invariant I1, see
   * Operator.enforceGrants): one block showed engine grants disabled by a transaction not proven to be ours.
   * GRANTS_PARTLY_REVOKED: some of them (the ones still enabled are kept in `superseded` for the next stop);
   * GRANTS_REVOKED_ELSEWHERE: all of them. `opId`: the owner op of unknown outcome pending then, left unconfirmed.
   * ONE_AUTH_LEGACY_SESSION (otto/mamoru#356): its V4 home grant predates the pinned remote (any key could be registered
   * with it): never run; the grant, still enabled, waits in `superseded` for the owner's next stop. `block`: the grants'
   * block (no chain read).
   * Cleared by an activation, or when that op is proven.
   */
  deactivated?: { code: 'GRANTS_REVOKED_ELSEWHERE' | 'GRANTS_PARTLY_REVOKED' | 'ONE_AUTH_LEGACY_SESSION'; opId?: string; block: string; at: string }
  managedTokenIds: string[]
  depositsAfter: string
  historyFromBlock: string
  /** otto/mamoru#389: the engine's position history read so far (storeHistoryCursor), so a restart reads only the gap. */
  historyCursor?: StoredHistoryCursor
  /** Block the engine's current grants were enabled in by a renewal: the engine must not observe before it. */
  grantsFromBlock?: string
  /** Bumped at each activation so engine op ids stay unique across runs. */
  epoch: number
  /** Engine loops started in this epoch; part of engine op ids so a restart never reuses one. */
  runs?: number
  ops: StoredOp[]
  /** otto/mamoru#340: USDC sent to the Safe from outside Mamoru, oldest first (deposits.ts), and how far its logs were read. */
  deposits?: DepositRow[]
  depositsSeen?: { safe: string; block: string }
  /** otto/mamoru#438: from which block the deposit look has read every incoming USDC transfer, and the USDC minted to the Safe (flow-cover.ts). */
  flowCover?: FlowCover
  /** otto/mamoru#519: the principal scan of this Safe's finalized history (principal-scan.ts): resumable cursor and moves. Recording only. */
  principalScan?: PrincipalScan
  flowMints?: MintRow[]
  /**
   * otto/mamoru#140 (Sol review round 2 of #64): engine ops whose signed bytes may still be included (Engine.carried),
   * handed to every later engine of the account until the nonce at `safe` passes them or they land.
   */
  carried?: OpRecord[]
  seq: number
  /** Signed activation waiting for the first USDC deposit. */
  armed?: ArmedActivation
  /** When owner executions of this account failed (ISO), last 24 h: the relayer's failure budget. */
  ownerFailures?: string[]
  /**
   * otto/mamoru#140 (part2 #3): owner generation, bumped by every activation, stop and renewal that lands. An
   * activation prepared or armed at another generation is stale. Absent: 0.
   */
  gen?: number
  /**
   * otto/mamoru#140 (part2 #4): position tokenIds Mamoru's engine minted on this Safe. Only these are sized from by a
   * withdrawal and shown by funding; anyone can send a Safe a position NFT. Absent: an account from before the record
   * (every non-dust position counts until it is seeded at boot or the next activation).
   */
  admittedTokenIds?: string[]
  /**
   * otto/mamoru#210 (review of #153): the account has run a policy with a vault bucket. Its vault shares are read from
   * then on whatever policy it runs later, so funding, withdraw and Stop never lose sight of money left in a vault.
   */
  vaultsSeen?: true
  /** Sol review round 2 #3: the block each admitted id was minted in; a read from before it never prunes the id. */
  admittedAt?: Record<string, string>
  /**
   * otto/mamoru#184: the account's admitted positions at its last decided review, for the other accounts' depth
   * sizing. Kept across stops and restarts: a lapsed session leaves its positions in the pool. Liquidity as a decimal
   * string; null when an entry was decided before any review recorded them (unknown, as with no view). `entering`:
   * the pool of an entry (mint, increase, re-range) decided then and not yet observed.
   */
  peerView?: { positions: { pool: string | null; tickLower: number; tickUpper: number; liquidity: string }[] | null; entering: string | null }
  /**
   * Live wait rule (lazy re-range): since when each position (tokenId) has been out of range, as block times, and the
   * block time of the review that saw it (`seenAt`). Seeds the engine's clock after a restart (EngineConfig.outOfRangeSeed).
   */
  outOfRange?: { since: Record<string, string>; seenAt: string }
  /**
   * otto/mamoru#358: each held position's history as the engine read it (EngineConfig.heldHistorySeed), by tokenId, so a
   * restart does not read a Monad position's history from activation again. Amounts and blocks as decimal strings.
   */
  heldHistory?: Record<string, { from: string; through: string; hash: string; events: { kind: string; tokenId: string; amount0: string; amount1: string; logIndex: number; blockNumber: string; txHash: string }[] }>
  /**
   * otto/mamoru#498 (P1-3): a backup owner add signed for the relayer and not settled on chain yet (backup-owner.ts
   * BackupInFlight). While set, the account's owner-set lock is held.
   */
  backupInFlight?: BackupInFlight
  /** otto/mamoru#508: the same, for the add on the account's Safe on Ethereum (Operator.siblingOwnerRelay). Holds the lock too. */
  siblingBackupInFlight?: BackupInFlight
  /** otto/mamoru#140 (part2 #6): owner transactions of this account the relayer paid for, last 24 h (sponsorship limits). */
  sponsored?: SponsorEntry[]
  /**
   * otto/mamoru#251, Base side: the account's own Safe on its remote bucket's chain, fixed by the confirmed approval that
   * provisions it (its bridge-out grant mints only there). `permissionIds`: the sessions its setup enables, which the
   * bridge checks on chain before it sends anything. `ready`: the remote operator reported it deployed, checked and running.
   */
  remote?: RemoteSafeRecord
  /** otto/mamoru#453: when the "due home, needs a renewal" page last went out (ms), so restarts page it at most daily. */
  returnBlockedPagedAt?: number
  /** otto/mamoru#293: the account's move to MamoruActionPolicyV4 (inventory, the remote V4 registered). Absent: never offered. */
  oneAuth?: OneAuthState
  /** otto/mamoru#278: on a V4 remote Safe, the return home its home account asked for (release.ts). */
  release?: ReleaseState
  /** otto/mamoru#278: the last finished requests (burned, cancelled), newest first, for status by id. */
  releasesDone?: ReleaseState[]
  /**
   * otto/mamoru#428 (spec 014 RH-07): on a design-C Safe on Monad, the operator's own last refusal of the owner sale (step A0)
   * for the pool's depth, with what it read. While it stands (same WMON balance, recent), a return home is built on the USDC
   * alone and the WMON stays the owner's. Cleared by the next sale prepare that passes.
   */
  monadSellRefused?: { code: 'MONAD_DEPTH_TOO_LOW'; wmon: string; quote: string; twapValue: string; block: string; at: string }
  /** otto/mamoru#348: on a V4 remote Safe, its announceReady to its home's chain (readiness.ts peerAnnounce). */
  readyAnnounce?: AnnounceRecord
  /** otto/mamoru#348 (review r1 of #253): the last lane-1 V4 session op signed (its nonce and A1 window end, seconds), on disk before it is sent. */
  lane1Open?: { nonce: string; expiresAt: string }
}

export type RemoteSafeRecord = { chainId: number; address: Hex; spec: RemoteSpec; permissionIds: Hex[]; ready?: boolean; lastCode?: string; checkedAt?: string
  /** otto/mamoru#277: ISO time of the first non-active answer of the remote operator, kept while it is not ready (remote.stuck in /metrics). */
  pendingSince?: string }

export type OperatorState = {
  accounts: Record<string, AccountState>
  /**
   * otto/mamoru#251, remote side: the session key of each Base account's own Safe on this chain, by Base account key.
   * Generated when the Base operator first asks (`remote-key`), before the owner signs; the Safe's setup commits to its
   * address. Private, 0600 state file only, never logged.
   */
  remoteKeys?: Record<string, Hex>
  /**
   * otto/mamoru#508, on a V4 remote's chain: the passkey's signature over a remote's nonce-0 guardian transaction, by the
   * remote's address (lowercase), kept until the remote is deployed with it (remote-guardian.ts). No account is stored for
   * it before provisioning.
   */
  remoteGuardianSigs?: Record<string, RemoteGuardianSignature>
  /** otto/mamoru#293: the session key of each account created on V4 (setup mode), given before its address exists. 0600 only, never logged. */
  oneAuthKeys?: Record<string, Hex>
  /** otto/mamoru#293: the block each of those keys was given at (the account's deposits are counted from there). */
  oneAuthKeyBlocks?: Record<string, string>
  /**
   * otto/mamoru#433: when this operator first booted with the vault growth fee (ISO, stamped once). Vault flows dated
   * before it are never charged: no backfill. Absent: the fee counts no vault growth.
   */
  vaultFeeFrom?: string
  /** otto/mamoru#438: the log backfill of the Safes' incoming USDC in progress (flow-cover.ts). */
  flowBackfill?: FlowBackfillJob
  /**
   * otto/mamoru#356: the remote each setup-mode session (oneAuthKeys) may register (null: none), fixed with the key: the Safe's address
   * commits to it, so it never changes afterwards. Public data (a domain and an address).
   */
  oneAuthRemotes?: Record<string, { domain: number; sessionKey: Hex } | null>
}

const BIG = '$big'

function replacer(_k: string, v: unknown): unknown {
  return typeof v === 'bigint' ? { [BIG]: v.toString() } : v
}

function reviver(_k: string, v: unknown): unknown {
  if (v && typeof v === 'object' && !Array.isArray(v)) {
    const o = v as Record<string, unknown>
    if (typeof o[BIG] === 'string' && Object.keys(o).length === 1) return BigInt(o[BIG] as string)
  }
  return v
}

export function ensureDir(dir: string): void {
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true, mode: 0o700 })
  chmodSync(dir, 0o700)
}

/** The text of an `accounts.json` as a state (bigints restored). Throws on anything that is not JSON. */
export function parseState(text: string): OperatorState {
  return JSON.parse(text, reviver) as OperatorState
}

/** JSON state in one 0600 file, written atomically (tmp + rename). */
export class StateStore {
  readonly file: string
  state: OperatorState

  constructor(readonly dir: string) {
    ensureDir(dir)
    this.file = join(dir, 'accounts.json')
    this.state = existsSync(this.file) ? parseState(readFileSync(this.file, 'utf8')) : { accounts: {} }
  }

  save(): void {
    const tmp = `${this.file}.tmp`
    writeFileSync(tmp, JSON.stringify(this.state, replacer, 1), { mode: 0o600 })
    chmodSync(tmp, 0o600)
    renameSync(tmp, this.file)
  }
}

/** Reads a 0x private key from `file`, or creates one there (0600). The key is never printed. */
export function loadOrCreateKey(file: string, generate: () => Hex): Hex {
  if (existsSync(file)) {
    const k = readFileSync(file, 'utf8').trim()
    if (!/^0x[0-9a-fA-F]{64}$/.test(k)) throw new Error(`${file} does not hold a 0x private key`)
    return k as Hex
  }
  const k = generate()
  writeFileSync(file, `${k}\n`, { mode: 0o600 })
  chmodSync(file, 0o600)
  return k
}

/**
 * otto/mamoru#433: stamps `vaultFeeFrom` once, and only on a live boot (never a dry-run or a check against a state dir):
 * a stamp taken early would count vault flows before the real rollout. Returns whether it stamped.
 */
export function stampVaultFeeFrom(store: Pick<StateStore, 'state' | 'save'>, live: boolean, now: Date = new Date()): boolean {
  if (!live || store.state.vaultFeeFrom) return false
  store.state.vaultFeeFrom = now.toISOString()
  store.save()
  return true
}
