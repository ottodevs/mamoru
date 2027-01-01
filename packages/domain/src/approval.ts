import type { BridgeOutRoute, EthConvert, OpView } from './app-api.ts'

// otto/mamoru#680: what came of an approval whose answer was lost, asked by its id (OwnerTxToSign.prepareId). The operator answers, the
// Worker passes on only these shapes, and the app reads them with the same rule.

/** What an approval on Ethereum became. */
export type ApprovedMove = { kind: 'bridge-out' | 'eth-convert' | 'ethereum-sibling'; state: BridgeOutRoute['state'] | EthConvert['state'] }
export type ApprovalAnswer =
  /** It was sent: the operation or the move as it is now, one that failed included. */
  | { state: 'sent'; prepareId: string; op: OpView }
  | { state: 'sent'; prepareId: string; move: ApprovedMove }
  /** Its submit is being worked on. */
  | { state: 'in-hand' }
  /** It was not sent, and it never will be: whatever was prepared under that id is gone. */
  | { state: 'never' }

const OP_KINDS: readonly unknown[] = ['activate', 'enter', 'reduce', 'transfer', 'exit', 'renew', 'migrate-v4', 'deposit'] satisfies OpView['kind'][]
const OP_STATES: readonly unknown[] = ['proposed', 'submitted', 'confirmed', 'failed'] satisfies OpView['state'][]
const MOVE_KINDS: readonly unknown[] = ['bridge-out', 'eth-convert', 'ethereum-sibling'] satisfies ApprovedMove['kind'][]
const MOVE_STATES: readonly unknown[] = ['sending', 'deposited', 'filled', 'failed', 'unconfirmed', 'expired', 'refunded', 'done'] satisfies ApprovedMove['state'][]

const fields = (v: unknown): Record<string, unknown> => (v && typeof v === 'object' ? (v as Record<string, unknown>) : {})

/** Whether `v` is an operation of an account, by the fields that every one has. */
export function isOpView(v: unknown): v is OpView {
  const o = fields(v)
  return typeof o.opId === 'string' && o.opId !== '' && OP_KINDS.includes(o.kind) && OP_STATES.includes(o.state) && typeof o.updatedAt === 'string'
}

/** Whether `v` is where a move can be. */
export const isMoveState = (v: unknown): boolean => MOVE_STATES.includes(v)

/** The answer about `prepareId`, or null for anything else: then nothing is known of it. */
export function readApproval(v: unknown, prepareId: string): ApprovalAnswer | null {
  const a = fields(v)
  const only = (...names: string[]): boolean => Object.keys(a).length === names.length && names.every((n) => n in a)
  if (a.state === 'never' || a.state === 'in-hand') return only('state') ? { state: a.state } : null
  if (a.state !== 'sent' || a.prepareId !== prepareId) return null
  if (only('state', 'prepareId', 'op')) return isOpView(a.op) && a.op.prepareId === prepareId ? { state: 'sent', prepareId, op: a.op } : null
  const { kind, state } = fields(a.move) as ApprovedMove
  return only('state', 'prepareId', 'move') && MOVE_KINDS.includes(kind) && isMoveState(state) ? { state: 'sent', prepareId, move: { kind, state } } : null
}
