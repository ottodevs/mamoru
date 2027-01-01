// otto/mamoru#623: the policies production runs that are not in POLICIES, built for a run the way the operator builds them
// for an account (`enginePolicyOf`): the policy, its engine constants, then the engine settings in force. The settings are
// always given by the caller, whole, and kept in its result: a run that filled them in by itself would not say what it ran.
import { zeroAddress } from 'viem'
import { conservadorLiveV8, conservadorLiveV9, v7EnginePolicy, validateEngineSettings, withEngineSettings, type EngineSettings, type PolicyVersion } from '@mamoru/policy'

/** The operator gives them the contract that holds their limits. `decide` reads its version and nothing else of it. */
const underContract3 = (p: PolicyVersion): PolicyVersion => ({ ...v7EnginePolicy(p), actionPolicy: { address: zeroAddress, bandTicksByPool: {}, contractVersion: 3 } })

export const LIVE_POLICIES: Readonly<Record<string, PolicyVersion>> = {
  [conservadorLiveV8.policyId]: underContract3(conservadorLiveV8),
  [conservadorLiveV9.policyId]: underContract3(conservadorLiveV9),
}

/** A policy of `LIVE_POLICIES`, or a variant of one (`<id>+<name>`). */
export const isLive = (policyId: string): boolean => Object.hasOwn(LIVE_POLICIES, policyId.split('+')[0]!)

/** `given` as the settings of `policyId`, or why not: nothing is defaulted. */
export function liveSettings(policyId: string, given: unknown): EngineSettings {
  if (given === undefined) throw new Error(`${policyId} runs under the engine settings in force: give them (/ops, whole)`)
  const errors = validateEngineSettings(JSON.parse(JSON.stringify(given)))
  if (errors.length > 0) throw new Error(`${policyId}: engine settings refused: ${errors.join('; ')}`)
  return given as EngineSettings
}

export function livePolicy(policyId: string, settings: unknown, base: PolicyVersion | undefined = LIVE_POLICIES[policyId]): PolicyVersion {
  if (!base) throw new Error(`unknown live policy ${policyId}; known: ${Object.keys(LIVE_POLICIES).join(', ')}`)
  return withEngineSettings(base, liveSettings(policyId, settings))
}
