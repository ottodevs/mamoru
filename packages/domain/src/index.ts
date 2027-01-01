export { REASON_CODES, ReasonError, isReasonCode, type ReasonCode } from './reason-codes.ts'
export * from './chains.ts'

export type Hex = `0x${string}`
export type Address = `0x${string}`

// Legacy of 001, when Base was the only chain. Kept for the tests of 001; no production code
// takes either as "the chain": a piece reads its chain from SUPPORTED_CHAINS and chainOf (FR-CHN-002).
/** @deprecated Legacy of 001. Read the chain from `chainOf(sourceChainId)`; never as the default chain. */
export const BASE_CHAIN_ID = 8453
/** @deprecated Legacy of 001. The test networks of a chain are `chainOf(chainId).testnetChainIds`. */
export const BASE_SEPOLIA_CHAIN_ID = 84532
/**
 * otto/mamoru#618 (spec 020): the name a token the account holds on purpose (`70 / 30`) has among its pools and vaults, as in
 * `hold:cbBTC`: in the samples of the capital in place, and so in WorkedView. It earns nothing, so its rate is 0, never unknown.
 */
export const HOLD_SAMPLE = 'hold:'
export type * from './dashboard-payload.ts'
export { PRODUCTION_BANNER, LIVE_BANNER } from './dashboard-payload.ts'
export type * from './app-api.ts'
export { RECOVERY_REQUEST_REFUSALS, RECOVERY_ALONE_REFUSALS, RECOVERY_START_REFUSALS, RISKS_URL, SESSION_MARK, TERMS_URL, TERMS_VERSION } from './app-api.ts'
export { overCap } from './funding.ts'
export { isMoveState, isOpView, readApproval, type ApprovalAnswer, type ApprovedMove } from './approval.ts'
export type * from './scenario-tape.ts'
export type * from './stats.ts'
export type * from './savings.ts'
