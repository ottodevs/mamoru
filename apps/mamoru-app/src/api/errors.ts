import type { Context } from 'hono'
import type { ContentfulStatusCode } from 'hono/utils/http-status'
import type { ApiError, ReasonCode } from '@mamoru/domain'

/** App-local codes not (yet) in the domain catalog. */
export type LocalCode = 'OPERATOR_UNAVAILABLE' | 'BODY_TOO_LARGE' | 'AUTH_SIGNIN_FAILED' | 'AUTH_LINK_INVALID' | 'AUTH_RATE_LIMITED' | 'ONB_PASSKEY_REFUSED' | 'FEEDBACK_RATE_LIMITED' | 'READ_RATE_LIMITED' | 'STATS_UNAVAILABLE' | 'BAD_REQUEST' | 'BACKUP_NOT_OFFERED' | 'BACKUP_CHALLENGE_NOT_FOUND' | 'BACKUP_CHALLENGE_EXPIRED' | 'BACKUP_PROOF_REFUSED' | 'BACKUP_RATE_LIMITED' | 'BACKUP_OWNERS_MISMATCH' | 'BACKUP_OWNERS_UNSETTLED' | 'BACKUP_NOT_NAMED' | 'BACKUP_PENDING' | 'BACKUP_FOLLOWERS_BEHIND' | 'BACKUP_FOLLOWER_UNAVAILABLE' | 'BACKUP_FOLLOWER_DIVERGED' | 'BACKUP_FOLLOW_PENDING' | 'ONB_SECOND_METHOD_REQUIRED' | 'ONB_SECOND_METHOD_EXPIRED' | 'ONB_SECOND_METHOD_REFUSED' | 'ONB_TERMS_REQUIRED' | 'GUARDIAN_NOT_OFFERED' | 'GUARDIAN_PRESENT' | 'GUARDIAN_RATE_LIMITED' | 'GUARDIAN_CHALLENGE_NOT_FOUND' | 'GUARDIAN_CHALLENGE_EXPIRED' | 'GUARDIAN_PROOF_REFUSED' | 'SECOND_PASSKEY_NOT_CONFIRMED' | 'OPS_VIEW_LINK_INVALID' | 'OPS_VIEW_READ_ONLY' | 'RECOVERY_NOT_OFFERED' | 'RECOVERY_CHALLENGE_NOT_FOUND' | 'RECOVERY_CHALLENGE_EXPIRED' | 'RECOVERY_PROOF_REFUSED' | 'RECOVERY_RATE_LIMITED' | 'RECOVERY_UNKNOWN' | 'RECOVERY_PASSKEY_REFUSED' | 'RECOVERY_UNBOUND' | 'RECOVERY_REQUESTS_UNAVAILABLE' | 'CHAIN_UNREADABLE'

export function apiError(c: Context, status: ContentfulStatusCode, error: string, code?: ReasonCode | LocalCode) {
  const body: ApiError = code ? { error, code } : { error }
  return c.json(body, status)
}

/** Unknown or foreign account: the same 404 either way, so a key never leaks whether it exists (TEN). */
export function accountNotFound(c: Context) {
  return apiError(c, 404, 'Account not found.')
}
