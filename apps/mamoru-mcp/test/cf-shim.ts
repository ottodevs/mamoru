import { mock } from 'bun:test'

// workerd's built-in module, which the OAuth provider imports for its WorkerEntrypoint check. Bun has no such module.
mock.module('cloudflare:workers', () => ({ WorkerEntrypoint: class WorkerEntrypoint {} }))
