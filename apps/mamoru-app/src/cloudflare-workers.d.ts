// The part of `cloudflare:workers` the app uses (spec 015 AgentReads). Wrangler bundles the real module; this keeps the
// typecheck on bun's types alone, as the rest of the Worker API is.
declare module 'cloudflare:workers' {
  export abstract class WorkerEntrypoint<Env = unknown> {
    protected readonly ctx: { waitUntil(p: Promise<unknown>): void; passThroughOnException(): void }
    protected readonly env: Env
    constructor(ctx: { waitUntil(p: Promise<unknown>): void; passThroughOnException(): void }, env: Env)
  }
}
