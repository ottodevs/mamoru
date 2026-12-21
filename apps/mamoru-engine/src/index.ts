import { multibaasFrom, type Env } from './env.ts'
import { logSources, makeClient, rpcTransport } from './sync/client.ts'
import { RpcMeter } from './sync/meter.ts'
import { POOL_HISTORY_REFRESH_S, syncOnce } from './sync/run.ts'

/** `POOL_HISTORY_REFRESH_S` as a positive number of seconds, else the default. */
export function historyRefreshFrom(env: Pick<Env, 'POOL_HISTORY_REFRESH_S'>): number {
  const n = Number(env.POOL_HISTORY_REFRESH_S)
  return Number.isFinite(n) && n > 0 ? n : POOL_HISTORY_REFRESH_S
}

/** `ACCOUNT_DEPLOY_RECHECK_S` as a positive number of seconds, else the history default. */
export function recheckFrom(env: Pick<Env, 'ACCOUNT_DEPLOY_RECHECK_S'>): number {
  const n = Number(env.ACCOUNT_DEPLOY_RECHECK_S)
  return Number.isFinite(n) && n > 0 ? n : POOL_HISTORY_REFRESH_S
}

type ScheduledEvent = { cron: string; scheduledTime: number }

export default {
  // No public routes (plan §19.2).
  async fetch(): Promise<Response> {
    return new Response('Not found', { status: 404 })
  },

  async scheduled(_event: ScheduledEvent, env: Env): Promise<void> {
    if (env.CORE_DRY_RUN !== 'true') {
      console.log(JSON.stringify({ msg: 'sync.refused', code: 'CONFIG_DRY_RUN_REQUIRED' }))
      return
    }
    const meter = new RpcMeter()
    const { transport, keyed, served, providers } = rpcTransport(env, undefined, meter)
    const mb = multibaasFrom(env)
    console.log(JSON.stringify({ msg: 'sync.start', rpc: keyed ? 'keyed' : 'public', multibaas: mb ? 'configured' : 'not_configured' }))
    await syncOnce({ client: makeClient(transport), logSources: logSources(env, meter), meter, db: env.DB, historyRefreshSeconds: historyRefreshFrom(env), accountDeployRecheckSeconds: recheckFrom(env), chainId: Number(env.CHAIN_ID), now: () => new Date(), ...(mb ?? {}) })
    // Position only, never a URL: 0 is the first provider of the list, the keyed one when the secret exists.
    console.log(JSON.stringify({ msg: 'sync.provider', served: served(), providers }))
  },
}
