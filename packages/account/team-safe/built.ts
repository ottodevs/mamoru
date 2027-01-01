// otto/mamoru#615: the team's Safes this build knows. The browser says "the team" and asks for a passkey only over one of these, whatever
// the Worker says, and counts its keys by them. `vite.config.ts` fills them in from the same MAMORU_TEAM_SAFE, _BETA and _FORMER as the
// servers have: the address of each and how many signers created it, and no signer's address. None when the build has none of them.
// No import: this is in the app's first load.

export type BuiltTeamSafe = { address: string; keys: 1 | 2 }

/** `<address>:<keys>`, one after another. Anything else in it is no Safe of the team. */
export const builtTeamSafes = (text: string | undefined): readonly BuiltTeamSafe[] =>
  (text ?? '').split(' ').flatMap((x) => {
    const m = /^(0x[0-9a-f]{40}):([12])$/.exec(x)
    return m ? [{ address: m[1]!, keys: Number(m[2]) as 1 | 2 }] : []
  })
export const BUILT_TEAM_SAFES = builtTeamSafes((import.meta.env as Record<string, string | undefined> | undefined)?.VITE_TEAM_SAFES)

type TeamInStatus = { offered: boolean; address: string | null; on: boolean; keys?: 1 | 2 | null }

/**
 * A status with its team only when this build knows that Safe: the Worker says which address it is, and that alone never makes it the
 * team's. One that is on and that the build does not know is a guardian nobody knows.
 */
export function withBuiltTeam<T extends { state: string }>(status: T, built: readonly BuiltTeamSafe[] = BUILT_TEAM_SAFES): T {
  const { team, foundGuardians = [] } = status as { team?: TeamInStatus; foundGuardians?: string[] }
  const at = team?.address?.toLowerCase()
  if (!team || !at) return status
  const known = built.find((b) => b.address === at)
  // One key alone, when the servers say so of a Safe made by two: it is not as it should be. More than it was made with is said by nobody.
  if (known) return { ...status, team: { ...team, keys: team.keys === 1 ? 1 : known.keys } satisfies TeamInStatus }
  return { ...status, team: { offered: false, address: null, on: false, keys: null } satisfies TeamInStatus, ...(team.on ? { foundGuardians: [...foundGuardians.filter((g) => g.toLowerCase() !== at), at] } : {}) }
}
