// otto/mamoru#615: what `bun run team:safe` prints, from what the networks have now. It signs nothing and sends nothing.
import { decodeFunctionResult, formatEther, isAddressEqual, keccak256, size, type Hex, type PublicClient } from 'viem'
import type { Address } from '@mamoru/domain'
import { entry, safeAbi, safeProxyFactoryAbi, type Registry } from '@mamoru/registry'
import { codeSaid, COMPAT_HANDLER_141, COMPAT_HANDLER_141_CODEHASH, readTeamSafe, teamSafeConfig, type TeamSafe, type TeamSafeClient } from '@mamoru/account/team-safe'
import { proofMessage, unproven, type Args } from './args.ts'

/** Something said here, shown whole. The text of any other error can carry the RPC's URL, and a URL can carry a key. */
export class Abort extends Error {}
const fail = (why: string): never => {
  throw new Abort(why)
}

export type Network = { name: string; registry: Registry; client: PublicClient }
/** Nothing at its address yet, there as it was created, or with the second signer it got later. */
type State = 'missing' | 'there' | 'grown'

async function look({ registry, client }: Network, { safe, grown }: Args): Promise<State> {
  const id = await client.getChainId()
  if (id !== registry.chainId) fail(`chain id ${id}, expected ${registry.chainId}`)
  const codeOf = async (a: Address) => codeSaid(a, await client.getCode({ address: a }))
  const codeHash = async (a: Address) => keccak256(await codeOf(a))
  for (const name of ['SafeProxyFactory_141', 'SafeL2_141'] as const) {
    const pin = entry(name, registry)
    if ((await codeHash(pin.address)) !== pin.codeHash) fail(`${name} is not the pinned code`)
  }
  if ((await codeHash(COMPAT_HANDLER_141)) !== COMPAT_HANDLER_141_CODEHASH) fail(`the fallback handler at ${COMPAT_HANDLER_141} is not the pinned code`)
  for (const o of (grown?.safe ?? safe).owners) if (size(await codeOf(o))) fail(`the signer ${o} has code there, delegated accounts included`)
  const now = await readTeamSafe(client as unknown as TeamSafeClient, safe, registry)
  if (now.kind === 'ok') return 'there'
  if (now.kind === 'unread') fail(`could not be read: ${now.error}`)
  if (now.kind === 'other') {
    const then = grown ? await readTeamSafe(client as unknown as TeamSafeClient, grown.safe, registry) : null
    if (then?.kind === 'ok') return 'grown'
    fail(`what is at ${safe.address} is not the team's Safe. As it was created: ${now.why}${then?.kind === 'other' ? `. With its second signer: ${then.why}` : ''}`)
  }
  // The factory itself says where it would put it.
  const { data } = await client.call({ to: safe.create.to, data: safe.create.data })
  const at = decodeFunctionResult({ abi: safeProxyFactoryAbi, functionName: 'createProxyWithNonce', data: data ?? '0x' })
  if (!isAddressEqual(at, safe.address)) fail(`the factory would create ${at}, not ${safe.address}`)
  return 'missing'
}

/**
 * Every line to print. Every network is read first: one that could not have it stops the others too. What relies on a signer (the
 * transaction that creates the Safe with them or adds them, the value that makes it a way back of an account) is printed only once each
 * signer in it has shown that they can sign: with an address nobody holds, it would be a way back that never works, or a Safe lost for
 * ever.
 */
export async function report(args: Args, networks: readonly Network[]): Promise<string[]> {
  const { safe, grown, second } = args
  const { owners, saltNonce } = safe.created
  const two = owners.length === 2
  const silent = await unproven(safe, [...owners, ...(second ? [second] : [])], args.proofs).catch((e: Error) => fail(e.message))
  const states: State[] = []
  for (const n of networks) states.push(await look(n, args).catch((e: Error) => fail(`${n.name}: ${e instanceof Abort ? e.message : e.message?.split('\n')[0]}`)))

  const out = ['Nothing is sent from here.', '', `address  ${safe.address}   the same on every network`, ...owners.map((o) => `signer   ${o}`), `created  ${two ? 'with two signers, both needed: for every account' : 'with one signer: only for the accounts of beta named in its trial, also after it grows'}; salt ${saltNonce}`, ...(second ? [`second   ${second}   added later, then both are needed`] : [])]
  for (const [i, { name, registry, client }] of networks.entries()) {
    const state = states[i]!
    out.push('', `${name} (${registry.chainId}): ${{ missing: 'not there yet', there: 'there, as it was created', grown: 'there, with its second signer' }[state]}`)
    const tx = async (title: string, t: { from?: Address; to: Address; data: Hex }, estimate = true) => {
      const gas = estimate ? await client.estimateGas({ account: t.from ?? '0x000000000000000000000000000000000000dEaD', to: t.to, data: t.data }).catch(() => null) : null
      const cost = gas === null ? 'not estimated' : `${gas}, about ${formatEther(gas * (await client.getGasPrice()))} of the network's coin now`
      out.push(`  ${title}`, ...(t.from ? [`  from   ${t.from}`] : []), `  to     ${t.to}`, '  value  0', `  data   ${t.data}`, `  gas    ${cost}`)
    }
    if (state === 'missing') {
      const who = owners.filter((o) => silent.includes(o))
      if (who.length) out.push(`  what creates it is printed once ${who.join(' and ')} signed the message below`)
      else await tx('creates it; anybody can send it, and it gives them no power over it', safe.create)
    }
    if (!grown || state === 'grown' || silent.length) continue
    if (state === 'there') {
      const { data } = await client.call({ account: grown.send.from, to: grown.send.to, data: grown.send.data }).catch((e: Error) => fail(`${name}: adding the second signer would not run there: ${e.message?.split('\n')[0]}`))
      if (!data || decodeFunctionResult({ abi: safeAbi, functionName: 'execTransaction', data }) !== true) fail(`${name}: adding the second signer would not run there`)
    }
    // To an address with nothing there it would do nothing at all.
    await tx(`${state === 'missing' ? 'later, once the Safe is there, ' : ''}adds the second signer, both needed; the first signer sends it from their own wallet, and it is the Safe's only transaction`, grown.send, state === 'there')
  }

  const every = (s: State) => states.every((x) => x === s)
  const configured = (t: TeamSafe, state: State, has: string) => {
    const who = t.owners.filter((o) => silent.includes(o))
    out.push('', `${every(state) ? `${has} on every network, so now` : `Once it ${has.slice(3)} on every network, and not before`}:`, who.length ? `(printed once ${who.join(' and ')} signed the message below)` : `${two ? 'MAMORU_TEAM_SAFE' : 'MAMORU_TEAM_SAFE_BETA'}=${teamSafeConfig(t)}`)
  }
  // One that has grown does not go back, so with it on any network the value of before is for none.
  if (!states.includes('grown')) configured(safe, 'there', 'It is there')
  if (grown) configured(grown.safe, 'grown', 'It has its second signer')
  if (new Set(states).size > 1) out.push('', 'The networks are not the same now. Until they are, and the value says what they have, it is offered to nobody new.')
  for (const who of silent) out.push('', `${who} has not shown that they can sign, so nothing that relies on it is printed. They sign this message with their own wallet, for --proof:`, proofMessage(safe, who))
  return out
}
