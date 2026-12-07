import type { Hex } from 'viem'
import type { UserOperation } from 'viem/account-abstraction'
import { ReasonError, type ReasonCode } from '@mamoru/domain'
import type { Decision, GateStep, Origin, Proposal } from '@mamoru/decide'
import { checkTransition, isTerminal, type OpKind, type OpState } from '@mamoru/journal'
import type { Simulation } from '@mamoru/rpc'
import type { Execution } from '@mamoru/account/safe'
import type { BundlerReceipt } from '@mamoru/erc4337'
import type { ReceiptCheck } from './receipt.ts'

export type Inclusion = { blockNumber: bigint; blockHash: Hex; txHash: Hex; success: boolean; actualGasCost: bigint }

/** Plan §11.2, kept in memory by the in-process driver. The Durable Object of T004 persists the same fields. */
export type OpRecord = {
  opId: string
  decisionId: Hex
  premiseHash: Hex
  kind: OpKind
  causeCode: ReasonCode
  intent: Proposal
  observationBlock: bigint
  observationHash: Hex
  policyVersion: string
  state: OpState
  stateCode: ReasonCode
  grantName: string
  permissionId?: Hex
  prepareBlock?: bigint
  quote?: { amountIn: bigint; amountOut: bigint; amountOutMinimum: bigint }
  /**
   * otto/mamoru#140: the last block timestamp at which the signed batch can still execute, from the chain's own
   * bounds (a SwapRouter02/NonfungiblePositionManager deadline, or the session's validUntil). Null: the batch prices
   * nothing (collect, burn), so its late inclusion is harmless.
   */
  expiresAt?: bigint | null
  calls?: Execution[]
  callData?: Hex
  precheck?: ReasonCode
  nonceKey?: bigint
  nonce?: bigint
  ehg: GateStep[]
  simulation?: Simulation
  userOp?: UserOperation<'0.7'>
  userOpHash?: Hex
  bundlerReceipt?: BundlerReceipt
  /** The bundler receipt against the journal and the RPC UserOperationEvent. */
  receiptCheck?: ReceiptCheck
  included?: Inclusion
  /** otto/mamoru#140: the op was settled `failed` (RECON_UNINCLUDABLE) and its signed bytes were included later; `included` says where. */
  lateIncluded?: boolean
  /**
   * otto/mamoru#564 (review of #556): freed for a re-quote while its signed bytes could still execute; the next op
   * signed must use its nonce key and nonce (Engine.replacementRefusal), then this is false.
   */
  requotePending?: boolean
  /** A late landing's effects were applied (watchReleased): a retry only stores it. */
  lateApplied?: boolean
  /** Its session use is in the ledger: counted once, whatever is retried after. */
  useRecorded?: boolean
  /** The operator's stored row for this op, when it is carried to a later engine (see Engine.carried). */
  storedId?: string
  confirmedSafeBlock?: bigint
  mintedTokenId?: bigint
  /** otto/mamoru#569 (spec 016 OBK-O1): the candidate key and origin of the decision that opened it, for the backoff registry. */
  backoffKey?: string
  backoffOrigin?: Origin
  /** otto/mamoru#569 (spec 016 OBK-R1): the key's fingerprint on the observation the op was decided on. */
  backoffFingerprint?: string
  /** otto/mamoru#569 (spec 016 OBK-S3): the block time of the decision that opened it: its next wait runs from this. */
  backoffTriedAt?: bigint
}

export type TransitionRecord = { opId: string; seq: number; from: OpState | null; to: OpState; code: ReasonCode; actor: 'workflow'; detail?: string }

export type DecisionRecord = { decision: Decision; opId: string | null; code?: 'REVIEW_DEDUPED' | 'RELAYER_NATIVE_LOW' }

/**
 * The diary of one account in one process: decisions, operations and an
 * append-only transition history. Every move goes through the plan §10
 * machine, and a second live operation is refused (INV-SLOT).
 */
export class MemoryJournal {
  readonly decisions: DecisionRecord[] = []
  readonly ops: OpRecord[] = []
  readonly transitions: TransitionRecord[] = []
  /** userOp hashes in the order they reached `signed`, for INV-PERSIST-FIRST. */
  readonly signedHashes: Hex[] = []
  private liveOpId: string | null = null
  private seq = 0
  /** Called after every transition of an operation. */
  onMove?: (op: OpRecord) => void

  get live(): OpRecord | null {
    return this.liveOpId ? this.op(this.liveOpId) : null
  }

  op(opId: string): OpRecord {
    const o = this.ops.find((x) => x.opId === opId)
    if (!o) throw new Error(`no op ${opId}`)
    return o
  }

  lastDiscarded(): OpRecord | undefined {
    return [...this.ops].reverse().find((o) => o.state === 'discarded')
  }

  recordDecision(decision: Decision, code?: DecisionRecord['code']): DecisionRecord {
    const r: DecisionRecord = { decision, opId: null, code }
    this.decisions.push(r)
    return r
  }

  /** FR-ENG-015: one decision, at most one operation. */
  propose(record: DecisionRecord, grantName: string): OpRecord {
    if (this.liveOpId) throw new ReasonError('OP_SLOT_BUSY', `op ${this.liveOpId} is live`)
    const d = record.decision
    if (!d.proposal) throw new Error('a hold decision has no operation')
    if (record.opId) throw new Error(`decision ${d.decisionId} already produced ${record.opId}`)
    const op: OpRecord = {
      opId: `op-${++this.seq}`,
      decisionId: d.decisionId,
      premiseHash: d.premiseHash,
      kind: d.proposal.kind,
      causeCode: d.reason,
      intent: d.proposal,
      observationBlock: d.observationRef.block,
      observationHash: d.observationRef.hash,
      policyVersion: d.policyRef.version,
      state: 'proposed',
      stateCode: d.reason,
      grantName,
      ehg: [],
      ...(d.candidateKey && d.origin ? { backoffKey: d.candidateKey, backoffOrigin: d.origin } : {}),
    }
    this.ops.push(op)
    record.opId = op.opId
    this.liveOpId = op.opId
    this.transitions.push({ opId: op.opId, seq: 0, from: null, to: 'proposed', code: d.reason, actor: 'workflow' })
    return op
  }

  /**
   * otto/mamoru#564 (review of #556 round 2): an op freed for a re-quote no longer binds the next op (replaced on its
   * nonce, its nonce taken, or expired). Kept on the record itself, which is what this journal holds, what
   * Engine.carried hands on and what the operator stores (its carried key includes the flag), so a restart never brings
   * the pin back. Its state does not change (it is terminal).
   */
  settleRequotePin(op: OpRecord): void {
    op.requotePending = false
  }

  move(opId: string, to: OpState, code: ReasonCode, patch: Partial<OpRecord> = {}, detail?: string): OpRecord {
    const op = this.op(opId)
    const check = checkTransition(op.state, to, code)
    if (!check.ok) throw new ReasonError(check.code, `${opId}: ${check.detail}`)
    const from = op.state
    Object.assign(op, patch, { state: to, stateCode: code })
    const seq = this.transitions.filter((t) => t.opId === opId).length
    this.transitions.push({ opId, seq, from, to, code, actor: 'workflow', detail })
    if (to === 'signed' && op.userOpHash) this.signedHashes.push(op.userOpHash)
    if (isTerminal(to)) this.liveOpId = null
    // Whoever persists the journal hears of every move as it happens, not only when the review ends: a process that
    // stops in the middle must still know what reached the chain. A listener that throws does not undo the move.
    try {
      this.onMove?.(op)
    } catch {
      // the move stands
    }
    return op
  }

  /**
   * otto/mamoru#357: an op that something threw out of before it was signed (an RPC timeout in prepare or the
   * simulation) is discarded, so the slot is free for the next review. Nothing of it reached the chain. A signed op is
   * left where it is: reconciliation settles it. True when it discarded the op.
   */
  discardUnsigned(opId: string, code: ReasonCode, detail?: string): boolean {
    const op = this.op(opId)
    if (op.state !== 'proposed' && op.state !== 'prepared' && op.state !== 'simulated') return false
    this.move(opId, 'discarded', code, {}, detail)
    return true
  }

  pathOf(opId: string): OpState[] {
    return this.transitions.filter((t) => t.opId === opId).map((t) => t.to)
  }
}
