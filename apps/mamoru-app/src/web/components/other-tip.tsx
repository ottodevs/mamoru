import type { StatsSlice } from '@mamoru/domain'
import { InfoTip } from './info-tip.tsx'

/** otto/mamoru#455: "Other" names the slices merged into it (names only, no amounts). No parts, no (i). */
export function OtherTip({ slice }: { slice: StatsSlice }) {
  if (slice.key !== 'Other' || !slice.parts?.length) return null
  return <InfoTip label="What is in Other">{`Includes ${slice.parts.join(', ')}. Each holds too few accounts to show on its own.`}</InfoTip>
}
